/**
 * Finds the session that shows an MCP answer as it is now: the one in its URL,
 * the one its latest edit was saved with, or a new one made by re-running the
 * answer on the ThoughtSpot cluster. Used by `startAutoMCPFrameRenderer`.
 */
import { tokenizedFetch } from '../tokenizedFetch';
import { logger } from '../utils/logger';
import {
    AnswerSessionFields,
    AnswerSessionParams,
    AnswerSource,
    toAnswerSessionParams,
} from './mcp-answer-source';

/**
 * Base path of the conversation service, proxied by the cluster's nginx as
 * the `convex` upstream. These are the same handlers the public
 * `/api/rest/2.0/ai/agent/conversations/...` endpoints proxy to, so the
 * response shapes are identical, but calling them directly skips the prism
 * hop and its error re-wrapping.
 */
const CONVERSATION_SERVICE_PATH = '/conversation/v2';

/**
 * Base path of the agents gateway, proxied by the cluster's nginx as the
 * `base-agent` upstream. SpotterX keeps its sessions, and each answer's recipe
 * as a session artifact, there.
 *
 * Requests to it set no `credentials`: the gateway allows any origin with a
 * wildcard, which browsers refuse for a request that includes credentials.
 * {@link tokenizedFetch} adds them when it has no token to send.
 */
const AGENTS_PATH = '/agents/v1';

/** How long to wait for the read that says whether an answer was edited */
const EDIT_CHECK_TIMEOUT_MS = 10_000;

/** The start of the name of an answer's recipe among its artifact's assets */
const RECIPE_PREFIX = 'recipe-';

/** The fields read from a conversation's message tree; any may be missing */
interface ConversationNode {
    messages?: { id?: string; versions?: unknown[] }[];
    children?: ConversationNode[];
}

/** The fields read from a SpotterX answer's artifact; any may be missing */
interface AnswerArtifact {
    version?: number;
    ref?: {
        session_id?: string;
        gen_no?: number;
        transaction_id?: string;
        generation_number?: number;
    };
    assets?: string[];
}

/** The fields read from a `load/public` response; any may be missing */
interface LoadAnswerBody {
    answer?: {
        session_identifier?: string;
        generation_number?: number;
        ac_state?: { transaction_identifier?: string; generation_number?: number } | null;
    } | null;
}

/** The fields read from an `answer/remint` response; any may be missing */
interface RemintBody {
    session_id?: string;
    gen_no?: number;
    ac_state?: { transaction_id?: string; gen_no?: number } | null;
}

/** The sources whose session may not be the one in the URL */
export type ResolvableAnswerSource = Extract<
    AnswerSource,
    { kind: 'replay' | 'spotter3' | 'spotterx' }
>;

/**
 * An answer with a live session, and the conversation message it came from.
 * The ids let the app save an edit to it. A SpotterX answer has no message.
 */
export interface ResolvedAnswer {
    params: AnswerSessionParams;
    convId: string;
    messageId?: string;
}

/** A SpotterX answer at one of its versions */
interface SpotterXAnswer {
    session: AnswerSessionFields;
    recipeName: string;
}

/**
 * Finds the session that shows an answer with the user's latest edit:
 *
 * 1. An edited answer is shown as edited. A Spotter 3 one is loaded again from
 *    its message. A SpotterX one already has a session, saved with the edit.
 * 2. An answer that was not edited is shown from the session in its URL.
 * 3. An expired answer, edited or not, is re-run against current data:
 *    Spotter 3 from its message, SpotterX from its stored recipe.
 *
 * A `replay` is always loaded again, after looking up its message by the
 * answer's position in the conversation.
 *
 * @param host - The ThoughtSpot host.
 * @returns The answer, or `undefined` to use the session in the URL.
 * @throws When the answer cannot be shown. The error says why.
 */
