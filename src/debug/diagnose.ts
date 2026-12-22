/**
 * Turns the session's evidence into named causes, for the failures the
 * browser hides from JavaScript: CSP blocks, framing refusals, CORS
 * rejections, blocked third-party cookies and failed sign-in.
 *
 * DevTools shows these as console lines the page cannot read. Instead this
 * combines signals the page can see (CSP violation events, network calls
 * that failed without a status, embed events, the iframe's load event, the
 * in-app cookie probe) into findings with a confidence and a fix.
 */
import { getBufferedEvents } from './bus';
import { redactText, redactUrl, redactValue } from './redact';
import { DebugEvent } from './types';
import { embedFrames, embedSupportsDiagnostics, sendEmbedCommand } from './embed-bridge';
import { showActionPrompt } from './action-prompt';
import { getEmbedConfig } from '../embed/embedConfig';
import { version as sdkVersion } from '../utils/sdk-version';

export type Confidence = 'confirmed' | 'likely' | 'possible';

export interface Finding {
    id: string;
    severity: 'error' | 'warn' | 'info';
    confidence: Confidence;
    title: string;
    evidence: string[];
    fix?: string;
}

const originOf = (url: string): string => {
    try {
        return new URL(url, window.location.href).origin;
    } catch (e) {
        return '';
    }
};

const ofType = (events: DebugEvent[], type: string) => events.filter((e) => e.type === type);

const embedEventNames = (events: DebugEvent[]): Set<string> => new Set(
    ofType(events, 'embed.event').map((e) => String(e.data.event)),
);

const CSP_FIXES: Record<string, (cluster: string) => string> = {
    'frame-src': (c) => `Add ${c} to frame-src (or child-src) in your page's Content-Security-Policy.`,
    'child-src': (c) => `Add ${c} to frame-src (or child-src) in your page's Content-Security-Policy.`,
    'connect-src': (c) => `Add ${c} to connect-src in your page's Content-Security-Policy.`,
    'script-src': () => 'Allow the blocked script in script-src of your page\'s Content-Security-Policy.',
    'script-src-elem': () => 'Allow the blocked script in script-src of your page\'s Content-Security-Policy.',
    'style-src': () => 'Allow the blocked stylesheet in style-src of your page\'s Content-Security-Policy.',
    'img-src': (c) => `Add ${c} to img-src in your page's Content-Security-Policy.`,
    'font-src': (c) => `Add ${c} to font-src in your page's Content-Security-Policy.`,
};

/**
 * Pure rule set over buffered events. Exported for tests.
 * @param events
 * @param ctx
 */
