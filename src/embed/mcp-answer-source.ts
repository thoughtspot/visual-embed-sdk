/**
 * Reads the answer URLs the ThoughtSpot MCP server emits (and host apps
 * replaying a stored chat build) for `startAutoMCPFrameRenderer`: which
 * answer a frame shows, and whether its session params must be regenerated.
 * Pure URL logic, no network.
 */
import { Param } from '../types';

/**
 * Route the ThoughtSpot application uses to render a single conversational
 * answer. Used when a replayed frame carries no route of its own.
 */
const CONV_ASSIST_ANSWER_ROUTE = '/embed/conv-assist-answer';

/**
 * An answer's session expires 8 hours after the answer is produced. An answer
 * this old is regenerated instead of rendered from its session, which leaves
 * an hour of margin for clock differences between the server and the browser.
 */
export const ANSWER_REGENERATE_AFTER_MS = 7 * 60 * 60 * 1000;

/**
 * Hash parameters that locate a specific answer generation. These expire 8
 * hours after the answer is produced, so the renderer regenerates them for an
 * answer replayed from a stored conversation, or one old enough to expire.
 */
export interface AnswerSessionParams {
    sessionId: string;
    genNo: string;
    acSessionId: string;
    acGenNo: string;
}

/**
 * Answer session params as read from a URL or an API response, before
 * {@link toAnswerSessionParams} validates them. Any of them may be missing.
 */
export type AnswerSessionFields = Partial<Record<keyof AnswerSessionParams, unknown>>;

/**
 * Where a frame's answer comes from:
 * - `direct`: render the session params already in the URL.
 * - `replay`: a host app replaying a stored chat names the answer by its
 *   position in a conversation ({@link Param.TsmcpConversationId}).
 * - `reload`: an expired Spotter 3 answer, loaded again by its message.
 * - `remint`: an expired SpotterX answer, rebuilt from its stored recipe,
 *   which is named after the original `sessionId` and `genNo`.
 * - `invalid`: an expired answer that cannot be regenerated, because its URL
 *   lacks what the regeneration needs.
 *
 * `original` holds the expired session params from the URL's hash route.
 */
export type AnswerSource =
    | { kind: 'direct' }
    | { kind: 'replay'; conversationId: string; answerIndex: number }
    | { kind: 'reload'; conversationId: string; messageId: string; original: AnswerSessionFields }
    | {
        kind: 'remint';
        conversationId: string;
        original: AnswerSessionFields & { sessionId: string; genNo: string };
    }
    | { kind: 'invalid'; reason: string };

/**
 * Reads a frame's source URL into an {@link AnswerSource}.
 *
 * A frame carrying {@link Param.TsmcpConversationId} is always a replay. A
 * frame carrying {@link Param.TsmcpConvId} is regenerated once
 * {@link Param.TsmcpCreatedAt} is at least {@link ANSWER_REGENERATE_AFTER_MS}
 * old; until then, and for any other frame, its own session params are used.
 *
 * @param src - The frame's `src`.
 * @param now - The current time, in epoch milliseconds.
 */
