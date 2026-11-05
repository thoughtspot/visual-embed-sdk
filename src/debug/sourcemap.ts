/**
 * Minimal source map lookup, run in the customer's page for a consented
 * session. Maps a generated position (script URL, line, column from a stack
 * frame) to the original file and line, and returns a few lines of original
 * source around it when the map embeds `sourcesContent`.
 *
 * Only same-origin scripts are read: the page already serves them, so this
 * adds no new network access, and third-party scripts are left alone.
 */
import { redactText, redactUrl } from './redact';

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const B64_INDEX: Record<string, number> = {};
B64.split('').forEach((c, i) => {
    B64_INDEX[c] = i;
});

const MAX_SCRIPT_BYTES = 30_000_000;

/** Decodes one base64-VLQ segment into its numbers. */
export function decodeVlq(segment: string): number[] {
    const out: number[] = [];
    let value = 0;
    let shift = 0;
    for (const ch of segment) {
        const digit = B64_INDEX[ch];
        if (digit === undefined) throw new Error(`invalid VLQ character "${ch}"`);
        value += (digit & 31) << shift;
        if (digit & 32) {
            shift += 5;
        } else {
            const negative = value & 1;
            value >>>= 1;
            out.push(negative ? -value : value);
            value = 0;
            shift = 0;
        }
    }
    return out;
}

export interface RawSourceMap {
    version: number;
    sources: string[];
    sourcesContent?: Array<string | null>;
    names?: string[];
    mappings: string;
    sourceRoot?: string;
    sections?: unknown[];
}

export interface OriginalPosition {
    source: string;
    sourceIndex: number;
    line: number; // 1-based
    column: number; // 1-based
    name?: string;
}

/**
 * Finds the original position for a 1-based generated line/column.
 * @param map
 * @param line
 * @param column
 */
export function originalPositionFor(map: RawSourceMap, line: number, column: number): OriginalPosition | null {
    if (map.sections) throw new Error('indexed source maps (sections) are not supported');
    const lines = map.mappings.split(';');
    if (line < 1 || line > lines.length) return null;
    let sourceIndex = 0;
    let origLine = 0;
    let origCol = 0;
    let nameIndex = 0;
    for (let l = 0; l < line; l++) {
        let genCol = 0;
        let best: OriginalPosition | null = null;
        const segments = lines[l] ? lines[l].split(',') : [];
        for (const seg of segments) {
            if (!seg) continue;
            const f = decodeVlq(seg);
            genCol += f[0];
            if (f.length >= 4) {
                sourceIndex += f[1];
                origLine += f[2];
                origCol += f[3];
                if (f.length >= 5) nameIndex += f[4];
                if (l === line - 1 && genCol <= column - 1) {
                    best = {
                        source: map.sources[sourceIndex],
                        sourceIndex,
                        line: origLine + 1,
                        column: origCol + 1,
                        name: f.length >= 5 ? map.names?.[nameIndex] : undefined,
                    };
                }
            }
        }
        if (l === line - 1) return best;
    }
    return null;
}

const decodeDataUrl = (url: string): string => {
    const comma = url.indexOf(',');
    const meta = url.slice(0, comma);
    const data = url.slice(comma + 1);
    if (!meta.includes(';base64')) return decodeURIComponent(data);
    const binary = atob(data);
    const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
    if (typeof TextDecoder !== 'undefined') return new TextDecoder().decode(bytes);
    // Old environments: decode UTF-8 via percent-encoding.
    return decodeURIComponent(Array.from(bytes, (b) => `%${b.toString(16).padStart(2, '0')}`).join(''));
};

/**
 * Loads the source map for a same-origin script URL.
 * @param scriptUrl
 * @param fetchImpl
 */
export async function loadSourceMap(
    scriptUrl: string,
    fetchImpl: typeof fetch,
): Promise<{ map: RawSourceMap; mapUrl: string }> {
    const url = new URL(scriptUrl, window.location.href);
    if (url.origin !== window.location.origin) {
        throw new Error('only same-origin scripts are looked up');
    }
    const scriptRes = await fetchImpl(url.toString(), { credentials: 'same-origin' });
    if (!scriptRes.ok) throw new Error(`script responded ${scriptRes.status}`);
    const header = scriptRes.headers?.get?.('SourceMap') || scriptRes.headers?.get?.('X-SourceMap');
    const code = await scriptRes.text();
    if (code.length > MAX_SCRIPT_BYTES) throw new Error('script too large');
    const matches = code.match(/\/\/[#@]\s*sourceMappingURL=([^\s'"]+)\s*$/m)
        || code.match(/\/\/[#@]\s*sourceMappingURL=([^\s'"]+)/g)?.slice(-1).map((m) => m.replace(/^\/\/[#@]\s*sourceMappingURL=/, ''));
    const ref = header || (matches ? (Array.isArray(matches) && matches.length === 1 ? matches[0] : matches[1]) : null);
    if (!ref) throw new Error('no source map reference in the script (source maps not deployed?)');
    if (ref.startsWith('data:')) {
        return { map: JSON.parse(decodeDataUrl(ref)), mapUrl: 'inline' };
    }
    const mapUrl = new URL(ref, url).toString();
    const mapRes = await fetchImpl(mapUrl, { credentials: 'same-origin' });
    if (!mapRes.ok) throw new Error(`source map responded ${mapRes.status}`);
    return { map: (await mapRes.json()) as RawSourceMap, mapUrl: redactUrl(mapUrl) };
}

/**
 * Resolves a stack position to original source with surrounding lines.
 * @param args
 * @param args.url
 * @param args.line
 * @param args.column
 * @param args.context
 * @param fetchImpl
 */
export async function sourceContext(
    args: { url: string; line: number; column: number; context?: number },
    fetchImpl: typeof fetch,
): Promise<Record<string, unknown>> {
    const { map, mapUrl } = await loadSourceMap(args.url, fetchImpl);
    const pos = originalPositionFor(map, args.line, args.column);
    if (!pos) return { found: false, mapUrl, reason: 'no mapping for that position' };
    const content = map.sourcesContent?.[pos.sourceIndex];
    const context = Math.min(Math.max(args.context ?? 8, 0), 30);
    let snippet: string[] | undefined;
    if (typeof content === 'string') {
        const lines = content.split('\n');
        const from = Math.max(1, pos.line - context);
        const to = Math.min(lines.length, pos.line + context);
        snippet = [];
        for (let n = from; n <= to; n++) {
            const marker = n === pos.line ? '>' : ' ';
            snippet.push(`${marker} ${String(n).padStart(5)} | ${redactText(lines[n - 1]).slice(0, 300)}`);
        }
    }
    return {
        found: true,
        generated: { url: redactUrl(args.url), line: args.line, column: args.column },
        original: {
            source: (map.sourceRoot || '') + pos.source,
            line: pos.line,
            column: pos.column,
            name: pos.name,
        },
        mapUrl,
        snippet: snippet ?? 'sourcesContent not included in the map',
    };
}