export function analyseEvents(
    events: DebugEvent[],
    ctx: {
        pageOrigin: string;
        pageProtocol: string;
        thoughtSpotHost: string;
        authEndpoint?: string;
        authType?: string;
        embedResponds?: boolean | null;
        cookieProbe?: Record<string, unknown> | null;
        /** From the ThoughtSpot app: settings compared with this page's origin. */
        clusterSettings?: Record<string, unknown> | null;
        /** From the cluster: CSP violations reported for this page's origin. */
        cspReports?: Array<Record<string, unknown>> | null;
    },
): Finding[] {
    const findings: Finding[] = [];
    const cluster = originOf(ctx.thoughtSpotHost);
    const names = embedEventNames(events);

    // Mixed content: an https page cannot frame or call an http cluster.
    if (ctx.pageProtocol === 'https:' && cluster.startsWith('http:')) {
        findings.push({
            id: 'mixed-content',
            severity: 'error',
            confidence: 'confirmed',
            title: 'The page is https but thoughtSpotHost is http',
            evidence: [`page ${ctx.pageOrigin}`, `thoughtSpotHost ${cluster}`],
            fix: 'Use the https URL of the ThoughtSpot cluster in init({ thoughtSpotHost }).',
        });
    }

    // init() and render order.
    const inits = ofType(events, 'init');
    const renders = ofType(events, 'embed.render');
    if (renders.some((r) => r.data.initCalled === false)) {
        findings.push({
            id: 'render-before-init',
            severity: 'error',
            confidence: 'confirmed',
            title: 'An embed rendered before init() was called',
            evidence: renders.filter((r) => r.data.initCalled === false).map((r) => `${r.data.embedType} render #${r.data.renderCount}`),
            fix: 'Call init() once, before creating or rendering any embed (for example at app start-up).',
        });
    }
    const initCount = Math.max(0, ...inits.map((i) => Number(i.data.initCount) || 0));
    if (initCount > 1) {
        findings.push({
            id: 'multiple-init',
            severity: 'warn',
            confidence: 'confirmed',
            title: `init() was called ${initCount} times`,
            evidence: ['Each init() resets authentication and can reload embeds.'],
            fix: 'Call init() once per page load, outside components that re-render (React StrictMode runs effects twice in development).',
        });
    }

    // Host page CSP: exact, from securitypolicyviolation events.
    const seenCsp = new Set<string>();
    ofType(events, 'csp-violation').forEach((e) => {
        const directive = String(e.data.directive || '');
        const blocked = String(e.data.blockedURI || '');
        const key = `${directive}|${originOf(blocked) || blocked}`;
        if (seenCsp.has(key)) return;
        seenCsp.add(key);
        const isCluster = !!cluster && originOf(blocked) === cluster;
        findings.push({
            id: `host-csp-${directive}`,
            severity: isCluster ? 'error' : 'warn',
            confidence: 'confirmed',
            title: `Your page's CSP (${directive}) blocked ${isCluster ? 'ThoughtSpot' : blocked || 'a resource'}`,
            evidence: [`directive ${directive}`, `blocked ${blocked}`, `disposition ${e.data.disposition}`],
            fix: (CSP_FIXES[directive] || (() => `Allow ${blocked} in ${directive} of your page's Content-Security-Policy.`))(cluster || blocked),
        });
    });

    // Framing refused by the cluster (frame-ancestors / X-Frame-Options).
    // The browser reports this only to the framed document, so it is
    // inferred: the iframe loaded, yet nothing ever answered from inside it.
    const frameLoads = ofType(events, 'embed-iframe-load');
    const timeouts = ofType(events, 'embed.load-timeout');
    const heardFromApp = names.size > 0 || ctx.embedResponds === true;
    const hostFrameBlocked = findings.some((f) => f.id === 'host-csp-frame-src' || f.id === 'host-csp-child-src');
    const framingReports = (ctx.cspReports || []).filter((r) => r.directive === 'frame-ancestors');
    if (framingReports.length) {
        findings.push({
            id: 'cluster-refuses-framing',
            severity: 'error',
            confidence: 'confirmed',
            title: 'The ThoughtSpot cluster refused to be framed by this page (frame-ancestors)',
            evidence: framingReports.slice(0, 3).map((r) => `${r.count}× on ${r.document_path || 'a ThoughtSpot page'}, last ${new Date(Number(r.last_seen_ms)).toISOString()}`),
            fix: `In ThoughtSpot, Develop > Customizations > Security settings: add ${ctx.pageOrigin} to "CSP visual embed hosts".`,
        });
    } else if (!heardFromApp && !hostFrameBlocked && (timeouts.length || frameLoads.length) && renders.length) {
        findings.push({
            id: 'cluster-refuses-framing',
            severity: 'error',
            confidence: frameLoads.length && timeouts.length ? 'likely' : 'possible',
            title: 'The ThoughtSpot cluster appears to refuse being framed by this page',
            evidence: [
                frameLoads.length ? 'the iframe fired its load event' : 'no iframe load event seen',
                timeouts.length ? `no embed load event within ${timeouts[0].data.timeoutMs} ms` : 'no load timeout recorded',
                'no message ever arrived from inside the iframe',
            ],
            fix: `In ThoughtSpot, Develop > Customizations > Security settings: add ${ctx.pageOrigin} to "CSP visual embed hosts" (frame-ancestors). The console shows "Refused to frame … because an ancestor violates … frame-ancestors" if this is the cause.`,
        });
    }

    // The cluster's own settings, compared by the ThoughtSpot app.
    const settings = ctx.clusterSettings;
    const check = (key: string) => (settings?.[key] || {}) as { allowed?: boolean | string; entries?: string[] };
    if (settings && settings.available === true) {
        const cors = check('cors');
        if (cors.allowed === false) {
            findings.push({
                id: 'cluster-cors-not-allowed',
                severity: 'error',
                confidence: 'confirmed',
                title: `${ctx.pageOrigin} is not in the cluster's CORS whitelisted domains`,
                evidence: [`CORS whitelisted domains: ${(cors.entries || []).join(', ') || '(none)'}`],
                fix: `In ThoughtSpot, Develop > Customizations > Security settings: add ${new URL(ctx.pageOrigin).host} to "CORS whitelisted domains". API calls from this page to ThoughtSpot fail until then.`,
            });
        }
        const saml = check('samlRedirect');
        const authType = String(ctx.authType || '');
        if (saml.allowed === false && /SSO|SAML|OIDC/i.test(authType)) {
            findings.push({
                id: 'saml-redirect-not-allowed',
                severity: 'error',
                confidence: 'confirmed',
                title: `${ctx.pageOrigin} is not in the cluster's SAML redirect domains`,
                evidence: [`authType ${authType}`, `SAML redirect domains: ${(saml.entries || []).join(', ') || '(none)'}`],
                fix: `In ThoughtSpot, Develop > Customizations > Security settings: add ${new URL(ctx.pageOrigin).host} to "SAML redirect domains".`,
            });
        }
    } else if (settings && settings.available === false) {
        findings.push({
            id: 'cluster-settings-unavailable',
            severity: 'info',
            confidence: 'confirmed',
            title: 'Could not read the cluster\'s security settings to check this page\'s origin',
            evidence: [String(settings.reason || '')],
        });
    }

    // Network calls to the cluster or the token endpoint.
    const network = ofType(events, 'network');
    const authOrigin = ctx.authEndpoint ? originOf(ctx.authEndpoint) : '';
    const clusterFailures = network.filter((e) => e.data.toCluster && e.data.status === 0);
    if (clusterFailures.length && !findings.some((f) => f.id === 'cluster-cors-not-allowed')) {
        findings.push({
            id: 'cluster-cors',
            severity: 'error',
            confidence: 'likely',
            title: 'Calls to ThoughtSpot failed without a response (typical of CORS)',
            evidence: clusterFailures.slice(0, 5).map((e) => `${e.data.method} ${e.data.url}: ${e.data.error || 'no status'}`),
            fix: `In ThoughtSpot, Develop > Customizations > Security settings: add ${ctx.pageOrigin} to "CORS whitelisted domains". If that is already set, check for a proxy, VPN or ad blocker.`,
        });
    }
    const clusterAuthErrors = network.filter((e) => e.data.toCluster && (e.data.status === 401 || e.data.status === 403));
    if (clusterAuthErrors.length) {
        findings.push({
            id: 'cluster-auth-rejected',
            severity: 'error',
            confidence: 'confirmed',
            title: 'ThoughtSpot rejected requests as unauthenticated or forbidden',
            evidence: clusterAuthErrors.slice(0, 5).map((e) => `${e.data.method} ${e.data.url} → ${e.data.status}`),
            fix: 'Check the token (expired, wrong user, wrong org) or the user\'s access to the object.',
        });
    }
    if (authOrigin) {
        const tokenCalls = network.filter((e) => originOf(String(e.data.url)) === authOrigin
            && String(e.data.url).startsWith(redactUrl(ctx.authEndpoint as string).split('?')[0]));
        const failed = tokenCalls.filter((e) => e.data.status === 0 || Number(e.data.status) >= 400);
        if (failed.length) {
            findings.push({
                id: 'auth-endpoint-failed',
                severity: 'error',
                confidence: 'confirmed',
                title: 'Your authEndpoint (token service) failed',
                evidence: failed.slice(0, 5).map((e) => `${e.data.method} ${e.data.url} → ${e.data.status || e.data.error}`),
                fix: 'Fix the token service: it must return the ThoughtSpot token as plain text.',
            });
        }
    }

    // Embed events reported by the app.
    if (names.has('noCookieAccess')) {
        findings.push({
            id: 'third-party-cookies-blocked',
            severity: 'error',
            confidence: 'confirmed',
            title: 'The browser blocks ThoughtSpot\'s cookies in this iframe (third-party cookies)',
            evidence: ['embed event noCookieAccess'],
            fix: 'Use authType: AuthType.TrustedAuthTokenCookieless, or serve ThoughtSpot from a subdomain of your app\'s domain so its cookies are first-party.',
        });
    }
    if (names.has('ThoughtspotAuthFailure') || names.has('AuthFailure')) {
        findings.push({
            id: 'auth-failure',
            severity: 'error',
            confidence: 'confirmed',
            title: 'ThoughtSpot reported a sign-in failure',
            evidence: ['embed event ThoughtspotAuthFailure'],
            fix: 'Run check_auth to test the configured sign-in, then compare authType with the cluster\'s authentication setup.',
        });
    }
    ofType(events, 'embed.event').filter((e) => e.data.event === 'Error').slice(0, 3).forEach((e, i) => {
        findings.push({
            id: `embed-error-${i}`,
            severity: 'error',
            confidence: 'confirmed',
            title: `ThoughtSpot reported an error: ${e.data.errorType || e.data.code || 'unknown'}`,
            evidence: [String(e.data.message || '')].filter(Boolean),
        });
    });

    // Cookie probe from inside the iframe.
    const probe = ctx.cookieProbe;
    if (probe && probe.cookieWritable === false) {
        findings.push({
            id: 'iframe-cookies-unavailable',
            severity: 'error',
            confidence: 'confirmed',
            title: 'Cookies cannot be set inside the ThoughtSpot iframe',
            evidence: Object.entries(probe).map(([k, v]) => `${k}: ${String(v)}`),
            fix: 'Use authType: AuthType.TrustedAuthTokenCookieless, or put ThoughtSpot on a subdomain of your app\'s domain.',
        });
    }

    // Layout.
    const collapsed = ofType(events, 'embed-layout').filter((e) => e.data.state === 'collapsed');
    if (collapsed.length) {
        findings.push({
            id: 'embed-collapsed',
            severity: 'error',
            confidence: 'confirmed',
            title: 'The embed\'s iframe has no height or width',
            evidence: collapsed.slice(0, 3).map((e) => `${e.data.iframe} ${e.data.width}x${e.data.height}`),
            fix: 'Give the container an explicit height (for example height: 100vh or a fixed px value), or use fullHeight: true for Liveboards.',
        });
    }
    if (renders.some((r) => (r.data.container as Record<string, unknown> | null)?.rendersBox === false)) {
        findings.push({
            id: 'container-hidden',
            severity: 'error',
            confidence: 'confirmed',
            title: 'The embed\'s container was hidden (display: none) when it rendered',
            evidence: renders.filter((r) => (r.data.container as Record<string, unknown> | null)?.rendersBox === false)
                .map((r) => String((r.data.container as Record<string, unknown>).element)),
            fix: 'Render the embed after its container is visible, or use preRender / lazy loading.',
        });
    }
    const removed = ofType(events, 'embed-removed');
    if (removed.length > 1) {
        findings.push({
            id: 'embed-remounted',
            severity: 'warn',
            confidence: 'confirmed',
            title: `The embed iframe was removed ${removed.length} times`,
            evidence: removed.slice(0, 3).map((e) => `removed from ${e.data.removedFrom}`),
            fix: 'The component that holds the embed is unmounting; keep the embed instance stable (useRef / memoised props).',
        });
    }
    const order: Record<Confidence, number> = { confirmed: 0, likely: 1, possible: 2 };
    return findings.sort((a, b) => (a.severity === b.severity ? order[a.confidence] - order[b.confidence] : a.severity === 'error' ? -1 : 1));
}