export function parseAnswerSource(src: string, now = Date.now()): AnswerSource {
    const url = new URL(src);
    const replayConversationId = url.searchParams.get(Param.TsmcpConversationId);
    if (replayConversationId) {
        return {
            kind: 'replay',
            conversationId: replayConversationId,
            answerIndex: answerIndexFromParam(url.searchParams.get(Param.TsmcpAnswerIndex)),
        };
    }

    const conversationId = url.searchParams.get(Param.TsmcpConvId);
    if (
        !conversationId
        || !isOldEnoughToRegenerate(url.searchParams.get(Param.TsmcpCreatedAt), now)
    ) {
        return { kind: 'direct' };
    }

    const hashParams = new URLSearchParams(url.hash.split('?')[1] || '');
    const original = {
        sessionId: hashParams.get('sessionId'),
        genNo: hashParams.get('genNo'),
        acSessionId: hashParams.get('acSessionId'),
        acGenNo: hashParams.get('acGenNo'),
    };
    const messageId = url.searchParams.get(Param.TsmcpMessageId);
    if (messageId) {
        return {
            kind: 'reload', conversationId, messageId, original,
        };
    }
    if (!original.sessionId || !original.genNo) {
        return {
            kind: 'invalid',
            reason: `SpotterX answer of conversation ${conversationId} has no sessionId and genNo to find its recipe by`,
        };
    }
    return {
        kind: 'remint',
        conversationId,
        original: { ...original, sessionId: original.sessionId, genNo: original.genNo },
    };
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
 * Whether an answer is old enough to regenerate, from
 * {@link Param.TsmcpCreatedAt}. A missing or malformed time renders the frame
 * as it is, and so does a time in the future, which only a skewed clock gives.
 */
function isOldEnoughToRegenerate(createdAt: string | null, now: number): boolean {
    // Digits only: Number() would read an empty or blank value as 0, the epoch
    if (!createdAt || !/^\d+$/.test(createdAt)) {
        return false;
    }
    return now - Number(createdAt) >= ANSWER_REGENERATE_AFTER_MS;
}

/**
 * A generation number as the hash route takes it, or `null` unless it is a
 * positive integer. Accepts a number (from an API response) or a numeric
 * string (from a URL). Stringifying a missing one would put a literal "null"
 * in the hash.
 */
function toGenNo(value: unknown): string | null {
    const genNo = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
    return Number.isInteger(genNo) && (genNo as number) > 0 ? String(genNo) : null;
}

/**
 * Validates answer session params for the embed route, or returns `null` when
 * any is missing or malformed.
 */
export function toAnswerSessionParams(fields: AnswerSessionFields): AnswerSessionParams | null {
    const genNo = toGenNo(fields.genNo);
    const acGenNo = toGenNo(fields.acGenNo);
    if (
        typeof fields.sessionId !== 'string' || !fields.sessionId
        || typeof fields.acSessionId !== 'string' || !fields.acSessionId
        || !genNo || !acGenNo
    ) {
        return null;
    }
    return {
        sessionId: fields.sessionId,
        genNo,
        acSessionId: fields.acSessionId,
        acGenNo,
    };
}

/**
 * The `tsmcp*` markers meant for the SDK alone. {@link Param.TsmcpCreatedAt}
 * is among them: the answer page does not need it, and once an answer is
 * regenerated it no longer describes the session in the hash.
 *
 * {@link Param.TsmcpConvId} and {@link Param.TsmcpMessageId} are not: the
 * answer page reads them, so they pass through. A new `tsmcp*` param reaches
 * the page too, unless it is added here.
 */
const SDK_ONLY_PARAMS = [
    Param.Tsmcp,
    Param.TsmcpCreatedAt,
    Param.TsmcpConversationId,
    Param.TsmcpAnswerIndex,
];

/**
 * Removes the SDK-only markers ({@link SDK_ONLY_PARAMS}) from a frame's query
 * params, so they do not reach the ThoughtSpot application.
 */
export function stripSdkOnlyParams(searchParams: URLSearchParams): void {
    SDK_ONLY_PARAMS.forEach((key) => searchParams.delete(key));
}

/**
 * Writes resolved session parameters into the route's hash query string,
 * preserving the route and any other hash params the source URL carried.
 *
 * @param sourceHash - The source URL's hash, with or without a leading `#`.
 *   Falls back to the conversational-answer route when empty, so a host app
 *   replaying a chat need only supply the conversation identifier.
 */
export function buildAnswerHash(sourceHash: string, resolved: AnswerSessionParams): string {
    const withoutHash = (sourceHash || '').replace('#', '');
    const [route, existingQuery] = withoutHash.split('?');
    const params = new URLSearchParams(existingQuery || '');
    Object.entries(resolved).forEach(([key, value]) => params.set(key, value));
    return `${route || CONV_ASSIST_ANSWER_ROUTE}?${params.toString()}`;
}
