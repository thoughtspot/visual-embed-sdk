import { getAuthenticationToken, getCacheAuthToken } from '../authToken';
import { getEmbedConfig } from '../embed/embedConfig';
import { AuthType } from '../types';

/**
 * Client for an agent hosted on ThoughtSpot's base agent service (the
 * `agents` repo), reached through the cluster at
 * `{thoughtSpotHost}/agents/v1/agents/{agentId}/…`.
 *
 * The cluster's nginx authenticates every `/agents` request (cookie or
 * bearer) and stamps the caller's identity, so the panel sends no tenant,
 * org or user ids. A bearer token is always sent as well: the proxy derives
 * `x-ba-ts-token` only from an inbound bearer, and the agent's MCP server
 * (Spotter Code) authenticates with that token — a cookie-only request would
 * reach the agent with no way to call the cluster.
 *
 * The server keeps the conversation, so each turn sends only the new message.
 * The base agent's ADK event stream is translated into the panel's own event
 * shape (`AgentStreamEvent`), so the panel's rendering does not depend on it.
 */

export const DEFAULT_AGENT_ID = 'spottercode';

/**
 * The spottercode surface for the panel: adds the browser rules to its prompt
 * (agents repo, docs/SPOTTERCODE.md).
 */
export const EMBEDX_SURFACE = 'embedx';

/** The base agent session object type that mounts spottercode's browser tools. */
export const EMBEDX_OBJECT_TYPE = 'embedx';

/** Identity sent to a directly-called agents proxy (local dev). */
export const DEFAULT_LOCAL_FUID = 'local.0.embedx-dev';

export type AgentStreamEvent =
    | { type: 'text'; content: string; replace?: boolean }
    | { type: 'tool-start'; toolName: string; toolCallId: string; input?: unknown }
    | { type: 'tool-result'; toolName: string; toolCallId: string }
    | { type: 'error'; message: string };

interface RawPart {
    text?: string;
    thought?: boolean;
    function_call?: { id?: string; name?: string; args?: unknown };
    function_response?: { id?: string; name?: string };
}

interface RawEvent {
    id?: string;
    /**
     * Set when the turn failed in the agent, e.g. `RateLimitError` from the LLM gateway.
     */
    error_code?: string;
    error_message?: string;
    author?: string;
    partial?: boolean;
    content?: { parts?: RawPart[] };
}

interface Envelope {
    result?: { raw_event?: RawEvent; error?: { code?: number; message?: string } };
    error?: { message?: string };
}

const trimSlash = (s: string) => s.replace(/\/+$/, '');

/**
 * Splits an SSE buffer into complete events. Unlike a `data: `-prefix filter,
 * this copes with the `id:` line the proxy puts before each event, CRLF line
 * endings and multi-line `data:` fields.
 */
export function parseSseBuffer(buffer: string): { data: string[]; rest: string } {
    const normalized = buffer.replace(/\r\n/g, '\n');
    const blocks = normalized.split('\n\n');
    const rest = blocks.pop() ?? '';
    const data = blocks
        .map((block) => block
            .split('\n')
            .filter((line) => line.startsWith('data:'))
            .map((line) => line.slice(5).replace(/^ /, ''))
            .join('\n'))
        .filter((d) => d && d !== '[DONE]');
    return { data, rest };
}

/** A readable line for an agent-side failure, keeping the code for debugging. */
export function describeAgentError(code?: string, message?: string): string {
    if (code === 'RateLimitError' || /\b429\b|rate limit/i.test(message ?? '')) {
        return 'The agent hit its LLM rate limit, so this turn could not run. Try again in a minute. '
            + `(${code ?? 'RateLimitError'}: ${message ?? 'rate limit exceeded'})`;
    }
    return `The agent failed: ${code ?? 'error'}${message ? ` — ${message}` : ''}`;
}

/**
 * Turns base agent events into panel events. Text arrives as `partial`
 * deltas, then once more in full as a final event; the final copy replaces
 * the partials it repeats, so nothing renders twice.
 */
export class EventTranslator {
    private committed = '';

    private pending = '';

    private seen = new Set<string>();

    /** The answer so far, partials included. */
    get text(): string {
        return this.committed + this.pending;
    }

