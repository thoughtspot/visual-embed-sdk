import { tokenizedFetch } from '../tokenizedFetch';
import { EditCheckError, resolveAnswerSession, SignedOutError } from './mcp-answer-regeneration';

jest.mock('../tokenizedFetch', () => ({ tokenizedFetch: jest.fn() }));

const fetchMock = tokenizedFetch as jest.MockedFunction<typeof tokenizedFetch>;

const HOST = 'https://tshost';
/** The expired session params from the answer URL's hash */
const ORIGINAL = {
    sessionId: 'old-s', genNo: '2', acSessionId: 'old-ac', acGenNo: '3',
};
/** Non-ASCII text checks that a base64 recipe is decoded as UTF-8 */
const RECIPE = JSON.stringify({ recipe_version: 'recipe.v1', title: 'Ventes – Été' });

const LOAD_BODY = {
    answer: {
        session_identifier: 'new-s',
        generation_number: 1,
        ac_state: { transaction_identifier: 'new-ac', generation_number: 4 },
    },
};
const REMINT_BODY = {
    session_id: 'new-s',
    gen_no: 1,
    ac_state: { transaction_id: 'new-ac', gen_no: 4 },
};
const NEW_SESSION = {
    sessionId: 'new-s', genNo: '1', acSessionId: 'new-ac', acGenNo: '4',
};

/** A fetch response with the given body */
function response(
    body: unknown,
    { status = 200, contentType = 'application/json' } = {},
): Response {
    const text = typeof body === 'string' ? body : JSON.stringify(body);
    return {
        ok: status >= 200 && status < 300,
        status,
        headers: { get: (name: string) => (name.toLowerCase() === 'content-type' ? contentType : null) },
        text: async () => text,
        json: async () => JSON.parse(text),
    } as unknown as Response;
}

const expiredSpotter3 = {
    kind: 'spotter3' as const,
    conversationId: 'conv/1',
    messageId: 'msg/1',
    expired: true,
    original: ORIGINAL,
};
const expiredSpotterX = {
    kind: 'spotterx' as const, conversationId: 'conv-1', expired: true, original: ORIGINAL,
};
const recentSpotter3 = { ...expiredSpotter3, expired: false };
const recentSpotterX = { ...expiredSpotterX, expired: false };

/** A conversation with the answer's message on a branch, at this many versions */
const conversation = (versions: number) => ({
    nodes: {
        children: [
            { messages: [{ id: 'other', versions: [{}, {}] }], children: [] },
            {
                messages: [{ id: 'question', versions: [{}] }],
                children: [{ messages: [{ id: 'msg/1', versions: Array(versions).fill({}) }] }],
            },
        ],
    },
});

/** An agent session whose artifact for the answer is as given */
const agentSession = (artifact: object) => ({
    session: { state: { artifacts: { 'answer-old-s-2': artifact } } },
});
const EDITED_ARTIFACT = {
    version: 3,
    ref: {
        session_id: 'edit-s', gen_no: 6, transaction_id: 'edit-ac', generation_number: 5,
    },
    assets: ['snapshot.svg', 'recipe-edit-s-6-json'],
};
const EDITED_SESSION = {
    sessionId: 'edit-s', genNo: '6', acSessionId: 'edit-ac', acGenNo: '5',
};
const FAILED = () => response('Server error', { status: 500, contentType: 'text/plain' });
const urls = () => fetchMock.mock.calls.map(([url]) => String(url).replace(HOST, ''));
const LOAD_URL = '/conversation/v2/conv%2F1/message/msg%2F1/load/public';
const SESSION_URL = '/agents/v1/agents/spotterx/sessions/conv-1';

