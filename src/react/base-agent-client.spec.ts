import { TextDecoder as NodeTextDecoder, TextEncoder as NodeTextEncoder } from 'util';
import {
    BaseAgentClient, EventTranslator, parseSseBuffer,
} from './base-agent-client';
import * as embedConfig from '../embed/embedConfig';
import * as authToken from '../authToken';
import { AuthType } from '../types';

(global as any).TextEncoder = (global as any).TextEncoder ?? NodeTextEncoder;
(global as any).TextDecoder = (global as any).TextDecoder ?? NodeTextDecoder;

const env = (rawEvent: Record<string, unknown>) => ({ result: { raw_event: rawEvent } });

describe('parseSseBuffer', () => {
    it('reads data after an id line, with CRLF endings, and keeps the partial tail', () => {
        const { data, rest } = parseSseBuffer('id: cursor:1\r\ndata: {"a":1}\r\n\r\ndata: {"b"');
        expect(data).toEqual(['{"a":1}']);
        expect(rest).toBe('data: {"b"');
    });

    it('joins multi-line data and skips [DONE]', () => {
        const { data } = parseSseBuffer('data: {"a":\ndata: 1}\n\ndata: [DONE]\n\n');
        expect(data).toEqual(['{"a":\n1}']);
    });
});

describe('EventTranslator', () => {
    it('streams partial text, then lets the final copy replace it without duplication', () => {
        const t = new EventTranslator();
        expect(t.translate(env({ id: '1', partial: true, content: { parts: [{ text: 'Hel' }] } })))
            .toEqual([{ type: 'text', content: 'Hel' }]);
        expect(t.translate(env({ id: '2', partial: true, content: { parts: [{ text: 'lo' }] } })))
            .toEqual([{ type: 'text', content: 'lo' }]);
        expect(t.translate(env({ id: '3', content: { parts: [{ text: 'Hello' }] } }))).toEqual([]);
        expect(t.text).toBe('Hello');
    });

    it('re-sends the whole answer when the final text differs from the partials', () => {
        const t = new EventTranslator();
        t.translate(env({ id: '1', partial: true, content: { parts: [{ text: 'Draft' }] } }));
        expect(t.translate(env({ id: '2', content: { parts: [{ text: 'Final' }] } })))
            .toEqual([{ type: 'text', content: 'Final', replace: true }]);
    });

    it('maps function calls and responses to tool events, and skips thoughts', () => {
        const t = new EventTranslator();
        expect(t.translate(env({
            id: '1',
            content: {
                parts: [
                    { text: 'thinking', thought: true },
                    { function_call: { id: 'c1', name: 'get-rest-api-reference', args: { q: 'x' } } },
                ],
            },
        }))).toEqual([{
            type: 'tool-start', toolName: 'get-rest-api-reference', toolCallId: 'c1', input: { q: 'x' },
        }]);
        expect(t.translate(env({ id: '2', content: { parts: [{ function_response: { id: 'c1', name: 'get-rest-api-reference' } }] } })))
            .toEqual([{ type: 'tool-result', toolName: 'get-rest-api-reference', toolCallId: 'c1' }]);
    });

    it('drops replayed events and title-generator events', () => {
        const t = new EventTranslator();
        const ev = env({ id: '1', partial: true, content: { parts: [{ text: 'a' }] } });
        expect(t.translate(ev)).toHaveLength(1);
        expect(t.translate(ev)).toEqual([]);
        expect(t.translate(env({ id: '2', author: 'TitleGenerator', content: { parts: [{ text: 'Title' }] } }))).toEqual([]);
    });

    it('turns an event carrying error_code into an error event', () => {
        const t = new EventTranslator();
        const [event] = t.translate(env({
            id: '1',
            author: 'spottercode',
            error_code: 'RateLimitError',
            error_message: "Error code: 429 - {'error': {'message': 'Rate limit exceeded. Used up 0/10000 in 60s.'}}",
        }));
        expect(event).toMatchObject({ type: 'error', message: expect.stringContaining('rate limit') });
        expect((event as { message: string }).message).toContain('RateLimitError');
    });

    it('turns error envelopes into error events, with a friendly busy message', () => {
        const t = new EventTranslator();
        expect(t.translate({ error: { message: 'bad' } })).toEqual([{ type: 'error', message: 'bad' }]);
        expect(t.translate({ result: { error: { code: 409, message: 'session_busy' } } })[0])
            .toMatchObject({ type: 'error', message: expect.stringContaining('busy') });
    });
});

