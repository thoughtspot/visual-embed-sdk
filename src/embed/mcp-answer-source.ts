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
 * - `spotter3`: a `Spotter 3 Liveboard Answer overlay (Classic)` answer, kept in
 *   a conversation message. Called a conversation answer in this code.
 * - `spotterx`: a `Spotter 3 Liveboard side panel` answer, kept in an agent
 *   session, under a name made from the original `sessionId` and `genNo`.
 *   Called an agent answer in this code.
 * - `invalid`: an expired answer that cannot be regenerated, because its URL
 *   lacks what the regeneration needs.
 *
 * `expired` says whether the session in the URL is too old to render.
 * `original` holds the session params from the URL's hash route. `createdAt` is
 * {@link Param.TsmcpCreatedAt}, unset when it is not a valid time.
 */
export type AnswerSource =
    | { kind: 'direct'; createdAt?: string }
    | { kind: 'replay'; conversationId: string; answerIndex: number }
    | {
        kind: 'spotter3';
        conversationId: string;
        messageId: string;
        createdAt?: string;
        expired: boolean;
        original: AnswerSessionFields;
    }
    | {
        kind: 'spotterx';
        conversationId: string;
        createdAt?: string;
        expired: boolean;
        original: AnswerSessionFields & { sessionId: string; genNo: string };
    }
    | { kind: 'invalid'; reason: string };

/** The params in a URL's hash route, after its `?` */
export function getHashParams(url: URL): URLSearchParams {
    return new URLSearchParams(url.hash.split('?')[1] || '');
}

/**
 * Reads a `tsmcp*` param from an answer URL. Looks after the hash first, then
 * before it, where older stored URLs have them.
 */
export function readMcpParam(url: URL, param: Param): string | null {
    return getHashParams(url).get(param) || url.searchParams.get(param);
}

/**
 * Reads a frame's source URL into an {@link AnswerSource}.
 *
 * A frame carrying {@link Param.TsmcpConversationId} is always a replay. One
 * carrying {@link Param.TsmcpConvId} is a conversation answer when it also has
 * {@link Param.TsmcpMessageId}, and an agent answer otherwise. It is expired
 * once {@link Param.TsmcpCreatedAt} is at least
 * {@link ANSWER_REGENERATE_AFTER_MS} old.
 *
 * @param src - The frame's `src`.
 * @param now - The current time, in epoch milliseconds.
 */
export function parseAnswerSource(src: string, now = Date.now()): AnswerSource {
    const url = new URL(src);
    const replayConversationId = readMcpParam(url, Param.TsmcpConversationId);
    if (replayConversationId) {
        return {
            kind: 'replay',
            conversationId: replayConversationId,
            answerIndex: answerIndexFromParam(readMcpParam(url, Param.TsmcpAnswerIndex)),
        };
    }

    const createdAt = readCreatedAt(url);
    const conversationId = readMcpParam(url, Param.TsmcpConvId);
    if (!conversationId) {
        return { kind: 'direct', createdAt };
    }
    const messageId = readMcpParam(url, Param.TsmcpMessageId);
    const expired = isOldEnoughToRegenerate(createdAt, now);
    const hashParams = getHashParams(url);
    const original = {
        sessionId: hashParams.get('sessionId'),
        genNo: hashParams.get('genNo'),
        acSessionId: hashParams.get('acSessionId'),
        acGenNo: hashParams.get('acGenNo'),
    };
    if (messageId) {
        return {
            kind: 'spotter3', conversationId, messageId, createdAt, expired, original,
        };
    }
    if (!original.sessionId || !original.genNo) {
        return expired
            ? {
                kind: 'invalid',
                reason: `Agent answer of session ${conversationId} has no sessionId and genNo to find it by`,
            }
            : { kind: 'direct', createdAt };
    }
    return {
        kind: 'spotterx',
        conversationId,
        createdAt,
        expired,
        original: { ...original, sessionId: original.sessionId, genNo: original.genNo },
    };
}

/**
 * Reads {@link Param.TsmcpAnswerIndex}. Anything that is not a whole number
 * from 0 up gives the first answer.
 */
function answerIndexFromParam(raw: string | null): number {
    const parsed = Number(raw);
    return Number.isInteger(parsed) && parsed >= 0 ? parsed : 0;
}

/**
 * The first release whose answer page does this in every build:
 * 27.3. Later builds of 26.12 and 27.1 do too, but the version does not tell
 * those builds apart, and 27.2 does not.
 */
const PAGE_RESOLVES_FROM = { major: 27, minor: 3 };

/**
 * Whether this release's answer page regenerates an expired answer itself, with
 * its latest edit. An unknown release gives `false`, because doing it here works
 * on every release.
 */
export function doesAnswerPageResolve(releaseVersion: string): boolean {
    const [, major, minor] = /^(\d+)\.(\d+)/.exec(releaseVersion ?? '') ?? [];
    return Number(major) > PAGE_RESOLVES_FROM.major
        || (Number(major) === PAGE_RESOLVES_FROM.major && Number(minor) >= PAGE_RESOLVES_FROM.minor);
}

/** Reads {@link Param.TsmcpCreatedAt}, or `undefined` when it is not a valid time. */
function readCreatedAt(url: URL): string | undefined {
    const createdAt = readMcpParam(url, Param.TsmcpCreatedAt);
    return /^[1-9]\d*$/.test(createdAt ?? '') ? createdAt : undefined;
}