/**
 * CSP violations the cluster received for this page's origin (callosum
 * /diagnostics/csp-reports, ADMINISTRATION or DEVELOPER). Best effort: it
 * needs a signed-in ThoughtSpot session in this browser and CORS for this
 * origin; null when unavailable.
 * @param thoughtSpotHost
 * @param fetchImpl
 */
export async function fetchCspReports(
    thoughtSpotHost: string,
    fetchImpl: typeof fetch = window.fetch.bind(window),
): Promise<Array<Record<string, unknown>> | null> {
    const host = originOf(thoughtSpotHost);
    if (!host) return null;
    try {
        const res = await withTimeout(fetchImpl(
            `${host}/callosum/v1/diagnostics/csp-reports?origin=${encodeURIComponent(window.location.origin)}&directive=frame-ancestors`,
            { credentials: 'include', headers: { Accept: 'application/json' } },
        ), 5000, 'csp reports');
        if (!res.ok) return null;
        const body = await res.json() as { reports?: Array<Record<string, unknown>> };
        return Array.isArray(body.reports) ? body.reports : null;
    } catch (e) {
        return null;
    }
}

/**
 * `diagnose_blocks`: findings for the current page, including the in-app
 * cookie probe when the ThoughtSpot version supports it.
 * @param ctx
 * @param ctx.thoughtSpotHost
 * @param ctx.sessionId
 */