    translate(envelope: Envelope): AgentStreamEvent[] {
        if (envelope.error) {
            return [{ type: 'error', message: envelope.error.message ?? 'Unknown agent error' }];
        }
        const err = envelope.result?.error;
        if (err) {
            const message = err.code === 409 || err.message === 'session_busy'
                ? 'This conversation is busy with another response. Try again in a moment.'
                : err.message ?? 'Unknown agent error';
            return [{ type: 'error', message }];
        }
        const ev = envelope.result?.raw_event;
        if (!ev) return [];
        // A resumed stream may replay events already applied.
        if (ev.id) {
            if (this.seen.has(ev.id)) return [];
            this.seen.add(ev.id);
        }
        // Title generation is session bookkeeping, not part of the answer.
        if (ev.author === 'TitleGenerator') return [];
        // A failed turn arrives as an ordinary event carrying the error, not
        // as an error envelope; without this the panel just went quiet.
        if (ev.error_code || ev.error_message) {
            return [{ type: 'error', message: describeAgentError(ev.error_code, ev.error_message) }];
        }

        const out: AgentStreamEvent[] = [];
        const before = this.text;
        let finalText = '';
        let sawFinalText = false;
        (ev.content?.parts ?? []).forEach((part) => {
            if (part.function_call) {
                out.push({
                    type: 'tool-start',
                    toolName: part.function_call.name ?? 'tool',
                    toolCallId: part.function_call.id ?? '',
                    input: part.function_call.args,
                });
            } else if (part.function_response) {
                out.push({
                    type: 'tool-result',
                    toolName: part.function_response.name ?? 'tool',
                    toolCallId: part.function_response.id ?? '',
                });
            } else if (typeof part.text === 'string' && !part.thought) {
                if (ev.partial) {
                    this.pending += part.text;
                } else {
                    finalText += part.text;
                    sawFinalText = true;
                }
            }
        });
        if (sawFinalText) {
            this.committed += finalText;
            this.pending = '';
        }
        const after = this.text;
        if (after !== before) {
            // The panel appends text, so send only what changed. A final event
            // normally equals the partials it replaces; when it differs, the
            // whole answer is re-sent as a replacement.
            if (after.startsWith(before)) {
                out.unshift({ type: 'text', content: after.slice(before.length) });
            } else {
                out.unshift({ type: 'text', content: after, replace: true });
            }
        }
        return out;
    }

    /** Called when the stream closes: keeps any partial text not yet confirmed. */
    flush(): void {
        this.committed += this.pending;
        this.pending = '';
    }
}

/**
 * Gets a ThoughtSpot bearer token for the signed-in user. Cookieless trusted
 * auth already has one; otherwise the cached token is used, or the current
 * session's token is fetched with the session cookie.
 */
export async function resolveBearerToken(host: string): Promise<string | undefined> {
    const config = getEmbedConfig();
    if (config?.authType === AuthType.TrustedAuthTokenCookieless) {
        return getAuthenticationToken(config);
    }
    const cached = getCacheAuthToken();
    if (cached) return cached;
    try {
        const res = await fetch(`${host}/api/rest/2.0/auth/session/token`, {
            method: 'GET',
            credentials: 'include',
            headers: { Accept: 'application/json' },
        });
        if (!res.ok) return undefined;
        const body = await res.json();
        return typeof body?.token === 'string' ? body.token : undefined;
    } catch {
        return undefined;
    }
}

export interface BaseAgentClientOptions {
    /** ThoughtSpot cluster URL. Defaults to `thoughtSpotHost` from `init()`. */
    host?: string;
    /** Agent id, key or directory name on the base agent service. */
    agentId?: string;
    /**
     * Agents proxy base URL to call directly, skipping the cluster. Defaults
     * to `debugAgent.serviceUrl` from `init()`.
     */
    serviceUrl?: string;
    /** Identity for a directly-called proxy. Defaults to `debugAgent.fuid`. */
    fuid?: string;
}

export class BaseAgentClient {
    private sessionId: string | null = null;

    private readonly opts: BaseAgentClientOptions;

    constructor(opts: BaseAgentClientOptions = {}) {
        this.opts = opts;
    }

    private get config() {
        return getEmbedConfig()?.debugAgent;
    }

    private get agentId(): string {
        return this.opts.agentId ?? this.config?.agentId ?? DEFAULT_AGENT_ID;
    }

    /** The ThoughtSpot cluster: where tokens come from and what the agent operates on. */
    private get host(): string {
        return trimSlash(this.opts.host ?? getEmbedConfig()?.thoughtSpotHost ?? '');
    }

    /**
     * Set when calling an agents proxy directly (local dev) rather than through the
     * cluster.
     */
    private get serviceUrl(): string | undefined {
        const url = this.opts.serviceUrl ?? this.config?.serviceUrl;
        return url ? trimSlash(url) : undefined;
    }

    private get agentBase(): string {
        // The cluster's nginx serves the proxy under /agents and strips it.
        const base = this.serviceUrl ?? `${this.host}/agents`;
        return `${base}/v1/agents/${encodeURIComponent(this.agentId)}`;
    }

    /**
     * Through the cluster, the session cookie goes along for nginx's auth
     * check. A direct proxy answers CORS with `*`, which browsers refuse for
     * credentialed requests, and has no use for the cookie.
     */
    private get credentials(): RequestCredentials {
        return this.serviceUrl ? 'omit' : 'include';
    }