describe('BaseAgentClient', () => {
    const streamOf = (chunks: string[]) => {
        let i = 0;
        return {
            getReader: () => ({
                read: () => Promise.resolve(i < chunks.length
                    ? { done: false, value: new TextEncoder().encode(chunks[i++]) }
                    : { done: true, value: undefined }),
            }),
        };
    };

    beforeEach(() => {
        jest.spyOn(embedConfig, 'getEmbedConfig').mockReturnValue({
            thoughtSpotHost: 'https://ts.example.com/', authType: AuthType.None,
        } as any);
        jest.spyOn(authToken, 'getCacheAuthToken').mockReturnValue(null);
    });
    afterEach(() => jest.restoreAllMocks());

    it('creates one session, then queries it with a bearer token and the cluster host', async () => {
        const fetchMock = jest.fn().mockImplementation((url: string) => {
            if (url.endsWith('/auth/session/token')) {
                return Promise.resolve({ ok: true, json: () => Promise.resolve({ token: 'tok' }) });
            }
            if (url.endsWith('/sessions')) {
                return Promise.resolve({ ok: true, json: () => Promise.resolve({ session: { id: 's1' } }) });
            }
            return Promise.resolve({
                ok: true,
                body: streamOf([`data: ${JSON.stringify(env({ id: '1', partial: true, content: { parts: [{ text: 'hi' }] } }))}\n\n`]),
            });
        });
        global.fetch = fetchMock as any;

        const client = new BaseAgentClient();
        const events = [];
        for await (const e of client.query('hello', new AbortController().signal)) events.push(e);
        for await (const e of client.query('again', new AbortController().signal)) events.push(e);

        expect(events).toEqual([{ type: 'text', content: 'hi' }, { type: 'text', content: 'hi' }]);
        const urls = fetchMock.mock.calls.map(([u]) => u);
        expect(urls.filter((u: string) => u.endsWith('/sessions'))).toEqual([
            'https://ts.example.com/agents/v1/agents/spottercode/sessions',
        ]);
        // object_type "embedx" is what mounts spottercode's browser tools.
        const [, sessionInit] = fetchMock.mock.calls.find(([u]) => String(u).endsWith('/sessions'))!;
        expect(JSON.parse(sessionInit.body)).toEqual({
            saved: false,
            object_type: 'embedx',
            labels: { surface: 'embedx' },
            settings_override: { enable_disambiguation_tool: false },
        });
        const [queryUrl, init] = fetchMock.mock.calls.find(([u]) => String(u).includes('/query'))!;
        expect(queryUrl).toBe('https://ts.example.com/agents/v1/agents/spottercode/sessions/s1/query?alt=sse');
        expect(init.headers.Authorization).toBe('Bearer tok');
        expect(init.credentials).toBe('include');
        const body = JSON.parse(init.body);
        expect(body.input.parts).toEqual([{ text_part: { text: 'hello' } }]);
        expect(body.extra_headers.map['x-ba-ts-host']).toBe('https://ts.example.com');
        expect(body.extra_headers.map).not.toHaveProperty('x-ba-embedx-session-id');
    });

    it('sends the extension session id as an extra header when there is one', async () => {
        const fetchMock = jest.fn().mockImplementation((url: string) => (url.endsWith('/sessions')
            ? Promise.resolve({ ok: true, json: () => Promise.resolve({ session: { id: 's1' } }) })
            : Promise.resolve({ ok: true, json: () => Promise.resolve({ token: 't' }), body: streamOf([]) })));
        global.fetch = fetchMock as any;

        const client = new BaseAgentClient();
         
        for await (const _ of client.query('hi', new AbortController().signal, { debugSessionId: '0f8fad5b-d9cb-469f-a165-70867728950e' })) { /* drain */ }
        const [, init] = fetchMock.mock.calls.find(([u]) => String(u).includes('/query'))!;
        expect(JSON.parse(init.body).extra_headers.map['x-ba-embedx-session-id']).toBe('0f8fad5b-d9cb-469f-a165-70867728950e');
    });

    it('uses the cookieless trusted-auth token when configured', async () => {
        (embedConfig.getEmbedConfig as jest.Mock).mockReturnValue({
            thoughtSpotHost: 'https://ts.example.com', authType: AuthType.TrustedAuthTokenCookieless,
        });
        jest.spyOn(authToken, 'getAuthenticationToken').mockResolvedValue('trusted');
        const fetchMock = jest.fn().mockResolvedValue({
            ok: true, json: () => Promise.resolve({ session: { id: 's1' } }),
        });
        global.fetch = fetchMock as any;

        await (new BaseAgentClient() as any).ensureSession();
        expect(fetchMock.mock.calls[0][1].headers.Authorization).toBe('Bearer trusted');
        expect(fetchMock.mock.calls.some(([u]) => String(u).includes('/auth/session/token'))).toBe(false);
    });

    it('calls a local agents proxy directly when debugAgent.serviceUrl is set', async () => {
        (embedConfig.getEmbedConfig as jest.Mock).mockReturnValue({
            thoughtSpotHost: 'https://ts.example.com',
            authType: AuthType.TrustedAuthTokenCookieless,
            debugAgent: { serviceUrl: 'http://localhost:8010/' },
        });
        jest.spyOn(authToken, 'getAuthenticationToken').mockResolvedValue('trusted');
        const fetchMock = jest.fn().mockResolvedValue({
            ok: true, json: () => Promise.resolve({ session: { id: 's1' } }),
        });
        global.fetch = fetchMock as any;

        await (new BaseAgentClient() as any).ensureSession();
        const [url, init] = fetchMock.mock.calls[0];
        expect(url).toBe('http://localhost:8010/v1/agents/spottercode/sessions');
        expect(init.credentials).toBe('omit');
        expect(init.headers['x-thoughtspot-fuid']).toBe('local.0.embedx-dev');
        expect(init.headers.Authorization).toBe('Bearer trusted');
    });

    it('starts a new session after reset', async () => {
        let n = 0;
        global.fetch = jest.fn().mockImplementation((url: string) => (url.endsWith('/sessions')
            ? Promise.resolve({ ok: true, json: () => Promise.resolve({ session: { id: `s${++n}` } }) })
            : Promise.resolve({ ok: true, json: () => Promise.resolve({ token: 't' }) }))) as any;
        const client = new BaseAgentClient() as any;
        expect(await client.ensureSession()).toBe('s1');
        expect(await client.ensureSession()).toBe('s1');
        client.reset();
        expect(await client.ensureSession()).toBe('s2');
    });
});
