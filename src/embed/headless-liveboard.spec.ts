import { HeadlessLiveboardEmbed } from './headless-liveboard';
import * as authInstance from '../auth';
import { ERROR_MESSAGE } from '../errors';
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

const sendImpacted = (embed: HeadlessLiveboardEmbed, vizIds: string[]) => {
    (embed as any).executeCallbacks(EmbedEvent.VizesImpacted, { data: { vizIds } });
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

    it('loads no viz up front when no vizIds are given', async () => {
        await renderEmbed();
        expect(getIFrameEl().src).toMatch(/headless-liveboard\/lb-1\?vizesOnHostScreen=$/);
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

        it('keeps the preloaded vizzes along with those on screen', async () => {
            const root = getRootEl2();
            root.append(tagged('viz-a'), tagged('viz-b', 5000));
            await renderEmbed({ vizIds: ['kpi'], observeVizElements: { root } });
            expect(getIFrameEl().src).toContain('vizesOnHostScreen=kpi%2Cviz-a');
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
            const { embed, trigger } = await renderEmbed({ vizIds: ['viz-a'] });
            const clickedPoint = { tuple: [{ columnId: 'color', value: 'almond' }] };
            const drill = embed.drillDown('ship-mode', { vizId: 'viz-a', clickedPoint });
            await flushMicrotasks();
            sendVizData(embed, 'viz-a', ['ship-mode', 'revenue']);
            await drill;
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
            const filtered = embed.filter(filters as any);
            await flushMicrotasks();
            sendImpacted(embed, []);
            await filtered;
            expect(trigger).toHaveBeenCalledWith(HostEvent.UpdateFilters, { filters });
        });

        it('passes runtime filters, parameters and getters through', async () => {
            const { embed, trigger } = await renderEmbed();
            const runtimeFilters = [{ columnName: 'Color', operator: RuntimeFilterOp.EQ, values: ['almond'] }];
            const parameters = [{ name: 'Date List Param', value: '07/04/2022' }];

            const filtered = embed.updateRuntimeFilters(runtimeFilters);
            await flushMicrotasks();
            sendImpacted(embed, []);
            await filtered;
            const updated = embed.updateParameters(parameters);
            await flushMicrotasks();
            sendImpacted(embed, []);
            await updated;
            await embed.getFilters();
            await embed.getParameters();

            expect(trigger).toHaveBeenCalledWith(HostEvent.UpdateRuntimeFilters, runtimeFilters);
            expect(trigger).toHaveBeenCalledWith(HostEvent.UpdateParameters, parameters);
            expect(trigger).toHaveBeenCalledWith(HostEvent.GetFilters);
            expect(trigger).toHaveBeenCalledWith(HostEvent.GetParameters);
        });
    });

    describe('renderChart', () => {
        const onScreen = (element: Element) => intersect([{ target: element, isIntersecting: true }]);
        const draw = (embed: HeadlessLiveboardEmbed, options: any = {}, vizId = 'viz-a') => {
            const element = document.createElement('div');
            document.body.append(element);
            const onStatusChange = jest.fn();
            const onError = jest.fn();
            const chart = embed.renderChart(vizId, element, { onStatusChange, onError, ...options });
            const statuses = () => onStatusChange.mock.calls.map(([status]) => status);
            return {
                element, chart, statuses, onError,
            };
        };

        it('loads the viz once on screen and hands its rows over in column order', async () => {
            const { embed, trigger } = await renderEmbed();
            const onData = jest.fn();
            const { element, statuses } = draw(embed, { onData });
            expect(element.getAttribute('data-ts-viz-id')).toBe('viz-a');
            expect(element.getAttribute('data-ts-status')).toBe('loading');

            onScreen(element);
            await flushMicrotasks();
            expect(trigger).toHaveBeenLastCalledWith(HostEvent.SetVizesOnHostScreen, { vizIds: ['viz-a'] });

            const payload = {
                ...vizData('viz-a', ['color', 'revenue']).data,
                name: 'Revenue',
                queryData: [{ data: { columns: ['revenue', 'color'], dataValue: [[10, 'red']] } }],
            };
            (embed as any).executeCallbacks(EmbedEvent.HeadlessVizData, { data: payload });
            expect(onData).toHaveBeenCalledWith(expect.objectContaining({
                vizId: 'viz-a', name: 'Revenue', rows: [['red', 10]],
            }));
            sendImpacted(embed, ['viz-a']);
            sendVizData(embed, 'viz-a', ['color']);
            await flushMicrotasks();
            expect(statuses()).toEqual(['loading', 'ready', 'updating', 'ready']);
            expect(element.getAttribute('data-ts-status')).toBe('ready');
        });

        it('gives tables and headlines a chart type too', async () => {
            const { embed } = await renderEmbed();
            ['TABLE', 'HEADLINE'].forEach((vizType) => {
                (embed as any).executeCallbacks(EmbedEvent.HeadlessVizData, {
                    data: { ...vizData(vizType, []).data, vizType },
                });
                expect(embed.getVizData(vizType).chartType).toBe(vizType);
            });
        });

        it('replaces the chart in an element, and cleans the element on destroy', async () => {
            const { embed } = await renderEmbed();
            const first = jest.fn();
            const second = jest.fn();
            const { element, chart } = draw(embed, { onData: first });
            const replacement = embed.renderChart('viz-b', element, { onData: second });
            chart.destroy();
            expect(element.getAttribute('data-ts-viz-id')).toBe('viz-b');
            sendVizData(embed, 'viz-a', ['c1']);
            sendVizData(embed, 'viz-b', ['c1']);
            expect(first).not.toHaveBeenCalled();
            expect(second).toHaveBeenCalledTimes(1);

            replacement.destroy();
            expect(element.hasAttribute('data-ts-viz-id')).toBe(false);
            expect(element.hasAttribute('data-ts-status')).toBe(false);
            sendVizData(embed, 'viz-b', ['c1']);
            expect(second).toHaveBeenCalledTimes(1);
        });

        it('draws data that arrived before the chart was added', async () => {
            const { embed } = await renderEmbed();
            sendVizData(embed, 'viz-a', ['c1']);
            const onData = jest.fn();
            const { element } = draw(embed, { onData });
            await flushMicrotasks();
            expect(onData).toHaveBeenCalledTimes(1);
            expect(element.getAttribute('data-ts-status')).toBe('ready');
        });

        it('reports what cannot be shown as an error', async () => {
            const { embed } = await renderEmbed({}, { rendered: false });
            expect(() => embed.renderChart('viz-a', '#missing')).toThrow(
                ERROR_MESSAGE.HEADLESS_CHART_ELEMENT_NOT_FOUND,
            );
            const missing = draw(embed, { onData: jest.fn() }, 'deleted-viz');
            const undrawable = draw(embed);
            const refused = draw(embed, { onData: jest.fn() }, 'viz-b');
            (embed as any).executeCallbacks(EmbedEvent.LiveboardRendered, {
                data: { visualizations: [{ vizId: 'viz-a' }, { vizId: 'viz-b' }] },
            });
            sendVizData(embed, 'viz-a', ['c1']);
            (embed as any).executeCallbacks(EmbedEvent.Error, { data: { vizId: 'viz-b', error: 'No access' } });
            await flushMicrotasks();

            const message = ({ onError }: typeof missing) => onError.mock.calls[0][0].message;
            expect(message(missing)).toBe(ERROR_MESSAGE.HEADLESS_VIZ_NOT_FOUND);
            expect(message(undrawable)).toBe(ERROR_MESSAGE.HEADLESS_CHART_NOT_DRAWABLE);
            expect(message(refused)).toBe('No access');
            expect(refused.element.getAttribute('data-ts-status')).toBe('error');
        });

        describe('timeouts', () => {
            afterEach(() => jest.useRealTimers());

            it('fails every chart when the Liveboard does not load', async () => {
                jest.useFakeTimers();
                const { embed } = await renderEmbed({}, { rendered: false });
                const { onError, element } = draw(embed, { onData: jest.fn() });
                const filtered = expect(embed.filter([])).rejects.toThrow(
                    ERROR_MESSAGE.HEADLESS_LIVEBOARD_NOT_LOADED,
                );
                jest.advanceTimersByTime(60000);
                await filtered;
                expect(onError.mock.calls[0][0].message).toBe(ERROR_MESSAGE.HEADLESS_LIVEBOARD_NOT_LOADED);
                expect(element.getAttribute('data-ts-status')).toBe('error');
                (embed as any).onReload();
                expect(element.getAttribute('data-ts-status')).toBe('loading');
            });

            it('fails only charts on screen whose data does not come', async () => {
                jest.useFakeTimers();
                const { embed } = await renderEmbed();
                const visible = draw(embed, { onData: jest.fn() });
                const below = draw(embed, { onData: jest.fn() }, 'viz-b');
                onScreen(visible.element);
                jest.advanceTimersByTime(60000);
                expect(visible.onError.mock.calls[0][0].message).toBe(
                    ERROR_MESSAGE.HEADLESS_VIZ_DATA_TIMED_OUT,
                );
                expect(below.statuses()).toEqual(['loading']);
            });
        });
    });

    describe('changes', () => {
        const filterOn = (columnName: string, value: string) => (
            [{ columnName, operator: 'IN', values: [value] }] as any
        );
        const sentFilters = (trigger: jest.SpyInstance) => trigger.mock.calls
            .filter(([event]) => event === HostEvent.UpdateFilters)
            .map(([, { filters }]) => filters[0].values[0]);

        it('runs one at a time, and replaces a waiting change to the same column', async () => {
            const { embed, trigger } = await renderEmbed({ vizIds: ['viz-a'] });
            const done: string[] = [];
            const all = [
                embed.filter(filterOn('Color', 'red')).then(() => done.push('red')),
                embed.filter(filterOn('Color', 'blue')).then(() => done.push('blue')),
                embed.filter(filterOn('Color', 'green')).then(() => done.push('green')),
            ];
            await flushMicrotasks();
            expect(sentFilters(trigger)).toEqual(['red']);

            sendImpacted(embed, ['viz-a', 'off-screen']);
            await flushMicrotasks();
            expect(done).toEqual([]);
            sendVizData(embed, 'viz-a', ['c1']);
            await flushMicrotasks();
            expect(done).toEqual(['red']);
            expect(sentFilters(trigger)).toEqual(['red', 'green']);

            sendImpacted(embed, []);
            await Promise.all(all);
            expect(done).toHaveLength(3);
        });

        it('rejects a refused change and still runs the next one', async () => {
            const { embed, trigger } = await renderEmbed();
            const refused = embed.filter(filterOn('Missing', 'x'));
            const next = embed.filter(filterOn('Color', 'red'));
            await flushMicrotasks();
            (embed as any).executeCallbacks(EmbedEvent.Error, { data: { error: 'No such filter' } });
            await expect(refused).rejects.toThrow('No such filter');
            await flushMicrotasks();
            sendImpacted(embed, []);
            await next;
            expect(sentFilters(trigger)).toEqual(['x', 'red']);
        });

        it('finishes a change that affects nothing, and gives up on missing data', async () => {
            jest.useFakeTimers();
            try {
                const { embed } = await renderEmbed({ vizIds: ['viz-a'] });
                const unaffecting = embed.filter(filterOn('Color', 'red'));
                await Promise.resolve();
                await Promise.resolve();
                jest.advanceTimersByTime(5000);
                await unaffecting;

                const stuck = embed.updateParameters([{ name: 'P', value: 1 }]);
                await Promise.resolve();
                await Promise.resolve();
                sendImpacted(embed, ['viz-a']);
                jest.advanceTimersByTime(60000);
                await expect(stuck).rejects.toThrow(ERROR_MESSAGE.HEADLESS_CHANGE_TIMED_OUT);
            } finally {
                jest.useRealTimers();
            }
        });

        it('loads one viz again by taking it off screen and back', async () => {
            const { embed, trigger } = await renderEmbed({ vizIds: ['viz-a', 'viz-b'] });
            const element = document.createElement('div');
            const chart = embed.renderChart('viz-a', element, { onData: jest.fn() });
            const fail = () => (embed as any).executeCallbacks(EmbedEvent.Error, {
                data: { vizId: 'viz-a', error: 'No access' },
            });
            fail();
            const retried = chart.retry();
            await flushMicrotasks();
            expect(trigger.mock.calls).toEqual([
                [HostEvent.SetVizesOnHostScreen, { vizIds: ['viz-b'] }],
                [HostEvent.SetVizesOnHostScreen, { vizIds: ['viz-a', 'viz-b'] }],
            ]);
            expect(element.getAttribute('data-ts-status')).toBe('loading');
            sendVizData(embed, 'viz-a', ['c1']);
            await retried;
            await flushMicrotasks();
            expect(element.getAttribute('data-ts-status')).toBe('ready');

            const failedAgain = embed.getVizData('viz-a').retry();
            await flushMicrotasks();
            fail();
            await expect(failedAgain).rejects.toThrow('No access');
            expect(element.getAttribute('data-ts-status')).toBe('error');
        });

        it('keeps the error of a viz whose retry could not be sent', async () => {
            const { embed, trigger } = await renderEmbed({ vizIds: ['viz-a'] });
            const element = document.createElement('div');
            embed.renderChart('viz-a', element, { onData: jest.fn() });
            (embed as any).executeCallbacks(EmbedEvent.Error, { data: { vizId: 'viz-a', error: 'x' } });
            trigger.mockResolvedValueOnce(new Error('timed out') as any);
            await expect(embed.retry('viz-a')).rejects.toThrow('timed out');
            expect(element.getAttribute('data-ts-status')).toBe('error');
        });

        it('reloads, and resolves once the charts on screen have their filtered data', async () => {
            const { embed, trigger } = await renderEmbed({ vizIds: ['viz-a'] });
            sendVizData(embed, 'viz-a', ['c1']);
            const applied = embed.filter(filterOn('Color', 'red'));
            await flushMicrotasks();
            sendImpacted(embed, []);
            await applied;
            trigger.mockImplementation(async (event: any) => {
                if (event === HostEvent.Reload) (embed as any).onReload();
                return undefined as any;
            });

            const onDone = jest.fn();
            const reloaded = embed.reload().then(onDone);
            await flushMicrotasks();
            markRendered(embed);
            await flushMicrotasks();
            expect(sentFilters(trigger)).toEqual(['red', 'red']);
            sendVizData(embed, 'viz-a', ['c1']);
            await flushMicrotasks();
            expect(onDone).not.toHaveBeenCalled();

            sendImpacted(embed, ['viz-a']);
            sendVizData(embed, 'viz-a', ['c1']);
            await reloaded;
            expect(onDone).toHaveBeenCalledTimes(1);
        });

        it('reloads the whole Liveboard to retry a viz when it did not load', async () => {
            jest.useFakeTimers();
            try {
                const { embed } = await renderEmbed({}, { rendered: false });
                jest.advanceTimersByTime(60000);
                const reload = jest.spyOn(embed, 'reload').mockResolvedValue(undefined);
                await embed.retry('viz-a');
                expect(reload).toHaveBeenCalledTimes(1);
            } finally {
                jest.useRealTimers();
            }
        });

        it('applies filters again after a reload, and sends an interrupted one again', async () => {
            const embed = new HeadlessLiveboardEmbed({ liveboardId: 'lb-1', container: getRootEl() });
            await embed.render();
            const send = jest.spyOn((embed as any).hostEventClient, 'triggerHostEvent')
                .mockResolvedValue(undefined);
            markRendered(embed);
            const applied = embed.filter(filterOn('Color', 'red'));
            await flushMicrotasks();
            sendImpacted(embed, []);
            await applied;
            const interrupted = embed.filter(filterOn('Size', 'xl'));
            const drill = embed.drillDown('c1', { vizId: 'viz-a' });
            const drillRefused = expect(drill).rejects.toThrow(ERROR_MESSAGE.HEADLESS_VIZ_NOT_ON_SCREEN);
            await flushMicrotasks();
            send.mockClear();

            embed.trigger(HostEvent.Reload);
            markRendered(embed);
            await flushMicrotasks();
            expect(send.mock.calls.map(([event, data]: any) => [event, data?.filters?.[0].columnName])).toEqual([
                [HostEvent.Reload, undefined],
                [HostEvent.UpdateFilters, 'Color'],
                [HostEvent.UpdateFilters, 'Size'],
            ]);
            sendImpacted(embed, []);
            await interrupted;
            await drillRefused;
        });

        it('rejects unfinished and later changes once destroyed', async () => {
            const { embed } = await renderEmbed();
            const running = embed.filter(filterOn('Color', 'red'));
            const waiting = embed.filter(filterOn('Size', 'xl'));
            await flushMicrotasks();
            embed.destroy();
            await expect(running).rejects.toThrow(ERROR_MESSAGE.HEADLESS_LIVEBOARD_DESTROYED);
            await expect(waiting).rejects.toThrow(ERROR_MESSAGE.HEADLESS_LIVEBOARD_DESTROYED);
            await expect(embed.filter([])).rejects.toThrow(ERROR_MESSAGE.HEADLESS_LIVEBOARD_DESTROYED);
        });

        it('rejects a change made before render', async () => {
            const embed = new HeadlessLiveboardEmbed({ liveboardId: 'lb-1', container: getRootEl() });
            await expect(embed.filter([])).rejects.toThrow(ERROR_MESSAGE.RENDER_BEFORE_EVENTS_REQUIRED);
        });
    });

    describe('point actions', () => {
        const DAY_BUCKET = 1;
        const clickedPoint = {
            tuple: [
                { columnId: 'color', value: 'red' },
                { columnId: 'day', value: 1700000000 },
                { columnId: 'revenue', value: 10 },
            ],
        };
        const point = { vizId: 'viz-a', clickedPoint };
        const renderWithData = async () => {
            const rendered = await renderEmbed({ vizIds: ['viz-a', 'viz-b'] });
            ['viz-a', 'viz-b'].forEach((vizId) => {
                (rendered.embed as any).executeCallbacks(EmbedEvent.HeadlessVizData, {
                    data: {
                        vizId,
                        columns: [
                            { id: 'color', name: 'Color', type: 'ATTRIBUTE' },
                            { id: 'day', name: 'Day', type: 'ATTRIBUTE' },
                            { id: 'revenue', name: 'Revenue', type: 'MEASURE' },
                        ],
                        chartModel: { columns: [{ id: 'day', timeBucket: DAY_BUCKET }] },
                    },
                });
            });
            return rendered;
        };
        const finish = async (embed: HeadlessLiveboardEmbed, change: Promise<unknown>, times = 1) => {
            for (let i = 0; i < times; i += 1) {
                await flushMicrotasks();
                sendImpacted(embed, []);
            }
            await change;
        };

        it('needs a target until a point is selected', async () => {
            const { embed, trigger } = await renderWithData();
            await expect(embed.crossFilter()).rejects.toThrow(ERROR_MESSAGE.HEADLESS_NO_POINT_SELECTED);
            embed.selectPoint(point);
            expect(embed.getSelectedPoint()).toEqual(point);
            await finish(embed, embed.crossFilter());
            expect(trigger).toHaveBeenLastCalledWith(HostEvent.UpdateCrossFilter, {
                vizId: 'viz-a', conditions: [{ columnName: 'Color', values: ['red'] }],
            });

            sendVizData(embed, 'viz-a', ['other']);
            expect(embed.getSelectedPoint()).toBeUndefined();
        });

        it('replaces a cross-filter on the same column, and removes only its own', async () => {
            const { embed, trigger } = await renderWithData();
            await finish(embed, embed.crossFilter(point));
            await finish(embed, embed.crossFilter({ ...point, vizId: 'viz-b' }), 2);
            await embed.removeCrossFilter({ vizId: 'viz-a' });
            await finish(embed, embed.removeCrossFilter({ vizId: 'viz-b' }));
            const conditions = [{ columnName: 'Color', values: ['red'] }];
            expect(trigger.mock.calls.map(([, data]) => data)).toEqual([
                { vizId: 'viz-a', conditions },
                { vizId: 'viz-a', conditions: [] },
                { vizId: 'viz-b', conditions },
                { vizId: 'viz-b', conditions: [] },
            ]);
        });

        it('filters by every selected point, and refuses a point with only measures', async () => {
            const { embed, trigger } = await renderWithData();
            const other = { tuple: [{ columnId: 'color', value: 'blue' }] };
            await finish(embed, embed.crossFilter({ ...point, selectedPoints: [other] }));
            expect(trigger).toHaveBeenLastCalledWith(HostEvent.UpdateCrossFilter, {
                vizId: 'viz-a', conditions: [{ columnName: 'Color', values: ['red', 'blue'] }],
            });
            const measure = { tuple: [{ columnId: 'revenue', value: 10 }] };
            await expect(embed.crossFilter({ vizId: 'viz-a', clickedPoint: measure })).rejects.toThrow(
                ERROR_MESSAGE.HEADLESS_POINT_NOT_FILTERABLE,
            );
        });

        it('gets underlying data and filter values', async () => {
            const { embed, trigger } = await renderWithData();
            const columns = [{ id: 'color' }, { id: 'store' }];
            trigger.mockResolvedValue({
                vizId: 'viz-a',
                columns,
                queryData: [{ data: { columns: ['store', 'color'], dataValue: [['s1', 'red']] } }],
            } as any);
            const data = { columns, rows: [['red', 's1']] };
            expect(await embed.getUnderlyingData({ ...point, maxRows: 5 })).toEqual(data);
            expect(trigger).toHaveBeenLastCalledWith(HostEvent.GetHeadlessUnderlyingData, {
                ...point, maxRows: 5,
            });
            await embed.getUnderlyingData({ vizId: 'viz-a', row: ['red', 1700000000, 10] });
            expect(trigger).toHaveBeenLastCalledWith(HostEvent.GetHeadlessUnderlyingData, point);
            await expect(embed.getUnderlyingData({ vizId: 'off-screen' })).rejects.toThrow(
                ERROR_MESSAGE.HEADLESS_VIZ_NOT_ON_SCREEN,
            );
            trigger.mockResolvedValueOnce({ columnName: 'Color', values: ['red'] } as any);
            expect(await embed.getFilterValues('Color', 're')).toEqual(['red']);
            trigger.mockResolvedValueOnce(new Error('timed out') as any);
            await expect(embed.getFilterValues('Color')).rejects.toThrow('timed out');
        });

        it('resets a viz, and goes back to ready when a drill is refused', async () => {
            const { embed, trigger } = await renderWithData();
            const element = document.createElement('div');
            embed.renderChart('viz-a', element, { onData: jest.fn() });
            const reset = embed.resetViz('viz-a');
            await flushMicrotasks();
            expect(trigger).toHaveBeenLastCalledWith(HostEvent.ResetHeadlessDrill, { vizId: 'viz-a' });
            expect(element.getAttribute('data-ts-status')).toBe('updating');
            sendVizData(embed, 'viz-a', ['color']);
            await reset;

            trigger.mockRejectedValueOnce({ error: 'Cannot drill here' });
            await expect(embed.drillDown('size', point)).rejects.toThrow('Cannot drill here');
            expect(element.getAttribute('data-ts-status')).toBe('ready');
        });
    });
});
