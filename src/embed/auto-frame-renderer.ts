import {
    Action, AutoMCPFrameRendererViewConfig, EmbedEvent, MCPAnswerEditDetail, Param,
} from "../types";
import { TsEmbed } from "./ts-embed";
import { getQueryParamString } from "../utils";
import { tokenizedFetch } from "../tokenizedFetch";
import { logger } from "../utils/logger";

/**
 * Route the ThoughtSpot application uses to render a single conversational
 * answer. Used when a replayed frame carries no route of its own.
 */
const CONV_ASSIST_ANSWER_ROUTE = '/embed/conv-assist-answer';

/**
 * Base path of the conversation service, proxied by the cluster's nginx as
 * the `convex` upstream. These are the same handlers the public
 * `/api/rest/2.0/ai/agent/conversations/...` endpoints proxy to, so the
 * response shapes are identical, but calling them directly skips the prism
 * hop and its error re-wrapping.
 */
const CONVERSATION_SERVICE_PATH = '/conversation/v2';

const DEFAULT_STALE_ANSWER_NOTICE =
    'This data may have changed since the last time you had a chat.';

/**
 * Shown in place of a stored-chat frame whose answer cannot be resolved. Such
 * a frame carries no session params of its own, so its source URL is a bare
 * app URL: rendering it would load the ThoughtSpot homepage outside embed mode.
 */
const UNRESOLVED_ANSWER_NOTICE = 'This answer could not be loaded.';

/**
 * Hash parameters that locate a specific answer generation. These expire with
 * the answer object (roughly 8 hours), which is why a host app replaying a
 * stored conversation must not persist them - it stores the conversation
 * identifier instead and lets the renderer resolve these afresh.
 */
interface AnswerSessionParams {
    sessionId: string;
    genNo: string;
    acSessionId: string;
    acGenNo: string;
}

/**
 * Actions hidden by default on Answers rendered by the ThoughtSpot MCP server
 * (iframes carrying the `tsmcp=true` marker). Applied automatically by
 * {@link AutoFrameRenderer} so the auto-rendered answer exposes a curated set of
 * controls: Pin/Save/Download at the top level, Aggregate/Filter/Sort/Position in
 * the column menu, and Exclude/Only include/Drill down/Show underlying data in the
 * axis menu remain visible, while the actions below are removed.
 *
 * Edit is hidden here so that a ThoughtSpot release that cannot save an edit
 * made in the frame keeps it hidden. The renderer also sends
 * {@link Param.McpAnswerEditSupported} when the host has not hidden Edit
 * itself; a release that supports editing then shows Edit, grows the frame
 * while the editor is open and saves the edit to the conversation message.
 *
 * This is a denylist merged into {@link Param.HideActions}; anything not listed
 * here stays visible. It is skipped when the caller supplies a `visibleActions`
 * allowlist (see {@link AutoFrameRenderer.getEmbedParamsObject}).
 */
// Hiding either of these hides the Edit button on an answer
const EDIT_ACTIONS: string[] = [Action.Edit, Action.EditVisualization];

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
 * A frame that replays a stored chat (it carries
 * {@link Param.TsmcpConversationId}) is resolved to the answer's current
 * session first. If that fails, the frame is replaced with a short text
 * notice instead of an embed; set `unresolvedAnswerNoticeText` to change it.
 *
 * When the user opens the Edit window on an answer, its frame is stretched
 * over the whole browser window until the window closes. See
 * `onEditStart` and `expandFrameOnEdit` to change this.
 *
 * Call {@link MutationObserver.disconnect | observer.disconnect()} on the
 * returned observer to stop monitoring the DOM. This also puts back a frame
 * that is stretched for editing, and frames already rendered are no longer
 * stretched after it.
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
        onEditStart, onEditEnd, expandFrameOnEdit, editFrameZIndex, ...embedViewConfig
    } = viewConfig;
    const editSession: EditSession = {
        onEditStart,
        onEditEnd,
        expandFrame: expandFrameOnEdit !== false,
        zIndex: editFrameZIndex ?? DEFAULT_EDIT_FRAME_Z_INDEX,
        stopped: false,
        renderers: new Set(),
    };

    const replaceWithMCPIframe = (iframe: HTMLIFrameElement) => {
        const autoMCPFrameRenderer = new AutoFrameRenderer(embedViewConfig, editSession);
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

    // Stopping the renderer also ends any edit still open in its frames, so a
    // stretched frame never outlives it.
    const disconnect = observer.disconnect.bind(observer);
    observer.disconnect = () => {
        disconnect();
        editSession.stopped = true;
        Array.from(editSession.renderers).forEach((renderer) => renderer.endEdit());
    };

    return observer;
}