export async function diagnoseBlocks(ctx: { thoughtSpotHost: string; sessionId: string; fetch?: typeof fetch }): Promise<Record<string, unknown>> {
    const config = getEmbedConfig();
    const frames = embedFrames(ctx.thoughtSpotHost);
    let embedResponds: boolean | null = null;
    let cookieProbe: Record<string, unknown> | null = null;
    let clusterSettings: Record<string, unknown> | null = null;
    if (frames[0]) {
        embedResponds = await embedSupportsDiagnostics(frames[0], ctx.thoughtSpotHost, ctx.sessionId);
        if (embedResponds) {
            const ask = (command: string) => sendEmbedCommand(frames[0], ctx.thoughtSpotHost, command, {}, ctx.sessionId, 8000)
                .then((r) => r as Record<string, unknown>, () => null);
            [cookieProbe, clusterSettings] = await Promise.all([ask('cookie_probe'), ask('cluster_settings')]);
        }
    }
    const cspReports = embedResponds ? null : await fetchCspReports(ctx.thoughtSpotHost, ctx.fetch);
    const findings = analyseEvents(getBufferedEvents(), {
        pageOrigin: window.location.origin,
        pageProtocol: window.location.protocol,
        thoughtSpotHost: ctx.thoughtSpotHost,
        authEndpoint: config.authEndpoint,
        authType: String(config.authType || ''),
        embedResponds,
        cookieProbe,
        clusterSettings,
        cspReports,
    });
    return {
        pageOrigin: window.location.origin,
        thoughtSpotHost: ctx.thoughtSpotHost,
        embedFrames: frames.length,
        inAppDiagnostics: embedResponds,
        cookieProbe,
        clusterSettings,
        cspReports,
        findings,
        note: findings.length
            ? 'confirmed = seen directly; likely/possible = inferred from what the browser lets the page see.'
            : 'No blocking cause found in the recorded evidence.',
    };
}

