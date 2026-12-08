import {
    Action,
    AnswerEditIds,
    AnswerEditMode,
    AutoMCPFrameRendererViewConfig,
    DOMSelector,
    EmbedEvent,
    HostEvent,
    MCPAnswerEditDetail,
    MCPAnswerEditEndDetail,
    AnswerEditorClassNames,
    Param,
} from "../types";
import { TsEmbed } from "./ts-embed";
import { getDOMNode, getQueryParamString } from "../utils";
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

/**
 * Route of the full-page answer editor the overlay loads. It edits the same
 * answer session as the in-frame edit modal.
 */
const ANSWER_EDITOR_ROUTE = '/embed/conv-assist-answer-edit';

/**
 * Hidden in the overlay editor so the user cannot save the answer anywhere
 * else: Done is the only way out with the edit.
 */
const ANSWER_EDITOR_HIDDEN_ACTIONS = [
    Action.Save,
    Action.SaveAsView,
    Action.Pin,
    Action.Share,
    Action.MakeACopy,
    Action.EditACopy,
];

/** How long Done waits for the editor to report its session. */
const GET_ANSWER_SESSION_TIMEOUT_MS = 15000;

const DEFAULT_ANSWER_EDITOR_TEXT = {
    title: 'Edit answer',
    done: 'Done',
    discard: 'Discard',
    loading: 'Loading the editor...',
    saving: 'Saving...',
    loadError: 'The editor could not be loaded.',
    saveError: 'Your changes could not be saved. Try again.',
};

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
 * A stored answer resolved to a live session, plus the conversation message
 * it came from. The ids let the app offer Edit on a replayed answer, the same
 * as on one straight from the MCP server.
 */
interface ResolvedAnswer {
    params: AnswerSessionParams;
    convId: string;
    messageId: string;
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
 * itself; a release that supports editing then shows Edit and saves the edit
 * to the conversation message.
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
 * When the user clicks Edit on an answer, it is edited in a full-window
 * editor over the page by default, in an element of the page you choose, or
 * in its own frame stretched over the window. See `answerEditMode`.
 *
 * Call {@link MutationObserver.disconnect | observer.disconnect()} on the
 * returned observer to stop monitoring the DOM. This also ends an edit that
 * is open, without saving it, and frames already rendered can no longer be
 * edited after it.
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
        answerEditMode,
        answerEditContainer,
        answerEditorText,
        answerEditorClassNames,
        onEditStart,
        onEditEnd,
        expandFrameOnEdit,
        editFrameZIndex,
        ...embedViewConfig
    } = viewConfig;
    const editSession: EditSession = {
        mode: getEditMode(answerEditMode, answerEditContainer),
        onEditStart,
        onEditEnd,
        expandFrame: expandFrameOnEdit !== false,
        zIndex: editFrameZIndex ?? DEFAULT_EDIT_FRAME_Z_INDEX,
        stopped: false,
        renderers: new Set(),
    };
    if (editSession.mode !== 'frame') {
        // One editor for all frames of this call, so only one can be open.
        editSession.overlay = new AnswerEditorOverlay(embedViewConfig, editSession, {
            text: { ...DEFAULT_ANSWER_EDITOR_TEXT, ...answerEditorText },
            classNames: answerEditorClassNames || {},
            container: editSession.mode === 'container' ? answerEditContainer : undefined,
        });
    }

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
        editSession.overlay?.close('discarded');
    };

    return observer;
}

const DEFAULT_EDIT_FRAME_Z_INDEX = 2147483647;

/**
 * Edit options and state shared by the frames of one
 * {@link startAutoMCPFrameRenderer} call.
 */
/** An explicit `overlay` or `frame` wins over a container that is also set. */
function getEditMode(mode?: AnswerEditMode, container?: DOMSelector): AnswerEditMode {
    if (mode === 'frame' || mode === 'overlay') {
        return mode;
    }
    return container ? 'container' : 'overlay';
}

