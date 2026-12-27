import { HeadlessLiveboardEmbed } from './headless-liveboard';
import * as authInstance from '../auth';
import { init } from '../index';
import {
    AuthType,
    EmbedErrorCodes,
    EmbedEvent,
    HostEvent,
    RuntimeFilterOp,
} from '../types';
import {
    getDocumentBody,
    getIFrameEl,
    getRootEl,
    getRootEl2,
} from '../test/test-utils';

const thoughtSpotHost = 'tshost';

type ObserverCallback = (entries: Partial<IntersectionObserverEntry>[]) => void;
let intersect: ObserverCallback;
const observe = jest.fn();
const unobserve = jest.fn();
const disconnect = jest.fn();

beforeAll(() => {
    init({ thoughtSpotHost, authType: AuthType.None });
    jest.spyOn(authInstance, 'postLoginService').mockImplementation(() => Promise.resolve(undefined));
    (window as any).IntersectionObserver = jest.fn((callback: ObserverCallback, _options) => {
        intersect = callback;
        return { observe, unobserve, disconnect };
    });
});

beforeEach(() => {
    document.body.innerHTML = getDocumentBody();
    jest.clearAllMocks();
});

const flushMicrotasks = () => new Promise((resolve) => setTimeout(resolve, 0));

const vizData = (vizId: string, columnIds: string[]) => ({
    data: {
        vizId,
        vizType: 'CHART',
        columns: columnIds.map((id) => ({ id })),
        queryData: [] as unknown[],
    },
});

type Config = Partial<ConstructorParameters<typeof HeadlessLiveboardEmbed>[0]>;

const markRendered = (embed: HeadlessLiveboardEmbed) => {
    (embed as any).executeCallbacks(EmbedEvent.LiveboardRendered, { data: {} });
};

const renderEmbed = async (config: Config = {}, { rendered = true } = {}) => {
    const embed = new HeadlessLiveboardEmbed({
        liveboardId: 'lb-1',
        container: getRootEl(),
        ...config,
    });
    await embed.render();
    const trigger = jest.spyOn(embed, 'trigger').mockResolvedValue(undefined);
    if (rendered) {
        markRendered(embed);
    }
    return { embed, trigger };
};

const tagged = (vizId: string, top = 0) => {
    const element = document.createElement('div');
    element.setAttribute('data-ts-viz-id', vizId);
    element.getBoundingClientRect = () => ({
        top, bottom: top + 100, left: 0, right: 100,
    } as DOMRect);
    return element;
};

const sendVizData = (embed: HeadlessLiveboardEmbed, vizId: string, columnIds: string[]) => {
    (embed as any).executeCallbacks(EmbedEvent.HeadlessVizData, vizData(vizId, columnIds));
};

