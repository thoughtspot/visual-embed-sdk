import { decodeVlq, originalPositionFor, sourceContext } from './sourcemap';

// Hand-built map: generated line 1 col 0 -> src/app.ts line 1 col 0;
// generated line 2 col 4 -> src/app.ts line 3 col 2 (name "render").
const MAP = {
    version: 3,
    sources: ['src/app.ts'],
    names: ['render'],
    sourcesContent: ['const a = 1;\nconst token = "abcdefghijklmnopqrstuv";\nembed.render();\nexport {};'],
    mappings: 'AAAA;IAEEA',
};

const response = (body: string, ok = true) => ({
    ok, status: ok ? 200 : 404, text: async () => body, json: async () => JSON.parse(body), headers: { get: () => null as string | null },
});

describe('source maps', () => {
    test('decodes VLQ', () => {
        expect(decodeVlq('AAAA')).toEqual([0, 0, 0, 0]);
        expect(decodeVlq('IAEEA')).toEqual([4, 0, 2, 2, 0]);
        expect(decodeVlq('D')).toEqual([-1]);
        expect(() => decodeVlq('!')).toThrow();
    });

    test('maps generated positions to original ones', () => {
        expect(originalPositionFor(MAP, 2, 5)).toMatchObject({ source: 'src/app.ts', line: 3, column: 3, name: 'render' });
        expect(originalPositionFor(MAP, 1, 1)).toMatchObject({ line: 1, column: 1 });
        expect(originalPositionFor(MAP, 9, 1)).toBeNull();
        expect(() => originalPositionFor({ ...MAP, sections: [] }, 1, 1)).toThrow('sections');
    });

    test('sourceContext follows an external map and returns a redacted snippet', async () => {
        const fetchImpl = jest.fn(async (url: string) => (url.endsWith('.map')
            ? response(JSON.stringify(MAP))
            : response('x\ny\n//# sourceMappingURL=app.js.map'))) as any;
        const out = await sourceContext({ url: '/assets/app.js', line: 2, column: 5, context: 1 }, fetchImpl);
        expect(out.original).toMatchObject({ source: 'src/app.ts', line: 3 });
        expect((out.snippet as string[]).find((l) => l.startsWith('>'))).toContain('embed.render()');
        expect(JSON.stringify(out.snippet)).not.toContain('abcdefghijklmnopqrstuv');
    });

    test('sourceContext reads inline data: maps', async () => {
        const inline = `code\n//# sourceMappingURL=data:application/json;base64,${btoa(JSON.stringify(MAP))}`;
        const out = await sourceContext({ url: '/src/app.ts', line: 1, column: 1 }, (async () => response(inline)) as any);
        expect(out).toMatchObject({ found: true, mapUrl: 'inline' });
    });

    test('refuses cross-origin scripts and explains missing maps', async () => {
        await expect(sourceContext({ url: 'https://cdn.other.com/x.js', line: 1, column: 1 }, jest.fn() as any)).rejects.toThrow('same-origin');
        await expect(sourceContext({ url: '/x.js', line: 1, column: 1 }, (async () => response('no map here')) as any)).rejects.toThrow('no source map');
    });
});