    private async headers(extra: Record<string, string> = {}): Promise<Record<string, string>> {
        const token = await resolveBearerToken(this.host);
        return {
            'Content-Type': 'application/json',
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
            // Without nginx in front, nothing else stamps the caller's
            // identity.
            ...(this.serviceUrl
                ? { 'x-thoughtspot-fuid': this.opts.fuid ?? this.config?.fuid ?? DEFAULT_LOCAL_FUID }
                : {}),
            ...extra,
        };
    }

    /** Starts a new conversation on the next turn. */
    reset(): void {
        this.sessionId = null;
    }

    private async ensureSession(signal?: AbortSignal): Promise<string> {
        if (this.sessionId) return this.sessionId;
        const res = await fetch(`${this.agentBase}/sessions`, {
            method: 'POST',
            credentials: this.credentials,
            headers: await this.headers(),
            signal,
            // Unsaved: debugging chats stay out of the user's Spotter history.
            // object_type "embedx" mounts the agent's EmbedX browser tools,
            // which only the panel's conversations get.
            body: JSON.stringify({
                saved: false,
                object_type: EMBEDX_OBJECT_TYPE,
                labels: { surface: 'embedx' },
                // The panel can't render the paused-question card yet, so the
                // agent asks in its reply instead.
                settings_override: { enable_disambiguation_tool: false },
            }),
        });
        if (!res.ok) {
            throw new Error(`Could not start an agent session: ${res.status} ${res.statusText}`);
        }
        const payload = await res.json();
        const id = payload?.session?.id ?? payload?.id;
        if (!id) throw new Error('Agent session response had no id.');
        this.sessionId = id;
        return id;
    }

    /**
     * Runs one turn and yields panel events as they stream. Aborting the
     * signal ends the stream and asks the server to stop the turn.
     */
    async* query(
        text: string,
        signal: AbortSignal,
        opts: { debugSessionId?: string | null } = {},
    ): AsyncGenerator<AgentStreamEvent> {
        const sessionId = await this.ensureSession(signal);
        const onAbort = () => { void this.stop(sessionId); };
        signal.addEventListener('abort', onAbort);
        try {
            const res = await fetch(`${this.agentBase}/sessions/${encodeURIComponent(sessionId)}/query?alt=sse`, {
                method: 'POST',
                credentials: this.credentials,
                headers: await this.headers({ Accept: 'text/event-stream' }),
                signal,
                body: JSON.stringify({
                    input: { parts: [{ text_part: { text } }] },
                    extra_headers: {
                        map: {
                            // spottercode's main.yml sends this to Spotter
                            // Code as x-ts-host. The proxy's x-ba-origin would
                            // be the embedding app's origin, not the cluster.
                            'x-ba-ts-host': this.host,
                            'x-ba-ts-session-timezone': Intl.DateTimeFormat().resolvedOptions().timeZone,
                            // The EmbedX extension session the agent's browser
                            // tools read. spottercode forwards it to
                            // Spotter Code as x-embedx-session-id.
                            ...(opts.debugSessionId ? { 'x-ba-embedx-session-id': opts.debugSessionId } : {}),
                        },
                    },
                    context_delta: {
                        'temp:_request_started_at': new Date().toISOString(),
                        // Sent on every query, as spottercode's surfaces
                        // expect.
                        spottercode_surface: EMBEDX_SURFACE,
                    },
                }),
            });
            if (!res.ok || !res.body) {
                throw new Error(`Agent request failed: ${res.status} ${res.statusText}`);
            }
            const reader = res.body.getReader();
            const decoder = new TextDecoder();
            const translator = new EventTranslator();
            let buffer = '';
            for (;;) {
                const { done, value } = await reader.read();
                if (done) break;
                buffer += decoder.decode(value, { stream: true });
                const { data, rest } = parseSseBuffer(buffer);
                buffer = rest;
                for (const d of data) {
                    let envelope: Envelope;
                    try {
                        envelope = JSON.parse(d);
                    } catch {
                        continue;
                    }
                    for (const event of translator.translate(envelope)) {
                        yield event;
                    }
                }
            }
            translator.flush();
        } finally {
            signal.removeEventListener('abort', onAbort);
        }
    }

    /** Best-effort: asks the server to stop the session's running turn. */
    async stop(sessionId = this.sessionId): Promise<void> {
        if (!sessionId) return;
        try {
            await fetch(`${this.agentBase}/sessions/${encodeURIComponent(sessionId)}:stop`, {
                method: 'POST',
                credentials: this.credentials,
                headers: await this.headers(),
                body: JSON.stringify({ strategy: 'immediate' }),
            });
        } catch {
            // The turn may already be over; nothing to do.
        }
    }
}