describe('HeadlessLiveboardEmbed', () => {
    it('loads the headless liveboard route with the vizzes on screen', async () => {
        await renderEmbed({ vizIds: ['viz-b', 'viz-a'] });
        const src = getIFrameEl().src;
        expect(src).toContain('#/embed/headless-liveboard/lb-1?vizesOnHostScreen=viz-a%2Cviz-b');
    });

    it('loads every viz when no vizIds are given', async () => {
        await renderEmbed();
        expect(getIFrameEl().src).not.toContain('vizesOnHostScreen');
    });

    it('URL-encodes the liveboard id', async () => {
        await renderEmbed({ liveboardId: 'a/../b' });
        expect(getIFrameEl().src).toContain('#/embed/headless-liveboard/a%2F..%2Fb');
    });

    it('raises a validation error without a liveboard id', async () => {
        const embed = new HeadlessLiveboardEmbed({ liveboardId: '', container: getRootEl() });
        const handleError = jest.spyOn(embed as any, 'handleError').mockImplementation(() => undefined);
        await embed.render();
        expect(handleError).toHaveBeenCalledWith(expect.objectContaining({
            code: EmbedErrorCodes.LIVEBOARD_ID_MISSING,
        }));
    });

    it('keeps host elements out of the config sent to ThoughtSpot', async () => {
        const { embed } = await renderEmbed({ observeVizElements: { root: getRootEl() } });
        expect((embed as any).viewConfig.container).toBeUndefined();
        expect((embed as any).viewConfig.observeVizElements).toBeUndefined();
    });

    it('puts the frame in a hidden container of its own and removes it on destroy', async () => {
        const embed = new HeadlessLiveboardEmbed({ liveboardId: 'lb-1' });
        await embed.render();
        const holder = getIFrameEl().closest('[aria-hidden="true"]') as HTMLElement;
        expect(holder.parentElement).toBe(document.body);
        expect(holder.style.width).toBe('0px');

        embed.destroy();
        expect(holder.isConnected).toBe(false);
    });

    describe('vizzes on the host screen', () => {
        it('sends one update for calls in the same task', async () => {
            const { embed, trigger } = await renderEmbed({ vizIds: [] });
            embed.setVizesOnHostScreen(['viz-a']);
            embed.setVizesOnHostScreen(['viz-a', 'viz-b']);
            await flushMicrotasks();

            expect(trigger).toHaveBeenCalledTimes(1);
            expect(trigger).toHaveBeenCalledWith(HostEvent.SetVizesOnHostScreen, {
                vizIds: ['viz-a', 'viz-b'],
            });
        });

        it('holds updates until the liveboard has rendered', async () => {
            const { embed, trigger } = await renderEmbed({ vizIds: [] }, { rendered: false });
            embed.setVizesOnHostScreen(['viz-a']);
            await flushMicrotasks();
            expect(trigger).not.toHaveBeenCalled();

            markRendered(embed);
            await flushMicrotasks();
            expect(trigger).toHaveBeenCalledWith(HostEvent.SetVizesOnHostScreen, { vizIds: ['viz-a'] });
        });

        it('sends the set again after a reload, which goes back to the first one', async () => {
            const embed = new HeadlessLiveboardEmbed({
                liveboardId: 'lb-1', container: getRootEl(), vizIds: ['viz-a'],
            });
            await embed.render();
            const send = jest.spyOn((embed as any).hostEventClient, 'triggerHostEvent')
                .mockResolvedValue(undefined);
            markRendered(embed);
            await embed.setVizesOnHostScreen(['viz-a', 'viz-b']);
            send.mockClear();

            window.dispatchEvent(new Event('online'));
            await flushMicrotasks();
            expect(send.mock.calls.map(([type]) => type)).toEqual([HostEvent.Reload]);

            markRendered(embed);
            await flushMicrotasks();
            expect(send).toHaveBeenLastCalledWith(
                HostEvent.SetVizesOnHostScreen, { vizIds: ['viz-a', 'viz-b'] }, undefined,
            );
        });

        it('starts loading 200px before a viz scrolls into view, or as configured', async () => {
            const { embed } = await renderEmbed();
            embed.observeViz(document.createElement('div'), 'viz-a');
            expect(window.IntersectionObserver).toHaveBeenLastCalledWith(
                expect.any(Function),
                { rootMargin: '200px' },
            );

            const { embed: other } = await renderEmbed({ vizPreloadMargin: '0px' });
            other.observeViz(document.createElement('div'), 'viz-a');
            expect(window.IntersectionObserver).toHaveBeenLastCalledWith(
                expect.any(Function),
                { rootMargin: '0px' },
            );
        });

        it('does not resend an unchanged set', async () => {
            const { embed, trigger } = await renderEmbed({ vizIds: ['viz-a'] });
            await embed.setVizesOnHostScreen(['viz-a']);
            expect(trigger).not.toHaveBeenCalled();
        });

        it('follows observed elements as they enter and leave the screen', async () => {
            const { embed, trigger } = await renderEmbed({ vizIds: [] });
            const first = document.createElement('div');
            const second = document.createElement('div');
            embed.observeViz(first, 'viz-a');
            const stopSecond = embed.observeViz(second, 'viz-b');
            expect(observe).toHaveBeenCalledTimes(2);

            intersect([
                { target: first, isIntersecting: true },
                { target: second, isIntersecting: true },
            ]);
            await flushMicrotasks();
            expect(trigger).toHaveBeenLastCalledWith(HostEvent.SetVizesOnHostScreen, {
                vizIds: ['viz-a', 'viz-b'],
            });

            stopSecond();
            await flushMicrotasks();
            expect(unobserve).toHaveBeenCalledWith(second);
            expect(trigger).toHaveBeenLastCalledWith(HostEvent.SetVizesOnHostScreen, {
                vizIds: ['viz-a'],
            });

            intersect([{ target: first, isIntersecting: false }]);
            await flushMicrotasks();
            expect(trigger).toHaveBeenLastCalledWith(HostEvent.SetVizesOnHostScreen, { vizIds: [] });
        });

        it('loads only the tagged vizzes on screen from the first load', async () => {
            const root = getRootEl2();
            root.append(tagged('viz-a'), tagged('viz-b', 5000), tagged('viz-c'));
            await renderEmbed({ observeVizElements: { root } });
            expect(getIFrameEl().src).toContain('vizesOnHostScreen=viz-a%2Cviz-c');
            expect(observe).toHaveBeenCalledTimes(3);
        });

        it('keeps the configured first load when no element is tagged yet', async () => {
            await renderEmbed({ observeVizElements: true });
            expect(getIFrameEl().src).not.toContain('vizesOnHostScreen');
        });

        it('follows tagged elements added, removed and retagged later', async () => {
            const root = getRootEl2();
            const { embed, trigger } = await renderEmbed({ vizIds: [] });
            const stop = embed.observeVizElements({ root, attribute: 'data-chart' });

            const wrapper = document.createElement('section');
            const chart = document.createElement('div');
            chart.setAttribute('data-chart', 'viz-a');
            wrapper.append(chart);
            root.append(wrapper);
            await flushMicrotasks();
            expect(observe).toHaveBeenCalledWith(chart);

            intersect([{ target: chart, isIntersecting: true }]);
            await flushMicrotasks();
            expect(trigger).toHaveBeenLastCalledWith(HostEvent.SetVizesOnHostScreen, { vizIds: ['viz-a'] });

            chart.setAttribute('data-chart', 'viz-b');
            await flushMicrotasks();
            intersect([{ target: chart, isIntersecting: true }]);
            await flushMicrotasks();
            expect(trigger).toHaveBeenLastCalledWith(HostEvent.SetVizesOnHostScreen, { vizIds: ['viz-b'] });

            wrapper.remove();
            await flushMicrotasks();
            expect(unobserve).toHaveBeenCalledWith(chart);
            expect(trigger).toHaveBeenLastCalledWith(HostEvent.SetVizesOnHostScreen, { vizIds: [] });

            const late = document.createElement('div');
            late.setAttribute('data-chart', 'viz-c');
            stop();
            root.append(late);
            await flushMicrotasks();
            expect(observe).not.toHaveBeenCalledWith(late);
        });

        it('stops observing on destroy', async () => {
            const { embed } = await renderEmbed();
            embed.observeViz(document.createElement('div'), 'viz-a');
            embed.destroy();
            expect(disconnect).toHaveBeenCalled();
        });
    });

    describe('viz data', () => {
        it('keeps the latest data for each viz', async () => {
            const { embed } = await renderEmbed();
            expect(embed.getVizData('viz-a')).toBeUndefined();
            sendVizData(embed, 'viz-a', ['c1']);
            sendVizData(embed, 'viz-a', ['c1', 'c2']);
            expect(embed.getVizData('viz-a').columns).toEqual([{ id: 'c1' }, { id: 'c2' }]);
        });

        it('still delivers the data to handlers the host registers', async () => {
            const embed = new HeadlessLiveboardEmbed({ liveboardId: 'lb-1', container: getRootEl() });
            const onData = jest.fn();
            embed.on(EmbedEvent.HeadlessVizData, onData);
            await embed.render();
            sendVizData(embed, 'viz-a', ['c1']);
            expect(onData).toHaveBeenCalledWith(vizData('viz-a', ['c1']), expect.anything());
        });
    });

    describe('drill down', () => {
        const columns = [{ id: 'ship-mode', name: 'Ship Mode' }];

        it('caches drill columns and shares one request between concurrent calls', async () => {
            const { embed, trigger } = await renderEmbed();
            trigger.mockResolvedValue({ vizId: 'viz-a', columns } as any);
            sendVizData(embed, 'viz-a', ['color', 'revenue']);

            const [first, second] = await Promise.all([
                embed.getDrillColumns('viz-a'),
                embed.getDrillColumns('viz-a'),
            ]);
            await embed.getDrillColumns('viz-a');

            expect(first).toEqual(columns);
            expect(second).toEqual(columns);
            expect(trigger).toHaveBeenCalledTimes(1);
            expect(trigger).toHaveBeenCalledWith(HostEvent.GetHeadlessDrillColumns, { vizId: 'viz-a' });
        });

        it('refetches drill columns once the viz columns change', async () => {
            const { embed, trigger } = await renderEmbed();
            trigger.mockResolvedValue({ vizId: 'viz-a', columns } as any);
            sendVizData(embed, 'viz-a', ['color', 'revenue']);
            await embed.getDrillColumns('viz-a');

            sendVizData(embed, 'viz-a', ['ship-mode', 'revenue']);
            await embed.getDrillColumns('viz-a');
            expect(trigger).toHaveBeenCalledTimes(2);
        });

        it('does not cache an empty or failed answer', async () => {
            const { embed, trigger } = await renderEmbed();
            trigger.mockResolvedValueOnce(null);
            expect(await embed.getDrillColumns('viz-a')).toEqual([]);

            trigger.mockRejectedValueOnce(new Error('offline'));
            await expect(embed.getDrillColumns('viz-a')).rejects.toThrow('offline');

            trigger.mockResolvedValueOnce({ vizId: 'viz-a', columns } as any);
            expect(await embed.getDrillColumns('viz-a')).toEqual(columns);
            expect(trigger).toHaveBeenCalledTimes(3);
        });

        it('drills down from the clicked point', async () => {
            const { embed, trigger } = await renderEmbed();
            const clickedPoint = { tuple: [{ columnId: 'color', value: 'almond' }] };
            await embed.drillDown('viz-a', { clickedPoint, columnId: 'ship-mode' });
            expect(trigger).toHaveBeenCalledWith(HostEvent.HeadlessDrilldown, {
                vizId: 'viz-a',
                clickedPoint,
                selectedPoints: undefined,
                columnGuid: 'ship-mode',
            });
        });
    });

    describe('liveboard methods', () => {
        it('filters with UpdateFilters', async () => {
            const { embed, trigger } = await renderEmbed();
            const filters = [{ columnName: 'Color', operator: 'IN', values: ['almond'] }];
            await embed.filter(filters as any);
            expect(trigger).toHaveBeenCalledWith(HostEvent.UpdateFilters, { filters });
        });

        it('passes runtime filters, parameters and getters through', async () => {
            const { embed, trigger } = await renderEmbed();
            const runtimeFilters = [{ columnName: 'Color', operator: RuntimeFilterOp.EQ, values: ['almond'] }];
            const parameters = [{ name: 'Date List Param', value: '07/04/2022' }];

            await embed.updateRuntimeFilters(runtimeFilters);
            await embed.updateParameters(parameters);
            await embed.getFilters();
            await embed.getParameters();

            expect(trigger).toHaveBeenCalledWith(HostEvent.UpdateRuntimeFilters, runtimeFilters);
            expect(trigger).toHaveBeenCalledWith(HostEvent.UpdateParameters, parameters);
            expect(trigger).toHaveBeenCalledWith(HostEvent.GetFilters);
            expect(trigger).toHaveBeenCalledWith(HostEvent.GetParameters);
        });
    });
});
