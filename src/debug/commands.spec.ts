import { runCommand, matchedRules, startCommandPoller } from './commands';
import { resetBus, getBufferedEvents } from './bus';

const flush = () => new Promise((r) => setTimeout(r, 0));

describe('live inspect commands', () => {
    beforeEach(() => {
        resetBus();
        document.head.innerHTML = '<style>.card { color: red; padding: 4px } @media (min-width: 1px) { #a { margin: 2px } }</style>';
        document.body.innerHTML = `
            <main id="root"><div id="a" class="card" role="region" data-secret="x" style="height: 10px">
              hello secret text<input name="email" value="me@corp.com"></div>
            <div class="card"></div></main>`;
        localStorage.setItem('token', 'abc');
    });

    test('inspect_element returns styles, safe attributes and matched rules, never text or values', () => {
        const out = runCommand({ id: '1', name: 'inspect_element', args: { selector: '.card' } }).result as any;
        expect(out.found).toBe(true);
        expect(out.matchCount).toBe(2);
        expect(out.attributes).toEqual({ id: 'a', class: 'card', role: 'region' });
        expect(out.computedStyles.color).toBeDefined();
        expect(out.matchedRules.map((r: any) => r.selector)).toEqual(expect.arrayContaining(['.card', '#a', 'element.style']));
        expect(out.textLength).toBeGreaterThan(0);
        expect(JSON.stringify(out)).not.toContain('secret text');
        expect(JSON.stringify(out)).not.toContain('me@corp.com');
    });

    test('inspect_element reports misses and custom properties', () => {
        expect((runCommand({ id: '1', name: 'inspect_element', args: { selector: '#nope' } }).result as any).found).toBe(false);
        const out = runCommand({ id: '2', name: 'inspect_element', args: { selector: '#a', properties: ['color', '--x'], includeRules: false } }).result as any;
        expect(Object.keys(out.computedStyles)).toEqual(['color', '--x']);
        expect(out.matchedRules).toBeUndefined();
    });

    test('query_dom, dom_subtree, element_at_point, page_styles, storage_keys', () => {
        expect((runCommand({ id: '1', name: 'query_dom', args: { selector: 'div' } }).result as any).matchCount).toBe(2);
        const tree = (runCommand({ id: '2', name: 'dom_subtree', args: { selector: '#root', depth: 2 } }).result as any).tree;
        expect(tree.el).toBe('main#root');
        expect(JSON.stringify(tree)).not.toContain('hello');
        (document as any).elementsFromPoint = () => [document.getElementById('a')];
        expect((runCommand({ id: '3', name: 'element_at_point', args: { x: 1, y: 1 } }).result as any).stack[0].el).toBe('div#a.card');
        expect((runCommand({ id: '4', name: 'page_styles' }).result as any).stylesheets.length).toBeGreaterThan(0);
        const storage = runCommand({ id: '5', name: 'storage_keys' }).result as any;
        expect(storage.localStorage).toEqual([{ key: 'token', bytes: 3 }]);
        expect(JSON.stringify(storage)).not.toContain('abc');
    });

    test('unknown commands and bad selectors become errors', () => {
        expect(runCommand({ id: '1', name: 'eval', args: {} }).error).toContain('Unknown command');
        expect(runCommand({ id: '2', name: 'query_dom', args: { selector: '###' } }).error).toBeTruthy();
        expect(runCommand({ id: '3', name: 'query_dom', args: {} }).error).toContain('selector is required');
    });

    test('matchedRules notes unreadable sheets without throwing', () => {
        expect(Array.isArray(matchedRules(document.getElementById('a') as Element))).toBe(true);
    });

    test('poller fetches commands, posts results and stops', async () => {
        const fetchImpl = jest.fn()
            .mockResolvedValueOnce({ ok: true, json: async () => ({ commands: [{ id: 'c1', name: 'query_dom', args: { selector: '.card' } }] }) })
            .mockResolvedValue({ ok: true, json: async () => ({ commands: [] as unknown[] }) });
        const stop = startCommandPoller({ endpoint: 'http://svc/', sessionId: 'ABCD-2345', fetchImpl: fetchImpl as any });
        await flush();
        await flush();
        expect(fetchImpl.mock.calls[0][0]).toBe('http://svc/debug-session/commands?sessionId=ABCD-2345');
        const post = fetchImpl.mock.calls.find((c) => String(c[0]).endsWith('/command-result'));
        expect(JSON.parse(post[1].body)).toMatchObject({ sessionId: 'ABCD-2345', commandId: 'c1', result: { matchCount: 2 } });
        expect(getBufferedEvents().some((e) => e.type === 'diagnostics.command')).toBe(true);
        stop();
    });
});
