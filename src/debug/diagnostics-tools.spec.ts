import { DebugEvent } from './types';
import {
    analyseEvents, functionSource, embedConfigReport, fetchCspReports,
} from './diagnose';
import {
    isSecretPath, normalisePath, applyEdits, diffLines, setProjectRootForTests,
    projectList, projectRead, projectSearch, projectWrite,
} from './project';
import { showActionPrompt } from './action-prompt';
import { cookieProbe } from './in-app/responder';
import {
    readStoredSession, setupFullPageDiagnostics, getFullPageDiagnosticsSessionId, endFullPageDiagnostics, resetFullPageDiagnostics,
} from './index';
import { emit, resetBus } from './bus';
import { COMMAND_HANDLERS } from './commands';

const HOST = 'https://cluster.example.com';
const PAGE = 'https://app.example.com';
const flush = () => new Promise((r) => setTimeout(r, 0));
const ev = (type: string, data: Record<string, unknown>, layer: DebugEvent['layer'] = 'host'): DebugEvent => ({
    ts: Date.now(), layer, type, level: 'info', data,
});
const ctx = (extra: Record<string, unknown> = {}) => ({
    pageOrigin: PAGE, pageProtocol: 'https:', thoughtSpotHost: HOST, ...extra,
});
const clickAction = (action: 'allow' | 'deny') => {
    const root = document.getElementById('ts-diagnostics-action')?.shadowRoot;
    (root?.querySelector(`[data-action="${action}"]`) as HTMLElement).click();
};
const ids = (findings: Array<{ id: string }>) => findings.map((f) => f.id);

describe('analyseEvents', () => {
    test('mixed content', () => {
        expect(ids(analyseEvents([], ctx({ thoughtSpotHost: 'http://cluster.example.com' })))).toContain('mixed-content');
    });
    test('host CSP blocking the cluster is confirmed with a fix', () => {
        const f = analyseEvents([ev('csp-violation', { directive: 'frame-src', blockedURI: `${HOST}/x`, disposition: 'enforce' }, 'browser')], ctx());
        expect(f[0]).toMatchObject({ id: 'host-csp-frame-src', confidence: 'confirmed', severity: 'error' });
        expect(f[0].fix).toContain(HOST);
    });
    test('framing refused is inferred when the iframe loads but the app never talks', () => {
        const events = [
            ev('embed.render', { embedType: 'Liveboard', initCalled: true }, 'sdk'),
            ev('embed-iframe-load', {}),
            ev('embed.load-timeout', { timeoutMs: 15000 }, 'sdk'),
        ];
        const f = analyseEvents(events, ctx({ embedResponds: false }));
        expect(f.find((x) => x.id === 'cluster-refuses-framing')).toMatchObject({ confidence: 'likely' });
        expect(f.find((x) => x.id === 'cluster-refuses-framing')!.fix).toContain(PAGE);
    });
    test('no framing finding once the app has sent an event', () => {
        const events = [
            ev('embed.render', { initCalled: true }, 'sdk'),
            ev('embed.load-timeout', { timeoutMs: 1 }, 'sdk'),
            ev('embed.event', { event: 'AuthInit' }, 'embed'),
        ];
        expect(ids(analyseEvents(events, ctx()))).not.toContain('cluster-refuses-framing');
    });
    test('CORS, auth rejection, token endpoint failure', () => {
        const events = [
            ev('network', { toCluster: true, status: 0, method: 'GET', url: `${HOST}/a`, error: 'Failed to fetch' }),
            ev('network', { toCluster: true, status: 401, method: 'GET', url: `${HOST}/b` }),
            ev('network', { toCluster: false, status: 500, method: 'GET', url: `${PAGE}/token` }),
        ];
        const f = ids(analyseEvents(events, ctx({ authEndpoint: `${PAGE}/token` })));
        expect(f).toEqual(expect.arrayContaining(['cluster-cors', 'cluster-auth-rejected', 'auth-endpoint-failed']));
    });
    test('embed events, cookie probe, layout and remounts', () => {
        const events = [
            ev('embed.event', { event: 'noCookieAccess' }, 'embed'),
            ev('embed.event', { event: 'ThoughtspotAuthFailure' }, 'embed'),
            ev('embed.event', { event: 'Error', errorType: 'API', message: 'm' }, 'embed'),
            ev('embed-layout', { state: 'collapsed', iframe: 'iframe', width: 0, height: 0 }),
            ev('embed.render', { initCalled: false, renderCount: 1, embedType: 'X', container: { rendersBox: false, element: 'div' } }, 'sdk'),
            ev('init', { initCount: 2 }, 'sdk'),
            ev('embed-removed', {}), ev('embed-removed', {}),
        ];
        const f = ids(analyseEvents(events, ctx({ cookieProbe: { cookieWritable: false } })));
        expect(f).toEqual(expect.arrayContaining([
            'third-party-cookies-blocked', 'auth-failure', 'embed-error-0', 'embed-collapsed',
            'render-before-init', 'container-hidden', 'multiple-init', 'embed-remounted', 'iframe-cookies-unavailable',
        ]));
    });
    test('cluster settings make CORS and SAML exact', () => {
        const f = analyseEvents([
            ev('network', { toCluster: true, status: 0, method: 'GET', url: `${HOST}/a` }),
        ], ctx({
            authType: 'EmbeddedSSO',
            clusterSettings: {
                available: true,
                cors: { allowed: false, entries: ['other.com'] },
                samlRedirect: { allowed: false, entries: [] },
            },
        }));
        expect(f.find((x) => x.id === 'cluster-cors-not-allowed')).toMatchObject({ confidence: 'confirmed' });
        expect(ids(f)).toContain('saml-redirect-not-allowed');
        // The inferred CORS finding is replaced by the confirmed one.
        expect(ids(f)).not.toContain('cluster-cors');
        expect(ids(analyseEvents([], ctx({ clusterSettings: { available: false, reason: 'x' } })))).toContain('cluster-settings-unavailable');
    });
    test('cluster CSP reports confirm a framing refusal', () => {
        const f = analyseEvents([], ctx({
            cspReports: [{ directive: 'frame-ancestors', count: 3, document_path: '/', last_seen_ms: 1 }],
        }));
        expect(f[0]).toMatchObject({ id: 'cluster-refuses-framing', confidence: 'confirmed' });
    });
    test('fetchCspReports is best effort', async () => {
        const ok = jest.fn(async () => ({ ok: true, json: async () => ({ reports: [{ directive: 'frame-ancestors' }] }) }));
        expect(await fetchCspReports(HOST, ok as any)).toHaveLength(1);
        expect((ok.mock.calls[0] as any)[0]).toContain('/callosum/v1/diagnostics/csp-reports?origin=');
        expect(await fetchCspReports(HOST, jest.fn(async () => ({ ok: false })) as any)).toBeNull();
        expect(await fetchCspReports(HOST, jest.fn(async () => { throw new Error('cors'); }) as any)).toBeNull();
    });
    test('errors sort before warnings', () => {
        const f = analyseEvents([ev('init', { initCount: 3 }, 'sdk'), ev('embed-layout', { state: 'collapsed' })], ctx());
        expect(f[0].severity).toBe('error');
    });
});

