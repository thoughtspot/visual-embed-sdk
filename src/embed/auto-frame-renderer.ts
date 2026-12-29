import { getReleaseVersion } from '../auth';
import { getAuthPromise } from './base';
import {
    Action,
    AnswerEditIds,
    AutoMCPFrameRendererViewConfig,
    DOMSelector,
    EmbedEvent,
    MCPAnswerEditDetail,
    MCPAnswerEditEndDetail,
    Param,
} from "../types";
import { TsEmbed } from "./ts-embed";
import { getDOMNode, getQueryParamString } from "../utils";
import { logger } from "../utils/logger";
import {
    ANSWER_ARTIFACT_PARAMS,
    AnswerArtifactRef,
    AnswerSessionParams,
    buildAnswerHash,
    doesAnswerPageResolve,
    getHashParams,
    parseAnswerSource,
    readArtifactRef,
    readCreatedAt,
    readMcpParam,
    stripParams,
    stripSdkOnlyParams,
    toArtifactParams,
    toGenNo,
} from "./mcp-answer-source";
import {
    EditCheckError,
    ResolvableAnswerSource,
    ResolvedAnswer,
    resolveAnswerSession,
    SignedOutError,
} from "./mcp-answer-regeneration";

/**
 * Route of the full-page answer editor. It edits the answer session of the
 * frame Edit was clicked on, and has its own Done and Discard.
 */
const ANSWER_EDITOR_ROUTE = '/embed/mcp-answer-edit';

/**
 * Hidden in the editor so the user cannot save the answer anywhere else:
 * Done is the only way out with the edit.
 */
const ANSWER_EDITOR_HIDDEN_ACTIONS = [
    Action.Save,
    Action.SaveAsView,
    Action.Pin,
    Action.Share,
    Action.MakeACopy,
    Action.EditACopy,
];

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
 *
 * Bars instead of text, so there is nothing to translate. The gray reads on
 * light and dark pages. Where the host's CSP blocks inline styles, the bars
 * still show, but in the corner and without the animation.
 */
const DEFAULT_LOADING_PLACEHOLDER = '<!doctype html><style>'
    + 'body{margin:0;height:100vh;display:flex;align-items:center;justify-content:center}'
    + 'rect{animation:p 1s ease-in-out infinite alternate}'
    + 'rect:nth-child(2){animation-delay:.2s}'
    + 'rect:nth-child(3){animation-delay:.4s}'
    + 'rect:nth-child(4){animation-delay:.6s}'
    + '@keyframes p{to{opacity:.3}}'
    + '@media(prefers-reduced-motion:reduce){rect{animation:none}}'
    + '</style><body><svg role="img" aria-label="Loading" width="76" height="56" fill="#8a8f98">'
    + '<rect y="28" width="16" height="28" rx="3"/>'
    + '<rect x="20" y="12" width="16" height="44" rx="3"/>'
    + '<rect x="40" y="20" width="16" height="36" rx="3"/>'
    + '<rect x="60" width="16" height="56" rx="3"/></svg></body>';

// Hiding either of these hides the Edit button on an answer
const EDIT_ACTIONS: string[] = [Action.Edit, Action.EditVisualization];