const MAX_SOURCE_CHARS = 4000;

/**
 * Source of a function the customer passed to the SDK, redacted.
 * @param fn
 */
export function functionSource(fn: unknown): Record<string, unknown> | undefined {
    if (typeof fn !== 'function') return undefined;
    let src = '';
    try {
        src = Function.prototype.toString.call(fn);
    } catch (e) {
        return { available: false };
    }
    if (src.includes('[native code]')) return { available: false, reason: 'native or bound function' };
    const lines = src.split('\n');
    const minified = lines.length < 3 && src.length > 400;
    return {
        available: true,
        minified,
        source: redactText(src).slice(0, MAX_SOURCE_CHARS),
        truncated: src.length > MAX_SOURCE_CHARS || undefined,
    };
}

/**
 * `embed_config`: the live init() config (secrets removed), the source of
 * the customer's callbacks, and the embeds rendered so far.
 */
export function embedConfigReport(): Record<string, unknown> {
    const config = getEmbedConfig() as unknown as Record<string, unknown>;
    const functions: Record<string, unknown> = {};
    Object.keys(config).forEach((key) => {
        const src = functionSource(config[key]);
        if (src) functions[key] = src;
    });
    const renders = ofType(getBufferedEvents(), 'embed.render').slice(-10).map((r) => ({
        embedId: r.data.embedId,
        embedType: r.data.embedType,
        renderCount: r.data.renderCount,
        viewConfig: r.data.viewConfig,
        container: r.data.container,
    }));
    return {
        sdkVersion,
        initCalled: Object.keys(config).length > 0,
        config: redactValue(config),
        functions,
        embeds: renders,
    };
}

const decodeJwtTimes = (token: string): Record<string, unknown> | undefined => {
    const parts = token.split('.');
    if (parts.length !== 3) return undefined;
    try {
        const json = JSON.parse(atob(parts[1].replace(/-/g, '+').replace(/_/g, '/')));
        const out: Record<string, unknown> = {};
        if (typeof json.exp === 'number') {
            out.expiresAt = new Date(json.exp * 1000).toISOString();
            out.expired = json.exp * 1000 < Date.now();
        }
        if (typeof json.iat === 'number') out.issuedAt = new Date(json.iat * 1000).toISOString();
        return out;
    } catch (e) {
        return undefined;
    }
};

