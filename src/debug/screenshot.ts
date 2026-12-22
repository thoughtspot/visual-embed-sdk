/**
 * `capture_screenshot`: a pixel-exact picture of this tab, including the
 * cross-origin ThoughtSpot iframe, with the user's approval.
 *
 * Uses the Screen Capture API on the current tab (`preferCurrentTab`), so
 * the browser composites every frame for us; the page never reads the
 * iframe's contents itself. Takes one frame, stops the capture at once and
 * optionally crops to an element (for example the embed's container).
 */
import { ActionPromptResult, showActionPrompt } from './action-prompt';
import { describeElement } from './bus';

const MAX_WIDTH = 1280;
const JPEG_QUALITY = 0.72;

export interface ScreenshotResult {
    captured: boolean;
    reason?: string;
    image?: { mimeType: string; data: string };
    width?: number;
    height?: number;
    croppedTo?: string | null;
    viewport?: { width: number; height: number };
}

type DisplayMediaOptions = DisplayMediaStreamOptions & {
    preferCurrentTab?: boolean;
    selfBrowserSurface?: 'include' | 'exclude';
};

const nextFrame = () => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r())));

async function grabFrame(stream: MediaStream): Promise<HTMLCanvasElement> {
    const video = document.createElement('video');
    video.muted = true;
    video.playsInline = true;
    video.srcObject = stream;
    await video.play();
    // Give the capture a moment to deliver a fresh frame without our card.
    await nextFrame();
    const canvas = document.createElement('canvas');
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    (canvas.getContext('2d') as CanvasRenderingContext2D).drawImage(video, 0, 0);
    video.pause();
    video.srcObject = null;
    return canvas;
}

/**
 * Crops and scales a full-tab frame. Exported for tests.
 * @param source
 * @param rect element rectangle in CSS pixels, or null for the whole tab
 * @param viewportWidth
 */
export function cropAndScale(
    source: HTMLCanvasElement,
    rect: { x: number; y: number; width: number; height: number } | null,
    viewportWidth: number,
): HTMLCanvasElement {
    // The captured surface is the tab's viewport, so CSS px map linearly.
    const ratio = source.width / Math.max(1, viewportWidth);
    const sx = rect ? Math.max(0, Math.round(rect.x * ratio)) : 0;
    const sy = rect ? Math.max(0, Math.round(rect.y * ratio)) : 0;
    const sw = rect ? Math.min(source.width - sx, Math.round(rect.width * ratio)) : source.width;
    const sh = rect ? Math.min(source.height - sy, Math.round(rect.height * ratio)) : source.height;
    const scale = Math.min(1, MAX_WIDTH / Math.max(1, sw));
    const out = document.createElement('canvas');
    out.width = Math.max(1, Math.round(sw * scale));
    out.height = Math.max(1, Math.round(sh * scale));
    (out.getContext('2d') as CanvasRenderingContext2D).drawImage(source, sx, sy, sw, sh, 0, 0, out.width, out.height);
    return out;
}

/**
 * Asks the user, captures this tab once, returns a JPEG.
 * @param args
 */
export async function captureScreenshot(args: Record<string, unknown>): Promise<ScreenshotResult> {
    const media = navigator.mediaDevices as MediaDevices | undefined;
    if (!media || typeof media.getDisplayMedia !== 'function') {
        return { captured: false, reason: 'This browser cannot capture the tab (Screen Capture API unavailable). Ask the user for a screenshot instead.' };
    }
    const selector = typeof args.selector === 'string' ? args.selector : '';
    const target = selector ? document.querySelector(selector) : null;
    if (selector && !target) return { captured: false, reason: `no element matches ${selector}` };

    const approval = await showActionPrompt<MediaStream>({
        title: 'Share a screenshot of this tab?',
        body: 'ThoughtSpot Support wants one picture of this tab to see what you see. Chrome asks you to confirm the tab next; capture stops immediately after.',
        allowLabel: 'Choose tab',
        // Must run inside the click: getDisplayMedia needs user activation.
        onAllow: () => media.getDisplayMedia({
            video: { displaySurface: 'browser' } as MediaTrackConstraints,
            audio: false,
            preferCurrentTab: true,
            selfBrowserSurface: 'include',
        } as DisplayMediaOptions),
    }).catch((): ActionPromptResult<MediaStream> => ({ allowed: false, reason: 'denied' }));
    if (!approval.allowed) {
        return { captured: false, reason: approval.reason === 'timeout' ? 'the user did not answer' : 'the user declined' };
    }
    const stream = approval.value;
    try {
        const track = stream.getVideoTracks()[0];
        const surface = (track?.getSettings?.() as MediaTrackSettings & { displaySurface?: string })?.displaySurface;
        const frame = await grabFrame(stream);
        // Crop only for this tab: other surfaces don't map to the page.
        const rect = target && (!surface || surface === 'browser') ? target.getBoundingClientRect() : null;
        const out = cropAndScale(frame, rect, window.innerWidth);
        const dataUrl = out.toDataURL('image/jpeg', JPEG_QUALITY);
        return {
            captured: true,
            image: { mimeType: 'image/jpeg', data: dataUrl.slice(dataUrl.indexOf(',') + 1) },
            width: out.width,
            height: out.height,
            croppedTo: rect && target ? describeElement(target) : null,
            viewport: { width: window.innerWidth, height: window.innerHeight },
        };
    } finally {
        stream.getTracks().forEach((t: MediaStreamTrack) => t.stop());
    }
}