describe('embed config report', () => {
    test('functionSource returns redacted source and flags native functions', () => {
        // eslint-disable-next-line func-names
        const fn = function getToken() {
            return 'token=abcdefghijklmnopqrst';
        };
        const out = functionSource(fn)!;
        expect(out.available).toBe(true);
        expect(String(out.source)).not.toContain('abcdefghijklmnopqrst');
        expect(functionSource(Math.max)).toMatchObject({ available: false });
        expect(functionSource('x')).toBeUndefined();
    });
    test('embedConfigReport includes renders from the buffer', () => {
        resetBus();
        emit('sdk', 'embed.render', 'info', { embedId: 'embed-1', embedType: 'Liveboard', viewConfig: {} });
        const report = embedConfigReport();
        expect(report.embeds).toHaveLength(1);
        expect(report).toHaveProperty('sdkVersion');
    });
});

describe('project helpers', () => {
    test('isSecretPath', () => {
        ['.env', '.env.local', 'config/.env.production', 'key.pem', 'id_rsa', '.npmrc'].forEach((p) => expect(isSecretPath(p)).toBe(true));
        ['.env.example', 'src/env.ts', 'README.md'].forEach((p) => expect(isSecretPath(p)).toBe(false));
    });
    test('normalisePath', () => {
        expect(normalisePath('./src//app.ts')).toEqual(['src', 'app.ts']);
        expect(normalisePath('.')).toEqual([]);
        expect(() => normalisePath('../x')).toThrow();
        expect(() => normalisePath('/etc/passwd')).toThrow();
        expect(() => normalisePath(undefined)).toThrow();
    });
    test('applyEdits requires a single exact match', () => {
        expect(applyEdits('a b c', [{ oldText: 'b', newText: 'B' }])).toBe('a B c');
        expect(() => applyEdits('a a', [{ oldText: 'a', newText: 'x' }])).toThrow(/more than once/);
        expect(() => applyEdits('a', [{ oldText: 'z', newText: 'x' }])).toThrow(/not found/);
        expect(() => applyEdits('a', [{ oldText: '', newText: 'x' }])).toThrow(/empty/);
        expect(() => applyEdits('[REDACTED]', [{ oldText: '[REDACTED]', newText: 'x' }])).toThrow(/REDACTED/);
        expect(() => applyEdits('a', [{ oldText: 1 as any, newText: 'x' }])).toThrow(/strings/);
    });
    test('diffLines', () => {
        expect(diffLines([{ oldText: 'a', newText: 'b' }, { oldText: 'c', newText: 'd' }])).toEqual(['- a', '+ b', '  …', '- c', '+ d']);
        expect(diffLines([], 'x\ny')).toEqual(['+ x', '+ y']);
    });
});

