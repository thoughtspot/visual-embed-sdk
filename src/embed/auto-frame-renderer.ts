import { Action, AutoMCPFrameRendererViewConfig, Param } from "../types";
import { TsEmbed } from "./ts-embed";
import { getQueryParamString } from "../utils";
import { logger } from "../utils/logger";
import {
    AnswerSessionParams,
    buildAnswerHash,
    parseAnswerSource,
    readMcpParam,
    stripSdkOnlyParams,
} from "./mcp-answer-source";
import { resolveAnswerSession } from "./mcp-answer-regeneration";

const DEFAULT_STALE_ANSWER_NOTICE =
    'This data may have changed since the last time you had a chat.';

/**
 * Shown in place of a frame whose answer cannot be regenerated. Its own
 * session params are either absent (a replayed stored-chat frame, whose source
 * URL is a bare app URL that would load the ThoughtSpot homepage outside embed
 * mode) or expired.
 */
const UNRESOLVED_ANSWER_NOTICE = 'This answer could not be loaded.';

/**
 * Shown in each frame until the embed replaces it, unless the frame has its
 * own `srcdoc`. Without it, the browser loads the frame's bare `src` with no
 * authentication, which shows a login page or an error until the swap.
 */
const DEFAULT_LOADING_PLACEHOLDER = '<!doctype html><body style="margin:0;height:100vh;'
    + 'display:flex;align-items:center;justify-content:center;'
    + 'font:14px system-ui,sans-serif;color:#8a8f98">Loading&hellip;</body>';

/**
 * Actions hidden by default on Answers rendered by the ThoughtSpot MCP server
 * (iframes carrying the `tsmcp=true` marker). Applied automatically by
 * {@link AutoFrameRenderer} so the auto-rendered answer exposes a curated set of
 * controls: Pin/Save/Download at the top level, Aggregate/Filter/Sort/Position in
 * the column menu, and Exclude/Only include/Drill down/Show underlying data in the
 * axis menu remain visible, while the actions below are removed.
 *
 * This is a denylist merged into {@link Param.HideActions}; anything not listed
 * here stays visible. It is skipped when the caller supplies a `visibleActions`
 * allowlist (see {@link AutoFrameRenderer.getEmbedParamsObject}).
 */
export const HiddenActionItemByDefaultForMCPAnswers = [
    Action.Edit,
    Action.InConversationTraining, // Add to Coaching
    Action.AxisMenuConditionalFormat,
    Action.AxisMenuRename,
    Action.AxisMenuEdit,
    Action.AxisMenuRemove,
    Action.MakeACopy,
];


/**
 * Starts an automatic renderer that watches the DOM for iframes containing
 * the `tsmcp=true` query parameter and replaces them with fully configured
 * ThoughtSpot embed iframes. The query parameter is automatically added by
 * the ThoughtSpot MCP server.
 *
 * A {@link MutationObserver} is set up on `document.body` to detect both
 * directly added iframes and iframes nested within added container elements.
 * Each matching iframe is replaced in-place with a new ThoughtSpot embed
 * iframe that merges the original iframe's query parameters with the SDK
 * embed parameters.
 *
 * An answer's session expires 8 hours after the answer is produced. The MCP
 * server adds {@link Param.TsmcpConvId}, {@link Param.TsmcpCreatedAt} and,
 * for answers kept in a conversation, {@link Param.TsmcpMessageId} to every `iframe_url`,
 * so a host app can store the URL and render it again later without changes.
 * If the user has edited an answer kept in a conversation, the frame shows the
 * latest edit. Once an
 * answer is 7 hours old, the renderer regenerates it: the answer is re-run
 * against current data, and the frame gets the stale-data notice described in
 * `suppressStaleAnswerNotice`.
 *
 * A frame that replays a stored chat (it carries
 * {@link Param.TsmcpConversationId}) is resolved to the answer's current
 * session first.
 *
 * If regenerating or resolving an answer fails, the frame is replaced with a
 * short text notice instead of an embed; set `unresolvedAnswerNoticeText` to
 * change it.
 *
 * Until the embed is ready, each frame shows a loading placeholder, unless it
 * already has a `srcdoc` of its own; set `loadingPlaceholderHtml` to change it.
 *
 * Call {@link MutationObserver.disconnect | observer.disconnect()} on the
 * returned observer to stop monitoring the DOM.
 *
 * @param viewConfig - Optional configuration for the auto-rendered embeds.
 *   Accepts all properties from {@link AutoMCPFrameRendererViewConfig}.
 *   Defaults to an empty config.
 * @returns A {@link MutationObserver} instance that is actively observing
 *   `document.body`. Disconnect it when monitoring is no longer needed.
 *
 * @example
 * ```js
 * import { startAutoMCPFrameRenderer } from '@thoughtspot/visual-embed-sdk';
 *
 * // Start watching the DOM for tsmcp iframes
 * const observer = startAutoMCPFrameRenderer({
 *   // optional view config overrides
 * });
 *
 * // Later, stop watching
 * observer.disconnect();
 * ```
 *
 * @example
 * Detailed example of how to use the auto-frame renderer:
 * [Python React Agent Simple UI](https://github.com/thoughtspot/developer-examples/tree/main/mcp/python-react-agent-simple-ui)
 */