const DEFAULT_EDIT_FRAME_Z_INDEX = 2147483647;

/**
 * Edit options and state shared by the frames of one
 * {@link startAutoMCPFrameRenderer} call.
 */
interface EditSession {
    onEditStart?: AutoMCPFrameRendererViewConfig['onEditStart'];
    onEditEnd?: AutoMCPFrameRendererViewConfig['onEditEnd'];
    expandFrame: boolean;
    zIndex: number;
    /** Set once the renderer is stopped; open events are ignored after it. */
    stopped: boolean;
    /** Renderers whose frame has its Edit window open. */
    renderers: Set<AutoFrameRenderer>;
}

interface SavedProperty {
    value: string;
    priority: string;
}

function saveProperty(el: HTMLElement, name: string): SavedProperty {
    return {
        value: el.style.getPropertyValue(name),
        priority: el.style.getPropertyPriority(name),
    };
}

function restoreProperty(el: HTMLElement, name: string, saved: SavedProperty) {
    if (saved.value) {
        el.style.setProperty(name, saved.value, saved.priority);
    } else {
        el.style.removeProperty(name);
    }
}

/**
 * The frame stretched over the window, if any, with what is needed to put it
 * and the page back. Only one frame is stretched at a time, across all
 * renderers, so the page's own overflow is saved exactly once.
 */
let expandedFrame: {
    frame: HTMLIFrameElement;
    frameStyle: string | null;
    htmlOverflow: SavedProperty;
    bodyOverflow: SavedProperty;
} | null = null;

const FIXED_TRAP_WILL_CHANGE = ['transform', 'perspective', 'filter', 'backdrop-filter'];
const FIXED_TRAP_CONTAIN = ['paint', 'layout', 'strict', 'content'];

function isSet(value: string | undefined, unset = 'none'): boolean {
    return !!value && value !== unset;
}

/**
 * Finds a parent element that `position: fixed` would be relative to instead
 * of the browser window. Inside one, a "fixed" frame only fills that element.
 */
function findFixedPositionTrap(frame: HTMLElement): HTMLElement | null {
    for (let el = frame.parentElement; el && el !== document.documentElement; el = el.parentElement) {
        const style = window.getComputedStyle(el);
        const anyStyle = style as any;
        const contain = (style.contain || '').split(' ');
        const willChange = (style.willChange || '').split(',').map((v) => v.trim());
        if (
            isSet(style.transform)
            || isSet(anyStyle.translate)
            || isSet(anyStyle.rotate)
            || isSet(anyStyle.scale)
            || isSet(style.perspective)
            || isSet(style.filter)
            || isSet(anyStyle.backdropFilter)
            || isSet(anyStyle.webkitBackdropFilter)
            || isSet(anyStyle.containerType, 'normal')
            || contain.some((v) => FIXED_TRAP_CONTAIN.includes(v))
            || willChange.some((v) => FIXED_TRAP_WILL_CHANGE.includes(v))
        ) {
            return el;
        }
    }
    return null;
}

/**
 * Stretches a frame over the whole browser window and stops the page behind
 * it from scrolling. Any other stretched frame is put back first.
 *
 * @returns Whether the frame was stretched.
 */
