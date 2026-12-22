/**
 * Live inspect commands for a consented diagnostics session.
 *
 * While a session streams, the page polls the debug-session service for
 * commands an agent queued (via the inspect-debug-page MCP tool), runs them
 * and posts the result back. Every command is read-only and returns
 * structure and styles, never text content or form values. There is no
 * eval: only the handlers below can run.
 */
import { describeElement, emit } from './bus';
import { redactText, redactUrl } from './redact';
import { sourceContext } from './sourcemap';
import {
    EMBED_COMMANDS, embedFrames, embedSupportsDiagnostics, sendEmbedCommand,
} from './embed-bridge';

export interface InspectCommand {
    id: string;
    name: string;
    args?: Record<string, unknown>;
}

const POLL_INTERVAL_MS = 1500;
const MAX_NODES = 300;

const DEFAULT_STYLE_PROPS = [
    'display', 'position', 'top', 'right', 'bottom', 'left', 'width', 'height', 'minWidth', 'minHeight',
    'maxWidth', 'maxHeight', 'margin', 'padding', 'boxSizing', 'overflow', 'overflowX', 'overflowY',
    'zIndex', 'opacity', 'visibility', 'transform', 'filter', 'contain', 'pointerEvents',
    'flex', 'flexDirection', 'alignItems', 'justifyContent', 'gap', 'gridTemplateColumns',
    'fontFamily', 'fontSize', 'fontWeight', 'lineHeight', 'color', 'backgroundColor', 'backgroundImage',
    'border', 'borderRadius', 'boxShadow', 'outline', 'cursor',
];

const SAFE_ATTRIBUTES = /^(id|class|role|type|name|href|src|alt|title|tabindex|disabled|hidden|aria-[\w-]+|data-testid|data-test-id)$/i;

const str = (v: unknown, fallback = ''): string => (typeof v === 'string' ? v : fallback);
const num = (v: unknown, fallback: number): number => (typeof v === 'number' && Number.isFinite(v) ? v : fallback);

const rectOf = (el: Element) => {
    const r = el.getBoundingClientRect();
    return {
        x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height),
    };
};

const isVisible = (el: Element): boolean => {
    const r = el.getBoundingClientRect();
    if (r.width === 0 && r.height === 0) return false;
    const cs = window.getComputedStyle(el);
    return cs.visibility !== 'hidden' && cs.display !== 'none' && Number(cs.opacity) > 0;
};

const attributesOf = (el: Element): Record<string, string> => {
    const out: Record<string, string> = {};
    Array.from(el.attributes).forEach((attr) => {
        if (!SAFE_ATTRIBUTES.test(attr.name)) return;
        const value = /^(href|src)$/i.test(attr.name) ? redactUrl(attr.value) : redactText(attr.value);
        out[attr.name] = value.slice(0, 200);
    });
    return out;
};

const stylesOf = (el: Element, props: string[]): Record<string, string> => {
    const cs = window.getComputedStyle(el) as unknown as Record<string, string>;
    const out: Record<string, string> = {};
    props.forEach((p) => {
        if (p.startsWith('--')) {
            out[p] = window.getComputedStyle(el).getPropertyValue(p).trim();
        } else if (typeof cs[p] === 'string') {
            out[p] = cs[p];
        }
    });
    return out;
};