interface EditSession {
    mode: AnswerEditMode;
    /** The host page's editor, in `overlay` and `container` mode. */
    overlay?: AnswerEditorOverlay;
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
function buildAnswerHash(sourceHash: string, resolved: Partial<AnswerSessionParams>): string {
    const withoutHash = (sourceHash || '').replace('#', '');
    const [route, existingQuery] = withoutHash.split('?');
    const params = new URLSearchParams(existingQuery || '');
    Object.entries(resolved).forEach(([key, value]) => {
        if (value !== undefined) {
            params.set(key, value);
        }
    });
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
        // Only the chosen mode's events are handled: the app fires Edit in
        // both modes, and handling it in frame mode would open the overlay
        // over the editor in the frame.
        if (editSession?.mode === 'frame') {
            this.on(EmbedEvent.MCPAnswerEditOpen, (payload) => this.startEdit(payload?.data), {}, true);
            this.on(EmbedEvent.MCPAnswerEditClose, () => this.endEdit(), {}, true);
        } else if (editSession?.overlay) {
            this.on(EmbedEvent.Edit, (payload) => this.handleEditEvent(payload), { start: false }, true);
        }
    }

    /**
     * Opens the editor overlay for this frame's answer. The frame fires both
     * EditVisualization and Edit for one click; only Edit is handled.
     */
    private handleEditEvent(payload: any): void {
        const session = this.editSession;
        if (!session?.overlay || session.stopped || !this.iFrame) {
            return;
        }
        const ids = readEditIds(payload?.data ?? payload);
        if (!ids) {
            logger.warn('[AutoFrameRenderer] Edit event has no conversation or session ids; not opening the editor.');
            return;
        }
        session.overlay.open(this, this.iFrame, ids);
    }

    /**
     * Saves an edited answer to its conversation message, the call Spotter
     * makes when the user is done editing an answer in a chat.
     *
     * @returns Whether the conversation service took the edit.
     */
    public async saveEditedAnswer(original: AnswerEditIds, edited: AnswerEditIds): Promise<boolean> {
        const url = `${this.thoughtSpotHost}${CONVERSATION_SERVICE_PATH}`
            + `/${encodeURIComponent(original.convId)}`
            + `/message/${encodeURIComponent(original.messageId)}/update`;
        try {
            const response = await tokenizedFetch(url, {
                credentials: 'include',
                method: 'POST',
                headers: {
                    Accept: 'application/json',
                    'Content-Type': 'application/json',
                    'x-requested-by': 'ThoughtSpot',
                },
                body: JSON.stringify({
                    type: 'TS_ANSWER',
                    data: { session_id: edited.sessionId, gen_no: edited.genNo },
                }),
            });
            if (!response.ok) {
                logger.warn(`[AutoFrameRenderer] Saving the edited answer failed: ${response.status}`);
                return false;
            }
            return true;
        } catch (e) {
            logger.warn(`[AutoFrameRenderer] Saving the edited answer failed: ${e}`);
            return false;
        }
    }