function expandFrame(frame: HTMLIFrameElement, zIndex: number): boolean {
    if (expandedFrame?.frame === frame) {
        return true;
    }
    const trap = findFixedPositionTrap(frame);
    if (trap) {
        logger.warn(
            '[AutoFrameRenderer] Not stretching the answer frame for editing: a parent element '
            + 'has a transform, filter, contain or similar style, so it would only fill that element. '
            + 'Use onEditStart to size the frame yourself.',
            trap,
        );
        return false;
    }
    collapseFrame();

    const html = document.documentElement;
    const { body } = document;
    expandedFrame = {
        frame,
        frameStyle: frame.getAttribute('style'),
        htmlOverflow: saveProperty(html, 'overflow'),
        bodyOverflow: saveProperty(body, 'overflow'),
    };
    const stretch: Record<string, string> = {
        position: 'fixed',
        top: '0',
        right: '0',
        bottom: '0',
        left: '0',
        width: '100%',
        height: '100%',
        'max-width': 'none',
        'max-height': 'none',
        margin: '0',
        'box-sizing': 'border-box',
        'z-index': String(zIndex),
    };
    Object.entries(stretch).forEach(([name, value]) => {
        frame.style.setProperty(name, value, 'important');
    });
    html.style.setProperty('overflow', 'hidden');
    body.style.setProperty('overflow', 'hidden');
    return true;
}

/**
 * Puts the stretched frame and the page's scrolling back exactly as they were.
 *
 * @param frame - Only collapse if this is the stretched frame. Collapses
 *   whatever is stretched when left out.
 */
function collapseFrame(frame?: HTMLIFrameElement) {
    if (!expandedFrame || (frame && expandedFrame.frame !== frame)) {
        return;
    }
    const saved = expandedFrame;
    expandedFrame = null;
    if (saved.frameStyle === null) {
        saved.frame.removeAttribute('style');
    } else {
        saved.frame.setAttribute('style', saved.frameStyle);
    }
    restoreProperty(document.documentElement, 'overflow', saved.htmlOverflow);
    restoreProperty(document.body, 'overflow', saved.bodyOverflow);
}

/**
 * Writes resolved session parameters into the route's hash query string,
 * preserving the route and any other hash params the source URL carried.
 *
 * @param sourceHash - The source URL's hash, with or without a leading `#`.
 *   Falls back to the conversational-answer route when empty, so a host app
 *   replaying a chat need only supply the conversation identifier.
 */
function buildAnswerHash(sourceHash: string, resolved: AnswerSessionParams): string {
    const withoutHash = (sourceHash || '').replace('#', '');
    const [route, existingQuery] = withoutHash.split('?');
    const params = new URLSearchParams(existingQuery || '');
    Object.entries(resolved).forEach(([key, value]) => params.set(key, value));
    return `${route || CONV_ASSIST_ANSWER_ROUTE}?${params.toString()}`;
}

/**
 * Reads {@link Param.TsmcpAnswerIndex} as a whole, non-negative array index.
 *
 * Anything else - absent, malformed, fractional, negative - falls back to the
 * first answer rather than indexing with a value that can never match.
 */
function answerIndexFromParam(raw: string | null): number {
    const parsed = Number(raw);
    return Number.isInteger(parsed) && parsed >= 0 ? parsed : 0;
}

/**
 * In-flight answer-id list requests, keyed by conversation-service URL.
 *
 * Replaying a stored chat mounts every one of its frames at once, and each
 * frame resolves on its own. Without this, N frames from one conversation make
 * N identical list calls. Sharing the in-flight request collapses them to one.
 *
 * Only the id list is shared, and only while its request is in flight: the
 * entry is dropped once the request settles, whether it succeeded or not. A
 * failed response is therefore never reused, and a frame mounted later always
 * reads a fresh list. The per-answer load call is never shared - it returns
 * live session state with its own expiry.
 */
const answerIdListRequests = new Map<string, Promise<string[] | null>>();

/**
 * Lists a conversation's answer ids: its non-thinking `answer` items, in
 * message order. The host app counts answers the same way, so the Nth id here
 * is the Nth stored answer.
 *
 * @param conversationUrl - The conversation's base URL on the conversation
 *   service, `{host}/conversation/v2/{encoded id}`.
 * @param conversationId - The conversation identifier, used in log messages.
 * @returns The ids, or `null` when the conversation cannot be read. Never
 *   rejects, so callers sharing the request need no error handling of their own.
 */
