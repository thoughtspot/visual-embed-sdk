import { Param } from '../types';
import {
    ANSWER_REGENERATE_AFTER_MS,
    parseAnswerSource,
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
    test('a Spotter 3 answer old enough to expire is reloaded by its message', () => {
        const source = parseAnswerSource(
            answerUrl({
                [Param.TsmcpConvId]: 'conv-1',
                [Param.TsmcpMessageId]: 'msg-1',
                [Param.TsmcpCreatedAt]: String(EXPIRED),
            }),
            NOW,
        );

        expect(source).toEqual({
            kind: 'reload',
            conversationId: 'conv-1',
            messageId: 'msg-1',
            original: {
                sessionId: 's1', genNo: '2', acSessionId: 'ac1', acGenNo: '3',
            },
        });
    });

    test('a SpotterX answer old enough to expire is reminted from the recipe its hash names', () => {
        const source = parseAnswerSource(
            answerUrl({ [Param.TsmcpConvId]: 'conv-1', [Param.TsmcpCreatedAt]: String(EXPIRED) }),
            NOW,
        );

        expect(source).toEqual({
            kind: 'remint',
            conversationId: 'conv-1',
            original: {
                sessionId: 's1', genNo: '2', acSessionId: 'ac1', acGenNo: '3',
            },
        });
    });

    test.each([
        ['sessionId', '#/embed/conv-assist-answer?genNo=2'],
        ['genNo', '#/embed/conv-assist-answer?sessionId=s1'],
        ['both', ''],
    ])('an expired SpotterX answer without %s in its hash is invalid, not reminted', (_label, hash) => {
        const source = parseAnswerSource(
            answerUrl({ [Param.TsmcpConvId]: 'conv-1', [Param.TsmcpCreatedAt]: String(EXPIRED) }, hash),
            NOW,
        );

        expect(source.kind).toBe('invalid');
    });

    test('an expired Spotter 3 answer is reloaded even without session ids in its hash', () => {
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

        expect(source).toMatchObject({ kind: 'reload', messageId: 'msg-1' });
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
    ])('renders the answer directly when tsmcpCreatedAt is %s', (_label, createdAt) => {
        const query: Record<string, string> = {
            [Param.TsmcpConvId]: 'conv-1',
            [Param.TsmcpMessageId]: 'msg-1',
        };
        if (createdAt !== undefined) {
            query[Param.TsmcpCreatedAt] = createdAt;
        }

        expect(parseAnswerSource(answerUrl(query), NOW)).toEqual({ kind: 'direct' });
    });

    test('an old answer without tsmcpConvId is rendered directly', () => {
        const source = parseAnswerSource(answerUrl({ [Param.TsmcpCreatedAt]: '0' }), NOW);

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

describe('stripSdkOnlyParams', () => {
    test('removes the SDK-only markers and passes the rest through to the app', () => {
        const params = new URLSearchParams({
            [Param.Tsmcp]: 'true',
            [Param.TsmcpCreatedAt]: '123',
            [Param.TsmcpConversationId]: 'stored-conv',
            [Param.TsmcpAnswerIndex]: '2',
            [Param.TsmcpConvId]: 'conv-1',
            [Param.TsmcpMessageId]: 'msg-1',
            other: 'kept',
        });

        stripSdkOnlyParams(params);

        expect(Object.fromEntries(params)).toEqual({
            [Param.TsmcpConvId]: 'conv-1',
            [Param.TsmcpMessageId]: 'msg-1',
            other: 'kept',
        });
    });
});