/** Same-origin CSS rules that match the element, including inside @media/@supports that apply. */
export function matchedRules(el: Element, limit = 30): Array<Record<string, unknown>> {
    const out: Array<Record<string, unknown>> = [];
    let skippedSheets = 0;
    const visit = (rules: CSSRuleList, sheetHref: string, context: string[]) => {
        Array.from(rules).forEach((rule) => {
            if (out.length >= limit) return;
            const styleRule = rule as CSSStyleRule;
            if (styleRule.selectorText !== undefined) {
                let matches = false;
                try {
                    matches = el.matches(styleRule.selectorText);
                } catch (e) {
                    matches = false;
                }
                if (matches) {
                    out.push({
                        selector: styleRule.selectorText,
                        declarations: styleRule.style.cssText.slice(0, 600),
                        source: sheetHref,
                        ...(context.length ? { within: context.join(' ') } : {}),
                    });
                }
                return;
            }
            const grouping = rule as CSSMediaRule;
            if (grouping.cssRules) {
                const condition = (grouping as CSSMediaRule).media?.mediaText;
                if (condition && typeof window.matchMedia === 'function' && !window.matchMedia(condition).matches) return;
                const label = condition ? `@media ${condition}` : rule.cssText.split('{')[0].trim();
                visit(grouping.cssRules, sheetHref, [...context, label]);
            }
        });
    };
    Array.from(document.styleSheets).forEach((sheet) => {
        let rules: CSSRuleList;
        try {
            rules = sheet.cssRules;
        } catch (e) {
            skippedSheets += 1;
            return;
        }
        const href = sheet.href ? redactUrl(sheet.href) : `inline <style> #${Array.from(document.styleSheets).indexOf(sheet)}`;
        visit(rules, href, []);
    });
    if (el instanceof HTMLElement && el.style.cssText) {
        out.push({ selector: 'element.style', declarations: el.style.cssText.slice(0, 600), source: 'inline style attribute' });
    }
    if (skippedSheets) out.push({ note: `${skippedSheets} cross-origin stylesheet(s) could not be read (no CORS)` });
    return out;
}

const outline = (root: Element, depth: number, budget: { n: number }): unknown => {
    budget.n += 1;
    const node: Record<string, unknown> = { el: describeElement(root), rect: rectOf(root) };
    if (!isVisible(root)) node.hidden = true;
    if (depth > 0 && root.children.length) {
        const kids: unknown[] = [];
        Array.from(root.children).forEach((child) => {
            if (budget.n >= MAX_NODES || ['SCRIPT', 'STYLE', 'LINK', 'META', 'NOSCRIPT'].includes(child.tagName)) return;
            kids.push(outline(child, depth - 1, budget));
        });
        if (kids.length) node.children = kids;
        if (root.children.length > kids.length) node.childCount = root.children.length;
    }
    return node;
};

const resolve = (args: Record<string, unknown>): Element[] => {
    const selector = str(args.selector);
    if (!selector) throw new Error('selector is required');
    return Array.from(document.querySelectorAll(selector));
};

/** Set by the poller: fetch for reading the page's own files, and session info. */
let commandContext: { fetch: typeof fetch; thoughtSpotHost: string; sessionId: string } | null = null;

const PICK_HOST_ID = 'ts-diagnostics-picker';

export type PickRound =
    | { kind: 'element'; el: Element }
    | { kind: 'frame'; frame: HTMLIFrameElement }
    | { kind: 'left' }
    | { kind: 'cancel' };

export interface PickRoundOptions {
    /** Iframes that hand the pick off when the pointer enters them. */
    frames?: HTMLIFrameElement[];
    /** End the round when the pointer leaves this document (in-app picker). */
    handBackOnLeave?: boolean;
    tip?: string;
    /** Where the instruction tip sits. @default 'top' */
    tipPosition?: 'top' | 'bottom';
}

/**
 * One round of picking in this document: resolves on a click (element),
 * when the pointer enters a hand-off iframe (frame), when it leaves the
 * document (left, in-app only), or on Esc/timeout (cancel).
 * @param deadline
 * @param options
 */
