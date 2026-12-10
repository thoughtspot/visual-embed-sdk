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
 * Edit is hidden here so that a ThoughtSpot release that cannot edit these
 * answers keeps it hidden. The renderer also sends
 * {@link Param.McpAnswerEditSupported} when the host gave an element to edit
 * in and has not hidden Edit itself; a release that supports editing then
 * shows Edit.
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
 * Users can edit the answers on a ThoughtSpot release that supports it. Set
 * `answerEditContainer` to open the editor in that element of your page.
 * Without it, the editor opens inside the answer's own frame. Hide
 * {@link Action.Edit} to turn editing off.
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
        answerEditContainer,
        onEditStart,
        onEditEnd,
        ...embedViewConfig
    } = viewConfig;
    const editSession: EditSession = { onEditStart, onEditEnd, stopped: false };
    if (answerEditContainer) {
        editSession.editor = new AnswerEditor(embedViewConfig, editSession, answerEditContainer);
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

    // Stopping the renderer also ends an edit that is still open.
    const disconnect = observer.disconnect.bind(observer);
    observer.disconnect = () => {
        disconnect();
        editSession.stopped = true;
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
    /** Set once the renderer is stopped; Edit is ignored after it. */
    stopped: boolean;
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

    constructor(
        protected viewConfig: AutoMCPFrameRendererViewConfig,
        private editSession?: EditSession,
    ) {
        viewConfig.embedComponentType = 'auto-frame-renderer';
        const container = document.createElement('div');
        super(container, viewConfig);
        if (editSession?.editor) {
            this.on(EmbedEvent.Edit, (payload) => this.handleEditEvent(payload), { start: false }, true);
        }
    }

    /**
     * Opens the editor for this frame's answer. The frame fires both
     * EditVisualization and Edit for one click; only Edit is handled.
     */
    private handleEditEvent(payload: any): void {
        const session = this.editSession;
        if (!session?.editor || session.stopped || !this.iFrame) {
            return;
        }
        const ids = readEditIds(payload?.data ?? payload);
        if (!ids) {
            logger.warn('[AutoFrameRenderer] Edit event has no conversation or session ids; not opening the editor.');
            return;
        }
        session.editor.open(this, this.iFrame, ids);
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
        const [route, query] = (hashStart === -1 ? '' : src.slice(hashStart + 1)).split('?');
        // The AC ids belong to the old session; a save without them must not
        // keep them.
        const kept = new URLSearchParams(query || '');
        kept.delete('acSessionId');
        kept.delete('acGenNo');
        this.iFrame.src = `${base}#${buildAnswerHash(`${route}?${kept}`, toAnswerSessionParams(ids))}`;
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
        if (editAllowedByHost) {
            const editParam = this.editSession?.editor
                ? Param.McpAnswerEditSupported
                : Param.McpAnswerEditInFrame;
            queryParams[editParam] = true;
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
        // URL must never turn it on.
        const editParams = [Param.McpAnswerEditSupported, Param.McpAnswerEditInFrame];
        editParams.forEach((param) => delete existingQueryParamsObject[param]);
        // An Edit hide on the source iframe is the host's own choice too, so
        // the app must not be told the host supports editing.
        if (sourceHideActions.some((action) => EDIT_ACTIONS.includes(action))) {
            editParams.forEach((param) => delete queryParams[param]);
        }

        const mergedQueryParams = { ...queryParams, ...existingQueryParamsObject };
        if (mergedHideActions.length) {
            mergedQueryParams[Param.HideActions] = mergedHideActions;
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
    // Number(null) and Number('') are 0, so only numbers and digit strings
    // count.
    const toGenNo = (value: unknown): number => (
        typeof value === 'number' || (typeof value === 'string' && /^\d+$/.test(value))
            ? Number(value) : NaN
    );
    const genNo = toGenNo(data?.genNo);
    if (
        typeof data?.convId !== 'string' || !data.convId
        || typeof data?.sessionId !== 'string' || !data.sessionId
        || !Number.isInteger(genNo)
    ) {
        return null;
    }
    const acGenNo = toGenNo(data.acGenNo);
    return {
        convId: data.convId,
        // A SpotterX answer has no conversation message.
        messageId: typeof data.messageId === 'string' && data.messageId ? data.messageId : undefined,
        sessionId: data.sessionId,
        genNo,
        acSessionId: typeof data.acSessionId === 'string' && data.acSessionId ? data.acSessionId : undefined,
        acGenNo: Number.isInteger(acGenNo) ? acGenNo : undefined,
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
 * The answer editor's frame. A plain embed of the editor route, with the
 * renderer's embed and auth params.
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

    private destroyed = false;

    /** True once the host has taken the loaded editor frame off the page. */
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

    /** Loads the editor on the given answer. */
    public async load(ids: AnswerEditIds): Promise<void> {
        if (this.shouldWaitForRenderPromise) {
            await this.isReadyForRenderPromise;
        }
        const params = new URLSearchParams();
        Object.entries({
            ...toAnswerSessionParams(ids),
            convId: ids.convId,
            messageId: ids.messageId,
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
    public open(renderer: AutoFrameRenderer, iframe: HTMLIFrameElement, answer: AnswerEditIds): void {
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
            logger.warn('[AutoFrameRenderer] answerEditContainer was not found; the answer editor was not opened.');
            return;
        }
        const editor = new AnswerEditorFrame(container, this.viewConfig);
        const edit: OpenAnswerEdit = {
            detail: {
                iframe,
                convId: answer.convId,
                messageId: answer.messageId,
                answer,
            },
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
        editor.load(answer).catch((e) => {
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

    /** Removes the editor, if one is open, and reports how the edit ended. */
    public close(status: MCPAnswerEditEndDetail['status'], editedAnswer?: AnswerEditIds): void {
        const edit = this.current;
        if (!edit) {
            return;
        }
        this.current = null;
        edit.editor.destroy();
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
}