/**
 * Actions hidden by default on Answers rendered by the ThoughtSpot MCP server
 * (iframes carrying the `tsmcp=true` marker). Applied automatically by
 * {@link AutoFrameRenderer} so the auto-rendered answer exposes a curated set of
 * controls: Pin/Save/Download at the top level, Aggregate/Filter/Sort/Position in
 * the column menu, and Exclude/Only include/Drill down/Show underlying data in the
 * axis menu remain visible, while the actions below are removed.
 *
 * Edit is hidden here so that a ThoughtSpot release that cannot edit these
 * answers keeps it hidden. When the host has not hidden Edit itself, the
 * renderer also sends {@link Param.MCPAnswerEditSupported} (the host gave an
 * element to edit in) or {@link Param.MCPAnswerEditInFrame} (it did not); a
 * release that supports editing then shows Edit.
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
 * If the user has edited the answer, the frame shows the latest edit. Once an
 * answer is 7 hours old, the renderer regenerates it: the answer is re-run
 * against current data, and the frame gets the stale-data notice described in
 * `suppressStaleAnswerNotice`.
 *
 * From ThoughtSpot 27.3.0.cl on, the answer page regenerates an answer that is 7
 * hours old itself, once the renderer knows the release. The page then also
 * shows its own error, not `unresolvedAnswerNoticeText`.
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
 * Users can edit the answers on a ThoughtSpot release that supports it. Set
 * `answerEditContainer` to open the editor in that element of your page.
 * Without it, the editor opens inside the answer's own frame. Hide
 * {@link Action.Edit} to turn editing off.
 *
 * Call {@link MutationObserver.disconnect | observer.disconnect()} on the
 * returned observer to stop monitoring the DOM. This also ends an edit that
 * is open, without saving it. Frames already rendered can still be edited.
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
    // The edit options are kept out of the embed config: it can be posted to
    // the frame, and functions cannot be.
    const {
        answerEditContainer,
        onEditStart,
        onEditEnd,
        ...embedViewConfig
    } = viewConfig;
    const editSession: EditSession = { onEditStart, onEditEnd };
    if (answerEditContainer) {
        editSession.editor = new AnswerEditor(embedViewConfig, editSession, answerEditContainer);
    }

    const replaceWithMCPIframe = async (iframe: HTMLIFrameElement) => {
        // An iframe added right after its container is reported twice
        if (framesInProgress.has(iframe)) {
            return;
        }
        framesInProgress.add(iframe);
        try {
            await new AutoFrameRenderer(embedViewConfig, editSession).replaceIframe(iframe);
        } finally {
            framesInProgress.delete(iframe);
        }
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

    // Stopping the renderer also ends an edit that is still open.
    const disconnect = observer.disconnect.bind(observer);
    observer.disconnect = () => {
        disconnect();
        editSession.editor?.close('discarded');
    };

    return observer;
}

/**
 * Edit options and state shared by the frames of one
 * {@link startAutoMCPFrameRenderer} call.
 */