export async function resolveAnswerSession(
    host: string,
    source: ResolvableAnswerSource,
): Promise<ResolvedAnswer | undefined> {
    if (source.kind === 'replay') {
        const { conversationId, answerIndex } = source;
        const messageId = await findAnswerId(host, conversationId, answerIndex);
        return resolveMessageAnswer(host, conversationId, messageId);
    }
    try {
        return source.kind === 'spotter3'
            ? await resolveSpotter3Answer(host, source)
            : await resolveSpotterXAnswer(host, source);
    } catch (e) {
        if (source.expired) {
            throw e;
        }
        // The session in the URL is still alive, so show that
        logger.warn(`[AutoFrameRenderer] Could not load the edited answer; showing the original: ${e}`);
        return undefined;
    }
}

async function resolveMessageAnswer(
    host: string,
    conversationId: string,
    messageId: string,
    original?: AnswerSessionFields,
): Promise<ResolvedAnswer> {
    const session = await loadConversationAnswer(host, conversationId, messageId);
    return { params: toCompleteSession(session, original), convId: conversationId, messageId };
}

async function resolveSpotter3Answer(
    host: string,
    {
        conversationId, messageId, expired, original,
    }: Extract<AnswerSource, { kind: 'spotter3' }>,
): Promise<ResolvedAnswer | undefined> {
    // Loading gives the latest version, so an expired answer needs no check
    if (!expired && !await isMessageEdited(host, conversationId, messageId)) {
        return undefined;
    }
    return resolveMessageAnswer(host, conversationId, messageId, original);
}

async function resolveSpotterXAnswer(
    host: string,
    { conversationId, expired, original }: Extract<AnswerSource, { kind: 'spotterx' }>,
): Promise<ResolvedAnswer | undefined> {
    const edited = await findSpotterXEdit(host, conversationId, original);
    if (!expired) {
        return edited && { params: toCompleteSession(edited.session), convId: conversationId };
    }
    const { session, recipeName } = edited ?? {
        session: original,
        recipeName: getRecipeName(original.sessionId, original.genNo),
    };
    return {
        params: toCompleteSession(
            await remintSpotterXAnswer(host, conversationId, recipeName),
            session,
        ),
        convId: conversationId,
    };
}

/**
 * Checks that a session has all its params.
 *
 * When it carries no agent-context state, the `acSessionId` and `acGenNo` of
 * `previous` are kept, as the Spotter app does. Only those fall back: the
 * previous session itself may have expired.
 */
function toCompleteSession(
    session: AnswerSessionFields,
    previous: AnswerSessionFields = {},
): AnswerSessionParams {
    const complete = toAnswerSessionParams({
        ...session,
        acSessionId: session.acSessionId ?? previous.acSessionId,
        acGenNo: session.acGenNo ?? previous.acGenNo,
    });
    if (!complete) {
        throw new Error('The answer came back with incomplete session state');
    }
    return complete;
}

/**
 * Whether a Spotter 3 answer was edited: each edit is saved as one more
 * version of its message. `false` when the conversation cannot be read.
 */
async function isMessageEdited(
    host: string,
    conversationId: string,
    messageId: string,
): Promise<boolean> {
    const conversation = await readForEdits(conversationUrl(host, conversationId));
    // Editing a question branches the conversation, so search the whole tree
    const pending: ConversationNode[] = conversation?.nodes ? [conversation.nodes] : [];
    while (pending.length) {
        const node = pending.pop();
        const message = node.messages?.find(({ id }) => id === messageId);
        if (message) {
            return message.versions?.length > 1;
        }
        pending.push(...(node.children ?? []));
    }
    return false;
}

/**
 * The latest edit of a SpotterX answer, or `undefined` when it has none or the
 * session cannot be read.
 *
 * The session keeps each answer as an artifact, named after the session params
 * the answer was made with. An edit keeps the name, raises `version` above 1
 * and points `ref` and `assets` at the edited answer.
 */
async function findSpotterXEdit(
    host: string,
    conversationId: string,
    original: AnswerSessionFields,
): Promise<SpotterXAnswer | undefined> {
    const body = await readForEdits(
        `${host}${AGENTS_PATH}/agents/spotterx/sessions/${encodeURIComponent(conversationId)}`,
    );
    const artifact: AnswerArtifact | undefined = body?.session?.state
        ?.artifacts?.[`answer-${original.sessionId}-${original.genNo}`];
    const { version, ref, assets } = artifact ?? {};
    if (!(version > 1) || !ref?.session_id) {
        return undefined;
    }
    return {
        session: {
            sessionId: ref.session_id,
            genNo: ref.gen_no,
            acSessionId: ref.transaction_id ?? original.acSessionId,
            acGenNo: ref.generation_number ?? original.acGenNo,
        },
        recipeName: assets?.find((name) => name.startsWith(RECIPE_PREFIX))
            ?? getRecipeName(ref.session_id, ref.gen_no),
    };
}

