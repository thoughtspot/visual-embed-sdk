import { LiveboardEmbed } from './liveboard';
import { AppEmbed } from './app';
import { init } from '../index';
import { AuthType, HostEvent } from '../types';
import { getDocumentBody, getRootEl, mockMessageChannel } from '../test/test-utils';
import * as auth from '../auth';
import * as iframeTransport from '../utils/transport/iframe-transport';
import { logger } from '../utils/logger';

jest.mock('../utils/processTrigger');

const SEEDS = Number(process.env.PRERENDER_SEQUENCE_SEEDS) || 100;
const STEPS = 24;
const INSTANCES = 3;
const PRE_RENDER_ID = 'sequence';

type Embed = LiveboardEmbed | AppEmbed;
type Op = 'preRender' | 'preRenderShown' | 'show' | 'hide' | 'destroy' | 'reset' | 'recreate' | 'ack' | 'resize';

const OPS: Op[] = ['preRender', 'preRenderShown', 'show', 'show', 'hide', 'destroy', 'reset', 'recreate', 'ack', 'ack', 'resize'];

// mulberry32: small, seedable, good enough to spread call orders.
const random = (seed: number) => () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

const settle = async () => {
    for (let i = 0; i < 6; i++) {
        await new Promise((resolve) => setTimeout(resolve, 0));
    }
};

const preRenderIframes = () => Array.from(document.querySelectorAll('iframe'))
    .filter((iframe) => iframe.parentElement?.style.position);

const isShown = (iframe: HTMLIFrameElement) => iframe.parentElement.style.opacity !== '0';

describe.each([
    ['LiveboardEmbed', (id: string) => new LiveboardEmbed(getRootEl(), {
        preRenderId: PRE_RENDER_ID,
        liveboardId: id,
        fullHeight: true,
        lazyLoadingForFullHeight: true,
    })],
    ['AppEmbed', (id: string) => new AppEmbed(getRootEl(), {
        preRenderId: PRE_RENDER_ID,
        path: `pinboard/${id}`,
        fullHeight: true,
        lazyLoadingForFullHeight: true,
    })],
] as [string, (id: string) => Embed][])('%s pre-render call sequences', (_name, create) => {
    let acks: Array<() => void> = [];

    beforeAll(() => {
        init({ thoughtSpotHost: 'tshost', authType: AuthType.None });
        jest.spyOn(auth, 'postLoginService').mockResolvedValue(undefined);
        jest.spyOn(logger, 'warn').mockImplementation(() => {});
        jest.spyOn(logger, 'error').mockImplementation(() => {});
        jest.spyOn(iframeTransport, 'sendMessageWithResponse').mockImplementation(
            () => new Promise((resolve) => {
                acks.push(() => resolve(null));
            }),
        );
        mockMessageChannel();
    });

    afterAll(() => {
        jest.restoreAllMocks();
    });

    const scrollMessages = (embeds: Embed[]) => {
        const spies = embeds.map((embed) => jest.spyOn(embed, 'trigger'));
        window.dispatchEvent(new Event('scroll'));
        const count = spies.reduce((sum, spy) => sum + spy.mock.calls
            .filter(([event]) => event === HostEvent.VisibleEmbedCoordinates).length, 0);
        spies.forEach((spy) => spy.mockRestore());
        return count;
    };

    const checkInvariants = (embeds: Embed[], settled: boolean): string | undefined => {
        const wrapperId = embeds[0].getPreRenderIds().wrapper;
        const placeholderId = embeds[0].getPreRenderIds().placeHolder;
        if (document.querySelectorAll(`[id="${wrapperId}"]`).length > 1) {
            return 'more than one wrapper carries the pre-render id';
        }
        const shown = preRenderIframes().filter(isShown);
        if (shown.length > 1) {
            return `${shown.length} pre-render iframes are shown`;
        }
        if (shown.some((iframe) => iframe.parentElement.id !== wrapperId)) {
            return 'a released wrapper is shown';
        }
        if (document.querySelectorAll(`[id="${placeholderId}"]`).length > 1) {
            return 'more than one placeholder';
        }
        const messages = scrollMessages(embeds);
        if (!shown.length && messages > 0) {
            return `${messages} scroll messages while nothing is shown`;
        }
        if (messages > 1) {
            return `${messages} scroll messages for one shown pre-render`;
        }
        if (settled && preRenderIframes().some((iframe) => iframe.parentElement.id !== wrapperId)) {
            return 'a released wrapper is still attached after cleanup';
        }
        if (!settled || !shown.length) {
            return undefined;
        }
        if (messages !== 1) {
            return 'the shown pre-render gets no scroll messages';
        }
        const placeholder = document.getElementById(placeholderId);
        if (!placeholder || !getRootEl().contains(placeholder)) {
            return 'the shown pre-render has no placeholder in the host';
        }
        return undefined;
    };

    const runSequence = async (seed: number) => {
        document.body.innerHTML = getDocumentBody();
        acks = [];
        const next = random(seed);
        const pick = <T, >(items: T[]) => items[Math.floor(next() * items.length)];
        const embeds = Array.from({ length: INSTANCES }, (__, i) => create(`board${i}`));
        // A replaced instance can still finish an in-flight show or reset.
        const created = [...embeds];
        const log: string[] = [];

        const apply = (op: Op, i: number) => {
            const embed = embeds[i];
            switch (op) {
                case 'preRender': return embed.preRender();
                case 'preRenderShown': return embed.preRender(true);
                case 'show': return embed.showPreRender();
                case 'hide': return embed.hidePreRender();
                case 'destroy': return embed.destroy();
                case 'reset': return embed.resetPreRender();
                case 'recreate':
                    embeds[i] = create(`board${i}-${log.length}`);
                    created.push(embeds[i]);
                    return undefined;
                case 'ack':
                    return acks.shift()?.();
                // jsdom never fires ResizeObserver; resize every placeholder.
                case 'resize':
                    created.filter((e) => (e as any).preRenderController.isConnected())
                        .forEach((e) => e.syncPreRenderStyle());
                    return undefined;
                default: return undefined;
            }
        };

        for (let step = 0; step < STEPS; step++) {
            const op = pick(OPS);
            const i = Math.floor(next() * INSTANCES);
            log.push(op === 'ack' ? 'ack' : `${op}(${i})`);
            // Not awaited: the next call may land while this one is in flight.
            Promise.resolve(apply(op, i)).catch(() => {});
            await settle();
            const broken = checkInvariants(created, false);
            if (broken) {
                return `seed ${seed}: ${broken} after ${log.join(', ')}`;
            }
        }
        while (acks.length) {
            acks.shift()();
        }
        await settle();
        const broken = checkInvariants(created, true);
        created.forEach((embed) => embed.destroy());
        while (acks.length) {
            acks.shift()();
        }
        await settle();
        const left = preRenderIframes().length;
        const leak = left ? `${left} pre-render iframes left after destroying every instance` : undefined;
        return (broken || leak) && `seed ${seed}: ${broken || leak} once settled after ${log.join(', ')}`;
    };

    test(`keeps one iframe, one placeholder and one scroll listener over ${SEEDS} random sequences`, async () => {
        const failures: string[] = [];
        for (let seed = 1; seed <= SEEDS; seed++) {
            const failure = await runSequence(seed);
            if (failure) {
                failures.push(failure);
            }
        }
        expect(failures).toEqual([]);
    }, 120000);
});