async function fetchAnswerIds(conversationUrl: string, conversationId: string): Promise<string[] | null> {
    try {
        const messagesResponse = await tokenizedFetch(`${conversationUrl}/public`, {
            credentials: 'include',
            headers: { Accept: 'application/json' },
        });
        if (!messagesResponse.ok) {
            logger.warn(
                `[AutoFrameRenderer] Conversation fetch failed for ${conversationId}: ${messagesResponse.status}`,
            );
            return null;
        }
        const messagesBody = await messagesResponse.json();
        const messages = messagesBody?.messages;

        const answerIds: string[] = [];
        for (const message of Array.isArray(messages) ? messages : []) {
            for (const item of message?.response_items || []) {
                if (item?.type === 'answer' && item?.is_thinking === false && item?.answer_id) {
                    answerIds.push(item.answer_id);
                }
            }
        }
        return answerIds;
    } catch (e) {
        logger.warn(`[AutoFrameRenderer] Failed to list answers for ${conversationId}: ${e}`);
        return null;
    }
}

/**
 * The answer-id list for a conversation, joining a request already in flight
 * for it.
 *
 * @param conversationUrl - The conversation's base URL on the conversation
 *   service. Also the key requests are shared under.
 * @param conversationId - The conversation identifier, used in log messages.
 * @param stale - A request the caller already read and found too short. It is
 *   not reused; the first caller to pass it starts a new request, and the
 *   others join that one.
 * @returns The shared request: the ids, or `null` when the conversation cannot
 *   be read. Never rejects.
 */