/** In-memory File System Access directory. */
const fakeDir = (name: string, tree: Record<string, any>, writes: Record<string, string>, prefix = ''): any => ({
    kind: 'directory',
    name,
    queryPermission: async () => 'granted',
    requestPermission: async () => 'granted',
    async* values() {
        for (const [k, v] of Object.entries(tree)) {
            yield typeof v === 'string' ? fakeFile(k, tree, writes, prefix) : fakeDir(k, v, writes, `${prefix}${k}/`);
        }
    },
    async getDirectoryHandle(n: string, o?: { create?: boolean }) {
        if (!(n in tree)) {
            if (!o?.create) throw new Error('NotFoundError');
            tree[n] = {};
        }
        return fakeDir(n, tree[n], writes, `${prefix}${n}/`);
    },
    async getFileHandle(n: string, o?: { create?: boolean }) {
        if (!(n in tree)) {
            if (!o?.create) throw new Error('NotFoundError');
            tree[n] = '';
        }
        return fakeFile(n, tree, writes, prefix);
    },
});
// eslint-disable-next-line @typescript-eslint/no-use-before-define
function fakeFile(name: string, parent: Record<string, any>, writes: Record<string, string>, prefix: string): any {
    return {
        kind: 'file',
        name,
        getFile: async () => ({ size: parent[name].length, text: async () => parent[name] }),
        createWritable: async () => {
            let buf = '';
            return {
                write: async (d: string) => {
                    buf = d;
                },
                close: async () => {
                    parent[name] = buf;
                    writes[`${prefix}${name}`] = buf;
                },
            };
        },
    };
}

describe('project commands', () => {
    let tree: Record<string, any>;
    let writes: Record<string, string>;
    beforeEach(() => {
        writes = {};
        tree = {
            'package.json': '{"dependencies":{"@thoughtspot/visual-embed-sdk":"1.40.0"}}',
            '.env': 'SECRET=abc',
            node_modules: { x: { 'index.js': 'init()' } },
            src: { 'app.ts': 'init({ thoughtSpotHost: "x", authType: AuthType.None });\n// token=abcdefghijklmnopqr' },
        };
        setProjectRootForTests(fakeDir('my-app', tree, writes));
    });
    afterEach(() => setProjectRootForTests(null));

    test('list skips node_modules', async () => {
        const out = await projectList({}) as any;
        expect(out.entries).toEqual(expect.arrayContaining(['src/', 'src/app.ts', 'node_modules/ (skipped)']));
        expect(out.entries).not.toContain('node_modules/x/');
    });
    test('read redacts and refuses secrets files', async () => {
        const out = await projectRead({ path: 'src/app.ts' }) as any;
        expect(out.content).toContain('authType');
        expect(out.content).not.toContain('abcdefghijklmnopqr');
        expect(await projectRead({ path: '.env' })).toMatchObject({ denied: true });
        expect(await projectRead({ path: 'src/app.ts', startLine: 2, endLine: 2 })).toMatchObject({ startLine: 2, endLine: 2 });
    });
    test('search finds lines outside node_modules', async () => {
        const out = await projectSearch({ query: 'init(' }) as any;
        expect(out.results).toEqual([expect.objectContaining({ path: 'src/app.ts', line: 1 })]);
        await expect(projectSearch({ query: '(', regex: true })).rejects.toThrow(/invalid regex/);
    });
    test('write applies an approved edit', async () => {
        const pending = projectWrite({
            path: 'src/app.ts', edits: [{ oldText: 'AuthType.None', newText: 'AuthType.TrustedAuthTokenCookieless' }], reason: 'cookies blocked',
        });
        await flush();
        await flush();
        clickAction('allow');
        const out = await pending as any;
        expect(out.applied).toBe(true);
        expect(writes['src/app.ts']).toContain('TrustedAuthTokenCookieless');
    });
    test('write is not applied when rejected, and refuses secrets and overwrites', async () => {
        const pending = projectWrite({ path: 'src/new.ts', content: 'export {}' });
        await flush();
        await flush();
        clickAction('deny');
        expect(await pending).toMatchObject({ applied: false });
        expect(writes).toEqual({});
        expect(await projectWrite({ path: '.env', content: 'x' })).toMatchObject({ applied: false });
        expect(await projectWrite({ path: 'src/app.ts', content: 'x' })).toMatchObject({ applied: false });
        expect(await projectWrite({ path: 'node_modules/a.js', content: 'x' })).toMatchObject({ applied: false });
    });
    test('commands without a folder ask to connect', async () => {
        setProjectRootForTests(null);
        expect(await projectRead({ path: 'a' })).toMatchObject({ connected: false });
    });
    test('connect reports an unsupported browser', async () => {
        expect(await COMMAND_HANDLERS.project_connect({})).toMatchObject({ connected: false });
    });
});

