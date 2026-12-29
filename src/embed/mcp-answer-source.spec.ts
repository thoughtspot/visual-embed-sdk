import { Param } from '../types';
import {
    ANSWER_REGENERATE_AFTER_MS,
    parseAnswerSource,
    readMcpParam,
    stripSdkOnlyParams,
    toAnswerSessionParams,
} from './mcp-answer-source';

const NOW = 1_764_000_000_000;
const EXPIRED = NOW - ANSWER_REGENERATE_AFTER_MS;
const HASH = '#/embed/conv-assist-answer?sessionId=s1&genNo=2&acSessionId=ac1&acGenNo=3';

/** An MCP server answer URL with the given query params and hash */
const answerUrl = (query: Record<string, string>, hash = HASH) => {
    const params = new URLSearchParams({ [Param.Tsmcp]: 'true', ...query });
    return `https://tshost/?${params}${hash}`;
};

describe('parseAnswerSource', () => {
    test.each([
        ['just produced', NOW, false],
        ['old enough to expire', EXPIRED, true],
    ])('a conversation answer %s is read as one', (_label, createdAt, expired) => {
        const source = parseAnswerSource(
            answerUrl({
                [Param.TsmcpConvId]: 'conv-1',
                [Param.TsmcpMessageId]: 'msg-1',
                [Param.TsmcpCreatedAt]: String(createdAt),
            }),
            NOW,
        );

        expect(source).toEqual({
            kind: 'spotter3',
            conversationId: 'conv-1',
            messageId: 'msg-1',
            createdAt: String(createdAt),
            expired,
            original: {
                sessionId: 's1', genNo: '2', acSessionId: 'ac1', acGenNo: '3',
            },
        });
    });

    test.each([
        ['just produced', NOW, false],
        ['old enough to expire', EXPIRED, true],
    ])('an answer %s without a message id is an agent one', (_label, createdAt, expired) => {
        const source = parseAnswerSource(
            answerUrl({ [Param.TsmcpConvId]: 'conv-1', [Param.TsmcpCreatedAt]: String(createdAt) }),
            NOW,
        );

        expect(source).toEqual({
            kind: 'spotterx',
            conversationId: 'conv-1',
            createdAt: String(createdAt),
            expired,
            original: {
                sessionId: 's1', genNo: '2', acSessionId: 'ac1', acGenNo: '3',
            },
        });
    });

    test('a recent agent answer without session ids in its hash is rendered directly', () => {
        expect(parseAnswerSource(answerUrl({ [Param.TsmcpConvId]: 'conv-1' }, ''), NOW))
            .toEqual({ kind: 'direct' });
    });

    test('params after the hash are read, and win over the ones before it', () => {
        const hash = `${HASH}&tsmcp=true&tsmcpConvId=new-conv&tsmcpMessageId=new-msg&tsmcpCreatedAt=${EXPIRED}`;
        const expected = {
            kind: 'spotter3', conversationId: 'new-conv', messageId: 'new-msg', expired: true,
        };

        expect(parseAnswerSource(`https://tshost/${hash}`, NOW)).toMatchObject(expected);
        expect(parseAnswerSource(answerUrl({
            [Param.TsmcpConvId]: 'old-conv',
            [Param.TsmcpMessageId]: 'old-msg',
            [Param.TsmcpCreatedAt]: String(NOW),
        }, hash), NOW)).toMatchObject(expected);
    });

    test.each([
        ['sessionId', '#/embed/conv-assist-answer?genNo=2'],
        ['genNo', '#/embed/conv-assist-answer?sessionId=s1'],
        ['both', ''],
    ])('an expired agent answer without %s in its hash is invalid', (_label, hash) => {
        const source = parseAnswerSource(
            answerUrl({ [Param.TsmcpConvId]: 'conv-1', [Param.TsmcpCreatedAt]: String(EXPIRED) }, hash),
            NOW,
        );

        expect(source.kind).toBe('invalid');
    });

    test('an expired conversation answer is reloaded even without session ids in its hash', () => {
        const source = parseAnswerSource(
            answerUrl(
                {
                    [Param.TsmcpConvId]: 'conv-1',
                    [Param.TsmcpMessageId]: 'msg-1',
                    [Param.TsmcpCreatedAt]: String(EXPIRED),
                },
                '',
            ),
            NOW,
        );

        expect(source).toMatchObject({ kind: 'spotter3', messageId: 'msg-1' });
    });

    test.each([
        ['younger than the threshold', String(EXPIRED + 1)],
        ['in the future (a skewed clock)', String(NOW + 60_000)],
        ['missing', undefined],
        ['empty', ''],
        ['blank, which Number() reads as the epoch', ' '],
        ['not a number', 'abc'],
        ['in exponent notation', '1e12'],
        ['negative', '-5'],
        ['fractional', '12.5'],
    ])('the answer does not count as expired when tsmcpCreatedAt is %s', (_label, createdAt) => {
        const query: Record<string, string> = { [Param.TsmcpConvId]: 'conv-1' };
        if (createdAt !== undefined) {
            query[Param.TsmcpCreatedAt] = createdAt;
        }

        expect(parseAnswerSource(answerUrl(query), NOW))
            .toMatchObject({ kind: 'spotterx', expired: false });
        expect(parseAnswerSource(answerUrl({ ...query, [Param.TsmcpMessageId]: 'msg-1' }), NOW))
            .toMatchObject({ kind: 'spotter3', expired: false });
    });

    test('an old answer without tsmcpConvId is rendered directly', () => {
        const source = parseAnswerSource(
            answerUrl({ [Param.TsmcpMessageId]: 'msg-1', [Param.TsmcpCreatedAt]: '0' }),
            NOW,
        );

        expect(source).toEqual({ kind: 'direct' });
    });

    test('a replay marker wins over the MCP server reload params', () => {
        const source = parseAnswerSource(
            answerUrl({
                [Param.TsmcpConversationId]: 'stored-conv',
                [Param.TsmcpAnswerIndex]: '2',
                [Param.TsmcpConvId]: 'conv-1',
                [Param.TsmcpCreatedAt]: String(EXPIRED),
            }),
            NOW,
        );

        expect(source).toEqual({ kind: 'replay', conversationId: 'stored-conv', answerIndex: 2 });
    });
});