const withTimeout = <T>(p: Promise<T>, ms: number, what: string): Promise<T> => new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`${what} did not finish within ${ms / 1000}s`)), ms);
    p.then((v) => {
        clearTimeout(t);
        resolve(v);
    }, (e) => {
        clearTimeout(t);
        reject(e);
    });
});

/**
 * `check_auth`: runs the page's configured sign-in pieces, with the user's
 * approval, and reports what happened. The token itself never leaves the
 * page: only its shape, expiry and whether ThoughtSpot accepts it.
 * @param ctx
 * @param ctx.thoughtSpotHost
 * @param ctx.fetch
 */
export async function checkAuth(ctx: { thoughtSpotHost: string; fetch: typeof fetch }): Promise<Record<string, unknown>> {
    const config = getEmbedConfig();
    const authType = String(config.authType || '');
    const host = originOf(ctx.thoughtSpotHost);
    const sessionUrl = `${host}/api/rest/2.0/auth/session/user`;
    const usesToken = typeof config.getAuthToken === 'function' || !!config.authEndpoint;

    const approval = await showActionPrompt({
        title: 'Test sign-in to ThoughtSpot?',
        body: usesToken
            ? 'ThoughtSpot Support wants to request a token from your app\'s sign-in code and check that ThoughtSpot accepts it. The token is not shared.'
            : 'ThoughtSpot Support wants to check whether this browser has a ThoughtSpot session.',
        allowLabel: 'Run test',
    });
    if (!approval.allowed) return { ran: false, reason: approval.reason };

    const report: Record<string, unknown> = { ran: true, authType, thoughtSpotHost: host };
    if (usesToken) {
        const started = performance.now();
        let token: unknown;
        try {
            if (typeof config.getAuthToken === 'function') {
                report.tokenSource = 'getAuthToken()';
                token = await withTimeout(Promise.resolve(config.getAuthToken()), 15000, 'getAuthToken()');
            } else {
                report.tokenSource = `authEndpoint ${redactUrl(config.authEndpoint as string)}`;
                const res = await withTimeout(ctx.fetch(config.authEndpoint as string), 15000, 'authEndpoint');
                report.authEndpointStatus = res.status;
                token = await res.text();
            }
        } catch (e) {
            report.tokenError = redactText(String((e as Error)?.message || e));
            return report;
        } finally {
            report.tokenMs = Math.round(performance.now() - started);
        }
        if (typeof token !== 'string' || !token.trim()) {
            report.token = { ok: false, problem: `returned ${typeof token === 'string' ? 'an empty string' : typeof token}, expected a token string` };
            return report;
        }
        const trimmed = token.trim();
        report.token = {
            ok: true,
            length: trimmed.length,
            looksLikeJson: /^[{[]/.test(trimmed),
            looksLikeHtml: /^</.test(trimmed),
            jwt: decodeJwtTimes(trimmed),
        };
        try {
            const res = await withTimeout(ctx.fetch(sessionUrl, {
                headers: { Authorization: `Bearer ${trimmed}`, Accept: 'application/json' },
                credentials: 'omit',
            }), 15000, 'ThoughtSpot session check');
            report.clusterAcceptsToken = res.status === 200;
            report.clusterStatus = res.status;
        } catch (e) {
            report.clusterStatus = 0;
            report.clusterError = redactText(String((e as Error)?.message || e));
            report.hint = 'No response at all usually means CORS: add this page\'s origin to the cluster\'s CORS whitelisted domains.';
        }
        return report;
    }
    try {
        const res = await withTimeout(ctx.fetch(sessionUrl, {
            credentials: 'include', headers: { Accept: 'application/json' },
        }), 15000, 'ThoughtSpot session check');
        report.cookieSession = res.status === 200 ? 'signed in' : `status ${res.status}`;
    } catch (e) {
        report.cookieSession = 'no response';
        report.clusterError = redactText(String((e as Error)?.message || e));
        report.hint = 'No response usually means CORS (origin not whitelisted) or the cluster blocks credentialed requests from this origin.';
    }
    return report;
}
