/**
 * Regenerates the session params of an MCP answer whose own have expired, or
 * that a host app replays from a stored chat, by re-running the answer on the
 * ThoughtSpot cluster. Used by `startAutoMCPFrameRenderer`.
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
 * `base-agent` upstream. SpotterX stores each answer's recipe there as a
 * session artifact.
 */
const AGENTS_SESSIONS_PATH = '/agents/v1/sessions';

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

/** The sources that need their session params regenerated */
export type RegeneratedAnswerSource = Extract<
    AnswerSource,
    { kind: 'replay' | 'reload' | 'remint' }
>;

/**
 * Regenerates an answer's session params by re-running it against current
 * data:
 *
 * - `reload` (Spotter 3): the answer's message is loaded again through the
 *   conversation service.
 * - `replay`: the same, after looking up the message by the answer's position
 *   in the conversation.
 * - `remint` (SpotterX): the answer's stored recipe is rebuilt into a new
 *   answer.
 *
 * When the response carries no agent-context state, the original
 * `acSessionId` and `acGenNo` are kept, as the Spotter app does. Only those
 * fall back: the original session itself has expired.
 *
 * @param host - The ThoughtSpot host.
 * @throws When the answer cannot be regenerated. The error says why.
 */
export async function regenerateAnswerSession(
    host: string,
    source: RegeneratedAnswerSource,
): Promise<AnswerSessionParams> {
    let regenerated: AnswerSessionFields;
    if (source.kind === 'remint') {
        regenerated = await remintSpotterXAnswer(host, source.conversationId, source.original);
    } else {
        const answerId = source.kind === 'replay'
            ? await findAnswerId(host, source.conversationId, source.answerIndex)
            : source.messageId;
        regenerated = await loadConversationAnswer(host, source.conversationId, answerId);
    }

    const original: AnswerSessionFields = source.kind === 'replay' ? {} : source.original;
    const session = toAnswerSessionParams({
        ...regenerated,
        acSessionId: regenerated.acSessionId ?? original.acSessionId,
        acGenNo: regenerated.acGenNo ?? original.acGenNo,
    });
    if (!session) {
        throw new Error(
            `Regenerating an answer of conversation ${source.conversationId} returned incomplete session state`,
        );
    }
    return session;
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
 * 1. `GET /agents/v1/sessions/{conv}/artifacts/recipe-{sessionId}-{genNo}-json`
 *    reads the recipe.
 * 2. `POST /conversation/v2/answer/remint` turns it into a new answer.
 *
 * @param original - The answer's original session params, which name the
 *   recipe.
 */
async function remintSpotterXAnswer(
    host: string,
    conversationId: string,
    original: { sessionId: string; genNo: string },
): Promise<AnswerSessionFields> {
    const recipeName = `recipe-${original.sessionId}-${original.genNo}-json`;
    const recipeResponse = await tokenizedFetch(
        `${host}${AGENTS_SESSIONS_PATH}/${encodeURIComponent(conversationId)}`
            + `/artifacts/${encodeURIComponent(recipeName)}?category=ASSETS`,
        { credentials: 'include' },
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