    /**
     * Points the answer frame at another session of its answer. Only the
     * hash changes, so the app inside reloads the answer without reloading
     * the page. Does nothing once the frame has left the page.
     */
    public showAnswerSession(ids: AnswerEditIds): void {
        if (!this.iFrame?.isConnected) {
            return;
        }
        const src = this.iFrame.src;
        const hashStart = src.indexOf('#');
        const base = hashStart === -1 ? src : src.slice(0, hashStart);
        const hash = hashStart === -1 ? '' : src.slice(hashStart + 1);
        this.iFrame.src = `${base}#${buildAnswerHash(hash, toAnswerSessionParams(ids))}`;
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
            mode: 'frame',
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
    private getMCPIframeSrc(sourceSrc: string, resolved?: ResolvedAnswer) {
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
        // Whether the host supports editing is the SDK's call alone: a source
        // URL must never turn it on, or on for the host editor.
        delete existingQueryParamsObject[Param.McpAnswerEditSupported];
        delete existingQueryParamsObject[Param.TsmcpHostEdit];
        // An Edit hide on the source iframe is the host's own choice too, so
        // the app must not be told the host supports editing.
        if (sourceHideActions.some((action) => EDIT_ACTIONS.includes(action))) {
            delete queryParams[Param.McpAnswerEditSupported];
        }

        const mergedQueryParams = { ...queryParams, ...existingQueryParamsObject };
        if (mergedHideActions.length) {
            mergedQueryParams[Param.HideActions] = mergedHideActions;
        }
        // Set here, not in the embed params, so it always stays on the URL:
        // the app reads it from before the hash. Only sent with the edit
        // marker, so the app never hands Edit to a host that hid it.
        if (this.editSession?.overlay && queryParams[Param.McpAnswerEditSupported] === true) {
            mergedQueryParams[Param.TsmcpHostEdit] = true;
        }
        // A replayed answer has no ids on its source URL. Give it the ones
        // the SDK just resolved, so the app can save an edit to it.
        if (resolved) {
            mergedQueryParams[Param.TsmcpConvId] = resolved.convId;
            mergedQueryParams[Param.TsmcpMessageId] = resolved.messageId;
        }
        const mergedQueryParamsString = getQueryParamString(mergedQueryParams, true);
        const queryString = mergedQueryParamsString ? `?${mergedQueryParamsString}` : '';
        const hash = resolved
            ? buildAnswerHash(sourceURL.hash, resolved.params)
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
     * @returns The resolved parameters and the answer's message id, or
     *   `null` when resolution fails - the caller then shows the
     *   unresolved-answer notice instead of an embed.
     */
    private async resolveAnswerSessionParams(
        conversationId: string,
        answerIndex: number,
    ): Promise<ResolvedAnswer | null> {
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
                params: {
                    sessionId: answer.session_identifier,
                    genNo: String(answer.generation_number),
                    acSessionId: acState.transaction_identifier,
                    acGenNo: String(acState.generation_number),
                },
                convId: conversationId,
                messageId: answerId,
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
        let resolved: ResolvedAnswer | null = null;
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

/**
 * Reads the answer ids off an Edit event payload. All but the AC ids are
 * needed to open the editor and save the edit.
 *
 * @returns The ids, or `null` when any required one is missing.
 */
function readEditIds(data: any): AnswerEditIds | null {
    const genNo = Number(data?.genNo);
    if (
        typeof data?.convId !== 'string' || !data.convId
        || typeof data?.messageId !== 'string' || !data.messageId
        || typeof data?.sessionId !== 'string' || !data.sessionId
        || !Number.isInteger(genNo)
    ) {
        return null;
    }
    const acGenNo = Number(data.acGenNo);
    return {
        convId: data.convId,
        messageId: data.messageId,
        sessionId: data.sessionId,
        genNo,
        acSessionId: typeof data.acSessionId === 'string' && data.acSessionId ? data.acSessionId : undefined,
        acGenNo: data.acGenNo !== undefined && Number.isInteger(acGenNo) ? acGenNo : undefined,
    };
}

/** The answer route's hash params for these ids; missing AC ids are left out. */
function toAnswerSessionParams(ids: AnswerEditIds): Partial<AnswerSessionParams> {
    return {
        sessionId: ids.sessionId,
        genNo: String(ids.genNo),
        acSessionId: ids.acSessionId,
        acGenNo: ids.acGenNo === undefined ? undefined : String(ids.acGenNo),
    };
}

/**
 * The answer editor inside the overlay. A plain embed of the editor route,
 * with the renderer's embed and auth params, so it can answer
 * {@link HostEvent.GetAnswerSession}.
 */
class AnswerEditorFrame extends TsEmbed {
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

    /** Keeps the observer from ever treating the editor frame as new. */
    protected handleInsertionIntoDOM(child: string | Node): void {
        super.handleInsertionIntoDOM(child);
        if (this.insertedDomEl) {
            renderedFrames.add(this.insertedDomEl);
        }
    }

    /**
     * Loads the editor on the given answer.
     *
     * @param showDone - The editor shows its own Done and Discard, saves the
     *   edit itself and reports the outcome with embed events.
     */
    public async load(ids: AnswerEditIds, showDone = false): Promise<void> {
        if (this.shouldWaitForRenderPromise) {
            await this.isReadyForRenderPromise;
        }
        const params = new URLSearchParams();
        Object.entries({
            ...toAnswerSessionParams(ids),
            convId: ids.convId,
            messageId: ids.messageId,
            showDone: showDone ? 'true' : undefined,
        }).forEach(([key, value]) => {
            if (value !== undefined) {
                params.set(key, value);
            }
        });
        // Serialized the way the answer frames are.
        const query = getQueryParamString(this.getUrlQueryParamsObject(), true);
        const basePath = this.getEmbedBasePath(query ? `?${query}` : '');
        await this.renderIFrame(`${basePath}${ANSWER_EDITOR_ROUTE}?${params}`);
        this.isRendered = true;
    }

    /**
     * Also removes a frame that never finished loading, which the base class
     * leaves in place. In a host's own element nothing else would remove it.
     */
    public destroy(): void {
        const neverLoaded = !this.isRendered;
        super.destroy();
        if (neverLoaded && this.insertedDomEl instanceof Node) {
            this.insertedDomEl.parentNode?.removeChild(this.insertedDomEl);
        }
    }

    /** The editor's answer session as it is now. */
    public async getAnswerSession(): Promise<AnswerEditIds | null> {
        let timer: ReturnType<typeof setTimeout>;
        const timeout = new Promise<null>((resolve) => {
            timer = setTimeout(() => resolve(null), GET_ANSWER_SESSION_TIMEOUT_MS);
        });
        try {
            const response: any = await Promise.race([
                this.trigger(HostEvent.GetAnswerSession, {}),
                timeout,
            ]);
            const session = response?.session;
            if (!session?.sessionId || !Number.isInteger(session.genNo)) {
                return null;
            }
            return {
                convId: '',
                messageId: '',
                sessionId: session.sessionId,
                genNo: session.genNo,
                acSessionId: session.acSession?.sessionId || undefined,
                acGenNo: Number.isInteger(session.acSession?.genNo) ? session.acSession.genNo : undefined,
            };
        } catch (e) {
            logger.warn(`[AutoFrameRenderer] Could not read the edited answer: ${e}`);
            return null;
        } finally {
            clearTimeout(timer);
        }
    }
}

/** An editor overlay that is open. */
interface OpenAnswerEdit {
    renderer: AutoFrameRenderer;
    /** What onEditStart was given; onEditEnd gets it too. */
    detail: MCPAnswerEditDetail;
    answer: AnswerEditIds;
    editor: AnswerEditorFrame;
    saving: boolean;
    /** The overlay's own parts. Missing when the editor is in a container. */
    chrome?: {
        root: HTMLDivElement;
        done: HTMLButtonElement;
        discard: HTMLButtonElement;
        status: HTMLSpanElement;
        bodyOverflow: string;
        onKeyDown: (event: KeyboardEvent) => void;
    };
}

/**
 * Full-window answer editor on the host page, shared by all frames of one
 * renderer. The host page takes the Edit click, edits here, saves to the
 * conversation message and then refreshes the answer frame, which stays on
 * the page the whole time.
 */
class AnswerEditorOverlay {
    private current: OpenAnswerEdit | null = null;

    private text: typeof DEFAULT_ANSWER_EDITOR_TEXT;

    private classNames: AnswerEditorClassNames;

    /** Where the editor opens instead of the overlay, in `container` mode. */
    private container?: DOMSelector;

    /**
     * @param viewConfig - The renderer's embed config, without the edit
     *   options, for the editor frame.
     * @param session - The edit options and callbacks of the renderer.
     * @param ui - The editor's texts and class names.
     */
    constructor(
        private viewConfig: AutoMCPFrameRendererViewConfig,
        private session: EditSession,
        ui: {
            text: typeof DEFAULT_ANSWER_EDITOR_TEXT;
            classNames: AnswerEditorClassNames;
            container?: DOMSelector;
        },
    ) {
        this.text = ui.text;
        this.classNames = ui.classNames;
        this.container = ui.container;
    }

    /**
     * Opens the editor inside the host page's own element. The editor brings
     * its Done and Discard, saves the edit itself and says how it ended; the
     * element is the host's and is only ever emptied of the editor.
     */
    private openInContainer(
        renderer: AutoFrameRenderer,
        iframe: HTMLIFrameElement,
        answer: AnswerEditIds,
        container: HTMLElement,
    ): void {
        const editor = new AnswerEditorFrame(container, this.viewConfig);
        const edit: OpenAnswerEdit = {
            renderer,
            detail: {
                mode: 'container',
                iframe,
                convId: answer.convId,
                messageId: answer.messageId,
                answer,
            },
            answer,
            editor,
            saving: false,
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
            this.close('saved', saved ?? undefined);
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
        editor.load(answer, true).catch((e) => {
            logger.warn(`[AutoFrameRenderer] The answer editor failed to load: ${e}`);
            if (this.current === edit) {
                this.close('discarded');
            }
        });

        try {
            this.session.onEditStart?.(edit.detail);
        } catch (e) {
            logger.error('[AutoFrameRenderer] onEditStart failed', e);
        }
    }

    /**
     * Opens the editor on an answer. Ignored while another edit is open:
     * the overlay covers the page, so this only happens if the app fires
     * Edit again on its own.
     */
    public open(renderer: AutoFrameRenderer, iframe: HTMLIFrameElement, answer: AnswerEditIds): void {
        if (this.current) {
            logger.warn('[AutoFrameRenderer] The answer editor is already open; ignoring Edit.');
            return;
        }
        if (this.container) {
            const container = getDOMNode(this.container);
            if (container) {
                this.openInContainer(renderer, iframe, answer, container);
                return;
            }
            // Never a dead Edit click.
            logger.warn('[AutoFrameRenderer] answerEditContainer was not found; opening the full-window editor instead.');
        }
        const { classNames } = this;

        const root = document.createElement('div');
        root.className = classNames.overlay || '';
        root.setAttribute('role', 'dialog');
        root.setAttribute('aria-modal', 'true');
        root.setAttribute('aria-label', this.text.title);
        Object.assign(root.style, {
            position: 'fixed',
            inset: '0',
            zIndex: '2147483000',
            display: 'flex',
            flexDirection: 'column',
            background: '#fff',
        });

        const header = document.createElement('div');
        header.className = classNames.header || '';
        Object.assign(header.style, {
            display: 'flex',
            alignItems: 'center',
            gap: '8px',
            padding: '8px 12px',
            borderBottom: '1px solid #ddd',
        });

        const title = document.createElement('span');
        title.className = classNames.title || '';
        title.textContent = this.text.title;
        title.style.flex = '1';

        const status = document.createElement('span');
        status.className = classNames.status || '';
        status.setAttribute('role', 'status');

        const discard = document.createElement('button');
        discard.type = 'button';
        discard.className = classNames.discard || '';
        discard.textContent = this.text.discard;

        const done = document.createElement('button');
        done.type = 'button';
        done.className = classNames.done || '';
        done.textContent = this.text.done;
        // Nothing to save until the editor is up.
        done.disabled = true;

        header.append(title, status, discard, done);

        const body = document.createElement('div');
        body.className = classNames.body || '';
        Object.assign(body.style, { flex: '1', position: 'relative', minHeight: '0' });

        const message = document.createElement('div');
        message.className = classNames.message || '';
        message.textContent = this.text.loading;
        Object.assign(message.style, {
            position: 'absolute',
            inset: '0',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            background: '#fff',
        });

        const frameHolder = document.createElement('div');
        Object.assign(frameHolder.style, { width: '100%', height: '100%' });
        body.append(frameHolder, message);
        root.append(header, body);

        // Never picked up by the observer as a new MCP frame.
        renderedFrames.add(root);
        document.body.appendChild(root);

        const bodyOverflow = document.body.style.overflow;
        document.body.style.overflow = 'hidden';

        const onKeyDown = (event: KeyboardEvent) => {
            if (event.key === 'Escape') {
                this.discard();
            }
        };
        document.addEventListener('keydown', onKeyDown);

        const editor = new AnswerEditorFrame(frameHolder, this.viewConfig);
        const edit: OpenAnswerEdit = {
            renderer,
            detail: {
                mode: 'overlay',
                iframe,
                convId: answer.convId,
                messageId: answer.messageId,
                answer,
            },
            answer,
            editor,
            saving: false,
            chrome: { root, done, discard, status, bodyOverflow, onKeyDown },
        };
        this.current = edit;

        let loaded = false;
        const showLoadError = () => {
            message.textContent = this.text.loadError;
            message.style.display = 'flex';
            done.disabled = true;
        };
        editor.on(EmbedEvent.Load, () => {
            loaded = true;
            message.style.display = 'none';
            done.disabled = edit.saving;
        });
        // Errors after the editor is up are the app's to show.
        editor.on(EmbedEvent.Error, () => {
            if (!loaded) {
                showLoadError();
            }
        });
        discard.addEventListener('click', () => this.discard());
        done.addEventListener('click', () => {
            this.done();
        });

        editor.load(answer).catch((e) => {
            logger.warn(`[AutoFrameRenderer] The answer editor failed to load: ${e}`);
            if (this.current === edit) {
                showLoadError();
            }
        });

        try {
            this.session.onEditStart?.(edit.detail);
        } catch (e) {
            logger.error('[AutoFrameRenderer] onEditStart failed', e);
        }
    }

    /**
     * Saves the edit and shows it in the answer frame. Nothing is saved if
     * the answer did not change. On failure the editor stays open with the
     * error, so the user can try again or discard.
     */
    public async done(): Promise<void> {
        const edit = this.current;
        // In a container the editor's own Done saves.
        if (!edit || edit.saving || !edit.chrome) {
            return;
        }
        this.setSaving(edit, true);

        const read = await edit.editor.getAnswerSession();
        if (this.current !== edit) {
            // Closed while waiting.
            return;
        }
        if (!read) {
            this.showSaveError(edit);
            return;
        }
        const edited: AnswerEditIds = {
            ...read,
            convId: edit.answer.convId,
            messageId: edit.answer.messageId,
        };
        if (isSameAnswerSession(edit.answer, edited)) {
            this.close('unchanged');
            return;
        }

        const saved = await edit.renderer.saveEditedAnswer(edit.answer, edited);
        if (this.current !== edit) {
            return;
        }
        if (!saved) {
            this.showSaveError(edit);
            return;
        }
        this.close('saved', edited);
        edit.renderer.showAnswerSession(edited);
    }

    /** Closes the editor and changes nothing. Not while a save is running. */
    public discard(): void {
        if (this.current?.saving) {
            return;
        }
        this.close('discarded');
    }

    /** Closes the editor, if one is open, and reports how it ended. */
    public close(status: MCPAnswerEditEndDetail['status'], editedAnswer?: AnswerEditIds): void {
        const edit = this.current;
        if (!edit) {
            return;
        }
        this.current = null;
        edit.editor.destroy();
        if (edit.chrome) {
            document.removeEventListener('keydown', edit.chrome.onKeyDown);
            document.body.style.overflow = edit.chrome.bodyOverflow;
            edit.chrome.root.remove();
        }
        try {
            this.session.onEditEnd?.({
                ...edit.detail,
                status,
                ...(editedAnswer ? { editedAnswer } : {}),
            });
        } catch (e) {
            logger.error('[AutoFrameRenderer] onEditEnd failed', e);
        }
    }

    private setSaving(edit: OpenAnswerEdit, saving: boolean): void {
        edit.saving = saving;
        edit.chrome.done.disabled = saving;
        edit.chrome.discard.disabled = saving;
        edit.chrome.status.textContent = saving ? this.text.saving : '';
    }

    private showSaveError(edit: OpenAnswerEdit): void {
        this.setSaving(edit, false);
        edit.chrome.status.textContent = this.text.saveError;
    }
}

/** Whether two ids point at the same generation of the same answer. */
function isSameAnswerSession(a: AnswerEditIds, b: AnswerEditIds): boolean {
    return a.sessionId === b.sessionId
        && a.genNo === b.genNo
        && (a.acSessionId ?? null) === (b.acSessionId ?? null)
        && (a.acGenNo ?? null) === (b.acGenNo ?? null);
}