interface EditSession {
    /**
     * Set when the host gave an element to edit in. One for all frames of
     * the call, so only one edit can be open.
     */
    editor?: AnswerEditor;
    onEditStart?: AutoMCPFrameRendererViewConfig['onEditStart'];
    onEditEnd?: AutoMCPFrameRendererViewConfig['onEditEnd'];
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
 * Whether the host left Edit on. With a `visibleActions` list, Edit has to be
 * in it. Without one, Edit must not be hidden. When this is `false` the app is
 * never told where to edit, so it keeps Edit hidden.
 */
function isEditAllowedByHost(queryParams: Record<string, unknown>): boolean {
    const visibleActions = queryParams[Param.VisibleActions];
    if (Array.isArray(visibleActions)) {
        return visibleActions.some((action) => EDIT_ACTIONS.includes(action));
    }
    return !parseHideActions(queryParams[Param.HideActions])
        .some((action) => EDIT_ACTIONS.includes(action));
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

/** Source iframes a renderer is replacing now, so that none is replaced twice. */
const framesInProgress = new WeakSet<HTMLIFrameElement>();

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

    /** Set while the frame shows a rebuilt answer that has not been saved since. */
    private rebuiltFrom?: AnswerArtifactRef;

    /** Set when the source iframe's own URL hides Edit. */
    private isEditHiddenBySource = false;

    constructor(
        protected viewConfig: AutoMCPFrameRendererViewConfig,
        private editSession?: EditSession,
    ) {
        viewConfig.embedComponentType = 'auto-frame-renderer';
        const container = document.createElement('div');
        super(container, viewConfig);
        if (editSession?.editor) {
            this.on(EmbedEvent.Edit, (payload) => this.handleEditEvent(payload), { start: false }, true);
        } else {
            this.on(
                EmbedEvent.MCPAnswerEditSaved,
                (payload) => this.handleInFrameSave(payload),
                { start: false },
                true,
            );
        }
    }

    /**
     * Opens the host's editor when the user clicks Edit in this frame. One click
     * fires both EditVisualization and Edit, so only Edit is handled.
     */
    private handleEditEvent(payload: any): void {
        const session = this.editSession;
        if (!session?.editor || !this.iFrame) {
            return;
        }
        const ids = readEditIds(payload?.data ?? payload);
        if (!ids) {
            logger.warn('[AutoFrameRenderer] Edit event has no conversation or session ids; not opening the editor.');
            return;
        }
        // The app names the artifact when it rebuilt the answer itself.
        const rebuiltFrom = readArtifactRef(payload?.data ?? payload) ?? this.rebuiltFrom;
        session.editor.open(this, this.iFrame, ids, rebuiltFrom);
    }

    /**
     * Moves the frame's URL to the answer the user just saved inside the frame,
     * and tells the host. Without the move, a reload would bring back the answer
     * from before the edit.
     */
    private handleInFrameSave(payload: any): void {
        const saved = readEditIds(payload?.data ?? payload);
        if (!saved || !this.iFrame) {
            logger.warn('[AutoFrameRenderer] The saved edit came without its ids; reloading the frame may show the answer before the edit.');
            return;
        }
        const answer = readEditIds({
            ...Object.fromEntries(getHashParams(new URL(this.iFrame.src))),
            convId: saved.convId,
            messageId: saved.messageId,
        });
        this.showAnswerSession(saved);
        reportEditEnd(this.editSession, {
            iframe: this.iFrame, answer, status: 'saved', editedAnswer: saved,
        });
    }

    /**
     * Shows a saved edit in the answer frame. Only the hash changes, so the
     * app loads the new session without reloading the page. Does nothing once
     * the frame has left the page.
     */
    public showAnswerSession(ids: AnswerEditIds): void {
        // The save pointed the artifact at the session shown now.
        this.rebuiltFrom = undefined;
        if (!this.iFrame?.isConnected) {
            return;
        }
        const src = this.iFrame.src;
        const hashStart = src.indexOf('#');
        const base = hashStart === -1 ? src : src.slice(0, hashStart);
        const [route, query] = (hashStart === -1 ? '' : src.slice(hashStart + 1)).split('?');
        // The AC ids belong to the old session; a save without them must not
        // keep them.
        const kept = new URLSearchParams(query || '');
        kept.delete('acSessionId');
        kept.delete('acGenNo');
        // The answer shown now needs no check for edits by the answer page.
        kept.delete(Param.TsmcpCreatedAt);
        // The save raised the artifact's version; with the old one the app
        // would refuse the next save.
        ANSWER_ARTIFACT_PARAMS.forEach((param) => kept.delete(param));
        this.iFrame.src = `${base}#${buildAnswerHash(`${route}?${kept}`, toEditedSessionParams(ids))}`;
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
        // Read before the MCP denylist goes in, so only the host's own
        // choice counts.
        const editAllowedByHost = isEditAllowedByHost(queryParams);
        if (!queryParams[Param.VisibleActions]) {
            // `additionalFlags` can override this with a non-array value, so
            // normalize it rather than spreading it directly.
            queryParams[Param.HideActions] = unionHideActions(
                queryParams[Param.HideActions],
                HiddenActionItemByDefaultForMCPAnswers,
            );
        }
        queryParams[Param.IsMcpAnswerEmbed] = true;
        // Edit opens the editor in the host's element. Without one, it opens
        // inside the answer frame.
        if (editAllowedByHost && !this.isEditHiddenBySource) {
            const editParam = this.editSession?.editor
                ? Param.MCPAnswerEditSupported
                : Param.MCPAnswerEditInFrame;
            queryParams[editParam] = true;
        }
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
     * @param createdAt - When the answer was made. Set only to have the answer
     *   page find the edit and regenerate the answer; the page does nothing
     *   without it.
     * @returns The constructed URL to use for the ThoughtSpot embed iframe.
     */
    private getMCPIframeSrc(sourceSrc: string, resolved?: ResolvedAnswer, createdAt?: string) {
        const sourceURL = new URL(sourceSrc);
        stripSdkOnlyParams(sourceURL);
        const convId = resolved ? resolved.convId : readMcpParam(sourceURL, Param.TsmcpConvId);
        const messageId = resolved
            ? resolved.messageId
            : readMcpParam(sourceURL, Param.TsmcpMessageId);
        if (resolved && (resolved.rebuiltFrom || !convId)) {
            // The app would offer Edit on these, and then fail to save it
            stripParams(sourceURL, [Param.TsmcpConvId]);
        }
        const existingQueryParamsObject = Object.fromEntries(sourceURL.searchParams);
        const sourceHideActions = parseHideActions(existingQueryParamsObject[Param.HideActions]);
        // An Edit hide on the source iframe is the host's own choice too, so
        // the app must not be told the host supports editing.
        this.isEditHiddenBySource = sourceHideActions
            .some((action) => EDIT_ACTIONS.includes(action));
        const queryParams = this.getUrlQueryParamsObject();

        // Source-iframe params win over SDK params on merge. Hidden actions
        // are the exception: union them so a `hideAction` on the source iframe
        // does not clobber the SDK-computed denylist (and vice versa).
        const mergedHideActions = unionHideActions(
            queryParams[Param.HideActions],
            sourceHideActions,
        );
        delete existingQueryParamsObject[Param.HideActions];
        // Whether the host supports editing is the SDK's call alone: a source
        // URL must never turn it on.
        delete existingQueryParamsObject[Param.MCPAnswerEditSupported];
        delete existingQueryParamsObject[Param.MCPAnswerEditInFrame];

        const mergedQueryParams = { ...queryParams, ...existingQueryParamsObject };
        if (mergedHideActions.length) {
            mergedQueryParams[Param.HideActions] = mergedHideActions;
        }
        // The app needs the answer's ids to save an edit. Older ThoughtSpot
        // releases read them only before the hash, newer ones only after it.
        const convIdParam = resolved?.rebuiltFrom
            ? Param.TsmcpRebuiltConvId
            : Param.TsmcpConvId;
        const answerIds: Record<string, string> = {
            ...(convId && { [convIdParam]: convId }),
            ...(messageId && { [Param.TsmcpMessageId]: messageId }),
        };
        Object.assign(mergedQueryParams, answerIds);
        // The editor in the frame needs what the host's editor gets on its URL.
        // Not read from the URL params: excludeConfigFromURL keeps it off them.
        const isEditedInFrame = !!this.getEmbedParamsObject()[Param.MCPAnswerEditInFrame];
        const mergedQueryParamsString = getQueryParamString(mergedQueryParams, true);
        const queryString = mergedQueryParamsString ? `?${mergedQueryParamsString}` : '';
        const hash = resolved || convId
            ? buildAnswerHash(sourceURL.hash, {
                ...answerIds,
                ...(createdAt && { [Param.TsmcpCreatedAt]: createdAt }),
                ...(isEditedInFrame && toArtifactParams(resolved?.rebuiltFrom)),
                ...resolved?.params,
            })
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

        const { src } = iframe;
        const source = parseAnswerSource(src);
        if (source.kind === 'invalid') {
            this.showUnresolvedAnswerNotice(source.reason);
            return;
        }
        const { resolved, isChecked, failure } = source.kind === 'direct'
            ? { isChecked: false } as SourceResolution
            : await this.resolveSource(src, source);
        if (iframe.src !== src) {
            // The host pointed the iframe at another answer meanwhile
            await this.replaceIframe(iframe);
            return;
        }
        if (failure) {
            this.showUnresolvedAnswerNotice(failure);
            return;
        }

        this.rebuiltFrom = resolved?.rebuiltFrom;
        // An answer not checked here for edits is left to the answer page. A
        // ThoughtSpot release that cannot check it ignores the param.
        const createdAt = isChecked ? undefined : readCreatedAt(new URL(src));
        await this.renderIFrame(this.getMCPIframeSrc(src, resolved, createdAt));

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
     * Finds the session that shows an answer now. Waits for sign-in first, as
     * the calls fail without it.
     */
    private async resolveSource(
        src: string,
        source: ResolvableAnswerSource,
    ): Promise<SourceResolution> {
        if (!await isSignedIn()) {
            // Rendering the frame then shows the login message
            return { isChecked: false };
        }
        // Not a recent answer: the page checks it for edits only when the user
        // can edit it. Not a stored chat: that names an answer by its position,
        // which the page cannot read.
        const isLeftToApp = source.kind !== 'replay'
            && source.expired
            && !!readCreatedAt(new URL(src))
            && doesAnswerPageResolve(getReleaseVersion());
        if (isLeftToApp) {
            return { isChecked: false };
        }
        try {
            const resolved = await resolveAnswerSession(this.thoughtSpotHost, source);
            return { resolved, isChecked: true };
        } catch (e) {
            const reason = e instanceof Error ? e.message : String(e);
            // The calls above run in the org of the user's session: no
            // header sets another one from the host's page. In a frame of
            // another org they fail, while the frame itself still works.
            const mayBeOtherOrg = this.viewConfig.overrideOrgId !== undefined;
            // An agent answer has no message to load the latest version
            // from, so a recent one is shown too.
            const canShowRecent = mayBeOtherOrg || e instanceof EditCheckError;
            // The app in the frame reports the expired login to the host
            const isSignedOut = e instanceof SignedOutError;
            if (source.kind === 'replay' || !(isSignedOut || (canShowRecent && !source.expired))) {
                return { isChecked: false, failure: reason };
            }
            logger.warn(`[AutoFrameRenderer] Showing the answer without checking for edits: ${reason}`);
            return { isChecked: false };
        }
    }

    /**
     * Replaces the frame with a short text notice when its answer cannot be
     * loaded.
     *
     * @param reason - Logged, not shown to the user.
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

/** What {@link AutoFrameRenderer} found out about the answer of a source URL. */
interface SourceResolution {
    /** Unset to use the session in the URL. */
    resolved?: ResolvedAnswer;
    /** Whether the answer was checked for edits here. */
    isChecked: boolean;
    /** Why the answer cannot be shown. */
    failure?: string;
}

/** Waits for the sign-in that `init` started, and says whether it worked. */
async function isSignedIn(): Promise<boolean> {
    try {
        return await getAuthPromise() !== false;
    } catch (e) {
        return false;
    }
}

/**
 * Reads the answer's ids from an Edit or saved-edit event. The message id and
 * the AC ids are optional, because not every answer has them.
 *
 * @returns The ids, or `null` when a required one is missing.
 */
function readEditIds(data: any): AnswerEditIds | null {
    const genNo = toGenNo(data?.genNo);
    if (
        typeof data?.convId !== 'string' || !data.convId
        || typeof data?.sessionId !== 'string' || !data.sessionId
        || !genNo
    ) {
        return null;
    }
    const acGenNo = toGenNo(data.acGenNo);
    return {
        convId: data.convId,
        // Not every answer has a conversation message.
        messageId: typeof data.messageId === 'string' && data.messageId ? data.messageId : undefined,
        sessionId: data.sessionId,
        genNo: Number(genNo),
        acSessionId: typeof data.acSessionId === 'string' && data.acSessionId ? data.acSessionId : undefined,
        acGenNo: acGenNo ? Number(acGenNo) : undefined,
    };
}

/** Turns answer ids into the answer route's hash params. */
function toEditedSessionParams(ids: AnswerEditIds): Partial<AnswerSessionParams> {
    return {
        sessionId: ids.sessionId,
        genNo: String(ids.genNo),
        acSessionId: ids.acSessionId,
        acGenNo: ids.acGenNo === undefined ? undefined : String(ids.acGenNo),
    };
}

/**
 * The answer editor's frame. A plain embed of the editor route, with the
 * renderer's embed and auth params.
 */
class AnswerEditorFrame extends TsEmbed {
    /** Fills the host's element, whatever frame size the renderer was given. */
    constructor(container: HTMLElement, viewConfig: AutoMCPFrameRendererViewConfig) {
        super(container, {
            ...viewConfig,
            embedComponentType: 'auto-frame-renderer',
            frameParams: { ...viewConfig.frameParams, width: '100%', height: '100%' },
        });
    }

    /**
     * Hides the editor's own save, pin and share actions. An integrator's
     * `visibleActions` allowlist is dropped here, since it could bring them
     * back.
     */
    protected getEmbedParamsObject() {
        const queryParams = super.getEmbedParamsObject();
        delete queryParams[Param.VisibleActions];
        queryParams[Param.HideActions] = unionHideActions(
            queryParams[Param.HideActions],
            ANSWER_EDITOR_HIDDEN_ACTIONS,
        );
        return queryParams;
    }

    private destroyed = false;

    /** Whether the host took the editor off the page after it loaded. */
    public isRemovedByHost(): boolean {
        return this.isRendered && !this.iFrame?.isConnected;
    }

    /** Keeps the observer from ever treating the editor frame as new. */
    protected handleInsertionIntoDOM(child: string | Node): void {
        // Closed while it was still waiting to load: stay off the page.
        if (this.destroyed) {
            return;
        }
        super.handleInsertionIntoDOM(child);
        if (this.insertedDomEl) {
            renderedFrames.add(this.insertedDomEl);
        }
    }

    /**
     * Loads the editor with an answer.
     *
     * @param rebuiltFrom - The artifact to save over. Needed for a rebuilt
     *   answer, because no artifact points at its new session.
     */
    public async load(ids: AnswerEditIds, rebuiltFrom?: AnswerArtifactRef): Promise<void> {
        if (this.shouldWaitForRenderPromise) {
            await this.isReadyForRenderPromise;
        }
        const params = new URLSearchParams();
        Object.entries({
            ...toEditedSessionParams(ids),
            convId: ids.convId,
            messageId: ids.messageId,
            ...toArtifactParams(rebuiltFrom),
        }).forEach(([key, value]) => {
            if (value !== undefined) {
                params.set(key, value);
            }
        });
        // Serialized the way the answer frames are.
        const query = getQueryParamString(this.getUrlQueryParamsObject(), true);
        const basePath = this.getEmbedBasePath(query ? `?${query}` : '');
        await this.renderIFrame(`${basePath}${ANSWER_EDITOR_ROUTE}?${params}`);
        if (this.destroyed) {
            return;
        }
        // The base class shows its login message here instead of failing
        if (!this.iFrame) {
            throw new Error('The user is not signed in, or the frame could not be created');
        }
        this.isRendered = true;
    }

    /**
     * Also removes a frame that never finished loading, which the base class
     * leaves in place. In a host's own element nothing else would remove it.
     */
    public destroy(): void {
        if (this.isRemovedByHost()) {
            // Nothing to tell a frame that is off the page.
            this.isRendered = false;
        }
        const neverLoaded = !this.isRendered;
        this.destroyed = true;
        super.destroy();
        if (neverLoaded && this.insertedDomEl instanceof Node) {
            this.insertedDomEl.parentNode?.removeChild(this.insertedDomEl);
        }
    }
}

/** An answer editor that is open. */
interface OpenAnswerEdit {
    /** What onEditStart was given; onEditEnd gets it too. */
    detail: MCPAnswerEditDetail;
    editor: AnswerEditorFrame;
}

/**
 * Opens the answer editor in the host page's own element, for all frames of
 * one renderer. The editor brings its Done and Discard, saves the edit itself
 * and says how it ended. The answer frame stays on the page the whole time
 * and is pointed at the saved session afterwards. The element is the host's
 * and must be kept for the editor alone: opening the editor empties it.
 */
class AnswerEditor {
    private current: OpenAnswerEdit | null = null;

    /**
     * @param viewConfig - The renderer's embed config, without the edit
     *   options, for the editor frame.
     * @param session - The edit callbacks of the renderer.
     * @param container - The host's element, looked up on every Edit.
     */
    constructor(
        private viewConfig: AutoMCPFrameRendererViewConfig,
        private session: EditSession,
        private container: DOMSelector,
    ) {}

    /** Opens the editor on an answer. Ignored while another edit is open. */
    public open(
        renderer: AutoFrameRenderer,
        iframe: HTMLIFrameElement,
        answer: AnswerEditIds,
        rebuiltFrom?: AnswerArtifactRef,
    ): void {
        if (this.current?.editor.isRemovedByHost()) {
            // The host removed the editor frame, its way to cancel an editor
            // that never reported back (a sign-in or error page, say).
            this.close('discarded');
        }
        if (this.current) {
            logger.warn('[AutoFrameRenderer] The answer editor is already open; ignoring Edit.');
            return;
        }
        const container = getDOMNode(this.container);
        if (!container) {
            const error = 'answerEditContainer was not found; the answer editor was not opened.';
            logger.warn(`[AutoFrameRenderer] ${error}`);
            reportEditEnd(this.session, { iframe, answer, status: 'failed', error });
            return;
        }
        const editor = new AnswerEditorFrame(container, this.viewConfig);
        const edit: OpenAnswerEdit = {
            detail: { iframe, answer },
            editor,
        };
        this.current = edit;

        editor.on(EmbedEvent.MCPAnswerEditSaved, (payload: any) => {
            if (this.current !== edit) {
                return;
            }
            const saved = readEditIds({
                ...(payload?.data ?? payload),
                convId: answer.convId,
                messageId: answer.messageId,
            });
            this.close('saved', saved ? { editedAnswer: saved } : {});
            if (saved) {
                renderer.showAnswerSession(saved);
            } else {
                logger.warn('[AutoFrameRenderer] The saved edit came without its session; the answer frame was not refreshed.');
            }
        });
        editor.on(EmbedEvent.MCPAnswerEditClose, (payload: any) => {
            if (this.current === edit) {
                const status = (payload?.data ?? payload)?.status;
                this.close(status === 'unchanged' ? 'unchanged' : 'discarded');
            }
        });
        editor.load(answer, rebuiltFrom).catch((e) => {
            logger.warn(`[AutoFrameRenderer] The answer editor failed to load: ${e}`);
            if (this.current === edit) {
                this.close('failed', { error: e instanceof Error ? e.message : String(e) });
            }
        });

        try {
            this.session.onEditStart?.(edit.detail);
        } catch (e) {
            logger.error('[AutoFrameRenderer] onEditStart failed', e);
        }
    }

    /** Removes the editor, if one is open, and reports how the edit ended. */
    public close(
        status: MCPAnswerEditEndDetail['status'],
        result: Pick<MCPAnswerEditEndDetail, 'editedAnswer' | 'error'> = {},
    ): void {
        const edit = this.current;
        if (!edit) {
            return;
        }
        this.current = null;
        edit.editor.destroy();
        reportEditEnd(this.session, { ...edit.detail, status, ...result });
    }
}

/** Calls the host's `onEditEnd`. An error in it must not break the renderer. */
function reportEditEnd(session: EditSession | undefined, detail: MCPAnswerEditEndDetail): void {
    try {
        session?.onEditEnd?.(detail);
    } catch (e) {
        logger.error('[AutoFrameRenderer] onEditEnd failed', e);
    }
}
