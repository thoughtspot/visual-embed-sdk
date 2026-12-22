/**
 * Project folder access for the support agent, through the File System
 * Access API (Chrome, Edge; secure contexts, which includes localhost).
 *
 * The user picks their project folder once. The agent can then list, read
 * and search source files, and propose edits that the user approves in a
 * diff card before anything is written. The dev server's hot reload picks
 * up the change and the session (which survives the reload) shows whether
 * the error is gone.
 *
 * Safety:
 * - nothing is readable until the user picks a folder;
 * - secrets files (.env, keys) are never read or written;
 * - file contents are redacted before they leave the page;
 * - every write shows the exact change and needs a click;
 * - edits replace exact text that must occur once, so an edit based on a
 *   redacted read (containing [REDACTED]) cannot match and is refused.
 */
import { ActionPromptResult, showActionPrompt } from './action-prompt';
import { redactText } from './redact';

type Mode = 'read' | 'readwrite';

interface FsHandle {
    kind: 'file' | 'directory';
    name: string;
    queryPermission?: (d: { mode: Mode }) => Promise<PermissionState>;
    requestPermission?: (d: { mode: Mode }) => Promise<PermissionState>;
}
interface FsFile extends FsHandle {
    kind: 'file';
    getFile: () => Promise<File>;
    createWritable: () => Promise<{ write: (data: string) => Promise<void>; close: () => Promise<void> }>;
}
interface FsDir extends FsHandle {
    kind: 'directory';
    values: () => AsyncIterable<FsFile | FsDir>;
    getDirectoryHandle: (name: string, o?: { create?: boolean }) => Promise<FsDir>;
    getFileHandle: (name: string, o?: { create?: boolean }) => Promise<FsFile>;
}

const IGNORED_DIRS = new Set([
    'node_modules', '.git', 'dist', 'build', '.next', '.nuxt', 'out', 'coverage', '.cache',
    '.turbo', '.vercel', '.svelte-kit', '.angular', '.parcel-cache', '.idea', '.vscode',
]);
const TEXT_EXT = /\.(m?[jt]sx?|cjs|vue|svelte|astro|html?|css|scss|sass|less|json|md|ya?ml|toml|txt|xml|graphql|gql|ejs|hbs|pug)$/i;
const MAX_READ_CHARS = 120_000;
const MAX_SEARCH_FILE_BYTES = 400_000;
const MAX_SEARCH_FILES = 4000;

/**
 * Files that are never read or written: secrets, keys, credentials.
 * @param path
 */
export function isSecretPath(path: string): boolean {
    const base = path.split('/').pop() || '';
    if (/^\.env(\..*)?$/i.test(base) && !/\.(example|sample|template|dist)$/i.test(base)) return true;
    if (/\.(pem|key|p12|pfx|jks|keystore)$/i.test(base)) return true;
    if (/^(id_rsa|id_ed25519|id_ecdsa)(\.pub)?$/i.test(base)) return true;
    return ['.npmrc', '.netrc', '.pypirc', 'credentials', 'credentials.json', 'secrets.json'].includes(base.toLowerCase());
}

/**
 * Normalises a project-relative path; rejects absolute paths and `..`.
 * @param path
 */