/** The name SpotterX stores an answer's recipe under */
function getRecipeName(sessionId: string, genNo: string | number): string {
    return `${RECIPE_PREFIX}${sessionId}-${genNo}-json`;
}

/**
 * In-flight reads of {@link readForEdits}, keyed by URL. A stored chat mounts
 * all its frames at once; sharing the read makes it one call per conversation.
 * The entry is dropped once the read settles, so a later frame reads again.
 */
const editReads = new Map<string, Promise<any>>();

/**
 * Reads the conversation or agent session that records an answer's edits.
 *
 * Never rejects: resolves to `null` when it cannot be read in time. The answer
 * then counts as not edited, because failing it would also hide the many
 * answers that never were.
 */
function readForEdits(url: string): Promise<any> {
    const inFlight = editReads.get(url);
    if (inFlight) {
        return inFlight;
    }
    const read = async () => {
        const deadline = new AbortController();
        const timer = setTimeout(() => deadline.abort(), EDIT_CHECK_TIMEOUT_MS);
        try {
            const response = await tokenizedFetch(url, {
                headers: { Accept: 'application/json' },
                signal: deadline.signal,
            });
            await assertOk(response, 'Edit check');
            return await response.json();
        } catch (e) {
            logger.warn(`[AutoFrameRenderer] Could not check the answer for edits: ${e}`);
            return null;
        } finally {
            clearTimeout(timer);
            editReads.delete(url);
        }
    };
    const request = read();
    editReads.set(url, request);
    return request;
}

/**
 * Loads one answer of a conversation again, re-running its query:
 * `POST {conv}/message/{id}/load/public`.
 *
 * @param answerId - The message holding the answer: an answer id from the
 *   conversation's message list, or a Spotter 3 message id.
 */
async function loadConversationAnswer(
    host: string,
    conversationId: string,
    answerId: string,
): Promise<AnswerSessionFields> {
    // The load handler is a POST upstream; the public REST endpoint exposed
    // it as a GET and supplied this body on the caller's behalf.
    const response = await postJson(
        `${conversationUrl(host, conversationId)}/message/${encodeURIComponent(answerId)}/load/public`,
        JSON.stringify({ type: 'TS_ANSWER' }),
    );
    await assertOk(response, `Answer load for ${answerId}`);
    const body: LoadAnswerBody = await response.json();
    return {
        sessionId: body?.answer?.session_identifier,
        genNo: body?.answer?.generation_number,
        acSessionId: body?.answer?.ac_state?.transaction_identifier,
        acGenNo: body?.answer?.ac_state?.generation_number,
    };
}

/**
 * Rebuilds a SpotterX answer from its stored recipe:
 *
 * 1. `GET /agents/v1/sessions/{conv}/artifacts/{recipeName}` reads the recipe.
 * 2. `POST /conversation/v2/answer/remint` turns it into a new answer.
 */
async function remintSpotterXAnswer(
    host: string,
    conversationId: string,
    recipeName: string,
): Promise<AnswerSessionFields> {
    const recipeResponse = await tokenizedFetch(
        `${host}${AGENTS_PATH}/sessions/${encodeURIComponent(conversationId)}`
            + `/artifacts/${encodeURIComponent(recipeName)}?category=ASSETS`,
        { headers: { Accept: 'application/json' } },
    );
    await assertOk(recipeResponse, `Answer recipe fetch for ${recipeName}`);

    const remintResponse = await postJson(
        `${host}${CONVERSATION_SERVICE_PATH}/answer/remint`,
        await readRecipeArtifact(recipeResponse),
    );
    // On failure the body's `error_code` says why, e.g. WORKSHEET_NOT_FOUND
    // when the user can no longer access the answer's data
    await assertOk(remintResponse, `Answer remint for ${recipeName}`);
    const body: RemintBody = await remintResponse.json();
    return {
        sessionId: body?.session_id,
        genNo: body?.gen_no,
        acSessionId: body?.ac_state?.transaction_id,
        acGenNo: body?.ac_state?.gen_no,
    };
}

