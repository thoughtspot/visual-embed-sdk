import { tokenizedFetch } from '../tokenizedFetch';
import { regenerateAnswerSession } from './mcp-answer-regeneration';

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

const reloadSource = {
    kind: 'reload' as const, conversationId: 'conv/1', messageId: 'msg/1', original: ORIGINAL,
};
const remintSource = { kind: 'remint' as const, conversationId: 'conv-1', original: ORIGINAL };

describe('regenerateAnswerSession', () => {
    beforeEach(() => {
        fetchMock.mockReset();
    });

    describe('reload (Spotter 3)', () => {
        test('loads the answer again through its message', async () => {
            fetchMock.mockResolvedValueOnce(response(LOAD_BODY));

            await expect(regenerateAnswerSession(HOST, reloadSource)).resolves.toEqual(NEW_SESSION);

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

            await expect(regenerateAnswerSession(HOST, reloadSource))
                .rejects.toThrow('incomplete session state');
        });

        test('fails with the status when the load fails', async () => {
            fetchMock.mockResolvedValueOnce(response('Server error', { status: 500, contentType: 'text/plain' }));

            await expect(regenerateAnswerSession(HOST, reloadSource))
                .rejects.toThrow('Answer load for msg/1 failed: 500 Server error');
        });
    });

    describe('remint (SpotterX)', () => {
        test('reads the recipe named after the original session, then remints it', async () => {
            fetchMock
                .mockResolvedValueOnce(response(RECIPE))
                .mockResolvedValueOnce(response(REMINT_BODY));

            await expect(regenerateAnswerSession(HOST, remintSource)).resolves.toEqual(NEW_SESSION);

            expect(fetchMock).toHaveBeenCalledTimes(2);
            const [recipeUrl, recipeInit] = fetchMock.mock.calls[0];
            expect(recipeUrl).toBe(
                `${HOST}/agents/v1/sessions/conv-1/artifacts/recipe-old-s-2-json?category=ASSETS`,
            );
            // Authenticated like any SDK call, with no identity header
            // of its own
            expect(recipeInit).toEqual({ credentials: 'include' });
            const [remintUrl, remintInit] = fetchMock.mock.calls[1];
            expect(remintUrl).toBe(`${HOST}/conversation/v2/answer/remint`);
            expect(remintInit).toMatchObject({ method: 'POST', body: RECIPE });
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
                .mockResolvedValueOnce(recipeResponse)
                .mockResolvedValueOnce(response(REMINT_BODY));

            await regenerateAnswerSession(HOST, remintSource);

            expect(fetchMock.mock.calls[1][1].body).toBe(RECIPE);
        });

        test('does not remint when the recipe cannot be read', async () => {
            fetchMock.mockResolvedValueOnce(response('Not found', { status: 404, contentType: 'text/plain' }));

            await expect(regenerateAnswerSession(HOST, remintSource))
                .rejects.toThrow('Answer recipe fetch for recipe-old-s-2-json failed: 404');
            expect(fetchMock).toHaveBeenCalledTimes(1);
        });

        test('fails with the error code when the remint is refused', async () => {
            fetchMock
                .mockResolvedValueOnce(response(RECIPE))
                .mockResolvedValueOnce(response({ error_code: 'WORKSHEET_NOT_FOUND' }, { status: 403 }));

            await expect(regenerateAnswerSession(HOST, remintSource))
                .rejects.toThrow('WORKSHEET_NOT_FOUND');
        });
    });

    test.each([
        ['reload', reloadSource, [response({ answer: { ...LOAD_BODY.answer, ac_state: null } })]],
        ['remint', remintSource, [response(RECIPE), response({ ...REMINT_BODY, ac_state: null })]],
    ])('%s keeps the original agent-context state when the response has none', async (
        _label,
        source,
        responses,
    ) => {
        responses.forEach((r) => fetchMock.mockResolvedValueOnce(r));

        await expect(regenerateAnswerSession(HOST, source)).resolves.toEqual({
            sessionId: 'new-s', genNo: '1', acSessionId: 'old-ac', acGenNo: '3',
        });
    });
});