describe('action prompt', () => {
    test('allow runs onAllow inside the click; prompts are queued', async () => {
        const onAllow = jest.fn(() => 42);
        const first = showActionPrompt({ title: 'One', body: 'b', onAllow });
        const second = showActionPrompt({ title: 'Two', body: 'b', diff: ['- a', '+ b', 'c'] });
        await flush();
        clickAction('allow');
        expect(await first).toEqual({ allowed: true, value: 42 });
        await flush();
        const root = document.getElementById('ts-diagnostics-action')!.shadowRoot!;
        expect(root.querySelector('.title')!.textContent).toBe('Two');
        expect(root.querySelectorAll('pre span')).toHaveLength(3);
        clickAction('deny');
        expect(await second).toEqual({ allowed: false, reason: 'denied' });
    });
    test('times out', async () => {
        jest.useFakeTimers();
        const p = showActionPrompt({ title: 'T', body: 'b', timeoutMs: 10 });
        await Promise.resolve();
        await Promise.resolve();
        jest.advanceTimersByTime(20);
        jest.useRealTimers();
        expect(await p).toEqual({ allowed: false, reason: 'timeout' });
    });
});

describe('screenshot', () => {
    test('reports when the Screen Capture API is unavailable', async () => {
        expect(await COMMAND_HANDLERS.capture_screenshot({})).toMatchObject({ captured: false });
    });
});

describe('cookie probe', () => {
    test('reports cookie access without reading other values', async () => {
        const out = await cookieProbe();
        expect(out).toHaveProperty('cookieEnabled');
        expect(out).toHaveProperty('cookieWritable');
        expect(out).toHaveProperty('hasStorageAccess');
    });
});

describe('stored session', () => {
    afterEach(() => window.sessionStorage.clear());
    test('valid session for the same endpoint is resumed', () => {
        window.sessionStorage.setItem('ts-diagnostics-session', JSON.stringify({
            sessionId: 'ABCD-1234', expiresAt: Date.now() + 60000, endpoint: 'https://e', trigger: 'manual',
        }));
        expect(readStoredSession('https://e')).toMatchObject({ sessionId: 'ABCD-1234' });
        expect(readStoredSession('https://other')).toBeNull();
    });
    test('init() resumes a stored session without asking again', async () => {
        const fetchImpl = jest.fn(async () => ({ ok: true, status: 200, json: async () => ({ commands: [] }) }));
        const original = window.fetch;
        (window as any).fetch = fetchImpl;
        window.sessionStorage.setItem('ts-diagnostics-session', JSON.stringify({
            sessionId: 'WXYZ-2345', expiresAt: Date.now() + 60000, endpoint: 'https://e', trigger: 'manual',
        }));
        setupFullPageDiagnostics({ enabled: true, endpoint: 'https://e', liveInspect: false }, HOST);
        for (let i = 0; i < 10; i++) await flush();
        expect(getFullPageDiagnosticsSessionId()).toBe('WXYZ-2345');
        expect(document.getElementById('ts-diagnostics-consent')?.shadowRoot?.querySelector('.card')).toBeFalsy();
        await endFullPageDiagnostics();
        expect(window.sessionStorage.getItem('ts-diagnostics-session')).toBeNull();
        resetFullPageDiagnostics();
        (window as any).fetch = original;
    });
    test('expired or malformed sessions are ignored', () => {
        window.sessionStorage.setItem('ts-diagnostics-session', JSON.stringify({
            sessionId: 'ABCD-1234', expiresAt: Date.now() - 1, endpoint: 'https://e',
        }));
        expect(readStoredSession('https://e')).toBeNull();
        window.sessionStorage.setItem('ts-diagnostics-session', '{bad');
        expect(readStoredSession('https://e')).toBeNull();
    });
});