/**
 * Reads a SpotterX recipe artifact as the JSON text to post for a remint. The
 * agents gateway returns either the recipe itself, or a JSON envelope whose
 * `data_b64` (or `data`) holds it base64-encoded.
 */
async function readRecipeArtifact(response: Response): Promise<string> {
    const text = await response.text();
    if (!response.headers.get('content-type')?.toLowerCase().includes('application/json')) {
        return text;
    }
    const envelope = JSON.parse(text);
    const base64 = envelope?.data_b64 ?? envelope?.data;
    if (typeof base64 !== 'string') {
        return text;
    }
    return new TextDecoder().decode(Uint8Array.from(atob(base64), (char) => char.charCodeAt(0)));
}

/**
 * The id of a replayed answer, by its position among the conversation's
 * answers.
 */
async function findAnswerId(
    host: string,
    conversationId: string,
    answerIndex: number,
): Promise<string> {
    const url = conversationUrl(host, conversationId);
    const listRequest = getAnswerIds(url, conversationId);
    let answerIds = await listRequest;
    if (answerIds && !answerIds[answerIndex]) {
        // The list only grows, so a short one may predate this answer: a frame
        // that joined a request started before it was added. Read the list
        // once more before giving up.
        answerIds = await getAnswerIds(url, conversationId, listRequest);
    }
    if (!answerIds) {
        throw new Error(`Could not list the answers of conversation ${conversationId}`);
    }
    if (!answerIds[answerIndex]) {
        throw new Error(
            `No answer at index ${answerIndex} in conversation ${conversationId} (found ${answerIds.length})`,
        );
    }
    return answerIds[answerIndex];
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
 * @param url - The conversation's base URL on the conversation service.
 * @param conversationId - The conversation identifier, used in log messages.
 * @returns The ids, or `null` when the conversation cannot be read. Never
 *   rejects, so callers sharing the request need no error handling of their own.
 */
async function fetchAnswerIds(url: string, conversationId: string): Promise<string[] | null> {
    try {
        const messagesResponse = await tokenizedFetch(`${url}/public`, {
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
 * @param url - The conversation's base URL on the conversation service. Also
 *   the key requests are shared under.
 * @param conversationId - The conversation identifier, used in log messages.
 * @param stale - A request the caller already read and found too short. It is
 *   not reused; the first caller to pass it starts a new request, and the
 *   others join that one.
 * @returns The shared request: the ids, or `null` when the conversation cannot
 *   be read. Never rejects.
 */
function getAnswerIds(
    url: string,
    conversationId: string,
    stale?: Promise<string[] | null>,
): Promise<string[] | null> {
    const inFlight = answerIdListRequests.get(url);
    if (inFlight && inFlight !== stale) {
        return inFlight;
    }
    const request = fetchAnswerIds(url, conversationId);
    answerIdListRequests.set(url, request);
    const release = () => {
        if (answerIdListRequests.get(url) === request) {
            answerIdListRequests.delete(url);
        }
    };
    request.then(release, release);
    return request;
}

/** A conversation's base URL on the conversation service */
function conversationUrl(host: string, conversationId: string): string {
    return `${host}${CONVERSATION_SERVICE_PATH}/${encodeURIComponent(conversationId)}`;
}

/** POSTs a JSON body to a ThoughtSpot endpoint, authenticated as the SDK is */
function postJson(url: string, body: string): Promise<Response> {
    return tokenizedFetch(url, {
        credentials: 'include',
        method: 'POST',
        headers: {
            Accept: 'application/json',
            'Content-Type': 'application/json',
            'x-requested-by': 'ThoughtSpot',
        },
        body,
    });
}

/**
 * Throws unless the response succeeded, with its status and the start of its
 * body, which often says why.
 */
async function assertOk(response: Response, what: string): Promise<void> {
    if (!response.ok) {
        const body = (await response.text()).slice(0, 300);
        throw new Error(`${what} failed: ${response.status} ${body}`);
    }
}