export const pickRound = (deadline: number, options: PickRoundOptions = {}): Promise<PickRound> => new Promise((done) => {
    const host = document.createElement('div');
    host.id = PICK_HOST_ID;
    const root = host.attachShadow({ mode: 'open' });
    root.innerHTML = `<style>
        .box { position: fixed; pointer-events: none; z-index: 2147483646; border: 2px solid #2770ef;
          background: rgba(39,112,239,.12); border-radius: 3px; transition: all .05s; display: none; }
        .tip { position: fixed; left: 50%; transform: translateX(-50%); z-index: 2147483647;
          background: #1d232f; color: #fff; padding: 8px 14px; border-radius: 999px; pointer-events: none;
          font: 13px -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; }
      </style><div class="box"></div><div class="tip"></div>`;
    const tipEl = root.querySelector('.tip') as HTMLElement;
    tipEl.textContent = options.tip || 'ThoughtSpot Support: click the element you mean (Esc to cancel)';
    tipEl.style[options.tipPosition === 'bottom' ? 'bottom' : 'top'] = '12px';
    document.body.appendChild(host);
    const box = root.querySelector('.box') as HTMLElement;
    let current: Element | null = null;
    const frames = options.frames || [];
    const finish = (result: PickRound) => {
        clearTimeout(timer);
        document.removeEventListener('mousemove', onMove, true);
        document.removeEventListener('click', onClick, true);
        document.removeEventListener('keydown', onKey, true);
        document.documentElement.removeEventListener('mouseleave', onLeave);
        frames.forEach((f) => f.removeEventListener('mouseenter', onEnterFrame));
        host.remove();
        done(result);
    };
    const onMove = (e: MouseEvent) => {
        const el = document.elementFromPoint(e.clientX, e.clientY);
        if (!el || el === host) return;
        current = el;
        const r = el.getBoundingClientRect();
        Object.assign(box.style, {
            display: 'block', left: `${r.left}px`, top: `${r.top}px`, width: `${r.width}px`, height: `${r.height}px`,
        });
    };
    const onClick = (e: MouseEvent) => {
        e.preventDefault();
        e.stopPropagation();
        const el = document.elementFromPoint(e.clientX, e.clientY) || current;
        if (el) finish({ kind: 'element', el });
    };
    const onKey = (e: KeyboardEvent) => {
        if (e.key === 'Escape') finish({ kind: 'cancel' });
    };
    const onLeave = () => finish({ kind: 'left' });
    const onEnterFrame = (e: Event) => finish({ kind: 'frame', frame: e.currentTarget as HTMLIFrameElement });
    const timer = setTimeout(() => finish({ kind: 'cancel' }), Math.max(0, deadline - Date.now()));
    document.addEventListener('mousemove', onMove, true);
    document.addEventListener('click', onClick, true);
    document.addEventListener('keydown', onKey, true);
    if (options.handBackOnLeave) document.documentElement.addEventListener('mouseleave', onLeave);
    frames.forEach((f) => f.addEventListener('mouseenter', onEnterFrame));
});

/** Waits until the pointer leaves `frame` (true) or the deadline passes (false). */
const waitForLeave = (frame: HTMLIFrameElement, deadline: number): Promise<boolean> => new Promise((done) => {
    const onLeave = () => {
        clearTimeout(timer);
        frame.removeEventListener('mouseleave', onLeave);
        done(true);
    };
    const timer = setTimeout(() => {
        frame.removeEventListener('mouseleave', onLeave);
        done(false);
    }, Math.max(0, deadline - Date.now()));
    frame.addEventListener('mouseleave', onLeave);
});

/** A unique-enough CSS selector for an element, for follow-up commands. */
export function selectorFor(el: Element): string {
    const parts: string[] = [];
    let node: Element | null = el;
    while (node && node !== document.documentElement && parts.length < 6) {
        if (node.id) {
            const esc = typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(node.id) : node.id.replace(/([^\w-])/g, '\\$1');
            parts.unshift(`#${esc}`);
            break;
        }
        const tag = node.tagName.toLowerCase();
        const parent: Element | null = node.parentElement;
        const sameTag = parent ? Array.from(parent.children).filter((c) => c.tagName === node!.tagName) : [];
        parts.unshift(sameTag.length > 1 ? `${tag}:nth-of-type(${sameTag.indexOf(node) + 1})` : tag);
        node = parent;
    }
    return parts.join(' > ');
}