/** Whether an answer is at least 7 hours old. No time, or a future one, is not old. */
function isOldEnoughToRegenerate(createdAt: string | undefined, now: number): boolean {
    return !!createdAt && now - Number(createdAt) >= ANSWER_REGENERATE_AFTER_MS;
}

/**
 * Turns a generation number from an API response or a URL into text for the
 * hash. Gives `null` unless it is a positive whole number, so "null" or
 * "undefined" never ends up in the URL.
 */
export function toGenNo(value: unknown): string | null {
    const genNo = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
    return Number.isInteger(genNo) && (genNo as number) > 0 ? String(genNo) : null;
}

/**
 * Validates answer session params for the embed route, or returns `null` when
 * any is missing or malformed.
 *
 * @param isAcOptional - Accept a session without agent-context state, as a
 *   SpotQL answer has none. Its params are then empty, not missing:
 *   ThoughtSpot releases up to 26.11 fail on a hash without `acGenNo`.
 */
export function toAnswerSessionParams(
    fields: AnswerSessionFields,
    isAcOptional = false,
): AnswerSessionParams | null {
    const genNo = toGenNo(fields.genNo);
    const acGenNo = toGenNo(fields.acGenNo);
    if (typeof fields.sessionId !== 'string' || !fields.sessionId || !genNo) {
        return null;
    }
    const session = { sessionId: fields.sessionId, genNo };
    if (typeof fields.acSessionId === 'string' && fields.acSessionId && acGenNo) {
        return { ...session, acSessionId: fields.acSessionId, acGenNo };
    }
    return isAcOptional ? { ...session, acSessionId: '', acGenNo: '' } : null;
}

/**
 * The `tsmcp*` markers meant for the SDK alone. {@link Param.TsmcpCreatedAt}
 * is among them: once an answer is regenerated it no longer describes the
 * session in the hash. The renderer adds it back when the answer page is to
 * check the answer for edits.
 *
 * {@link Param.TsmcpConvId} and {@link Param.TsmcpMessageId} are not: the
 * answer page reads them, so they pass through. A new `tsmcp*` param reaches
 * the page too, unless it is added here.
 */
const SDK_ONLY_PARAMS: string[] = [
    Param.Tsmcp,
    Param.TsmcpCreatedAt,
    Param.TsmcpConversationId,
    Param.TsmcpAnswerIndex,
];

/** The artifact an edit to an answer is saved over. Each edit raises its version. */
export interface AnswerArtifactRef {
    id: string;
    version: number;
}

/** The params that name an {@link AnswerArtifactRef} on a URL. */
export const ANSWER_ARTIFACT_PARAMS = ['artifactId', 'artifactVersion'];

/**
 * Reads which artifact to save an edit over from an Edit event. Only sent when
 * the app rebuilt the answer itself.
 */
export function readArtifactRef(data: any): AnswerArtifactRef | undefined {
    const { artifactId, artifactVersion } = data ?? {};
    return typeof artifactId === 'string' && artifactId
        && Number.isInteger(artifactVersion) && artifactVersion > 0
        ? { id: artifactId, version: artifactVersion }
        : undefined;
}

/** Writes the artifact to save an edit over as hash params. */
export function toArtifactParams(artifact?: AnswerArtifactRef): Record<string, string> {
    return artifact
        ? { artifactId: artifact.id, artifactVersion: String(artifact.version) }
        : {};
}

/**
 * Params the answer page reads to choose what an edit is saved over. The MCP
 * server never sends them, so a source URL that has them is not trusted.
 */
const EDIT_TARGET_PARAMS: string[] = [
    'convId',
    'messageId',
    ...ANSWER_ARTIFACT_PARAMS,
    Param.TsmcpRebuiltConvId,
];

/**
 * Removes the {@link SDK_ONLY_PARAMS} and {@link EDIT_TARGET_PARAMS} from a
 * source URL, so the ThoughtSpot app never gets them from there.
 */
export function stripSdkOnlyParams(url: URL): void {
    stripParams(url, [...SDK_ONLY_PARAMS, ...EDIT_TARGET_PARAMS]);
}

/**
 * Removes params from a URL, before and after the hash. The other hash params
 * keep their exact encoding.
 */
export function stripParams(url: URL, params: string[]): void {
    params.forEach((key) => url.searchParams.delete(key));
    const [route, query] = url.hash.split('?');
    if (query !== undefined) {
        // Parsed, because the page also decodes names such as `%63onvId`
        const kept = query.split('&').filter((pair) => {
            const param = new URLSearchParams(pair);
            return !params.some((key) => param.has(key));
        });
        url.hash = kept.some(Boolean) ? `${route}?${kept.join('&')}` : route;
    }
}

/**
 * Writes session params into a URL hash. Keeps the route and the other params.
 *
 * @param sourceHash - The source URL's hash, with or without a leading `#`.
 *   Falls back to the conversational-answer route when empty, so a host app
 *   replaying a chat need only supply the conversation identifier.
 */
export function buildAnswerHash(sourceHash: string, resolved: Record<string, string | undefined>): string {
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
 * Normalizes a `hideAction` value into an array of action ids. The SDK-side value
 * is already an `Action[]`; a value coming off the source iframe URL is a string
 * that may be a JSON array (`["edit","save"]`) or a comma-separated list.
 */
export function parseHideActions(value: unknown): string[] {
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
export function unionHideActions(sdkValue: unknown, sourceValue: unknown): string[] {
    return Array.from(
        new Set([...parseHideActions(sdkValue), ...parseHideActions(sourceValue)]),
    );
}