export function startAutoMCPFrameRenderer(viewConfig: AutoMCPFrameRendererViewConfig = {}) {

    const replaceWithMCPIframe = (iframe: HTMLIFrameElement) => {
        const autoMCPFrameRenderer = new AutoFrameRenderer(viewConfig);
        autoMCPFrameRenderer.replaceIframe(iframe);
    };

    const observer = new MutationObserver((mutations) => {
        for (const mutation of mutations) {
            for (const node of Array.from(mutation.addedNodes)) {
                if (node instanceof HTMLIFrameElement && isTSMCPIframe(node)) {
                    replaceWithMCPIframe(node);
                }
                if (node instanceof HTMLElement) {
                    node.querySelectorAll('iframe').forEach((iframe) => {
                        if (isTSMCPIframe(iframe)) {
                            replaceWithMCPIframe(iframe);
                        }
                    });
                }
            }
        }
    });

    observer.observe(document.body, { childList: true, subtree: true });

    return observer;
}

/**
 * Normalizes a `hideAction` value into an array of action ids. The SDK-side value
 * is already an `Action[]`; a value coming off the source iframe URL is a string
 * that may be a JSON array (`["edit","save"]`) or a comma-separated list.
 */
function parseHideActions(value: unknown): string[] {
    if (Array.isArray(value)) {
        return value as string[];
    }
    if (typeof value !== 'string' || value === '') {
        return [];
    }
    try {
        const parsed = JSON.parse(value);
        if (Array.isArray(parsed)) {
            return parsed.map(String);
        }
    } catch (e) {
        // Not JSON — fall back to a comma-separated list.
    }
    return value.split(',').map((s) => s.trim()).filter(Boolean);
}

/**
 * Unions two `hideAction` values (SDK-computed and source-iframe) into a single
 * de-duplicated array of action ids.
 */
function unionHideActions(sdkValue: unknown, sourceValue: unknown): string[] {
    return Array.from(
        new Set([...parseHideActions(sdkValue), ...parseHideActions(sourceValue)]),
    );
}

/**
 * Nodes this renderer inserted itself, plus any iframes inside them. The
 * observer skips them so its own output can never be picked up as a new MCP
 * iframe, whatever the `src` carries.
 */
const renderedFrames = new WeakSet<Node>();

function isTSMCPIframe(iframe: HTMLIFrameElement) {
    if (renderedFrames.has(iframe)) {
        return false;
    }
    try {
        const url = new URL(iframe.src);
        return readMcpParam(url, Param.Tsmcp) === 'true';
    } catch (e) {
        // The iframe src might not be a valid URL (e.g., 'about:blank').
        return false;
    }
}

/**
 * Embed component that automatically replaces a plain iframe with a
 * ThoughtSpot embed iframe. It merges the SDK's embed parameters with
 * the original iframe's query parameters (stripping the `tsmcp` marker)
 * and swaps the original iframe element in the DOM.
 *
 * This class is used internally by {@link startAutoMCPFrameRenderer} and
 * is not intended to be instantiated directly.
 */