export const COMMAND_HANDLERS: Record<string, (args: Record<string, unknown>) => unknown> = {
    /** Styles, box, attributes, matched CSS rules and ancestors of one element. */
    inspect_element: (args) => {
        const matches = resolve(args);
        const index = num(args.index, 0);
        const el = matches[index];
        if (!el) return { found: false, matchCount: matches.length };
        const props = Array.isArray(args.properties) && args.properties.length
            ? (args.properties as unknown[]).map(String).slice(0, 80)
            : DEFAULT_STYLE_PROPS;
        const ancestors: Array<Record<string, unknown>> = [];
        let parent = el.parentElement;
        while (parent && ancestors.length < 12) {
            ancestors.push({
                el: describeElement(parent),
                rect: rectOf(parent),
                styles: stylesOf(parent, ['display', 'position', 'overflow', 'transform', 'zIndex', 'height', 'width']),
            });
            parent = parent.parentElement;
        }
        return {
            found: true,
            matchCount: matches.length,
            element: describeElement(el),
            tag: el.tagName.toLowerCase(),
            attributes: attributesOf(el),
            rect: rectOf(el),
            visible: isVisible(el),
            childCount: el.children.length,
            textLength: (el.textContent || '').trim().length,
            computedStyles: stylesOf(el, props),
            matchedRules: args.includeRules === false ? undefined : matchedRules(el),
            ancestors,
        };
    },
    /** Elements matching a selector, with box and visibility. */
    query_dom: (args) => {
        const matches = resolve(args);
        const limit = Math.min(num(args.limit, 50), 200);
        return {
            matchCount: matches.length,
            elements: matches.slice(0, limit).map((el, i) => ({
                index: i, el: describeElement(el), rect: rectOf(el), visible: isVisible(el), attributes: attributesOf(el),
            })),
        };
    },
    /** Structure under an element (tags, ids, classes, boxes), no text. */
    dom_subtree: (args) => {
        const root = args.selector ? resolve(args)[num(args.index, 0)] : document.body;
        if (!root) return { found: false };
        return { found: true, tree: outline(root, Math.min(num(args.depth, 4), 10), { n: 0 }) };
    },
    /** What is painted at a viewport point, and the stack under it. */
    element_at_point: (args) => {
        const x = num(args.x, window.innerWidth / 2);
        const y = num(args.y, window.innerHeight / 2);
        const stack = document.elementsFromPoint ? document.elementsFromPoint(x, y) : [];
        return {
            x, y, viewport: { width: window.innerWidth, height: window.innerHeight },
            stack: stack.slice(0, 10).map((el) => ({
                el: describeElement(el), rect: rectOf(el), zIndex: window.getComputedStyle(el).zIndex, pointerEvents: window.getComputedStyle(el).pointerEvents,
            })),
        };
    },
    /** Theme and stylesheet inventory: fonts, CSS variables, sheets. */
    page_styles: () => {
        const root = window.getComputedStyle(document.documentElement);
        const variables: Record<string, string> = {};
        const sheets: Array<Record<string, unknown>> = [];
        Array.from(document.styleSheets).forEach((sheet) => {
            let rules: CSSRuleList | null = null;
            try {
                rules = sheet.cssRules;
            } catch (e) {
                rules = null;
            }
            sheets.push({
                href: sheet.href ? redactUrl(sheet.href) : 'inline',
                readable: !!rules,
                ruleCount: rules ? rules.length : null,
                media: sheet.media?.mediaText || undefined,
            });
            if (!rules) return;
            Array.from(rules).forEach((rule) => {
                const style = (rule as CSSStyleRule).style;
                if (!style) return;
                Array.from(style).forEach((prop) => {
                    if (prop.startsWith('--') && Object.keys(variables).length < 300 && !(prop in variables)) {
                        variables[prop] = root.getPropertyValue(prop).trim() || style.getPropertyValue(prop).trim();
                    }
                });
            });
        });
        const fonts: string[] = [];
        if ((document as Document & { fonts?: FontFaceSet }).fonts) {
            (document as Document & { fonts: FontFaceSet }).fonts.forEach((f: FontFace) => {
                if (fonts.length < 50) fonts.push(`${f.family} ${f.weight} ${f.style} (${f.status})`);
            });
        }
        return {
            body: stylesOf(document.body, ['fontFamily', 'fontSize', 'lineHeight', 'color', 'backgroundColor']),
            // The page's declared scheme (CSS color-scheme) and, separately,
            // the visitor's OS/browser preference.
            colorScheme: (root as unknown as Record<string, string>).colorScheme || 'normal',
            userPrefersColorScheme: typeof window.matchMedia === 'function' && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light',
            cssVariables: variables,
            fonts,
            stylesheets: sheets.slice(0, 60),
        };
    },
    /**
     * Maps a stack position (script URL, line, column) to the original file
     * and line via the page's source map, with surrounding source lines.
     */
    source_context: (args) => {
        if (!commandContext) throw new Error('source lookup is not available');
        if (!str(args.url)) throw new Error('url is required (script URL from a stack frame)');
        return sourceContext({
            url: str(args.url),
            line: num(args.line, 1),
            column: num(args.column, 1),
            context: num(args.context, 8),
        }, commandContext.fetch);
    },
    /**
     * The user clicks an element; returns the same details as inspect_element.
     * target 'any' (default) picks across the host page and, when the app
     * supports it, inside the ThoughtSpot iframe: the pick hands off when the
     * pointer enters the embed and back when it leaves.
     */
    pick_element: async (args) => {
        const deadline = Date.now() + Math.min(num(args.timeoutMs, 60000), 120000);
        const target = str(args.target, 'any');
        const ctx = commandContext;
        const frames = target !== 'page' && ctx ? embedFrames(ctx.thoughtSpotHost) : [];
        if (target === 'embed' && !frames.length) throw new Error('no ThoughtSpot iframe on the page');
        while (Date.now() < deadline) {
            const round: PickRound = target === 'embed'
                ? { kind: 'frame', frame: frames[num(args.frame, 0)] || frames[0] }
                : await pickRound(deadline, { frames });
            if (round.kind === 'element') {
                const selector = selectorFor(round.el);
                return {
                    picked: true, target: 'page', selector, ...(COMMAND_HANDLERS.inspect_element({ selector }) as object),
                };
            }
            if (round.kind !== 'frame' || !ctx) return { picked: false, reason: 'cancelled or timed out' };
            const { frame } = round;
            if (!(await embedSupportsDiagnostics(frame, ctx.thoughtSpotHost, ctx.sessionId))) {
                if (target === 'embed') {
                    return { picked: false, target: 'embed', reason: 'this ThoughtSpot version cannot pick inside the embed' };
                }
                // Keep the host picker usable: wait for the pointer to leave the embed.
                if (!(await waitForLeave(frame, deadline))) {
                    return {
                        picked: false,
                        target: 'embed',
                        frame: describeElement(frame),
                        reason: 'pointer stayed in the embed; this ThoughtSpot version cannot pick inside it',
                    };
                }
                continue;
            }
            const remaining = deadline - Date.now();
            const inner = await sendEmbedCommand(
                frame, ctx.thoughtSpotHost, 'pick_element',
                { timeoutMs: remaining, handBackOnLeave: target !== 'embed' }, ctx.sessionId, remaining + 3000,
            ) as Record<string, unknown>;
            if (inner && inner.picked) {
                return {
                    ...inner, picked: true, target: 'embed', frame: describeElement(frame), frameRect: rectOf(frame),
                };
            }
            if (inner && inner.reason === 'left') continue;
            return { picked: false, target: 'embed', reason: inner?.reason || 'cancelled or timed out' };
        }
        return { picked: false, reason: 'timed out' };
    },
    /** Storage keys and sizes (never values). */
    storage_keys: () => {
        const read = (store: Storage | undefined) => {
            if (!store) return [];
            const out: Array<{ key: string; bytes: number }> = [];
            for (let i = 0; i < store.length && out.length < 200; i++) {
                const key = store.key(i) as string;
                out.push({ key: redactText(key), bytes: (store.getItem(key) || '').length });
            }
            return out;
        };
        let local: Array<{ key: string; bytes: number }> = [];
        let session: Array<{ key: string; bytes: number }> = [];
        try {
            local = read(window.localStorage);
            session = read(window.sessionStorage);
        } catch (e) {
            // Storage blocked.
        }
        return {
            localStorage: local,
            sessionStorage: session,
            cookieNames: document.cookie.split(';').map((c) => c.split('=')[0].trim()).filter(Boolean),
        };
    },
    /**
     * Named causes for failures the browser hides from JavaScript (CSP,
     * framing refused, CORS, third-party cookies, sign-in), with confidence
     * and fix. Loaded on demand so the in-app responder stays small.
     */
    diagnose_blocks: async () => {
        if (!commandContext) throw new Error('diagnose is not available');
        const { diagnoseBlocks } = await import('./diagnose');
        return diagnoseBlocks(commandContext);
    },
    /** The live init() config (secrets removed), callback sources, rendered embeds. */
    embed_config: async () => {
        const { embedConfigReport } = await import('./diagnose');
        return embedConfigReport();
    },
    /** Runs the configured sign-in with the user's approval; never returns the token. */
    check_auth: async () => {
        if (!commandContext) throw new Error('check_auth is not available');
        const { checkAuth } = await import('./diagnose');
        return checkAuth(commandContext);
    },
    /** One screenshot of this tab (including the ThoughtSpot iframe), with approval. */
    capture_screenshot: async (args) => {
        const { captureScreenshot } = await import('./screenshot');
        return captureScreenshot(args);
    },
    /** Asks the user to pick (or re-allow) their project folder. */
    project_connect: async (args) => (await import('./project')).projectConnect(args),
    /** Files under a folder of the connected project. */
    project_list: async (args) => (await import('./project')).projectList(args),
    /** One source file (redacted), optionally a line range. */
    project_read: async (args) => (await import('./project')).projectRead(args),
    /** Text or regex search across the project's source files. */
    project_search: async (args) => (await import('./project')).projectSearch(args),
    /** Proposes a change; written only after the user approves the diff. */
    project_write: async (args) => (await import('./project')).projectWrite(args),
    /** Reloads the page after answering; the session continues after the reload. */
    reload_page: () => {
        setTimeout(() => window.location.reload(), 800);
        return { reloading: true, note: 'The session resumes after the reload; read the summary again in a few seconds.' };
    },
};

