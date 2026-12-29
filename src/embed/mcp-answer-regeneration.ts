/**
 * Finds the session that shows an MCP answer as it is now: the one in its URL,
 * the one its latest edit was saved with, or a new one made by re-running the
 * answer on the ThoughtSpot cluster. Used by `startAutoMCPFrameRenderer`.
 */
import { tokenizedFetch } from '../tokenizedFetch';
import { logger } from '../utils/logger';
import {
    ANSWER_REGENERATE_AFTER_MS,
    AnswerArtifactRef,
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
 * `base-agent` upstream. Agent sessions, and each answer's recipe
 * as a session artifact, are kept there.
 *
 * Requests to it set no `credentials`: the gateway allows any origin with a
 * wildcard, which browsers refuse for a request that includes credentials.
 * {@link tokenizedFetch} adds them when it has no token to send.
 */
const AGENTS_PATH = '/agents/v1';

/** How long to wait for the read that says whether an answer was edited */
const EDIT_CHECK_TIMEOUT_MS = 10_000;

/** How long to wait for each request that loads an answer, which can run its query */
const LOAD_TIMEOUT_MS = 2 * 60 * 1000;

/** How many answers to load at once, as each load can run a query */
const MAX_PARALLEL_LOADS = 4;

/** The start of the name of an answer's recipe among its artifact's assets */
const RECIPE_PREFIX = 'recipe-';

/** The fields read from a conversation's message tree; any may be missing */
interface ConversationNode {
    messages?: { id?: string; versions?: unknown[] }[];
    children?: ConversationNode[];
}

/** The fields read from an agent answer's artifact; any may be missing */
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

/** The fields read from an agent session; any may be missing */
interface AgentSession {
    state?: { artifacts?: Record<string, AnswerArtifact> };
    raw_events?: any[];
}

/** An answer an agent session showed, with the session params it was made with */
interface AgentAnswer {
    session: AgentSession;
    original: OriginalSession;
    expired: boolean;
}

/** An answer in a conversation's list: a message id, or an agent answer */
type ListedAnswer = string | AgentAnswer;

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

type OriginalSession = Extract<AnswerSource, { kind: 'spotterx' }>['original'];

/**
 * An answer with a live session, and where an edit to it is saved. An agent
 * answer has no message, and no `convId` when its edit has nowhere to go.
 */
export interface ResolvedAnswer {
    params: AnswerSessionParams;
    convId?: string;
    messageId?: string;
    /**
     * Set on an agent answer rebuilt in a new session: what it was rebuilt
     * from. No artifact points at the new session.
     */
    rebuiltFrom?: AnswerArtifactRef;
}

/** Thrown when an agent session cannot be read, so its answer may have an unseen edit. */
export class EditCheckError extends Error {}

/** Thrown on a 401: the user's login has expired. */
export class SignedOutError extends Error {}

/** An agent answer at one of its versions */
interface SpotterXAnswer {
    session: AnswerSessionFields;
    recipeName: string;
}

/**
 * Finds the session that shows an answer with the user's latest edit:
 *
 * 1. An edited conversation answer is loaded again from its message. An edited
 *    agent answer already has a session, saved with the edit.
 * 2. An answer that was not edited is shown from the session in its URL.
 * 3. An expired answer, edited or not, is re-run against current data:
 *    from its message, or from its stored recipe.
 *
 * A `replay` names an answer by its position in the conversation, or in the
 * agent session. A conversation answer is always loaded again.
 *
 * @param host - The ThoughtSpot host.
 * @returns The answer, or `undefined` to use the session in the URL.
 * @throws When the answer cannot be loaded, even if the session in the URL is
 *   still alive: that one may lack the user's edit. The error says why. An
 *   {@link EditCheckError} when an agent answer cannot be checked for edits.
 */
export async function resolveAnswerSession(
    host: string,
    source: ResolvableAnswerSource,
): Promise<ResolvedAnswer | undefined> {
    if (source.kind === 'replay') {
        const { conversationId, answerIndex } = source;
        const answer = await findAnswer(host, conversationId, answerIndex);
        return typeof answer === 'string'
            ? resolveMessageAnswer(host, conversationId, answer)
            : resolveReplayedAgentAnswer(host, conversationId, answer);
    }
    return source.kind === 'spotter3'
        ? resolveSpotter3Answer(host, source)
        : resolveSpotterXAnswer(host, source);
}

/**
 * Loads the latest version of a conversation answer in a new session.
 *
 * @param original - The session in the URL, whose AC ids are kept when the
 *   response has none.
 */
async function resolveMessageAnswer(
    host: string,
    conversationId: string,
    messageId: string,
    original?: AnswerSessionFields,
): Promise<ResolvedAnswer> {
    const session = await loadConversationAnswer(host, conversationId, messageId);
    return { params: toCompleteSession(session, original), convId: conversationId, messageId };
}

/**
 * Resolves a conversation answer. A recent one that was not edited gives
 * `undefined`, to use the session in the URL. Any other is loaded again.
 */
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

/**
 * Resolves an agent answer. A recent one uses the session saved with its latest
 * edit, or gives `undefined` when it has none but could be edited. An expired
 * one is rebuilt from the recipe of its latest version.
 *
 * @param knownSession - The agent session, when the caller already read it.
 * @throws An {@link EditCheckError} when the agent session cannot be read.
 */
async function resolveSpotterXAnswer(
    host: string,
    { conversationId, expired, original }: Pick<
        Extract<AnswerSource, { kind: 'spotterx' }>,
        'conversationId' | 'expired' | 'original'
    >,
    knownSession?: AgentSession,
): Promise<ResolvedAnswer | undefined> {
    const agentSession = knownSession ?? await readAgentSession(host, conversationId);
    if (!agentSession) {
        // Rebuilding the original would drop an edit unnoticed
        throw new EditCheckError(`Could not check the answer of session ${conversationId} for edits`);
    }
    const artifact = agentSession.state?.artifacts?.[getArtifactId(original)];
    const edited = getEditedAnswer(artifact, original);
    if (!expired) {
        if (edited) {
            return {
                params: toCompleteSession(edited.session, {}, true),
                convId: conversationId,
            };
        }
        // Without an artifact an edit cannot be saved, and with no `convId`
        // the app does not offer Edit
        return artifact ? undefined : { params: toCompleteSession(original, {}, true) };
    }
    const { session, recipeName } = edited ?? {
        session: original,
        recipeName: getRecipeName(original.sessionId, original.genNo),
    };
    return {
        params: toCompleteSession(
            await remintSpotterXAnswer(host, conversationId, recipeName),
            session,
            true,
        ),
        // The agents service reads a missing version as 1
        ...(artifact && {
            convId: conversationId,
            rebuiltFrom: { id: getArtifactId(original), version: artifact.version ?? 1 },
        }),
    };
}

/**
 * Resolves an agent answer of a stored chat. Its URL has no session, so an
 * answer that was not edited uses the one it was made with.
 */
async function resolveReplayedAgentAnswer(
    host: string,
    conversationId: string,
    { session, original, expired }: AgentAnswer,
): Promise<ResolvedAnswer> {
    const resolved = await resolveSpotterXAnswer(
        host,
        { conversationId, expired, original },
        session,
    );
    return resolved ?? {
        params: toCompleteSession(original, {}, true),
        convId: conversationId,
    };
}

/**
 * Checks that a session has all its params, and throws when it does not.
 *
 * @param previous - Gives the AC ids when `session` has none, as in the Spotter
 *   app. Its session id is never used, because that session may have expired.
 * @param isAcOptional - Accept a session that has no AC ids at all.
 */
function toCompleteSession(
    session: AnswerSessionFields,
    previous: AnswerSessionFields = {},
    isAcOptional = false,
): AnswerSessionParams {
    const complete = toAnswerSessionParams({
        ...session,
        acSessionId: session.acSessionId ?? previous.acSessionId,
        acGenNo: session.acGenNo ?? previous.acGenNo,
    }, isAcOptional);
    if (!complete) {
        throw new Error('The answer came back with incomplete session state');
    }
    return complete;
}

/**
 * Whether a conversation answer was edited. Each edit adds a version to its
 * message. Also `true` when that cannot be checked, because loading the answer
 * gives the latest version either way.
 */
async function isMessageEdited(
    host: string,
    conversationId: string,
    messageId: string,
): Promise<boolean> {
    const conversation = await readForEdits(conversationUrl(host, conversationId));
    if (!conversation) {
        return true;
    }
    // Editing a question branches the conversation, so search the whole tree
    const pending: ConversationNode[] = conversation.nodes ? [conversation.nodes] : [];
    while (pending.length) {
        const node = pending.pop();
        const message = node.messages?.find(({ id }) => id === messageId);
        if (message) {
            return message.versions?.length > 1;
        }
        pending.push(...(node.children ?? []));
    }
    logger.warn(`[AutoFrameRenderer] Conversation ${conversationId} does not have message ${messageId}; loading the answer again.`);
    return true;
}

/** Reads an agent session. Gives `undefined` when it cannot be read. */
async function readAgentSession(
    host: string,
    sessionId: string,
): Promise<AgentSession | undefined> {
    const body = await readForEdits(
        `${host}${AGENTS_PATH}/agents/spotterx/sessions/${encodeURIComponent(sessionId)}`,
    );
    return body?.session;
}

/** The id of an answer's artifact. It keeps the ids the answer was first made with. */
function getArtifactId({ sessionId, genNo }: OriginalSession): string {
    return `answer-${sessionId}-${genNo}`;
}

/**
 * The latest edit of an agent answer, or `undefined` when it has none.
 *
 * An edit keeps the artifact's id, raises its `version` above 1 and points
 * `ref` and `assets` at the edited answer.
 *
 * @throws When the edit has no generation number, instead of hiding the edit.
 */
function getEditedAnswer(
    artifact: AnswerArtifact | undefined,
    original: AnswerSessionFields,
): SpotterXAnswer | undefined {
    const { version, ref, assets } = artifact ?? {};
    if (!(version > 1) || !ref?.session_id) {
        return undefined;
    }
    if (ref.gen_no === undefined) {
        throw new Error('The edited answer has no generation number');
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

/** The name an agent answer's recipe is stored under. */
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
 * Frames that ask for the same URL at once share one read.
 *
 * @returns The response body, or `null` when it cannot be read in time.
 * @throws A {@link SignedOutError} on a 401, as loading the answer would fail too.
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
            const response = await fetchWithRetry(url, {
                headers: { Accept: 'application/json' },
                signal: deadline.signal,
            });
            await assertOk(response, 'Edit check');
            return await response.json();
        } catch (e) {
            if (e instanceof SignedOutError) {
                throw e;
            }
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
 * Reads a URL, and tries once more after a network or server error. A failed
 * edit check makes every frame of a chat load its answer, so a retry is cheaper.
 * Both tries share the deadline of `init.signal`.
 */
async function fetchWithRetry(url: string, init: RequestInit): Promise<Response> {
    try {
        const response = await tokenizedFetch(url, init);
        if (response.ok || response.status < 500) {
            return response;
        }
    } catch (e) {
        if (init.signal?.aborted) {
            throw e;
        }
    }
    return tokenizedFetch(url, init);
}

/**
 * Loads one answer of a conversation again, re-running its query:
 * `POST {conv}/message/{id}/load/public`.
 *
 * @param answerId - The message holding the answer: an answer id from the
 *   conversation's message list, or the message id in its URL.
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
 * Rebuilds an agent answer from its stored recipe:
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
        { headers: { Accept: 'application/json' }, signal: getLoadDeadline() },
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
 * Reads an agent recipe artifact as the JSON text to post for a remint. The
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
 * Finds an answer of a stored chat by its position. Reads the list once more
 * when it is too short, as the answer may be newer than a shared read.
 */
async function findAnswer(
    host: string,
    conversationId: string,
    answerIndex: number,
): Promise<ListedAnswer> {
    const listRequest = getAnswers(host, conversationId);
    let answers = await listRequest;
    if (answers && !answers[answerIndex]) {
        // The list only grows, so a short one may predate this answer: a frame
        // that joined a request started before it was added. Read the list
        // once more before giving up.
        answers = await getAnswers(host, conversationId, listRequest);
    }
    if (!answers) {
        throw new Error(`Could not list the answers of conversation ${conversationId}`);
    }
    if (!answers[answerIndex]) {
        throw new Error(
            `No answer at index ${answerIndex} in conversation ${conversationId} (found ${answers.length})`,
        );
    }
    return answers[answerIndex];
}

/**
 * In-flight answer list requests, keyed by conversation-service URL.
 *
 * Replaying a stored chat mounts every one of its frames at once, and each
 * frame resolves on its own. Without this, N frames from one conversation make
 * N identical list calls. Sharing the in-flight request collapses them to one.
 *
 * Only the list is shared, and only while its request is in flight: the
 * entry is dropped once the request settles, whether it succeeded or not. A
 * failed response is therefore never reused, and a frame mounted later always
 * reads a fresh list. The per-answer load call is never shared - it returns
 * live session state with its own expiry.
 */
const answerListRequests = new Map<string, Promise<ListedAnswer[] | null>>();

/**
 * Lists a conversation's answers: its non-thinking `answer` items, in message
 * order. The host app counts answers the same way, so the Nth one here is the
 * Nth stored answer.
 *
 * The conversation service rejects the id of an agent session as a bad
 * request, so on a 4xx the id is looked up as one.
 *
 * @returns The answers, or `null` when the conversation cannot be read. Never
 *   rejects, so callers sharing the request need no error handling of their own.
 */
async function fetchAnswers(host: string, conversationId: string): Promise<ListedAnswer[] | null> {
    try {
        const messagesResponse = await tokenizedFetch(`${conversationUrl(host, conversationId)}/public`, {
            credentials: 'include',
            headers: { Accept: 'application/json' },
            signal: getLoadDeadline(),
        });
        if (!messagesResponse.ok) {
            logger.warn(
                `[AutoFrameRenderer] Conversation fetch failed for ${conversationId}: ${messagesResponse.status}`,
            );
            if (messagesResponse.status >= 400 && messagesResponse.status < 500) {
                const session = await readAgentSession(host, conversationId);
                return session ? listAgentAnswers(session) : null;
            }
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
 * The answer list for a conversation, joining a request already in flight for
 * it.
 *
 * @param stale - A request the caller already read and found too short. It is
 *   not reused; the first caller to pass it starts a new request, and the
 *   others join that one.
 * @returns The shared request: the answers, or `null` when the conversation cannot
 *   be read. Never rejects.
 */
function getAnswers(
    host: string,
    conversationId: string,
    stale?: Promise<ListedAnswer[] | null>,
): Promise<ListedAnswer[] | null> {
    const url = conversationUrl(host, conversationId);
    const inFlight = answerListRequests.get(url);
    if (inFlight && inFlight !== stale) {
        return inFlight;
    }
    const request = fetchAnswers(host, conversationId);
    answerListRequests.set(url, request);
    const release = () => {
        if (answerListRequests.get(url) === request) {
            answerListRequests.delete(url);
        }
    };
    request.then(release, release);
    return request;
}

/** Reads the session of the answer that an agent tool made, if it made one. */
function readAgentToolAnswer(functionResponse: any): OriginalSession | undefined {
    const content = functionResponse?.response?.content;
    const text = (Array.isArray(content) ? content : [])
        .find((item: any) => item?.annotations?.name === 'nls_answer')?.resource?.text;
    if (!text) {
        return undefined;
    }
    try {
        const ids = JSON.parse(text);
        const params = toAnswerSessionParams({
            sessionId: ids?.session_id,
            genNo: ids?.gen_no,
            acSessionId: ids?.transaction_id,
            acGenNo: ids?.generation_number,
        }, true);
        return params ?? undefined;
    } catch (e) {
        return undefined;
    }
}

/**
 * Lists the answers an agent session showed, in the order it showed them.
 *
 * Tools make answers while the agent thinks; an event that refers back to the
 * tool call then shows one. The MCP server counts final answers the same way,
 * so the Nth answer here is the Nth stored answer.
 */
function listAgentAnswers(session: AgentSession): AgentAnswer[] {
    const made = new Map<string, AgentAnswer>();
    const shown: AgentAnswer[] = [];
    (session.raw_events ?? []).forEach((event) => {
        const answer = made.get(event?.custom_metadata?.ts_inline_tool_ref?.function_call_id);
        if (answer) {
            shown.push(answer);
        }
        (event?.content?.parts ?? []).forEach((part: any) => {
            const original = readAgentToolAnswer(part?.function_response);
            if (original) {
                // Without a time it counts as expired: a rebuild works on a
                // live answer too
                const age = Date.now() - event.timestamp * 1000;
                const expired = !(age < ANSWER_REGENERATE_AFTER_MS);
                made.set(part.function_response.id, { session, original, expired });
            }
        });
    });
    return shown;
}

/** A conversation's base URL on the conversation service. */
function conversationUrl(host: string, conversationId: string): string {
    return `${host}${CONVERSATION_SERVICE_PATH}/${encodeURIComponent(conversationId)}`;
}

let activeLoads = 0;
const waitingLoads: (() => void)[] = [];

/** Runs a load once fewer than {@link MAX_PARALLEL_LOADS} others are running. */
async function runLoad<T>(load: () => Promise<T>): Promise<T> {
    if (activeLoads < MAX_PARALLEL_LOADS) {
        activeLoads += 1;
    } else {
        // The load that ends hands its place over, so the count stays as it is
        await new Promise<void>((resolve) => { waitingLoads.push(resolve); });
    }
    try {
        return await load();
    } finally {
        const startNext = waitingLoads.shift();
        if (startNext) {
            startNext();
        } else {
            activeLoads -= 1;
        }
    }
}

/**
 * POSTs JSON to ThoughtSpot with the SDK's own authentication. Every POST here
 * loads an answer, so it waits its turn in {@link runLoad}.
 */
function postJson(url: string, body: string): Promise<Response> {
    return runLoad(() => tokenizedFetch(url, {
        credentials: 'include',
        method: 'POST',
        headers: {
            Accept: 'application/json',
            'Content-Type': 'application/json',
            'x-requested-by': 'ThoughtSpot',
        },
        body,
        signal: getLoadDeadline(),
    }));
}

/** A signal that stops a request, and the read of its body, after 2 minutes. */
function getLoadDeadline(): AbortSignal {
    const deadline = new AbortController();
    setTimeout(() => deadline.abort(), LOAD_TIMEOUT_MS);
    return deadline.signal;
}

/**
 * Throws when a request failed. The error has the status and the start of the
 * body, which often says why.
 *
 * @param what - Names the request in the error.
 */
async function assertOk(response: Response, what: string): Promise<void> {
    if (!response.ok) {
        const body = (await response.text()).slice(0, 300);
        const message = `${what} failed: ${response.status} ${body}`;
        throw response.status === 401 ? new SignedOutError(message) : new Error(message);
    }
}
