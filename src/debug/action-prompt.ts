/**
 * Approval card for agent actions that need the user: a screenshot, access
 * to the project folder, a file change, a sign-in test.
 *
 * Browser APIs such as `getDisplayMedia` and `showDirectoryPicker` only run
 * inside a user gesture, and an agent command arrives from a poll, not a
 * click. The card turns the user's click on "Allow" into that gesture: the
 * `onAllow` callback runs synchronously inside the click handler.
 *
 * Rendered in its own shadow root, so the page's CSS cannot hide it and it
 * does not replace the consent card or the session banner.
 */

const HOST_ID = 'ts-diagnostics-action';

const STYLES = `
:host { all: initial; }
.card { position: fixed; right: 20px; bottom: 64px; z-index: 2147483647; width: 420px; max-width: calc(100vw - 40px);
  box-sizing: border-box; padding: 16px; border-radius: 12px; background: #fff; color: #1d232f;
  font: 13px/1.45 -apple-system, BlinkMacSystemFont, "Segoe UI", Inter, sans-serif;
  box-shadow: 0 8px 28px rgba(0,0,0,.18); border: 1px solid #dde1e7; }
.title { font-weight: 600; font-size: 14px; margin: 0 0 6px; }
.body { margin: 0 0 10px; color: #4a5160; white-space: pre-wrap; }
pre { margin: 0 0 12px; max-height: 260px; overflow: auto; background: #f6f7f9; border-radius: 8px;
  padding: 8px; font: 11.5px/1.45 ui-monospace, SFMono-Regular, Menlo, monospace; white-space: pre; }
.del { color: #b42318; } .add { color: #067647; } .ctx { color: #6b7280; }
.row { display: flex; gap: 8px; justify-content: flex-end; }
button { font: inherit; border-radius: 8px; padding: 6px 14px; cursor: pointer; border: 1px solid #c9ced6;
  background: #fff; color: #1d232f; }
button.primary { background: #2770ef; border-color: #2770ef; color: #fff; }
`;

export interface ActionPromptOptions<T> {
    title: string;
    body: string;
    /** Optional diff lines: prefix '-' removed, '+' added, anything else context. */
    diff?: string[];
    allowLabel?: string;
    denyLabel?: string;
    /**
     * Runs synchronously in the click handler (user activation is still
     * valid there). Its result, or its rejection, settles the prompt.
     */
    onAllow?: () => T | Promise<T>;
    /** Auto-dismiss after this long. @default 120000 */
    timeoutMs?: number;
}

/** `value` is set when allowed; `reason` when not. */
export interface ActionPromptResult<T> {
    allowed: boolean;
    value?: T;
    reason?: 'denied' | 'timeout';
}

let active: Promise<unknown> = Promise.resolve();

const unmount = () => document.getElementById(HOST_ID)?.remove();

/**
 * Shows one approval card. Cards are queued, so two agent commands never
 * stack prompts on top of each other.
 * @param options
 */
export function showActionPrompt<T = undefined>(options: ActionPromptOptions<T>): Promise<ActionPromptResult<T>> {
    const run = () => new Promise<ActionPromptResult<T>>((resolve, reject) => {
        let host = document.getElementById(HOST_ID);
        if (!host) {
            host = document.createElement('div');
            host.id = HOST_ID;
            document.body.appendChild(host);
        }
        const root = host.shadowRoot || host.attachShadow({ mode: 'open' });
        root.innerHTML = `<style>${STYLES}</style>`;
        const card = document.createElement('div');
        card.className = 'card';
        card.setAttribute('role', 'dialog');
        card.setAttribute('aria-label', options.title);
        card.innerHTML = `<p class="title"></p><p class="body"></p>
            <div class="row">
              <button type="button" data-action="deny"></button>
              <button type="button" class="primary" data-action="allow"></button>
            </div>`;
        (card.querySelector('.title') as HTMLElement).textContent = options.title;
        (card.querySelector('.body') as HTMLElement).textContent = options.body;
        (card.querySelector('[data-action="deny"]') as HTMLElement).textContent = options.denyLabel || 'Not now';
        (card.querySelector('[data-action="allow"]') as HTMLElement).textContent = options.allowLabel || 'Allow';
        if (options.diff?.length) {
            const pre = document.createElement('pre');
            options.diff.slice(0, 400).forEach((line) => {
                const span = document.createElement('span');
                span.className = line.startsWith('+') ? 'add' : line.startsWith('-') ? 'del' : 'ctx';
                span.textContent = `${line}\n`;
                pre.appendChild(span);
            });
            card.insertBefore(pre, card.querySelector('.row'));
        }
        const timer = setTimeout(() => {
            unmount();
            resolve({ allowed: false, reason: 'timeout' });
        }, options.timeoutMs ?? 120000);
        card.addEventListener('click', (event) => {
            const action = (event.target as HTMLElement).getAttribute('data-action');
            if (!action) return;
            clearTimeout(timer);
            unmount();
            if (action !== 'allow') {
                resolve({ allowed: false, reason: 'denied' });
                return;
            }
            try {
                // Called synchronously: keeps the click's user activation.
                const value = options.onAllow ? options.onAllow() : (undefined as unknown as T);
                Promise.resolve(value).then((v) => resolve({ allowed: true, value: v }), reject);
            } catch (e) {
                reject(e);
            }
        });
        root.appendChild(card);
    });
    const next = active.then(run, run);
    active = next.catch(() => undefined);
    return next;
}