/**
 * Runs one command. Unknown names and handler errors become `{ error }`.
 * @param command
 */
export async function runCommand(command: InspectCommand): Promise<{ result?: unknown; error?: string }> {
    const args = command.args || {};
    // Read-only commands can also run inside the ThoughtSpot iframe, answered
    // by the app's diagnostics responder (pick_element handles target itself).
    if (args.target === 'embed' && command.name !== 'pick_element'
        && (EMBED_COMMANDS as readonly string[]).includes(command.name)) {
        try {
            const ctx = commandContext;
            const frames = ctx ? embedFrames(ctx.thoughtSpotHost) : [];
            const frame = frames[num(args.frame, 0)];
            if (!ctx || !frame) throw new Error('no ThoughtSpot iframe on the page');
            const { target, frame: _frame, ...rest } = args;
            const result = await sendEmbedCommand(frame, ctx.thoughtSpotHost, command.name, rest, ctx.sessionId, 10000);
            return { result: { target: 'embed', frame: describeElement(frame), ...(result as object) } };
        } catch (e) {
            return { error: String((e as Error)?.message || e) };
        }
    }
    const handler = COMMAND_HANDLERS[command.name];
    if (!handler) return { error: `Unknown command "${command.name}". Allowed: ${Object.keys(COMMAND_HANDLERS).join(', ')}` };
    try {
        return { result: await handler(command.args || {}) };
    } catch (e) {
        return { error: String((e as Error)?.message || e) };
    }
}

