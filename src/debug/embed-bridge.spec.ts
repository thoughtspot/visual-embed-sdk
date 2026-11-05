import { sendEmbedCommand, embedFrames, embedSupportsDiagnostics, DIAGNOSTICS_MESSAGE_TYPE } from './embed-bridge';
import { pickInApp, componentPath } from './in-app/responder';

const HOST = 'https://cluster.example.com';

const fakeFrame = (respond: (msg: any, port: MessagePort) => void) => {
    const frame = document.createElement('iframe');
    frame.src = `${HOST}/embed`;
    document.body.appendChild(frame);
    Object.defineProperty(frame, 'contentWindow', {
        value: { postMessage: (msg: any, _origin: string, ports: MessagePort[]) => respond(msg, ports[0]) },
    });
    return frame;
};

describe('embed bridge', () => {
    beforeEach(() => {
        document.body.innerHTML = '';
    });

    test('finds ThoughtSpot frames by origin', () => {
        const f = fakeFrame(() => undefined);
        const other = document.createElement('iframe');
        other.src = 'https://ads.example.com/x';
        document.body.appendChild(other);
        expect(embedFrames(HOST)).toEqual([f]);
    });

    test('sends a command and resolves with the app result', async () => {
        const f = fakeFrame((msg, port) => {
            expect(msg).toEqual({ type: DIAGNOSTICS_MESSAGE_TYPE, data: { command: 'query_dom', args: { selector: 'x' }, sessionId: 'ABCD-2345' } });
            port.postMessage({ result: { matchCount: 3 } });
        });
        await expect(sendEmbedCommand(f, HOST, 'query_dom', { selector: 'x' }, 'ABCD-2345', 1000)).resolves.toEqual({ matchCount: 3 });
    });

    test('rejects on app errors and on timeout; support check is cached', async () => {
        const errFrame = fakeFrame((_m, port) => port.postMessage({ error: 'nope' }));
        await expect(sendEmbedCommand(errFrame, HOST, 'ping', {}, 'ABCD-2345', 1000)).rejects.toThrow('nope');
        const silent = fakeFrame(() => undefined);
        await expect(sendEmbedCommand(silent, HOST, 'ping', {}, 'ABCD-2345', 20)).rejects.toThrow('did not answer');
        let pings = 0;
        const ok = fakeFrame((_m, port) => {
            pings += 1;
            port.postMessage({ result: { version: '1' } });
        });
        expect(await embedSupportsDiagnostics(ok, HOST, 'ABCD-2345')).toBe(true);
        expect(await embedSupportsDiagnostics(ok, HOST, 'ABCD-2345')).toBe(true);
        expect(pings).toBe(1);
    });
});

describe('in-app responder pieces', () => {
    beforeEach(() => {
        document.body.innerHTML = `<div data-testid="liveboard"><div data-viz-id="v1" role="figure" aria-label="Sales by region">
            <span id="title" class="viz-title">Sales by region</span></div></div>`;
    });

    test('componentPath lists identifying ancestors', () => {
        const path = componentPath(document.getElementById('title') as Element);
        expect(path.map((p) => p['data-viz-id'] || p['data-testid'] || p.el)).toEqual(['span#title.viz-title', 'v1', 'liveboard'].slice(1));
    });

    test('pickInApp returns the clicked element with component context', async () => {
        (document as any).elementFromPoint = () => document.getElementById('title');
        const pending = pickInApp({ timeoutMs: 1000, handBackOnLeave: true });
        await new Promise((r) => setTimeout(r, 0));
        document.dispatchEvent(new MouseEvent('click', { clientX: 1, clientY: 1, bubbles: true }));
        const out = await pending;
        expect(out).toMatchObject({ picked: true, selector: '#title' });
        expect((out.component as any[])[0]['data-viz-id']).toBe('v1');
        expect(JSON.stringify(out)).not.toContain('Sales by region</');
    });

    test('pickInApp hands back when the pointer leaves the embed', async () => {
        const pending = pickInApp({ timeoutMs: 1000, handBackOnLeave: true });
        await new Promise((r) => setTimeout(r, 0));
        document.documentElement.dispatchEvent(new MouseEvent('mouseleave'));
        expect(await pending).toEqual({ picked: false, reason: 'left' });
    });
});