export function normalisePath(path: unknown): string[] {
    if (typeof path !== 'string') throw new Error('path is required');
    const trimmed = path.trim().replace(/\\/g, '/').replace(/^\.\//, '');
    if (!trimmed || trimmed === '.') return [];
    if (trimmed.startsWith('/') || /^[a-z]:/i.test(trimmed)) throw new Error('use a path relative to the project folder');
    const parts = trimmed.split('/').filter((p) => p && p !== '.');
    if (parts.some((p) => p === '..')) throw new Error('paths cannot leave the project folder');
    return parts;
}

export interface TextEdit {
    oldText: string;
    newText: string;
}

/**
 * Applies exact-text edits; each oldText must occur exactly once.
 * @param content
 * @param edits
 */
export function applyEdits(content: string, edits: TextEdit[]): string {
    let out = content;
    edits.forEach((edit, i) => {
        if (typeof edit?.oldText !== 'string' || typeof edit?.newText !== 'string') {
            throw new Error(`edit ${i + 1}: oldText and newText must be strings`);
        }
        if (!edit.oldText) throw new Error(`edit ${i + 1}: oldText is empty`);
        if (edit.oldText.includes('[REDACTED]')) {
            throw new Error(`edit ${i + 1}: oldText contains [REDACTED]; edit around the redacted part`);
        }
        const first = out.indexOf(edit.oldText);
        if (first < 0) throw new Error(`edit ${i + 1}: oldText not found (read the file again; it may have changed)`);
        if (out.indexOf(edit.oldText, first + 1) >= 0) throw new Error(`edit ${i + 1}: oldText occurs more than once; include more surrounding lines`);
        out = out.slice(0, first) + edit.newText + out.slice(first + edit.oldText.length);
    });
    return out;
}

/**
 * Diff lines for the approval card.
 * @param edits
 * @param newFile
 */
export function diffLines(edits: TextEdit[], newFile?: string): string[] {
    if (newFile !== undefined) return newFile.split('\n').slice(0, 300).map((l) => `+ ${l}`);
    const lines: string[] = [];
    edits.forEach((e, i) => {
        if (i) lines.push('  …');
        e.oldText.split('\n').forEach((l) => lines.push(`- ${l}`));
        e.newText.split('\n').forEach((l) => lines.push(`+ ${l}`));
    });
    return lines;
}

// ---- Handle persistence (survives page reloads in this browser) ----

const DB_NAME = 'ts-diagnostics';
const STORE = 'handles';
const KEY = 'project';

const idb = <T>(mode: IDBTransactionMode, op: (s: IDBObjectStore) => IDBRequest): Promise<T | undefined> => new Promise((resolve) => {
    try {
        const open = indexedDB.open(DB_NAME, 1);
        open.onupgradeneeded = () => open.result.createObjectStore(STORE);
        open.onerror = () => resolve(undefined);
        open.onsuccess = () => {
            try {
                const req = op(open.result.transaction(STORE, mode).objectStore(STORE));
                req.onsuccess = () => resolve(req.result as T);
                req.onerror = () => resolve(undefined);
            } catch (e) {
                resolve(undefined);
            }
        };
    } catch (e) {
        resolve(undefined);
    }
});

let root: FsDir | null = null;

async function storedHandle(): Promise<FsDir | undefined> {
    if (typeof indexedDB === 'undefined') return undefined;
    return idb<FsDir>('readonly', (s) => s.get(KEY));
}

async function currentRoot(mode: Mode): Promise<FsDir | null> {
    if (!root) root = (await storedHandle()) || null;
    if (!root) return null;
    const state = await root.queryPermission?.({ mode });
    return state === 'granted' ? root : null;
}

const notConnected = {
    connected: false,
    reason: 'No project folder is connected. Call project_connect first; the user picks the folder.',
};

/** Test helper. */
export function setProjectRootForTests(dir: unknown): void {
    root = dir as FsDir | null;
}

// ---- Commands ----

/**
 * `project_connect`: asks the user to pick (or re-allow) their project folder.
 * @param args
 */
export async function projectConnect(args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const picker = (window as unknown as { showDirectoryPicker?: (o: Record<string, unknown>) => Promise<FsDir> }).showDirectoryPicker;
    if (typeof picker !== 'function') {
        return { connected: false, reason: 'This browser cannot open a local folder (File System Access API needs Chrome or Edge, on localhost or https).' };
    }
    const mode: Mode = args.write === true ? 'readwrite' : 'read';
    const existing = root || (await storedHandle()) || null;
    if (existing && (await existing.queryPermission?.({ mode })) === 'granted') {
        root = existing;
        return { connected: true, folder: existing.name, mode, reused: true };
    }
    const approval = await showActionPrompt<FsDir>({
        title: existing ? `Allow access to "${existing.name}" again?` : 'Share your project folder?',
        body: 'ThoughtSpot Support wants to read your app\'s source to find the cause. Secrets files (.env, keys) are never read, and nothing is changed without you approving each edit.',
        allowLabel: existing ? 'Allow' : 'Choose folder',
        onAllow: () => (existing
            ? existing.requestPermission!({ mode }).then((s) => {
                if (s !== 'granted') throw new Error('permission not granted');
                return existing;
            })
            : picker.call(window, { id: 'ts-diagnostics-project', mode })),
    }).catch((): ActionPromptResult<FsDir> => ({ allowed: false, reason: 'denied' }));
    if (!approval.allowed) return { connected: false, reason: approval.reason === 'timeout' ? 'the user did not answer' : 'the user declined' };
    root = approval.value;
    if (typeof indexedDB !== 'undefined') await idb('readwrite', (s) => s.put(root, KEY));
    return { connected: true, folder: root.name, mode };
}

async function resolveDir(dir: FsDir, parts: string[], create = false): Promise<FsDir> {
    let cur = dir;
    // An explicit path may go into node_modules (e.g. to read the SDK's
    // package.json); only listing and search skip it.
    for (const part of parts) {
        cur = await cur.getDirectoryHandle(part, { create });
    }
    return cur;
}

async function resolveFile(dir: FsDir, parts: string[], create = false): Promise<FsFile> {
    if (!parts.length) throw new Error('path must name a file');
    const parent = await resolveDir(dir, parts.slice(0, -1), create);
    return parent.getFileHandle(parts[parts.length - 1], { create });
}

/**
 * `project_list`: files and folders under a path (ignores build output and node_modules).
 * @param args
 */
export async function projectList(args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const dir = await currentRoot('read');
    if (!dir) return notConnected;
    const parts = normalisePath(typeof args.path === 'string' ? args.path : '.');
    const start = await resolveDir(dir, parts);
    const maxDepth = Math.min(Math.max(Number(args.depth) || 3, 1), 8);
    const entries: string[] = [];
    let truncated = false;
    const walk = async (d: FsDir, prefix: string, depth: number) => {
        for await (const entry of d.values()) {
            if (entries.length >= 800) {
                truncated = true;
                return;
            }
            const path = prefix ? `${prefix}/${entry.name}` : entry.name;
            if (entry.kind === 'directory') {
                if (IGNORED_DIRS.has(entry.name)) {
                    entries.push(`${path}/ (skipped)`);
                    continue;
                }
                entries.push(`${path}/`);
                if (depth < maxDepth) await walk(entry as FsDir, path, depth + 1);
            } else {
                entries.push(path);
            }
        }
    };
    await walk(start, parts.join('/'), 1);
    return {
        folder: dir.name, path: parts.join('/') || '.', entries: entries.sort(), truncated,
    };
}

/**
 * `project_read`: one text file (redacted), optionally a line range.
 * @param args
 */
export async function projectRead(args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const dir = await currentRoot('read');
    if (!dir) return notConnected;
    const parts = normalisePath(args.path);
    const path = parts.join('/');
    if (isSecretPath(path)) return { path, denied: true, reason: 'secrets files are never read' };
    const file = await (await resolveFile(dir, parts)).getFile();
    if (file.size > 2_000_000) return { path, denied: true, reason: `file is ${file.size} bytes; too large` };
    const text = await file.text();
    const lines = text.split('\n');
    const start = Math.max(1, Number(args.startLine) || 1);
    const end = Math.min(lines.length, Number(args.endLine) || lines.length);
    let content = lines.slice(start - 1, end).join('\n');
    const truncated = content.length > MAX_READ_CHARS;
    if (truncated) content = content.slice(0, MAX_READ_CHARS);
    return {
        path,
        totalLines: lines.length,
        startLine: start,
        endLine: end,
        content: redactText(content),
        truncated: truncated || undefined,
    };
}

/**
 * `project_search`: text (or regex) search across source files.
 * @param args
 */
export async function projectSearch(args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const dir = await currentRoot('read');
    if (!dir) return notConnected;
    const query = typeof args.query === 'string' ? args.query : '';
    if (!query) throw new Error('query is required');
    let pattern: RegExp;
    try {
        pattern = args.regex === true
            ? new RegExp(query, 'i')
            : new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    } catch (e) {
        throw new Error(`invalid regex: ${(e as Error).message}`);
    }
    const maxResults = Math.min(Number(args.maxResults) || 60, 200);
    const results: Array<{ path: string; line: number; text: string }> = [];
    let scanned = 0;
    const walk = async (d: FsDir, prefix: string) => {
        for await (const entry of d.values()) {
            if (results.length >= maxResults || scanned >= MAX_SEARCH_FILES) return;
            const path = prefix ? `${prefix}/${entry.name}` : entry.name;
            if (entry.kind === 'directory') {
                if (!IGNORED_DIRS.has(entry.name)) await walk(entry as FsDir, path);
                continue;
            }
            if (!TEXT_EXT.test(entry.name) || isSecretPath(path)) continue;
            const file = await (entry as FsFile).getFile();
            if (file.size > MAX_SEARCH_FILE_BYTES) continue;
            scanned += 1;
            const lines = (await file.text()).split('\n');
            for (let i = 0; i < lines.length && results.length < maxResults; i++) {
                if (pattern.test(lines[i])) {
                    results.push({ path, line: i + 1, text: redactText(lines[i].trim()).slice(0, 240) });
                }
            }
        }
    };
    const parts = normalisePath(typeof args.path === 'string' ? args.path : '.');
    await walk(await resolveDir(dir, parts), parts.join('/'));
    return {
        query, results, filesScanned: scanned, truncated: results.length >= maxResults || scanned >= MAX_SEARCH_FILES,
    };
}

/**
 * `project_write`: shows the change and, on approval, writes it.
 * Either `edits` (exact replacements in an existing file) or `content`
 * for a NEW file. Whole-file overwrites of existing files are refused.
 * @param args
 */
export async function projectWrite(args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const dir = root || (await storedHandle()) || null;
    if (!dir) return notConnected;
    const parts = normalisePath(args.path);
    const path = parts.join('/');
    if (isSecretPath(path)) return { path, applied: false, reason: 'secrets files are never written' };
    if (parts.some((p) => IGNORED_DIRS.has(p))) return { path, applied: false, reason: `will not write inside ${parts.find((p) => IGNORED_DIRS.has(p))}` };
    const edits = Array.isArray(args.edits) ? (args.edits as TextEdit[]) : null;
    const content = typeof args.content === 'string' ? args.content : undefined;
    if (!edits && content === undefined) throw new Error('give edits (for an existing file) or content (for a new file)');
    const reason = typeof args.reason === 'string' ? args.reason.slice(0, 400) : '';

    let existing: string | null = null;
    if ((await dir.queryPermission?.({ mode: 'read' })) === 'granted') {
        try {
            existing = await (await (await resolveFile(dir, parts)).getFile()).text();
        } catch (e) {
            existing = null;
        }
    }
    let next: string;
    if (edits) {
        if (existing === null) return { path, applied: false, reason: 'file not found (or folder not readable); use content to create a new file' };
        next = applyEdits(existing, edits);
    } else {
        if (existing !== null) return { path, applied: false, reason: 'file exists; use edits instead of replacing the whole file' };
        next = content as string;
    }

    const approval = await showActionPrompt<boolean>({
        title: `${edits ? 'Change' : 'Create'} ${path}?`,
        body: reason || 'ThoughtSpot Support proposes this change.',
        diff: diffLines(edits || [], edits ? undefined : next),
        allowLabel: 'Apply change',
        denyLabel: 'Reject',
        timeoutMs: 300000,
        // The click is the user activation write permission needs.
        onAllow: () => (dir.queryPermission!({ mode: 'readwrite' }).then((s) => (s === 'granted' ? s : dir.requestPermission!({ mode: 'readwrite' }))))
            .then((s) => s === 'granted'),
    }).catch((): ActionPromptResult<boolean> => ({ allowed: false, reason: 'denied' }));
    if (!approval.allowed) return { path, applied: false, reason: approval.reason === 'timeout' ? 'the user did not answer' : 'the user rejected the change' };
    if (!approval.value) return { path, applied: false, reason: 'write permission was not granted' };

    // Re-read: refuse if the file changed while the card was open.
    if (existing !== null) {
        const now = await (await (await resolveFile(dir, parts)).getFile()).text();
        if (now !== existing) return { path, applied: false, reason: 'the file changed while waiting for approval; read it again' };
    }
    const handle = await resolveFile(dir, parts, existing === null);
    const writable = await handle.createWritable();
    await writable.write(next);
    await writable.close();
    root = dir;
    return {
        path,
        applied: true,
        created: existing === null,
        linesBefore: existing === null ? 0 : existing.split('\n').length,
        linesAfter: next.split('\n').length,
        next: 'The dev server usually reloads on save. Check the session again (or call reload_page) to verify the fix.',
    };
}
