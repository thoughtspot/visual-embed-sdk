/**
 * Diagnostics responder for the ThoughtSpot app (runs INSIDE the embed
 * iframe). Install it once at app start-up:
 *
 *   import { installDiagnosticsResponder } from '@thoughtspot/visual-embed-sdk/in-app-diagnostics';
 *   installDiagnosticsResponder();
 *
 * The host page's SDK sends read-only diagnostics commands over postMessage
 * during a session the user allowed (see ../embed-bridge.ts). This answers
 * them inside the app's own document, which the host page cannot read:
 * element inspection, DOM structure, theme, and an element picker that hands
 * the pointer back to the host page when it leaves the embed.
 *
 * Safety: only messages from the parent window are accepted (and only from
 * `allowedOrigins` when given); a well-formed session code is required;
 * every command is read-only and returns structure and styles, never text
 * content, chart data or form values; there is no code execution.
 */
import { describeElement } from '../bus';
import {
    COMMAND_HANDLERS, pickRound, selectorFor,
} from '../commands';
import { DIAGNOSTICS_MESSAGE_TYPE } from '../embed-bridge';

export const RESPONDER_VERSION = '2';

const SESSION_ID = /^[A-Z0-9]{4}-[A-Z0-9]{4}$/;

const READ_ONLY = ['inspect_element', 'query_dom', 'dom_subtree', 'element_at_point', 'page_styles'] as const;

export interface ResponderOptions {
    /** Host origins allowed to send commands. Omit to accept the parent window only. */
    allowedOrigins?: string[];
    /** Called for each handled command (e.g. app telemetry). */
    onCommand?: (command: string) => void;
}

/**
 * Attributes that identify app components (viz tiles, filter chips, ...).
 * Collected from the picked element up through its ancestors.
 */
const COMPONENT_ATTRS = /^(data-testid|data-test-id|data-viz-id|data-vizid|data-tile-id|data-block-id|data-component|data-type|role|aria-label)$/i;

/**
 * Nearest identifying attributes from the element up its ancestors, so the
 * agent can tell which part of the Liveboard was picked.
 * @param el
 */
export function componentPath(el: Element): Array<Record<string, string>> {
    const path: Array<Record<string, string>> = [];
    let node: Element | null = el;
    while (node && path.length < 8 && node !== document.documentElement) {
        const attrs: Record<string, string> = {};
        Array.from(node.attributes).forEach((a) => {
            if (COMPONENT_ATTRS.test(a.name)) attrs[a.name] = a.value.slice(0, 120);
        });
        if (Object.keys(attrs).length) path.push({ el: describeElement(node) || '', ...attrs });
        node = node.parentElement;
    }
    return path;
}

const PROBE_COOKIE = 'ts_diag_probe';

/**
 * Cookie access inside the ThoughtSpot iframe: whether the browser lets
 * the app keep cookies in this third-party context. Writes and removes one
 * short-lived probe cookie; never reads other cookies' values.
 */
export async function cookieProbe(): Promise<Record<string, unknown>> {
    const out: Record<string, unknown> = {
        cookieEnabled: navigator.cookieEnabled,
        secureContext: window.isSecureContext,
    };
    const doc = document as Document & { hasStorageAccess?: () => Promise<boolean> };
    if (typeof doc.hasStorageAccess === 'function') {
        try {
            out.hasStorageAccess = await doc.hasStorageAccess();
        } catch (e) {
            out.hasStorageAccess = 'error';
        }
    } else {
        out.hasStorageAccess = 'unsupported';
    }
    try {
        const value = String(Date.now());
        document.cookie = `${PROBE_COOKIE}=${value}; Path=/; Max-Age=30; SameSite=None; Secure`;
        out.cookieWritable = document.cookie.split(';').some((c) => c.trim() === `${PROBE_COOKIE}=${value}`);
        document.cookie = `${PROBE_COOKIE}=; Path=/; Max-Age=0; SameSite=None; Secure`;
    } catch (e) {
        out.cookieWritable = false;
    }
    try {
        out.sessionCookiePresent = document.cookie.split(';').some((c) => /^\s*(JSESSIONID|clientId|userGUID)=/i.test(c));
    } catch (e) {
        out.sessionCookiePresent = 'unknown';
    }
    return out;
}

let picking = false;

/**
 * Picks inside the app. Resolves with the element's details, or
 * `{ picked: false, reason: 'left' }` when the pointer leaves the embed.
 * @param args
 */
export async function pickInApp(args: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (picking) return { picked: false, reason: 'a pick is already in progress' };
    picking = true;
    try {
        const timeoutMs = Math.min(Number(args.timeoutMs) || 60000, 120000);
        const round = await pickRound(Date.now() + timeoutMs, {
            handBackOnLeave: args.handBackOnLeave === true,
            tip: 'ThoughtSpot Support: click the element in this Liveboard (Esc to cancel)',
            // Bottom, so the tip does not cover tile titles.
            tipPosition: 'bottom',
        });
        if (round.kind === 'left') return { picked: false, reason: 'left' };
        if (round.kind !== 'element') return { picked: false, reason: 'cancelled or timed out' };
        const selector = selectorFor(round.el);
        return {
            picked: true,
            selector,
            component: componentPath(round.el),
            ...(COMMAND_HANDLERS.inspect_element({ selector }) as object),
        };
    } finally {
        picking = false;
    }
}

/**
 * Starts answering diagnostics commands from the host page. Returns a
 * function that stops it.
 * @param options
 */
export function installDiagnosticsResponder(options: ResponderOptions = {}): () => void {
    if (typeof window === 'undefined' || window.parent === window) return () => undefined;
    const onMessage = async (event: MessageEvent) => {
        const message = event.data;
        if (!message || message.type !== DIAGNOSTICS_MESSAGE_TYPE) return;
        if (event.source !== window.parent) return;
        if (options.allowedOrigins && !options.allowedOrigins.includes(event.origin)) return;
        const port = event.ports && event.ports[0];
        if (!port) return;
        const { command, args = {}, sessionId } = message.data || {};
        const reply = (body: Record<string, unknown>) => {
            try {
                port.postMessage(body);
            } catch (e) {
                // Host went away.
            }
        };
        if (!SESSION_ID.test(String(sessionId || ''))) {
            reply({ error: 'no consented diagnostics session' });
            return;
        }
        options.onCommand?.(String(command));
        try {
            if (command === 'ping') {
                reply({ result: { version: RESPONDER_VERSION, commands: ['ping', 'pick_element', 'cookie_probe', ...READ_ONLY] } });
            } else if (command === 'cookie_probe') {
                reply({ result: await cookieProbe() });
            } else if (command === 'pick_element') {
                reply({ result: await pickInApp(args) });
            } else if ((READ_ONLY as readonly string[]).includes(command)) {
                reply({ result: await COMMAND_HANDLERS[command](args) });
            } else {
                reply({ error: `unknown command "${command}"` });
            }
        } catch (e) {
            reply({ error: String((e as Error)?.message || e) });
        }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
}