class AutoFrameRenderer extends TsEmbed {
    private frameToReplace: HTMLIFrameElement;

    constructor(protected viewConfig: AutoMCPFrameRendererViewConfig) {
        viewConfig.embedComponentType = 'auto-frame-renderer';
        const container = document.createElement('div');
        super(container, viewConfig);
    }

    /**
     * Extends the base embed params with the curated MCP-answer denylist
     * ({@link HiddenActionItemByDefaultForMCPAnswers}) and a marker letting
     * the ThoughtSpot app detect this answer was rendered via the MCP
     * auto-frame-renderer ({@link Param.IsMcpAnswerEmbed}).
     *
     * Precedence — merge, allowlist wins:
     * - When the caller supplies a `visibleActions` allowlist, the base already
     *   set {@link Param.VisibleActions}; the denylist is skipped so the allowlist
     *   fully controls visibility.
     * - Otherwise the denylist is unioned onto {@link Param.HideActions}, which the
     *   base has already populated with the default hidden actions plus any
     *   caller-supplied `hiddenActions`.
     */
    protected getEmbedParamsObject() {
        const queryParams = super.getEmbedParamsObject();
        if (!queryParams[Param.VisibleActions]) {
            // `additionalFlags` can override this with a non-array value, so
            // normalize it rather than spreading it directly.
            queryParams[Param.HideActions] = unionHideActions(
                queryParams[Param.HideActions],
                HiddenActionItemByDefaultForMCPAnswers,
            );
        }
        queryParams[Param.IsMcpAnswerEmbed] = true;
        return queryParams;
    }

    /**
     * Builds the final iframe `src` by merging the SDK embed parameters
     * with the query parameters already present on the source iframe URL.
     *
     * The markers meant for the SDK alone (`tsmcp`, `tsmcpCreatedAt` and the
     * legacy `tsmcpConversationId` and `tsmcpAnswerIndex`) are removed so they
     * do not propagate to the ThoughtSpot application, while `tsmcpConvId` and
     * `tsmcpMessageId` pass through for the answer page to read. For `tsmcp`
     * the removal is not just cosmetic: it is also how {@link isTSMCPIframe}
     * recognizes an iframe as one this renderer must process, so it must never
     * survive onto an iframe this class inserts. Do not re-add it here.
     *
     * @param sourceSrc - The original iframe's `src` URL string.
     * @param resolved - Session params resolved for a replayed or regenerated
     *   answer, written into the hash route.
     * @returns The constructed URL to use for the ThoughtSpot embed iframe.
     */
    private getMCPIframeSrc(sourceSrc: string, resolved?: AnswerSessionParams) {
        const sourceURL = new URL(sourceSrc);
        stripSdkOnlyParams(sourceURL);
        const queryParams = this.getUrlQueryParamsObject();
        const existingQueryParamsObject = Object.fromEntries(sourceURL.searchParams);

        // Source-iframe params win over SDK params on merge. Hidden actions
        // are the exception: union them so a `hideAction` on the source iframe
        // does not clobber the SDK-computed denylist (and vice versa).
        const mergedHideActions = unionHideActions(
            queryParams[Param.HideActions],
            existingQueryParamsObject[Param.HideActions],
        );
        delete existingQueryParamsObject[Param.HideActions];

        const mergedQueryParams = { ...queryParams, ...existingQueryParamsObject };
        if (mergedHideActions.length) {
            mergedQueryParams[Param.HideActions] = mergedHideActions;
        }
        const mergedQueryParamsString = getQueryParamString(mergedQueryParams, true);
        const queryString = mergedQueryParamsString ? `?${mergedQueryParamsString}` : '';
        const hash = resolved
            ? buildAnswerHash(sourceURL.hash, resolved)
            : sourceURL.hash.replace('#', '');
        const frameSrc = `${this.getEmbedBasePath(queryString)}${hash}`;
        return frameSrc;
    }

