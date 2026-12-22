/**
 * Host-side bridge to the diagnostics responder inside the ThoughtSpot app
 * (see ./in-app). The ThoughtSpot iframe is a different origin, so the SDK
 * cannot read it; instead it asks the app over postMessage with a dedicated
 * MessageChannel, and the app answers with read-only results.
 *
 * Wire format (host → app): { type: 'TsDiagnosticsCommand',
 *   data: { command, args, sessionId } } with a MessagePort.
 * Reply on the port: { result } | { error }.
 */

export const DIAGNOSTICS_MESSAGE_TYPE = 'TsDiagnosticsCommand';

/** Commands the in-app responder understands. */
export const EMBED_COMMANDS = [
    'ping',
    'inspect_element',
    'query_dom',
    'dom_subtree',
    'element_at_point',
    'page_styles',
    'pick_element',
    'cookie_probe',
    'cluster_settings',
] as const;

const originOf = (url: string): string => {
    try {
        return new URL(url, window.location.href).origin;
    } catch (e) {
        return '';
    }
};

/**
 * ThoughtSpot iframes on the page, identified by origin.
 * @param thoughtSpotHost
 */
export function embedFrames(thoughtSpotHost: string): HTMLIFrameElement[] {
    const origin = originOf(thoughtSpotHost);
    if (!origin) return [];
    return Array.from(document.querySelectorAll('iframe')).filter((f) => originOf(f.src) === origin);
}

/**
 * Sends one command to the app inside `frame` and waits for its answer.
 * @param frame
 * @param thoughtSpotHost
 * @param command
 * @param args
 * @param sessionId
 * @param timeoutMs
 */
export function sendEmbedCommand(
    frame: HTMLIFrameElement,
    thoughtSpotHost: string,
    command: string,
    args: Record<string, unknown>,
    sessionId: string,
    timeoutMs: number,
): Promise<unknown> {
    return new Promise((resolve, reject) => {
        const target = frame.contentWindow;
        if (!target) {
            reject(new Error('the ThoughtSpot iframe is not loaded'));
            return;
        }
        const channel = new MessageChannel();
        const timer = setTimeout(() => {
            channel.port1.close?.();
            reject(new Error(`the ThoughtSpot app did not answer "${command}" (cluster version without in-app diagnostics?)`));
        }, timeoutMs);
        channel.port1.onmessage = ({ data }) => {
            clearTimeout(timer);
            channel.port1.close?.();
            if (data && data.error) reject(new Error(String(data.error)));
            else resolve(data ? data.result : undefined);
        };
        target.postMessage(
            { type: DIAGNOSTICS_MESSAGE_TYPE, data: { command, args, sessionId } },
            originOf(thoughtSpotHost),
            [channel.port2],
        );
    });
}

const support = new WeakMap<HTMLIFrameElement, Promise<boolean>>();

/**
 * Whether the app in `frame` runs the diagnostics responder (cached per frame).
 * @param frame
 * @param thoughtSpotHost
 * @param sessionId
 */
export function embedSupportsDiagnostics(
    frame: HTMLIFrameElement,
    thoughtSpotHost: string,
    sessionId: string,
): Promise<boolean> {
    let known = support.get(frame);
    if (!known) {
        known = sendEmbedCommand(frame, thoughtSpotHost, 'ping', {}, sessionId, 1500)
            .then(() => true, () => false);
        support.set(frame, known);
    }
    return known;
}
