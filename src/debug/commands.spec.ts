import { runCommand, matchedRules, startCommandPoller, selectorFor } from './commands';
import { resetBus, getBufferedEvents } from './bus';

const flush = () => new Promise((r) => setTimeout(r, 0));
const run = async (name: string, args: Record<string, unknown> = {}) => runCommand({ id: 'x', name, args });
const result = async (name: string, args: Record<string, unknown> = {}) => (await run(name, args)).result as any;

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

    test('inspect_element returns styles, safe attributes and matched rules, never text or values', async () => {
        const out = await result('inspect_element', { selector: '.card' });
        expect(out.found).toBe(true);
        expect(out.matchCount).toBe(2);
        expect(out.attributes).toEqual({ id: 'a', class: 'card', role: 'region' });
        expect(out.computedStyles.color).toBeDefined();
        expect(out.matchedRules.map((r: any) => r.selector)).toEqual(expect.arrayContaining(['.card', '#a', 'element.style']));
        expect(out.textLength).toBeGreaterThan(0);
        expect(JSON.stringify(out)).not.toContain('secret text');
        expect(JSON.stringify(out)).not.toContain('me@corp.com');
    });

    test('inspect_element reports misses and custom properties', async () => {
        expect((await result('inspect_element', { selector: '#nope' })).found).toBe(false);
        const out = await result('inspect_element', { selector: '#a', properties: ['color', '--x'], includeRules: false });
        expect(Object.keys(out.computedStyles)).toEqual(['color', '--x']);
        expect(out.matchedRules).toBeUndefined();
    });

    test('query_dom, dom_subtree, element_at_point, page_styles, storage_keys', async () => {
        expect((await result('query_dom', { selector: 'div' })).matchCount).toBe(2);
        const tree = (await result('dom_subtree', { selector: '#root', depth: 2 })).tree;
        expect(tree.el).toBe('main#root');
        expect(JSON.stringify(tree)).not.toContain('hello');
        (document as any).elementsFromPoint = () => [document.getElementById('a')];
        expect((await result('element_at_point', { x: 1, y: 1 })).stack[0].el).toBe('div#a.card');
        expect((await result('page_styles')).stylesheets.length).toBeGreaterThan(0);
        const storage = await result('storage_keys');
        expect(storage.localStorage).toEqual([{ key: 'token', bytes: 3 }]);
        expect(JSON.stringify(storage)).not.toContain('abc');
    });

    test('unknown commands, bad selectors and missing args become errors', async () => {
        expect((await run('eval')).error).toContain('Unknown command');
        expect((await run('query_dom', { selector: '###' })).error).toBeTruthy();
        expect((await run('query_dom')).error).toContain('selector is required');
        expect((await run('source_context', { url: '/x.js' })).error).toContain('not available');
    });

    test('matchedRules works without matchMedia', () => {
        expect(Array.isArray(matchedRules(document.getElementById('a') as Element))).toBe(true);
    });

    test('selectorFor builds a selector that finds the element', () => {
        const second = document.querySelectorAll('div.card')[1];
        expect(document.querySelector(selectorFor(second))).toBe(second);
        expect(selectorFor(document.getElementById('a') as Element)).toBe('#a');
    });

    test('pick_element resolves with the clicked element, or reports a timeout', async () => {
        (document as any).elementFromPoint = () => document.getElementById('a');
        const pending = result('pick_element', { timeoutMs: 1000 });
        await flush();
        expect(document.getElementById('ts-diagnostics-picker')).not.toBeNull();
        document.dispatchEvent(new MouseEvent('click', { clientX: 1, clientY: 1, bubbles: true }));
        const out = await pending;
        expect(out).toMatchObject({ picked: true, selector: '#a', found: true });
        expect(document.getElementById('ts-diagnostics-picker')).toBeNull();
        expect(await result('pick_element', { timeoutMs: 10 })).toMatchObject({ picked: false });
    });

    test('poller fetches commands, posts results and stops', async () => {
        const fetchImpl = jest.fn()
            .mockResolvedValueOnce({ ok: true, json: async () => ({ commands: [{ id: 'c1', name: 'query_dom', args: { selector: '.card' } }] }) })
            .mockResolvedValue({ ok: true, json: async () => ({ commands: [] as unknown[] }) });
        const stop = startCommandPoller({ endpoint: 'http://svc/', sessionId: 'ABCD-2345', fetchImpl: fetchImpl as any });
        await flush();
        await flush();
        await flush();
        expect(fetchImpl.mock.calls[0][0]).toBe('http://svc/debug-session/commands?sessionId=ABCD-2345');
        const post = fetchImpl.mock.calls.find((c) => String(c[0]).endsWith('/command-result'));
        expect(JSON.parse(post[1].body)).toMatchObject({ sessionId: 'ABCD-2345', commandId: 'c1', result: { matchCount: 2 } });
        expect(getBufferedEvents().some((e) => e.type === 'diagnostics.command')).toBe(true);
        stop();
    });
});
