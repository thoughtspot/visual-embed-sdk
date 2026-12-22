import { sendEmbedCommand, embedFrames, embedSupportsDiagnostics, DIAGNOSTICS_MESSAGE_TYPE } from './embed-bridge';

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