function getAnswerIds(
    conversationUrl: string,
    conversationId: string,
    stale?: Promise<string[] | null>,
): Promise<string[] | null> {
    const inFlight = answerIdListRequests.get(conversationUrl);
    if (inFlight && inFlight !== stale) {
        return inFlight;
    }
    const request = fetchAnswerIds(conversationUrl, conversationId);
    answerIdListRequests.set(conversationUrl, request);
    const release = () => {
        if (answerIdListRequests.get(conversationUrl) === request) {
            answerIdListRequests.delete(conversationUrl);
        }
    };
    request.then(release, release);
    return request;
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
/**
 * Whether the host has left Edit on, from the embed params it set: listed in a
 * `visibleActions` allowlist, or, without one, not hidden (through
 * `hiddenActions` or an `additionalFlags` override). Only then is the app told
 * the host supports editing ({@link Param.McpAnswerEditSupported}), since an app
 * that supports it takes the default hide of Edit off.
 */
function isEditAllowedByHost(queryParams: Record<string, unknown>): boolean {
    const visibleActions = queryParams[Param.VisibleActions];
    if (Array.isArray(visibleActions)) {
        return visibleActions.some((action) => EDIT_ACTIONS.includes(action));
    }
    return !parseHideActions(queryParams[Param.HideActions])
        .some((action) => EDIT_ACTIONS.includes(action));
}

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
        return url.searchParams.get(Param.Tsmcp) === 'true';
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

    /** Set while the frame's Edit window is open. */
    private openEdit: MCPAnswerEditDetail | null = null;

    /** Ends the edit if the frame is removed or reloaded while it is open. */
    private stopWatchingFrame: (() => void) | null = null;

    constructor(
        protected viewConfig: AutoMCPFrameRendererViewConfig,
        private editSession?: EditSession,
    ) {
        viewConfig.embedComponentType = 'auto-frame-renderer';
        const container = document.createElement('div');
        super(container, viewConfig);
        if (editSession) {
            this.on(EmbedEvent.MCPAnswerEditOpen, (payload) => this.startEdit(payload?.data), {}, true);
            this.on(EmbedEvent.MCPAnswerEditClose, () => this.endEdit(), {}, true);
        }
    }

    /**
     * Handles the frame's Edit window opening: tells the host, then stretches
     * the frame unless the host opted out.
     */
    private startEdit(ids: { convId?: string; messageId?: string } = {}): void {
        const session = this.editSession;
        const frame = this.iFrame;
        if (!session || session.stopped || this.openEdit || !frame) {
            return;
        }
        const detail: MCPAnswerEditDetail = {
            iframe: frame,
            convId: ids?.convId,
            messageId: ids?.messageId,
        };
        this.openEdit = detail;
        session.renderers.add(this);
        this.watchFrame(frame);

        let hostSizesFrame = false;
        try {
            hostSizesFrame = session.onEditStart?.(detail) === false;
        } catch (e) {
            logger.error('[AutoFrameRenderer] onEditStart failed', e);
        }
        if (session.expandFrame && !hostSizesFrame) {
            expandFrame(frame, session.zIndex);
        }
    }

    /**
     * Handles the frame's Edit window closing, or the edit being cut short.
     * Puts the frame back and tells the host. Does nothing if no edit is open.
     */
    public endEdit(): void {
        const detail = this.openEdit;
        if (!detail) {
            return;
        }
        this.openEdit = null;
        this.editSession?.renderers.delete(this);
        this.stopWatchingFrame?.();
        this.stopWatchingFrame = null;
        collapseFrame(detail.iframe);
        try {
            this.editSession?.onEditEnd?.(detail);
        } catch (e) {
            logger.error('[AutoFrameRenderer] onEditEnd failed', e);
        }
    }

    /**
     * No close event comes from a frame that is removed or reloaded, so watch
     * for both while an edit is open.
     */
    private watchFrame(frame: HTMLIFrameElement): void {
        const onLoad = () => this.endEdit();
        frame.addEventListener('load', onLoad);
        const removalObserver = new MutationObserver(() => {
            if (!frame.isConnected) {
                this.endEdit();
            }
        });
        removalObserver.observe(document.body, { childList: true, subtree: true });
        this.stopWatchingFrame = () => {
            frame.removeEventListener('load', onLoad);
            removalObserver.disconnect();
        };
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
        if (editAllowedByHost) {
            queryParams[Param.McpAnswerEditSupported] = true;
        }
        return queryParams;
    }

    /**
     * Builds the final iframe `src` by merging the SDK embed parameters
     * with the query parameters already present on the source iframe URL.
     *
     * The SDK markers - `tsmcp`, `tsmcpConversationId` and `tsmcpAnswerIndex`
     * - are removed so they do not propagate to the ThoughtSpot application.
     * For `tsmcp` this is not just cosmetic: it is also how
     * {@link isTSMCPIframe} recognizes an iframe as one this renderer must
     * process, so it must never survive onto an iframe this class inserts.
     * Do not re-add it here.
     *
     * @param sourceSrc - The original iframe's `src` URL string.
     * @param resolved - Session params resolved for a replayed answer, written
     *   into the hash route.
     * @returns The constructed URL to use for the ThoughtSpot embed iframe.
     */
    private getMCPIframeSrc(sourceSrc: string, resolved?: AnswerSessionParams) {
        const sourceURL = new URL(sourceSrc);
        [Param.Tsmcp, Param.TsmcpConversationId, Param.TsmcpAnswerIndex]
            .forEach((key) => sourceURL.searchParams.delete(key));
        const queryParams = this.getUrlQueryParamsObject();
        const existingQueryParamsObject = Object.fromEntries(sourceURL.searchParams);

        // Source-iframe params win over SDK params on merge. Hidden actions
        // are the exception: union them so a `hideAction` on the source iframe
        // does not clobber the SDK-computed denylist (and vice versa).
        const sourceHideActions = parseHideActions(existingQueryParamsObject[Param.HideActions]);
        const mergedHideActions = unionHideActions(
            queryParams[Param.HideActions],
            sourceHideActions,
        );
        delete existingQueryParamsObject[Param.HideActions];
        // An Edit hide on the source iframe is the host's own choice too, so
        // the app must not be told the host supports editing.
        if (sourceHideActions.some((action) => EDIT_ACTIONS.includes(action))) {
            delete queryParams[Param.McpAnswerEditSupported];
            delete existingQueryParamsObject[Param.McpAnswerEditSupported];
        }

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
     * Resolves the current session parameters for an answer stored only as a
     * conversation identifier plus an ordinal position.
     *
     * The answer object behind `sessionId`/`genNo` expires (roughly 8 hours),
     * so a host app replaying a stored chat cannot persist those values. It
     * persists the conversation identifier instead, and this walks the two
     * conversation-service APIs to rebuild them:
     *
     * 1. `GET {conv}/public` lists the conversation's messages; the
     *    non-thinking `answer` items, in message order, give the answer ids.
     *    Frames from the same conversation share one in-flight call - see
     *    {@link getAnswerIds}.
     * 2. `POST {conv}/message/{id}/load/public` turns the answer id at
     *    `answerIndex` into a live session identifier, generation number and
     *    agent-context state.
     *
     * @returns The resolved parameters, or `null` when resolution fails - the
     *   caller then shows the unresolved-answer notice instead of an embed.
     */
    private async resolveAnswerSessionParams(
        conversationId: string,
        answerIndex: number,
    ): Promise<AnswerSessionParams | null> {
        const base = `${this.thoughtSpotHost}${CONVERSATION_SERVICE_PATH}/${encodeURIComponent(conversationId)}`;
        try {
            const listRequest = getAnswerIds(base, conversationId);
            let answerIds = await listRequest;
            if (answerIds && !answerIds[answerIndex]) {
                // The list only grows, so a short one may predate this answer:
                // a frame that joined a request started before it was added.
                // Read the list once more before giving up.
                answerIds = await getAnswerIds(base, conversationId, listRequest);
            }
            if (!answerIds) {
                return null;
            }

            const answerId = answerIds[answerIndex];
            if (!answerId) {
                logger.warn(
                    `[AutoFrameRenderer] No answer at index ${answerIndex} in conversation ${conversationId} (found ${answerIds.length}).`,
                );
                return null;
            }

            // The load handler is a POST upstream; the public REST endpoint
            // exposed it as a GET and supplied this body on the caller's
            // behalf.
            const detailsResponse = await tokenizedFetch(
                `${base}/message/${encodeURIComponent(answerId)}/load/public`,
                {
                    credentials: 'include',
                    method: 'POST',
                    headers: {
                        Accept: 'application/json',
                        'Content-Type': 'application/json',
                        'x-requested-by': 'ThoughtSpot',
                    },
                    body: JSON.stringify({ type: 'TS_ANSWER' }),
                },
            );
            if (!detailsResponse.ok) {
                logger.warn(
                    `[AutoFrameRenderer] Answer load failed for ${answerId}: ${detailsResponse.status}`,
                );
                return null;
            }
            const detailsBody = await detailsResponse.json();
            const answer = detailsBody?.answer;
            const acState = answer?.ac_state;
            // All four are nullable in the load-answer response. A missing
            // generation number is as unusable as a missing session id:
            // stringifying it would put a literal "null" in the hash. Fail
            // the resolve instead and let the caller fall back.
            if (
                !answer?.session_identifier
                || !acState?.transaction_identifier
                || !(Number.isInteger(answer.generation_number) && answer.generation_number > 0)
                || !(Number.isInteger(acState.generation_number) && acState.generation_number > 0)
            ) {
                logger.warn(
                    `[AutoFrameRenderer] Answer load returned incomplete session state for ${answerId}.`,
                );
                return null;
            }

            return {
                sessionId: answer.session_identifier,
                genNo: String(answer.generation_number),
                acSessionId: acState.transaction_identifier,
                acGenNo: String(acState.generation_number),
            };
        } catch (e) {
            logger.warn(`[AutoFrameRenderer] Failed to resolve stored answer: ${e}`);
            return null;
        }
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
        if (this.shouldWaitForRenderPromise) {
            await this.isReadyForRenderPromise;
        }

        // Only frames that ask for it take the replay path. A frame straight
        // from the MCP server carries its own session params and no
        // conversation id, so it renders exactly as it always has.
        const sourceParams = new URL(iframe.src).searchParams;
        const conversationId = sourceParams.get(Param.TsmcpConversationId);
        let resolved: AnswerSessionParams | null = null;
        if (conversationId) {
            resolved = await this.resolveAnswerSessionParams(
                conversationId,
                answerIndexFromParam(sourceParams.get(Param.TsmcpAnswerIndex)),
            );
            if (!resolved) {
                // The reason is already logged by the resolver.
                this.handleInsertionIntoDOM(
                    this.viewConfig.unresolvedAnswerNoticeText || UNRESOLVED_ANSWER_NOTICE,
                );
                this.isRendered = true;
                return;
            }
        }

        const src = this.getMCPIframeSrc(iframe.src, resolved ?? undefined);
        await this.renderIFrame(src);

        // Mark only answers actually re-resolved: their numbers were computed
        // now, not when the conversation happened.
        if (resolved && !this.viewConfig.suppressStaleAnswerNotice) {
            this.markAsStaleAnswer();
        }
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
