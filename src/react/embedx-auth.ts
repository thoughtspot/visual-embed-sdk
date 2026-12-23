/**
 * EmbedX panel OAuth client.
 *
 * The panel signs the developer in with the same ThoughtSpot OAuth flow the MCP
 * clients use (served by the embed-ai worker: `/register`, `/authorize`,
 * `/token`). It is a public (no-secret) client using PKCE. The flow:
 *
 *   1. ensureClientId()  — dynamic-register a public client once, cache its id.
 *   2. beginSignIn()     — make PKCE + state, open the /authorize popup (where
 *                          the user enters their instance URL and logs in).
 *   3. the popup lands on the callback page, which postMessages { code, state }.
 *   4. completeSignIn()  — verify state, exchange the code at /token for a token.
 *
 * Only the panel (same origin) ever sees the token; it is sent as a bearer on
 * EmbedX calls. No client secret exists, so nothing secret is stored.
 */

const CLIENT_ID_KEY = 'ts-embedx-oauth-client-id';
const TOKEN_KEY = 'ts-embedx-oauth-token';

/**
 * The callback page the popup returns to; served by the worker's static assets
 * at the extensionless path (Cloudflare Assets 307-redirects the `.html` form
 * to this, which would drop the OAuth query params, so register the clean URL).
 */
export const CALLBACK_PATH = '/embedx-callback';

interface PendingAuth {
    state: string;
    codeVerifier: string;
    redirectUri: string;
    /** The origin the OAuth flow ran on (worker origin); where /token lives. */
    authBaseUrl: string;
}