    /**
     * Overrides the base insertion behavior so the new embed iframe
     * replaces the original iframe in-place rather than being appended
     * to a container element. Falls back to the default behavior when
     * no iframe has been set for replacement.
     *
     * A string is inserted as text, never as markup. Every inserted node is
     * recorded so the observer never re-processes it, and tagged with this
     * instance the way the base class tags its own insertions.
     */
    protected handleInsertionIntoDOM(child: string | Node): void {
        if (!this.frameToReplace) {
            super.handleInsertionIntoDOM(child);
            return;
        }
        const node = typeof child === 'string' ? document.createTextNode(child) : child;
        renderedFrames.add(node);
        // The observer also scans added subtrees, so cover nested iframes too.
        if (node instanceof Element) {
            node.querySelectorAll('iframe').forEach((frame) => renderedFrames.add(frame));
        }
        this.frameToReplace.replaceWith(node);
        this.insertedDomEl = node;
        (node as any)[this.embedNodeKey] = this;
    }

    /**
     * Replaces the given iframe with a new ThoughtSpot embed iframe.
     *
     * The original iframe's `src` is used to derive the embed URL, and
     * once the new iframe is rendered it takes the original's place in
     * the DOM tree.
     *
     * @param iframe - The existing `<iframe>` element to replace.
     */
    public async replaceIframe(iframe: HTMLIFrameElement): Promise<void> {
        this.frameToReplace = iframe;
        // Set before any await: the browser starts loading `src` as soon as
        // the frame is in the DOM, and that bare URL carries no authentication
        if (!iframe.hasAttribute('srcdoc')) {
            iframe.srcdoc = this.viewConfig.loadingPlaceholderHtml || DEFAULT_LOADING_PLACEHOLDER;
        }
        if (this.shouldWaitForRenderPromise) {
            await this.isReadyForRenderPromise;
        }

        const source = parseAnswerSource(iframe.src);
        if (source.kind === 'invalid') {
            this.showUnresolvedAnswerNotice(source.reason);
            return;
        }
        let session: AnswerSessionParams | undefined;
        if (source.kind !== 'direct') {
            try {
                session = await resolveAnswerSession(this.thoughtSpotHost, source);
            } catch (e) {
                const reason = e instanceof Error ? e.message : String(e);
                // The calls above run in the org of the user's session: no
                // header sets another one from the host's page. In a frame of
                // another org they fail, while the frame itself still works.
                const mayBeOtherOrg = this.viewConfig.overrideOrgId !== undefined;
                if (!mayBeOtherOrg || source.kind === 'replay' || source.expired) {
                    this.showUnresolvedAnswerNotice(reason);
                    return;
                }
                logger.warn(`[AutoFrameRenderer] Showing the answer without checking for edits: ${reason}`);
            }
        }

        await this.renderIFrame(this.getMCPIframeSrc(iframe.src, session));

        // Mark only answers re-run for an old chat: their numbers were computed
        // now, not when the conversation happened. A recent answer has its own
        // session, or was loaded only to pick up an edit.
        const isOld = source.kind === 'replay' || (source.kind !== 'direct' && source.expired);
        if (isOld && !this.viewConfig.suppressStaleAnswerNotice) {
            this.markAsStaleAnswer();
        }
        this.isRendered = true;
    }

    /**
     * Replaces the frame with the unresolved-answer notice, for an answer
     * that cannot be regenerated.
     *
     * @param reason - Why, for the log.
     */
    private showUnresolvedAnswerNotice(reason: string): void {
        logger.warn(`[AutoFrameRenderer] Could not load the answer: ${reason}`);
        this.handleInsertionIntoDOM(
            this.viewConfig.unresolvedAnswerNoticeText || UNRESOLVED_ANSWER_NOTICE,
        );
        this.isRendered = true;
    }

    /**
     * Adds the "data may have changed" notice to the rendered frame as a
     * native tooltip, so it needs no stylesheet and cannot disturb the host
     * app's layout.
     */
    private markAsStaleAnswer(): void {
        if (!this.iFrame) {
            return;
        }
        this.iFrame.title = this.viewConfig.staleAnswerNoticeText || DEFAULT_STALE_ANSWER_NOTICE;
        // Exposed so a host app can style or replace the native tooltip.
        this.iFrame.dataset.tsStaleAnswer = 'true';
    }
}