export interface CommandPollerOptions {
    endpoint: string;
    sessionId: string;
    fetchImpl: typeof fetch;
    /** Lets commands reach the ThoughtSpot iframe (target: 'embed'). */
    thoughtSpotHost?: string;
}

/**
 * Polls for queued commands while the session is active. Returns `stop`.
 * @param options
 */
export function startCommandPoller(options: CommandPollerOptions): () => void {
    const base = options.endpoint.replace(/\/$/, '');
    commandContext = {
        fetch: options.fetchImpl, thoughtSpotHost: options.thoughtSpotHost || '', sessionId: options.sessionId,
    };
    let stopped = false;
    let busy = false;
    const tick = async () => {
        if (stopped || busy) return;
        busy = true;
        try {
            const res = await options.fetchImpl(
                `${base}/debug-session/commands?sessionId=${encodeURIComponent(options.sessionId)}`,
                { credentials: 'omit' },
            );
            if (!res.ok) return;
            const { commands = [] } = (await res.json()) as { commands?: InspectCommand[] };
            for (const command of commands) {
                const started = performance.now();
                const outcome = await runCommand(command);
                emit('sdk', 'diagnostics.command', outcome.error ? 'warn' : 'info', {
                    command: command.name,
                    ms: Math.round(performance.now() - started),
                    error: outcome.error,
                });
                // text/plain keeps this a simple request (no CORS preflight).
                await options.fetchImpl(`${base}/debug-session/command-result`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'text/plain' },
                    body: JSON.stringify({ sessionId: options.sessionId, commandId: command.id, ...outcome }),
                    credentials: 'omit',
                });
            }
        } catch (e) {
            // Network hiccup: try again next tick.
        } finally {
            busy = false;
        }
    };
    const timer = setInterval(tick, POLL_INTERVAL_MS);
    tick();
    return () => {
        stopped = true;
        commandContext = null;
        clearInterval(timer);
    };
}