describe('resolveAnswerSession', () => {
    beforeEach(() => {
        fetchMock.mockReset();
    });

    describe('expired conversation answer', () => {
        test('loads the answer again through its message', async () => {
            fetchMock.mockResolvedValueOnce(response(LOAD_BODY));

            await expect(resolveAnswerSession(HOST, expiredSpotter3)).resolves.toMatchObject({ params: NEW_SESSION });

            expect(fetchMock).toHaveBeenCalledTimes(1);
            const [url, init] = fetchMock.mock.calls[0];
            expect(url).toBe(`${HOST}/conversation/v2/conv%2F1/message/msg%2F1/load/public`);
            expect(init).toMatchObject({
                method: 'POST',
                credentials: 'include',
                headers: { 'x-requested-by': 'ThoughtSpot' },
            });
            expect(JSON.parse(init.body as string)).toEqual({ type: 'TS_ANSWER' });
        });

        test('never falls back to the expired session itself', async () => {
            fetchMock.mockResolvedValueOnce(response({
                answer: { ...LOAD_BODY.answer, session_identifier: undefined },
            }));

            await expect(resolveAnswerSession(HOST, expiredSpotter3))
                .rejects.toThrow('incomplete session state');
        });

        test('fails with the status when the load fails', async () => {
            fetchMock.mockResolvedValueOnce(response('Server error', { status: 500, contentType: 'text/plain' }));

            await expect(resolveAnswerSession(HOST, expiredSpotter3))
                .rejects.toThrow('Answer load for msg/1 failed: 500 Server error');
        });
    });

    describe('recent conversation answer', () => {
        test('loads the latest version when the message has more than one', async () => {
            fetchMock
                .mockResolvedValueOnce(response(conversation(2)))
                .mockResolvedValueOnce(response(LOAD_BODY));

            await expect(resolveAnswerSession(HOST, recentSpotter3)).resolves.toMatchObject({ params: NEW_SESSION });

            expect(urls()).toEqual(['/conversation/v2/conv%2F1', LOAD_URL]);
        });

        test('uses the session in the URL when the answer was not edited', async () => {
            fetchMock.mockResolvedValueOnce(response(conversation(1)));

            await expect(resolveAnswerSession(HOST, recentSpotter3)).resolves.toBeUndefined();

            expect(fetchMock).toHaveBeenCalledTimes(1);
        });

        test.each([
            ['the conversation cannot be read', () => response('Forbidden', { status: 403, contentType: 'text/plain' })],
            ['the conversation is empty', () => response({ nodes: null })],
            ['the conversation does not have the message', () => response({ nodes: { messages: [{ id: 'other', versions: [{}] }] } })],
        ])('loads the latest version when %s', async (_label, read) => {
            fetchMock
                .mockResolvedValueOnce(read())
                .mockResolvedValueOnce(response(LOAD_BODY));

            await expect(resolveAnswerSession(HOST, recentSpotter3)).resolves.toMatchObject({ params: NEW_SESSION });

            expect(urls()).toEqual(['/conversation/v2/conv%2F1', LOAD_URL]);
        });

        test('fails when an edited answer does not load, instead of hiding the edit', async () => {
            fetchMock
                .mockResolvedValueOnce(response(conversation(2)))
                .mockResolvedValueOnce(FAILED());

            const error = await resolveAnswerSession(HOST, recentSpotter3).catch((e) => e);
            expect(error.message).toContain('Answer load for msg/1 failed: 500');
            expect(error).not.toBeInstanceOf(EditCheckError);
        });

        test.each([
            ['cannot be read', () => response('Forbidden', { status: 403, contentType: 'text/plain' })],
            ['does not have the message', () => response({ nodes: null })],
        ])('says an edit is not known when the conversation %s and the load fails', async (_label, read) => {
            fetchMock
                .mockResolvedValueOnce(read())
                .mockResolvedValueOnce(FAILED());

            await expect(resolveAnswerSession(HOST, recentSpotter3)).rejects.toThrow(EditCheckError);
        });

        test('says the user is signed out when only the load gets a 401', async () => {
            fetchMock
                .mockResolvedValueOnce(response('Forbidden', { status: 403, contentType: 'text/plain' }))
                .mockResolvedValueOnce(response('Unauthorized', { status: 401, contentType: 'text/plain' }));

            await expect(resolveAnswerSession(HOST, recentSpotter3)).rejects.toThrow(SignedOutError);
        });

        test.each([
            ['a server error', () => Promise.resolve(FAILED())],
            ['a network error', () => Promise.reject(new Error('Failed to fetch'))],
        ])('checks once more after %s, instead of loading the answer', async (_label, fail) => {
            fetchMock
                .mockImplementationOnce(fail)
                .mockResolvedValueOnce(response(conversation(1)));

            await expect(resolveAnswerSession(HOST, recentSpotter3)).resolves.toBeUndefined();

            expect(urls()).toEqual(['/conversation/v2/conv%2F1', '/conversation/v2/conv%2F1']);
        });

        test('answers of one conversation share the edit check', async () => {
            fetchMock.mockResolvedValue(response(conversation(1)));

            await Promise.all([
                resolveAnswerSession(HOST, recentSpotter3),
                resolveAnswerSession(HOST, { ...recentSpotter3, messageId: 'question' }),
            ]);
            expect(fetchMock).toHaveBeenCalledTimes(1);

            // A later frame must see an edit made since
            await resolveAnswerSession(HOST, recentSpotter3);
            expect(fetchMock).toHaveBeenCalledTimes(2);
        });

        test('stops waiting for an edit check that hangs', async () => {
            jest.useFakeTimers();
            try {
                fetchMock.mockImplementationOnce((_url, init) => new Promise((_resolve, reject) => {
                    init.signal.addEventListener('abort', () => reject(new Error('aborted')));
                })).mockResolvedValueOnce(response(LOAD_BODY));
                const resolved = resolveAnswerSession(HOST, recentSpotter3);
                jest.advanceTimersByTime(10_000);

                await expect(resolved).resolves.toMatchObject({ params: NEW_SESSION });
            } finally {
                jest.useRealTimers();
            }
        });
    });

    test.each([
        ['the load of a conversation answer', expiredSpotter3, 0],
        ['the recipe of an agent answer', expiredSpotterX, 0],
        ['the remint of an agent answer', expiredSpotterX, 1],
        ['the answer list of a stored chat', { kind: 'replay' as const, conversationId: 'hung', answerIndex: 0 }, 0],
    ])('gives up on %s when it hangs', async (_label, source, answered) => {
        jest.useFakeTimers();
        try {
            if (answered) {
                fetchMock.mockResolvedValueOnce(response(RECIPE));
            }
            fetchMock.mockImplementationOnce((_url, init) => new Promise((_resolve, reject) => {
                init.signal.addEventListener('abort', () => reject(new Error('aborted')));
            }));
            const failed = expect(resolveAnswerSession(HOST, source)).rejects.toThrow();
            await jest.advanceTimersByTimeAsync(2 * 60 * 1000);

            await failed;
        } finally {
            jest.useRealTimers();
        }
    });

    describe('recent agent answer', () => {
        test('uses the session its latest edit was saved with, without a remint', async () => {
            fetchMock.mockResolvedValueOnce(response(agentSession(EDITED_ARTIFACT)));

            await expect(resolveAnswerSession(HOST, recentSpotterX)).resolves.toMatchObject({ params: EDITED_SESSION });

            expect(urls()).toEqual([SESSION_URL]);
            // The gateway's wildcard CORS origin rules credentials out
            expect(fetchMock.mock.calls[0][1]).not.toHaveProperty('credentials');
        });

        test('uses the session in the URL when the answer was not edited', async () => {
            fetchMock.mockResolvedValueOnce(response(agentSession({ ...EDITED_ARTIFACT, version: 1 })));

            await expect(resolveAnswerSession(HOST, recentSpotterX)).resolves.toBeUndefined();
        });

        test('leaves out the conversation when an edit has no artifact to be saved to', async () => {
            fetchMock.mockResolvedValueOnce(response({ session: { state: {} } }));

            await expect(resolveAnswerSession(HOST, recentSpotterX)).resolves.toEqual({ params: ORIGINAL });
        });
    });

    test.each([
        ['the edit check of a conversation answer', recentSpotter3],
        ['the load of a conversation answer', expiredSpotter3],
        ['the edit check of an agent answer', expiredSpotterX],
    ])('says that the user is signed out on a 401 from %s, with no other call', async (_label, source) => {
        fetchMock.mockResolvedValueOnce(response('Unauthorized', { status: 401, contentType: 'text/plain' }));

        await expect(resolveAnswerSession(HOST, source)).rejects.toThrow(SignedOutError);

        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    test.each([
        ['a recent', recentSpotterX],
        ['an expired', expiredSpotterX],
    ])('fails when %s agent answer cannot be checked for edits, without a remint', async (_label, source) => {
        fetchMock.mockResolvedValueOnce(FAILED()).mockResolvedValueOnce(FAILED());

        await expect(resolveAnswerSession(HOST, source)).rejects.toThrow(EditCheckError);

        // The check and its one retry
        expect(urls()).toEqual([SESSION_URL, SESSION_URL]);
    });

    test('fails when the edit of a recent agent answer is unusable, instead of hiding it', async () => {
        fetchMock.mockResolvedValueOnce(
            response(agentSession({ version: 2, ref: { session_id: 'edit-s' } })),
        );

        await expect(resolveAnswerSession(HOST, recentSpotterX))
            .rejects.toThrow('has no generation number');
    });

    describe('expired agent answer', () => {
        test('reads the recipe named after the original session, then remints it', async () => {
            fetchMock
                .mockResolvedValueOnce(response(agentSession({ version: 1 })))
                .mockResolvedValueOnce(response(RECIPE))
                .mockResolvedValueOnce(response(REMINT_BODY));

            await expect(resolveAnswerSession(HOST, expiredSpotterX)).resolves.toMatchObject({ params: NEW_SESSION });

            expect(fetchMock).toHaveBeenCalledTimes(3);
            const [recipeUrl, recipeInit] = fetchMock.mock.calls[1];
            expect(recipeUrl).toBe(
                `${HOST}/agents/v1/sessions/conv-1/artifacts/recipe-old-s-2-json?category=ASSETS`,
            );
            expect(recipeInit).not.toHaveProperty('credentials');
            const [remintUrl, remintInit] = fetchMock.mock.calls[2];
            expect(remintUrl).toBe(`${HOST}/conversation/v2/answer/remint`);
            expect(remintInit).toMatchObject({ method: 'POST', body: RECIPE });
        });

        test('remints an edited answer from the recipe of its latest edit', async () => {
            fetchMock
                .mockResolvedValueOnce(response(agentSession(EDITED_ARTIFACT)))
                .mockResolvedValueOnce(response(RECIPE))
                .mockResolvedValueOnce(response({ ...REMINT_BODY, ac_state: null }));

            await expect(resolveAnswerSession(HOST, expiredSpotterX)).resolves.toMatchObject({
                params: {
                    sessionId: 'new-s', genNo: '1', acSessionId: 'edit-ac', acGenNo: '5',
                },
            });

            expect(urls()[1]).toBe('/agents/v1/sessions/conv-1/artifacts/recipe-edit-s-6-json?category=ASSETS');
        });

        test('gives an answer without agent-context state empty params, not missing ones', async () => {
            fetchMock
                .mockResolvedValueOnce(response(agentSession({ version: 1 })))
                .mockResolvedValueOnce(response(RECIPE))
                .mockResolvedValueOnce(response({ ...REMINT_BODY, ac_state: null }));

            await expect(resolveAnswerSession(HOST, {
                ...expiredSpotterX, original: { sessionId: 'old-s', genNo: '2' },
            })).resolves.toMatchObject({
                params: {
                    sessionId: 'new-s', genNo: '1', acSessionId: '', acGenNo: '',
                },
            });
        });

        test.each([
            ['the recipe as text', response(RECIPE, { contentType: 'text/plain' })],
            ['the recipe as JSON', response(RECIPE)],
            [
                'a data_b64 envelope',
                response({ data_b64: Buffer.from(RECIPE, 'utf8').toString('base64') }),
            ],
            ['a data envelope', response({ data: Buffer.from(RECIPE, 'utf8').toString('base64') })],
        ])('posts the recipe when the gateway returns %s', async (_label, recipeResponse) => {
            fetchMock
                .mockResolvedValueOnce(response(agentSession({ version: 1 })))
                .mockResolvedValueOnce(recipeResponse)
                .mockResolvedValueOnce(response(REMINT_BODY));

            await resolveAnswerSession(HOST, expiredSpotterX);

            expect(fetchMock.mock.calls[2][1].body).toBe(RECIPE);
        });

        test('does not remint when the recipe cannot be read', async () => {
            fetchMock
                .mockResolvedValueOnce(response(agentSession({ version: 1 })))
                .mockResolvedValueOnce(response('Not found', { status: 404, contentType: 'text/plain' }));

            await expect(resolveAnswerSession(HOST, expiredSpotterX))
                .rejects.toThrow('Answer recipe fetch for recipe-old-s-2-json failed: 404');
            expect(fetchMock).toHaveBeenCalledTimes(2);
        });

        test('fails with the error code when the remint is refused', async () => {
            fetchMock
                .mockResolvedValueOnce(response(agentSession({ version: 1 })))
                .mockResolvedValueOnce(response(RECIPE))
                .mockResolvedValueOnce(response({ error_code: 'WORKSHEET_NOT_FOUND' }, { status: 403 }));

            await expect(resolveAnswerSession(HOST, expiredSpotterX))
                .rejects.toThrow('WORKSHEET_NOT_FOUND');
        });
    });

    test('leaves no timer behind once an answer has loaded', async () => {
        jest.useFakeTimers();
        try {
            fetchMock
                .mockResolvedValueOnce(response(conversation(2)))
                .mockResolvedValueOnce(response(LOAD_BODY));
            await resolveAnswerSession(HOST, recentSpotter3);

            expect(jest.getTimerCount()).toBe(0);
        } finally {
            jest.useRealTimers();
        }
    });

    test('loads at most four answers at once, and all of them in the end', async () => {
        const pending: (() => void)[] = [];
        fetchMock.mockImplementation(() => new Promise((resolve, reject) => {
            // A load that fails must free its place too
            const isFailure = pending.length === 0;
            pending.push(() => (isFailure ? reject(new Error('Failed')) : resolve(response(LOAD_BODY))));
        }));
        const settle = () => new Promise((resolve) => { setTimeout(resolve, 0); });
        const loads = Promise.allSettled(Array.from({ length: 6 }, (_, i) => (
            resolveAnswerSession(HOST, { ...expiredSpotter3, messageId: `msg-${i}` })
        )));
        await settle();
        expect(pending).toHaveLength(4);

        pending[0]();
        await settle();
        expect(pending).toHaveLength(5);

        pending[1]();
        await settle();
        pending.slice(2).forEach((finish) => finish());
        const results = await loads;
        expect(results.map(({ status }) => status)).toEqual(['rejected', ...Array(5).fill('fulfilled')]);
    });

    test.each([
        ['a conversation load', expiredSpotter3, [response({ answer: { ...LOAD_BODY.answer, ac_state: null } })]],
        [
            'an agent remint',
            expiredSpotterX,
            [
                response(agentSession({ version: 1 })),
                response(RECIPE),
                response({ ...REMINT_BODY, ac_state: null }),
            ],
        ],
    ])('%s keeps the original agent-context state when the response has none', async (
        _label,
        source,
        responses,
    ) => {
        responses.forEach((r) => fetchMock.mockResolvedValueOnce(r));

        await expect(resolveAnswerSession(HOST, source)).resolves.toMatchObject({
            params: {
                sessionId: 'new-s', genNo: '1', acSessionId: 'old-ac', acGenNo: '3',
            },
        });
    });
});