/** Base64url without padding, from bytes. */
function base64url(bytes: Uint8Array): string {
    let str = '';
    bytes.forEach((b) => { str += String.fromCharCode(b); });
    return btoa(str).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function randomString(byteLength = 32): string {
    const bytes = new Uint8Array(byteLength);
    crypto.getRandomValues(bytes);
    return base64url(bytes);
}

/** base64url-encode a UTF-8 string. */
function b64urlEncode(text: string): string {
    return base64url(new TextEncoder().encode(text));
}

/**
 * The OAuth `state`: a random nonce the panel verifies, plus the panel's origin
 * (base64url) so the cross-origin callback page knows exactly which origin to
 * deliver the code to (never '*'). Shape: `<nonce>.<base64url(origin)>`.
 */
function buildState(nonce: string): string {
    return `${nonce}.${b64urlEncode(window.location.origin)}`;
}

async function sha256Base64url(input: string): Promise<string> {
    const data = new TextEncoder().encode(input);
    const digest = await crypto.subtle.digest('SHA-256', data);
    return base64url(new Uint8Array(digest));
}

export function readStoredToken(): string {
    try {
        return window.localStorage.getItem(TOKEN_KEY) ?? '';
    } catch {
        return '';
    }
}

function storeToken(token: string): void {
    try {
        if (token) window.localStorage.setItem(TOKEN_KEY, token);
        else window.localStorage.removeItem(TOKEN_KEY);
    } catch {
        // Not persisted; the developer re-signs in next load.
    }
}

export function clearStoredToken(): void {
    storeToken('');
}

/**
 * Registers a public OAuth client once (dynamic client registration) and caches
 * the client id. `redirectUri` must match what is sent to /authorize and /token.
 */
async function ensureClientId(agentApiUrl: string, redirectUri: string): Promise<string> {
    // Cache the client id keyed by the exact redirect URI it was registered
    // for. A cached id registered with a different redirect URI (e.g. after the
    // auth origin or callback path changed) would make /authorize reject the
    // request with "Invalid redirect URI", so re-register when it differs.
    try {
        const raw = window.localStorage.getItem(CLIENT_ID_KEY);
        if (raw) {
            const parsed = JSON.parse(raw) as { clientId?: string; redirectUri?: string };
            if (parsed.clientId && parsed.redirectUri === redirectUri) return parsed.clientId;
        }
    } catch {
        // Fall through and register afresh.
    }

    const res = await fetch(`${agentApiUrl}/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            client_name: 'EmbedX Panel',
            redirect_uris: [redirectUri],
            token_endpoint_auth_method: 'none',
            grant_types: ['authorization_code'],
            response_types: ['code'],
        }),
    });
    if (!res.ok) throw new Error(`Client registration failed: ${res.status}`);
    const body = (await res.json()) as { client_id?: string };
    if (!body.client_id) throw new Error('Client registration returned no client_id');
    try {
        window.localStorage.setItem(
            CLIENT_ID_KEY,
            JSON.stringify({ clientId: body.client_id, redirectUri }),
        );
    } catch {
        // Not cached; it just registers again next time.
    }
    return body.client_id;
}

/** Reads the cached client id (any redirect URI), for the token exchange. */
function readCachedClientId(): string {
    try {
        const raw = window.localStorage.getItem(CLIENT_ID_KEY);
        if (!raw) return '';
        const parsed = JSON.parse(raw) as { clientId?: string };
        return parsed.clientId ?? '';
    } catch {
        return '';
    }
}

/**
 * Starts sign-in: registers the client (once), builds a PKCE authorize URL and
 * opens it in a popup. Returns the pending state the caller passes to
 * completeSignIn, or null if the sign-in tab was blocked.
 */
export async function beginSignIn(
    agentApiUrl: string,
    authBaseUrl: string = agentApiUrl,
): Promise<PendingAuth | null> {
    // The whole OAuth flow (authorize, the browser-binding cookie, the SAML
    // return to /callback) must stay on ONE origin, or the server's binding
    // cookie check fails and the callback 403s. Run it on `authBaseUrl` (the
    // worker's own origin) and register the redirect_uri there too. Only the
    // final postMessage from the callback page crosses back to the opener.
    const redirectUri = `${authBaseUrl}${CALLBACK_PATH}`;
    const clientId = await ensureClientId(authBaseUrl, redirectUri);
    const nonce = randomString();
    // state carries the panel's origin so the callback delivers the code only
    // to this origin (never '*'); the panel verifies the nonce on return.
    const state = buildState(nonce);
    const codeVerifier = randomString(48);
    const codeChallenge = await sha256Base64url(codeVerifier);

    const authorizeUrl = `${authBaseUrl}/authorize?${new URLSearchParams({
        response_type: 'code',
        client_id: clientId,
        redirect_uri: redirectUri,
        code_challenge: codeChallenge,
        code_challenge_method: 'S256',
        state,
    }).toString()}`;

    // Open sign-in as a full top-level TAB, not a sized popup. The flow leaves
    // for the ThoughtSpot cluster's SAML login and comes back to /callback; the
    // server's browser-binding cookie (SameSite=Lax) only survives that
    // cross-site round-trip in one continuous top-level context — exactly how
    // the MCP clients do it. A feature-stripped popup loses that lineage and
    // the callback 403s. (No width/height => a tab, not a popup.)
    const tab = window.open(authorizeUrl, '_blank');
    if (!tab) return null;
    return { state, codeVerifier, redirectUri, authBaseUrl };
}

/**
 * Exchanges the authorization code (received from the callback popup) for an
 * access token, after verifying the returned state matches. Stores the token.
 */
export async function completeSignIn(
    pending: PendingAuth,
    received: { code: string; state: string },
): Promise<string> {
    if (!received.code || received.state !== pending.state) {
        throw new Error('Sign-in state mismatch');
    }
    const clientId = readCachedClientId();
    // /token lives on the same origin the flow ran on (see beginSignIn).
    const res = await fetch(`${pending.authBaseUrl}/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
            grant_type: 'authorization_code',
            code: received.code,
            code_verifier: pending.codeVerifier,
            client_id: clientId,
            redirect_uri: pending.redirectUri,
        }).toString(),
    });
    if (!res.ok) throw new Error(`Token exchange failed: ${res.status}`);
    const body = (await res.json()) as { access_token?: string };
    if (!body.access_token) throw new Error('Token exchange returned no access_token');
    storeToken(body.access_token);
    return body.access_token;
}