describe('toAnswerSessionParams', () => {
    test('accepts generation numbers as numbers or numeric strings', () => {
        expect(toAnswerSessionParams({
            sessionId: 's1', genNo: 2, acSessionId: 'ac1', acGenNo: '3',
        })).toEqual({
            sessionId: 's1', genNo: '2', acSessionId: 'ac1', acGenNo: '3',
        });
    });

    test.each([
        ['a missing sessionId', { sessionId: undefined }],
        ['an empty sessionId', { sessionId: '' }],
        ['a missing acSessionId', { acSessionId: undefined }],
        ['a null genNo', { genNo: null }],
        ['a zero genNo', { genNo: 0 }],
        ['a zero genNo string', { genNo: '0' }],
        ['a fractional genNo', { genNo: 1.5 }],
        ['a fractional genNo string', { genNo: '1.5' }],
        ['a non-numeric acGenNo string', { acGenNo: 'abc' }],
    ])('rejects %s', (_label, fields) => {
        expect(toAnswerSessionParams({
            sessionId: 's1', genNo: 2, acSessionId: 'ac1', acGenNo: 3, ...fields,
        })).toBeNull();
    });
});

describe('readMcpParam', () => {
    test.each([
        ['after the hash', `https://tshost/${HASH}&tsmcp=true`, 'true'],
        ['before the hash, as in older stored URLs', `https://tshost/?tsmcp=true${HASH}`, 'true'],
        ['nowhere', `https://tshost/${HASH}`, null],
    ])('reads a param %s', (_label, src, expected) => {
        expect(readMcpParam(new URL(src), Param.Tsmcp)).toBe(expected);
    });
});

describe('stripSdkOnlyParams', () => {
    const MARKERS = 'tsmcp=true&tsmcpCreatedAt=123&tsmcpConversationId=c&tsmcpAnswerIndex=2';
    const APP_PARAMS = 'tsmcpConvId=conv-1&tsmcpMessageId=msg-1&other=a%20b';

    test('removes the SDK-only markers on both sides of the hash and keeps the rest', () => {
        const url = new URL(`https://tshost/?${MARKERS}&keep=1#/embed/answer?${MARKERS}&${APP_PARAMS}`);

        stripSdkOnlyParams(url);

        expect(url.search).toBe('?keep=1');
        expect(url.hash).toBe(`#/embed/answer?${APP_PARAMS}`);
    });

    test('leaves no empty query behind', () => {
        const url = new URL('https://tshost/#/embed/answer?tsmcp=true');

        stripSdkOnlyParams(url);

        expect(url.hash).toBe('#/embed/answer');
    });

    test('drops a hash query that starts with a second question mark', () => {
        const url = new URL('https://tshost/#/embed/answer??x=1&artifactId=a');

        stripSdkOnlyParams(url);

        expect(url.hash).toBe('#/embed/answer');
    });

    test('removes what would choose the answer an edit is saved over', () => {
        const targets = 'convId=c&messageId=m&artifactId=a&artifactVersion=2&tsmcpRebuiltConvId=r&%63onvId=c';
        const url = new URL(`https://tshost/?${targets}&keep=1#/embed/answer?${targets}&${APP_PARAMS}`);

        stripSdkOnlyParams(url);

        expect(url.search).toBe('?keep=1');
        expect(url.hash).toBe(`#/embed/answer?${APP_PARAMS}`);
    });
});
