import {
    getHeadlessInternals,
    HeadlessLiveboardEmbed,
    HeadlessState,
    isVizPointEventPrevented,
    VizError,
    VizPointEvent,
} from './headless-liveboard';
import * as authInstance from '../auth';
import { init } from '../index';
import {
    AuthType,
    EmbedErrorCodes,
    EmbedEvent,
    HostEvent,
    RuntimeFilterOp,
} from '../types';
import type { HeadlessVizDataPayload } from '../contracts/embed-event-payloads';
import { getIFrameEl } from '../test/test-utils';
import { logger } from '../utils/logger';

const thoughtSpotHost = 'tshost';

type ObserverCallback = (entries: Partial<IntersectionObserverEntry>[]) => void;
let intersect: ObserverCallback;
const observe = jest.fn();
const unobserve = jest.fn();
const disconnect = jest.fn();

beforeAll(() => {
    init({ thoughtSpotHost, authType: AuthType.None });
    jest.spyOn(authInstance, 'postLoginService').mockImplementation(() => Promise.resolve(undefined));
    (window as any).IntersectionObserver = jest.fn((callback: ObserverCallback) => {
        intersect = callback;
        return { observe, unobserve, disconnect };
    });
});

beforeEach(() => {
    document.body.innerHTML = '';
    jest.clearAllMocks();
});

afterEach(() => {
    jest.useRealTimers();
});

const flush = async (times = 40) => {
    for (let i = 0; i < times; i += 1) {
        await Promise.resolve();
    }
};

const COLUMNS = [
    { id: 'c-color', name: 'Color', type: 'ATTRIBUTE', dataType: 'CHAR' },
    { id: 'c-rev', name: 'Revenue', type: 'MEASURE', dataType: 'DOUBLE' },
];

const vizPayload = (vizId: string, overrides: Partial<HeadlessVizDataPayload> = {}): HeadlessVizDataPayload => ({
    vizId,
    name: `Viz ${vizId}`,
    vizType: 'TABLE',
    columns: COLUMNS,
    queryData: [{ data: { columns: ['c-color', 'c-rev'], dataValue: [['almond', 10], ['black', 20]] } }],
    ...overrides,
});

const fire = (embed: HeadlessLiveboardEmbed, event: EmbedEvent, data: unknown) => {
    (embed as any).executeCallbacks(event, { type: event, data });
};

const sendData = (embed: HeadlessLiveboardEmbed, vizId: string, overrides: Partial<HeadlessVizDataPayload> = {}) => {
    fire(embed, EmbedEvent.HeadlessVizData, vizPayload(vizId, overrides));
};

const markRendered = (embed: HeadlessLiveboardEmbed, data: Record<string, unknown> = {}) => {
    fire(embed, EmbedEvent.LiveboardRendered, data);
};

const KNOWN = ['viz-a', 'viz-b', 'viz-c'].map((vizId) => ({ vizId }));

type Config = Partial<ConstructorParameters<typeof HeadlessLiveboardEmbed>[0]>;

const renderEmbed = async (
    config: Config = {},
    { rendered = true, responses = {} as Partial<Record<HostEvent, unknown>> } = {},
) => {
    const embed = new HeadlessLiveboardEmbed({ liveboardId: 'lb-1', ...config });
    await embed.render();
    const trigger = jest.spyOn(embed, 'trigger').mockImplementation(
        async (event: HostEvent) => responses[event] as any,
    );
    if (rendered) {
        markRendered(embed, { visualizations: KNOWN, activeTabId: 'tab-1' });
        await flush();
    }
    return { embed, trigger };
};

const calls = (trigger: jest.SpyInstance, event: HostEvent) => trigger.mock.calls
    .filter(([type]) => type === event)
    .map(([, data]) => data);

const chartElement = (top = 0) => {
    const element = document.createElement('div');
    element.getBoundingClientRect = () => ({
        top, bottom: top + 100, left: 0, right: 100,
    } as DOMRect);
    document.body.appendChild(element);
    return element;
};

const clickRow = (element: HTMLElement, row: number, type = 'click') => {
    const cell = element.querySelectorAll('tbody tr')[row].firstElementChild;
    cell.dispatchEvent(new MouseEvent(type, {
        bubbles: true, cancelable: true, clientX: 7, clientY: 8,
    }));
};

const drawn = async (embed: HeadlessLiveboardEmbed, vizId = 'viz-a', options = {}) => {
    const element = chartElement();
    const handle = embed.renderViz(vizId, element, options);
    await flush();
    sendData(embed, vizId);
    return { element, handle };
};

const rejection = async (promise: Promise<unknown>): Promise<VizError> => {
    try {
        await promise;
    } catch (error) {
        return error;
    }
    throw new Error('expected a rejection');
};

// Runs a queued change to the end under fake timers.
const settle = async <T, >(change: Promise<T>, before?: () => void): Promise<T> => {
    await flush();
    before?.();
    jest.advanceTimersByTime(1500);
    await flush();
    return change;
};

describe('HeadlessLiveboardEmbed', () => {
    describe('loading', () => {
        it('loads the headless route with the vizzes on screen and preloaded', async () => {
            const embed = new HeadlessLiveboardEmbed({ liveboardId: 'a/b', preloadVizIds: ['viz-z'] });
            embed.renderViz('viz-a', chartElement());
            embed.renderViz('viz-off', chartElement(5000));
            await embed.render();
            expect(getIFrameEl().src).toContain('#/embed/headless-liveboard/a%2Fb?vizesOnHostScreen=viz-a%2Cviz-z');
        });

        it('adds nothing to the page until render, and removes its frame on destroy', async () => {
            const embed = new HeadlessLiveboardEmbed({ liveboardId: 'lb-1' });
            expect(document.body.childElementCount).toBe(0);
            await embed.render();
            const holder = getIFrameEl().closest('[aria-hidden="true"]') as HTMLElement;
            expect(holder.parentElement).toBe(document.body);
            embed.destroy();
            expect(holder.isConnected).toBe(false);
        });

        it('raises a validation error without a liveboard id', async () => {
            const embed = new HeadlessLiveboardEmbed({ liveboardId: '' });
            const handleError = jest.spyOn(embed as any, 'handleError').mockImplementation(() => undefined);
            await embed.render();
            expect(handleError).toHaveBeenCalledWith(expect.objectContaining({
                code: EmbedErrorCodes.LIVEBOARD_ID_MISSING,
            }));
        });

        it('loads with runtime filters and parameters, which win over the initial state', async () => {
            const embed = new HeadlessLiveboardEmbed({
                liveboardId: 'lb-1',
                runtimeFilters: [{ columnName: 'Region', operator: RuntimeFilterOp.EQ, values: ['West'] }],
                runtimeParameters: [{ name: 'Window', value: 30 }],
                initialState: {
                    liveboardFilters: [],
                    runtimeFilters: [
                        { columnName: 'Region', operator: RuntimeFilterOp.EQ, values: ['East'] },
                        { columnName: 'Color', operator: RuntimeFilterOp.EQ, values: ['red'] },
                    ],
                    runtimeParameters: [{ name: 'Window', value: 90 }, { name: 'Year', value: 2026 }],
                    vizPointFilters: [],
                    includeExcludeFilters: [],
                    drills: [],
                    activeTabId: '',
                },
            });
            expect(embed.getState().runtimeFilters).toEqual([
                { columnName: 'Region', operator: RuntimeFilterOp.EQ, values: ['West'] },
                { columnName: 'Color', operator: RuntimeFilterOp.EQ, values: ['red'] },
            ]);
            expect(embed.getState().runtimeParameters).toEqual([
                { name: 'Window', value: 30 }, { name: 'Year', value: 2026 },
            ]);
            expect((embed as any).viewConfig.runtimeFilters).toHaveLength(2);
        });

        it('starts loading charts 500px above and below the viewport, or as configured', async () => {
            const { embed } = await renderEmbed();
            embed.renderViz('viz-a', chartElement());
            expect(window.IntersectionObserver).toHaveBeenLastCalledWith(expect.any(Function), { rootMargin: '500px 0px' });

            const { embed: custom } = await renderEmbed({ lazyLoadingMargin: '0px' });
            custom.renderViz('viz-a', chartElement());
            expect(window.IntersectionObserver).toHaveBeenLastCalledWith(expect.any(Function), { rootMargin: '0px' });

            const consoleError = jest.spyOn(logger, 'error').mockImplementation(() => undefined);
            const { embed: invalid } = await renderEmbed({ lazyLoadingMargin: 'lots' });
            invalid.renderViz('viz-a', chartElement());
            expect(window.IntersectionObserver).toHaveBeenLastCalledWith(expect.any(Function), { rootMargin: '500px 0px' });
            consoleError.mockRestore();
        });

        it('chains on and off', async () => {
            const embed = new HeadlessLiveboardEmbed({ liveboardId: 'lb-1' });
            const callback = jest.fn();
            expect(embed.on(EmbedEvent.LiveboardRendered, callback)).toBe(embed);
            expect(embed.off(EmbedEvent.LiveboardRendered, callback)).toBe(embed);
        });
    });

    describe('charts on screen', () => {
        it('sends the vizzes on screen once the Liveboard has rendered, in one update per task', async () => {
            const { embed, trigger } = await renderEmbed({}, { rendered: false });
            embed.renderViz('viz-a', chartElement());
            embed.renderViz('viz-b', chartElement());
            await flush();
            expect(calls(trigger, HostEvent.SetVizesOnHostScreen)).toEqual([]);

            markRendered(embed);
            await flush();
            expect(calls(trigger, HostEvent.SetVizesOnHostScreen)).toEqual([{ vizIds: ['viz-a', 'viz-b'] }]);
        });

        it('follows charts as they scroll on and off screen, and does not resend an unchanged set', async () => {
            const { embed, trigger } = await renderEmbed();
            const far = chartElement(5000);
            embed.renderViz('viz-a', far);
            await flush();
            expect(calls(trigger, HostEvent.SetVizesOnHostScreen)).toEqual([]);

            intersect([{ target: far, isIntersecting: true }]);
            await flush();
            intersect([{ target: far, isIntersecting: true }, { target: chartElement(), isIntersecting: true }]);
            await flush();
            intersect([{ target: far, isIntersecting: false }]);
            await flush();
            expect(calls(trigger, HostEvent.SetVizesOnHostScreen)).toEqual([{ vizIds: ['viz-a'] }, { vizIds: [] }]);
        });

        it('finds the element by selector, replaces a chart drawn in the same element, and throws without one', async () => {
            const { embed } = await renderEmbed();
            const element = chartElement();
            element.id = 'revenue';
            const first = jest.fn();
            embed.renderViz('viz-a', '#revenue', { onStatusChange: first });
            embed.renderViz('viz-b', element);
            sendData(embed, 'viz-a');
            expect(first.mock.calls).toEqual([['loading']]);
            expect(unobserve).toHaveBeenCalledWith(element);

            expect(() => embed.renderViz('viz-a', '#missing')).toThrow(expect.objectContaining({
                code: EmbedErrorCodes.VIZ_LOAD_FAILED, vizId: 'viz-a',
            }));
        });
    });

    describe('data and status', () => {
        it('draws a chart, then shows it updating while a change reloads it', async () => {
            const { embed } = await renderEmbed();
            const onStatusChange = jest.fn();
            const { element, handle } = await drawn(embed, 'viz-a', { onStatusChange });
            expect(element.querySelectorAll('tbody tr')).toHaveLength(2);
            expect(handle.getData()).toEqual(expect.objectContaining({ vizId: 'viz-a', vizName: 'Viz viz-a', chartType: 'TABLE' }));

            fire(embed, EmbedEvent.VizesImpacted, { vizIds: ['viz-a', 'viz-unknown'] });
            sendData(embed, 'viz-a', { queryData: [{ data: { dataValue: [['coral', 1]] } }] });
            expect(onStatusChange.mock.calls.map(([status]) => status)).toEqual(['loading', 'ready', 'updating', 'ready']);
            expect(element.textContent).toContain('coral');
        });

        it('hands the data to onData, draws nothing and fires no point callbacks', async () => {
            const { embed } = await renderEmbed();
            const onData = jest.fn();
            const onStatusChange = jest.fn();
            const onVizPointClick = jest.fn();
            const element = chartElement();
            element.textContent = 'mine';
            embed.renderViz('viz-a', element, { onData, onStatusChange, onVizPointClick });
            sendData(embed, 'viz-a');
            expect(element.textContent).toBe('mine');
            expect(onData).toHaveBeenCalledWith(expect.objectContaining({
                rows: [['almond', 10], ['black', 20]],
            }));
            expect(onStatusChange).toHaveBeenLastCalledWith('ready');
            element.dispatchEvent(new MouseEvent('click', { bubbles: true }));
            expect(onVizPointClick).not.toHaveBeenCalled();
        });

        it('draws data that arrived before the chart was drawn', async () => {
            const { embed } = await renderEmbed();
            sendData(embed, 'viz-a');
            const element = chartElement();
            const onStatusChange = jest.fn();
            embed.renderViz('viz-a', element, { onStatusChange });
            expect(element.querySelector('table')).not.toBeNull();
            expect(onStatusChange.mock.calls).toEqual([['ready']]);
        });

        it('fails a chart whose data takes too long, and recovers when data arrives', async () => {
            const { embed } = await renderEmbed();
            jest.useFakeTimers();
            const onError = jest.fn();
            const onStatusChange = jest.fn();
            embed.renderViz('viz-a', chartElement(), { onError, onStatusChange });
            await flush();
            jest.advanceTimersByTime(60000);
            expect(onError).toHaveBeenCalledWith(expect.objectContaining({
                code: EmbedErrorCodes.VIZ_LOAD_FAILED, vizId: 'viz-a', errorType: 'API',
            }));
            expect(onStatusChange).toHaveBeenLastCalledWith('error');
            sendData(embed, 'viz-a');
            expect(onStatusChange).toHaveBeenLastCalledWith('ready');
        });

        it('fails the charts, and rejects calls, when the Liveboard fails to load', async () => {
            const { embed } = await renderEmbed({}, { rendered: false });
            const onError = jest.fn();
            const handle = embed.renderViz('viz-a', chartElement(), { onError });
            const pending = rejection(handle.getUnderlyingData());
            fire(embed, EmbedEvent.Error, { message: 'no access to the Liveboard' });
            expect(onError).toHaveBeenCalledWith(expect.objectContaining({
                code: EmbedErrorCodes.VIZ_LOAD_FAILED, message: 'no access to the Liveboard',
            }));
            expect(await pending).toEqual(expect.objectContaining({ code: EmbedErrorCodes.VIZ_LOAD_FAILED, vizId: 'viz-a' }));
            expect(await rejection(embed.getFilters())).toEqual(expect.objectContaining({ code: EmbedErrorCodes.VIZ_LOAD_FAILED }));

            const late = jest.fn();
            embed.renderViz('viz-b', chartElement(), { onError: late });
            expect(late).toHaveBeenCalled();
        });

        it('fails when the Liveboard does not load in time, or render fails', async () => {
            jest.useFakeTimers();
            const embed = new HeadlessLiveboardEmbed({ liveboardId: 'lb-1' });
            const onError = jest.fn();
            embed.renderViz('viz-a', chartElement(), { onError });
            (embed as any).startLoadTimer();
            jest.advanceTimersByTime(60000);
            expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: 'The Liveboard did not load in time' }));
            jest.useRealTimers();

            const broken = new HeadlessLiveboardEmbed({ liveboardId: 'lb-1' });
            jest.spyOn(broken as any, 'renderV1Embed').mockRejectedValue(new Error('boom'));
            await expect(broken.render()).rejects.toThrow('boom');
            expect(await rejection(broken.getViz('viz-a').reload())).toEqual(expect.objectContaining({ message: 'boom' }));
        });

        it('ignores errors without a viz once loaded, and data without a viz', async () => {
            const { embed } = await renderEmbed();
            const onError = jest.fn();
            await drawn(embed, 'viz-a', { onError });
            fire(embed, EmbedEvent.Error, { message: 'toast' });
            fire(embed, EmbedEvent.HeadlessVizData, {});
            expect(onError).not.toHaveBeenCalled();
        });
    });

    describe('when a chart can\'t load', () => {
        it('reports a vizId that is not on the Liveboard', async () => {
            const { embed, trigger } = await renderEmbed();
            const onError = jest.fn();
            const onStatusChange = jest.fn();
            const handle = embed.renderViz('viz-gone', chartElement(), { onError, onStatusChange });
            expect(onStatusChange).toHaveBeenLastCalledWith('error');
            expect(onError).toHaveBeenCalledWith(expect.objectContaining({ code: EmbedErrorCodes.VIZ_NOT_FOUND, vizId: 'viz-gone' }));
            expect(handle.getData()).toBeUndefined();
            await Promise.all([
                handle.reload(), handle.getUnderlyingData(), handle.reset(), handle.clearVizPointFilter(),
            ].map(async (call) => expect((await rejection(call)).code).toBe(EmbedErrorCodes.VIZ_NOT_FOUND)));
            expect(calls(trigger, HostEvent.ReloadHeadlessViz)).toEqual([]);
        });

        it('reports a wrong vizId on a handle from getViz, even before the Liveboard loads', async () => {
            const { embed } = await renderEmbed({}, { rendered: false });
            const handle = embed.getViz('viz-gone');
            const pending = rejection(handle.getUnderlyingData());
            markRendered(embed, { visualizations: KNOWN });
            expect((await pending).code).toBe(EmbedErrorCodes.VIZ_NOT_FOUND);
            expect(embed.getViz('viz-gone')).toBe(handle);
        });

        it('reports a chart the user can\'t see', async () => {
            const { embed } = await renderEmbed();
            const onError = jest.fn();
            const { handle } = await drawn(embed, 'viz-b', { onError });
            fire(embed, EmbedEvent.Error, { vizId: 'viz-b', code: EmbedErrorCodes.VIZ_ACCESS_DENIED, message: 'no access' });
            expect(onError).toHaveBeenCalledWith(expect.objectContaining({ code: EmbedErrorCodes.VIZ_ACCESS_DENIED }));
            expect((await rejection(handle.getUnderlyingData())).code).toBe(EmbedErrorCodes.VIZ_ACCESS_DENIED);

            const other = jest.fn();
            embed.renderViz('viz-c', chartElement(), { onError: other });
            fire(embed, EmbedEvent.Error, { vizId: 'viz-c', code: 'SOMETHING', message: ['a', 'b'] });
            expect(other).toHaveBeenCalledWith(expect.objectContaining({ code: EmbedErrorCodes.VIZ_LOAD_FAILED }));
        });

        it('loads a chart that is not drawn, or off screen, when its data is asked for', async () => {
            const { embed, trigger } = await renderEmbed({}, {
                responses: {
                    [HostEvent.GetHeadlessUnderlyingData]: {
                        vizId: 'viz-b', columns: COLUMNS, queryData: [{ data: { dataValue: [['almond', 1]] } }],
                    },
                },
            });
            const handle = embed.getViz('viz-b');
            expect(handle.getData()).toBeUndefined();
            const rows = handle.getUnderlyingData();
            await flush();
            expect(calls(trigger, HostEvent.SetVizesOnHostScreen)).toEqual([{ vizIds: ['viz-b'] }]);
            sendData(embed, 'viz-b');
            expect(await rows).toEqual({
                columns: [
                    { id: 'c-color', name: 'Color', type: 'ATTRIBUTE', dataType: 'CHAR' },
                    { id: 'c-rev', name: 'Revenue', type: 'MEASURE', dataType: 'DOUBLE' },
                ],
                rows: [['almond', 1]],
            });
            expect(calls(trigger, HostEvent.GetHeadlessUnderlyingData)).toEqual([{ vizId: 'viz-b' }]);
            await flush();
            expect(calls(trigger, HostEvent.SetVizesOnHostScreen)).toEqual([{ vizIds: ['viz-b'] }, { vizIds: [] }]);

            const offScreen = embed.renderViz('viz-c', chartElement(5000));
            const reloaded = offScreen.reload();
            await flush();
            expect(calls(trigger, HostEvent.SetVizesOnHostScreen)).toContainEqual({ vizIds: ['viz-c'] });
            sendData(embed, 'viz-c');
            await reloaded;
            expect(calls(trigger, HostEvent.ReloadHeadlessViz)).toEqual([]);
        });

        it('has the data of preloaded vizzes without drawing them', async () => {
            const { embed } = await renderEmbed({ preloadVizIds: ['viz-a'] });
            sendData(embed, 'viz-a');
            expect(embed.getViz('viz-a').getData().rows).toHaveLength(2);
        });

        it('rejects point actions with no selected point', async () => {
            const { embed } = await renderEmbed();
            const handle = embed.getViz('viz-a');
            const actions = [
                handle.getDrillColumnsOnVizPoint(),
                handle.drillDownOnVizPoint('c-x'),
                handle.getUnderlyingDataOnVizPoint(),
                handle.filterOnVizPoint(),
                handle.includeOnlyOnVizPoint(),
                handle.excludeOnVizPoint(),
            ];
            const errors = await Promise.all(actions.map(rejection));
            errors.forEach((error) => expect(error).toEqual(expect.objectContaining({
                code: EmbedErrorCodes.NO_SELECTED_POINT, errorType: 'VALIDATION_ERROR', vizId: 'viz-a',
            })));
        });
    });

    describe('handles', () => {
        it('returns the same handle from renderViz and getViz, with its ids', async () => {
            const { embed } = await renderEmbed();
            const handle = embed.renderViz('viz-a', chartElement());
            expect(embed.getViz('viz-a')).toBe(handle);
            expect(handle.vizId).toBe('viz-a');
            expect(handle.parentKey).toBe('lb-1');
            getHeadlessInternals(embed).setParentKey('sales-west');
            expect(handle.parentKey).toBe('sales-west');
        });

        it('removes the chart from its element on destroy, and keeps the others', async () => {
            const { embed } = await renderEmbed();
            const { element, handle } = await drawn(embed, 'viz-a');
            const other = await drawn(embed, 'viz-b');
            handle.destroy();
            expect(element.childElementCount).toBe(0);
            expect(other.element.querySelector('table')).not.toBeNull();
        });

        it('reloads one chart and resolves when its new data has drawn', async () => {
            const { embed, trigger } = await renderEmbed();
            const onStatusChange = jest.fn();
            const { handle } = await drawn(embed, 'viz-a', { onStatusChange });
            const reloaded = handle.reload();
            await flush();
            expect(calls(trigger, HostEvent.ReloadHeadlessViz)).toEqual([{ vizId: 'viz-a' }]);
            expect(onStatusChange).toHaveBeenLastCalledWith('updating');
            sendData(embed, 'viz-a');
            await reloaded;
            expect(onStatusChange).toHaveBeenLastCalledWith('ready');
        });

        it('reloads a failed chart, and rejects if it fails again', async () => {
            const { embed } = await renderEmbed();
            jest.useFakeTimers();
            const onStatusChange = jest.fn();
            const handle = embed.renderViz('viz-a', chartElement(), { onStatusChange });
            await flush();
            jest.advanceTimersByTime(60000);
            expect(onStatusChange).toHaveBeenLastCalledWith('error');
            const reloaded = rejection(handle.reload());
            await flush();
            expect(onStatusChange).toHaveBeenLastCalledWith('loading');
            jest.advanceTimersByTime(60000);
            expect((await reloaded).code).toBe(EmbedErrorCodes.VIZ_LOAD_FAILED);
        });
    });

    describe('points', () => {
        it('selects the clicked point of each chart and reports it', async () => {
            const { embed } = await renderEmbed();
            const onVizPointClick = jest.fn();
            const onVizPointDoubleClick = jest.fn();
            const { element, handle } = await drawn(embed, 'viz-a', { onVizPointClick, onVizPointDoubleClick });
            const other = await drawn(embed, 'viz-b');
            expect(handle.getSelectedPoint()).toBeUndefined();
            expect(embed.getSelectedPoint()).toBeUndefined();

            clickRow(element, 1);
            const expected = {
                vizId: 'viz-a',
                parentKey: 'lb-1',
                clickedPoint: {
                    selectedAttributes: [{ column: { id: 'c-color', name: 'Color', dataType: 'CHAR' }, value: 'black' }],
                    selectedMeasures: [{ column: { id: 'c-rev', name: 'Revenue', dataType: 'DOUBLE' }, value: 20 }],
                },
                selectedPoints: [] as unknown[],
            };
            expect(handle.getSelectedPoint()).toEqual(expected);
            expect(onVizPointClick).toHaveBeenCalledWith(expect.objectContaining({ ...expected, clientX: 7, clientY: 8 }));
            clickRow(element, 0, 'dblclick');
            expect(onVizPointDoubleClick).toHaveBeenCalled();

            clickRow(other.element, 0);
            expect(handle.getSelectedPoint().clickedPoint.selectedAttributes[0].value).toBe('almond');
            expect(other.handle.getSelectedPoint().vizId).toBe('viz-b');
            expect(embed.getSelectedPoint().vizId).toBe('viz-b');
        });

        it('clears a chart\'s selected point when its data changes', async () => {
            const { embed } = await renderEmbed();
            const { element, handle } = await drawn(embed, 'viz-a');
            clickRow(element, 0);
            sendData(embed, 'viz-a');
            expect(handle.getSelectedPoint()).toBeDefined();
            sendData(embed, 'viz-a', { queryData: [{ data: { dataValue: [['coral', 1]] } }] });
            expect(handle.getSelectedPoint()).toBeUndefined();
            expect(embed.getSelectedPoint()).toBeDefined();
        });

        it('reports hovers without selecting, and right-clicks that can be prevented', async () => {
            const { embed } = await renderEmbed();
            const onVizPointHover = jest.fn();
            const onVizPointRightClick = jest.fn((event: VizPointEvent) => event.preventDefault());
            const { element, handle } = await drawn(embed, 'viz-a', { onVizPointHover, onVizPointRightClick });
            clickRow(element, 0, 'mouseover');
            expect(onVizPointHover).toHaveBeenLastCalledWith(expect.objectContaining({ vizId: 'viz-a' }));
            element.dispatchEvent(new MouseEvent('mouseleave'));
            expect(onVizPointHover).toHaveBeenLastCalledWith(null);
            expect(handle.getSelectedPoint()).toBeUndefined();

            clickRow(element, 0, 'contextmenu');
            const [event] = onVizPointRightClick.mock.calls[0];
            expect(isVizPointEventPrevented(event)).toBe(true);
            expect(handle.getSelectedPoint()).toBeDefined();
        });

        it('gets drill columns once per column set, and drills the chart', async () => {
            const { embed, trigger } = await renderEmbed({}, {
                responses: {
                    [HostEvent.GetHeadlessDrillColumns]: { vizId: 'viz-a', columns: [{ id: 'c-ship', name: 'Ship Mode', extra: 1 }] },
                },
            });
            const stateEvents = jest.fn();
            embed.on(EmbedEvent.HeadlessStateChanged, stateEvents);
            const { element, handle } = await drawn(embed, 'viz-a');
            clickRow(element, 0);
            expect(await handle.getDrillColumnsOnVizPoint()).toEqual([{ id: 'c-ship', name: 'Ship Mode' }]);
            await handle.getDrillColumnsOnVizPoint();
            expect(calls(trigger, HostEvent.GetHeadlessDrillColumns)).toEqual([{ vizId: 'viz-a' }]);

            jest.useFakeTimers();
            const drilled = handle.drillDownOnVizPoint('c-ship');
            await settle(drilled, () => {
                expect(calls(trigger, HostEvent.HeadlessDrilldown)).toEqual([{
                    vizId: 'viz-a',
                    clickedPoint: { tuple: [{ columnId: 'c-color', value: 'almond' }, { columnId: 'c-rev', value: 10 }] },
                    selectedPoints: [],
                    columnGuid: 'c-ship',
                }]);
                sendData(embed, 'viz-a', { columns: [{ id: 'c-ship2', name: 'Ship Mode' }, COLUMNS[1]] });
            });
            expect(embed.getState().drills).toEqual([
                { vizId: 'viz-a', path: [{ columnName: 'Ship Mode', value: 'almond' }] },
            ]);
            expect(stateEvents).toHaveBeenCalledWith(
                expect.objectContaining({ data: { state: embed.getState() } }),
                expect.anything(),
            );
        });

        it('rejects drill columns ThoughtSpot can\'t give, and asks again next time', async () => {
            const { embed, trigger } = await renderEmbed();
            const { element, handle } = await drawn(embed, 'viz-a');
            clickRow(element, 0);
            trigger.mockResolvedValueOnce({ error: { code: EmbedErrorCodes.VIZ_ACCESS_DENIED, message: 'no' } } as any);
            expect((await rejection(handle.getDrillColumnsOnVizPoint())).code).toBe(EmbedErrorCodes.VIZ_ACCESS_DENIED);
            trigger.mockRejectedValueOnce(new Error('offline'));
            expect((await rejection(handle.getDrillColumnsOnVizPoint())).message).toBe('offline');
            expect(await handle.getDrillColumnsOnVizPoint()).toEqual([]);
            await handle.getDrillColumnsOnVizPoint();
            expect(calls(trigger, HostEvent.GetHeadlessDrillColumns)).toHaveLength(4);
        });

        it('records a drill into a column it has not listed by its id', async () => {
            const { embed } = await renderEmbed();
            const { element, handle } = await drawn(embed, 'viz-a', {});
            sendData(embed, 'viz-a', {
                columns: [{ id: 'c-date', name: 'Date', type: 'ATTRIBUTE' }, COLUMNS[1]],
                queryData: [{ data: { dataValue: [[{ v: { s: 1, e: 2 } }, 1], [null, 2]] } }],
            });
            jest.useFakeTimers();
            clickRow(element, 0);
            await settle(handle.drillDownOnVizPoint('c-week'), () => sendData(embed, 'viz-a'));
            expect(embed.getState().drills[0].path).toEqual([{ columnName: 'c-week', value: '{"v":{"s":1,"e":2}}' }]);
        });

        it('gets the rows behind the point', async () => {
            const { embed, trigger } = await renderEmbed({}, {
                responses: { [HostEvent.GetHeadlessUnderlyingData]: { error: 'too many rows' } },
            });
            const { element, handle } = await drawn(embed, 'viz-a');
            clickRow(element, 1);
            const error = await rejection(handle.getUnderlyingDataOnVizPoint());
            expect(error).toEqual(expect.objectContaining({ code: EmbedErrorCodes.VIZ_LOAD_FAILED, message: 'too many rows' }));
            expect(calls(trigger, HostEvent.GetHeadlessUnderlyingData)).toEqual([{
                vizId: 'viz-a',
                clickedPoint: { tuple: [{ columnId: 'c-color', value: 'black' }, { columnId: 'c-rev', value: 20 }] },
                selectedPoints: [],
            }]);
        });

        it('filters the other charts on the point, replaces that filter, and removes it', async () => {
            const { embed, trigger } = await renderEmbed();
            const { element, handle } = await drawn(embed, 'viz-a');
            jest.useFakeTimers();
            await settle(handle.clearVizPointFilter());
            expect(calls(trigger, HostEvent.UpdateCrossFilter)).toEqual([]);

            clickRow(element, 0);
            await settle(handle.filterOnVizPoint());
            clickRow(element, 1);
            await settle(handle.filterOnVizPoint());
            expect(calls(trigger, HostEvent.UpdateCrossFilter)).toEqual([
                { vizId: 'viz-a', conditions: [{ columnName: 'Color', operator: 'IN', values: ['almond'] }] },
                { vizId: 'viz-a', conditions: [{ columnName: 'Color', operator: 'IN', values: ['black'] }] },
            ]);
            expect(embed.getState().vizPointFilters).toEqual([
                { vizId: 'viz-a', filters: [{ columnName: 'Color', operator: 'IN', values: ['black'] }] },
            ]);
            expect(getHeadlessInternals(embed).enabledActions('viz-a').clearVizPointFilter).toBe(true);

            await settle(handle.clearVizPointFilter());
            expect(calls(trigger, HostEvent.UpdateCrossFilter)[2]).toEqual({ vizId: 'viz-a', conditions: [] });
            expect(embed.getState().vizPointFilters).toEqual([]);
        });

        it('rejects a failed point filter change', async () => {
            const { embed, trigger } = await renderEmbed();
            const { element, handle } = await drawn(embed, 'viz-a');
            jest.useFakeTimers();
            clickRow(element, 0);
            await settle(handle.filterOnVizPoint());
            trigger.mockRejectedValueOnce(new Error('denied'));
            const error = await settle(rejection(handle.clearVizPointFilter()));
            expect(error).toEqual(expect.objectContaining({ message: 'denied', vizId: 'viz-a' }));
        });

        it('keeps only, or removes, the point\'s values in the chart', async () => {
            const { embed, trigger } = await renderEmbed();
            const { element, handle } = await drawn(embed, 'viz-a');
            jest.useFakeTimers();
            clickRow(element, 0);
            await settle(handle.includeOnlyOnVizPoint(), () => sendData(embed, 'viz-a'));
            clickRow(element, 0);
            await settle(handle.excludeOnVizPoint(), () => sendData(embed, 'viz-a', { queryData: [] }));
            sendData(embed, 'viz-a');
            clickRow(element, 1);
            await settle(handle.excludeOnVizPoint(), () => sendData(embed, 'viz-a'));
            expect(calls(trigger, HostEvent.UpdateFilters)).toEqual([
                { visualizationId: 'viz-a', filters: [{ columnName: 'Color', operator: 'IN', values: ['almond'] }] },
                { visualizationId: 'viz-a', filters: [{ columnName: 'Color', operator: 'IN', values: ['almond'], negate: true }] },
                { visualizationId: 'viz-a', filters: [{ columnName: 'Color', operator: 'IN', values: ['almond', 'black'], negate: true }] },
            ]);
            expect(embed.getState().includeExcludeFilters).toEqual([{
                vizId: 'viz-a',
                filters: [{ columnName: 'Color', operator: 'IN', values: ['almond', 'black'], negate: true }],
            }]);
        });

        it('rejects point filters on a point with no attribute values', async () => {
            const { embed } = await renderEmbed();
            const { element, handle } = await drawn(embed, 'viz-a');
            sendData(embed, 'viz-a', {
                columns: [COLUMNS[1]], queryData: [{ data: { dataValue: [[5]] } }],
            });
            clickRow(element, 0);
            expect(getHeadlessInternals(embed).enabledActions('viz-a')).toEqual({
                drillDownOnVizPoint: false,
                getUnderlyingDataOnVizPoint: true,
                filterOnVizPoint: false,
                clearVizPointFilter: false,
                includeOnlyOnVizPoint: false,
                excludeOnVizPoint: false,
                reset: false,
            });
            expect((await rejection(handle.filterOnVizPoint())).code).toBe(EmbedErrorCodes.NO_SELECTED_POINT);
            expect((await rejection(handle.includeOnlyOnVizPoint())).code).toBe(EmbedErrorCodes.NO_SELECTED_POINT);
        });

        it('turns off actions ThoughtSpot says the user can\'t run', async () => {
            const { embed } = await renderEmbed();
            const { element } = await drawn(embed, 'viz-a');
            sendData(embed, 'viz-a', { disabledMenuActions: ['drillDownOnVizPoint', 'getUnderlyingDataOnVizPoint'] });
            clickRow(element, 0);
            expect(getHeadlessInternals(embed).enabledActions('viz-a')).toEqual(expect.objectContaining({
                drillDownOnVizPoint: false,
                getUnderlyingDataOnVizPoint: false,
                filterOnVizPoint: true,
            }));
        });

        it('resets drills, Include only and Exclude, and keeps the point filter', async () => {
            const { embed, trigger } = await renderEmbed();
            const { element, handle } = await drawn(embed, 'viz-a');
            jest.useFakeTimers();
            await settle(handle.reset());
            expect(calls(trigger, HostEvent.SetHeadlessDrills)).toEqual([]);

            clickRow(element, 0);
            await settle(handle.filterOnVizPoint());
            await settle(handle.includeOnlyOnVizPoint(), () => sendData(embed, 'viz-a'));
            clickRow(element, 0);
            await settle(handle.drillDownOnVizPoint('c-ship'), () => sendData(embed, 'viz-a'));
            expect(getHeadlessInternals(embed).enabledActions('viz-a').reset).toBe(true);

            await settle(handle.reset(), () => sendData(embed, 'viz-a'));
            expect(calls(trigger, HostEvent.SetHeadlessDrills)).toEqual([{ vizId: 'viz-a', path: [] }]);
            expect(calls(trigger, HostEvent.UpdateFilters).pop()).toEqual({
                visualizationId: 'viz-a', filters: [{ columnName: 'Color', operator: 'IN', values: [] }],
            });
            const state = embed.getState();
            expect(state.drills).toEqual([]);
            expect(state.includeExcludeFilters).toEqual([]);
            expect(state.vizPointFilters).toHaveLength(1);
        });

        it('tells listeners when a chart-changing method runs, not for getters', async () => {
            const { embed } = await renderEmbed();
            const { element, handle } = await drawn(embed, 'viz-a');
            const listener = jest.fn();
            const stop = getHeadlessInternals(embed).onChartChange(listener);
            clickRow(element, 0);
            handle.getDrillColumnsOnVizPoint().catch(() => undefined);
            handle.getUnderlyingDataOnVizPoint().catch(() => undefined);
            handle.getUnderlyingData().catch(() => undefined);
            expect(listener).not.toHaveBeenCalled();
            [
                () => handle.drillDownOnVizPoint('c'),
                () => handle.filterOnVizPoint(),
                () => handle.includeOnlyOnVizPoint(),
                () => handle.excludeOnVizPoint(),
                () => handle.reset(),
                () => handle.clearVizPointFilter(),
                () => embed.updateFilters([]),
            ].forEach((run) => run().catch(() => undefined));
            expect(listener).toHaveBeenCalledTimes(7);
            stop();
            embed.updateParameters([]).catch(() => undefined);
            expect(listener).toHaveBeenCalledTimes(7);
        });

        it('selects a row of a chart the host draws', async () => {
            const { embed } = await renderEmbed();
            const internals = getHeadlessInternals(embed);
            expect(internals.selectRow('viz-a', ['almond', 1], 0, 0)).toBeNull();
            sendData(embed, 'viz-a');
            const event = internals.selectRow('viz-a', ['black', 20], 3, 4);
            expect(event).toEqual(expect.objectContaining({ vizId: 'viz-a', clientX: 3, clientY: 4 }));
            expect(embed.getViz('viz-a').getSelectedPoint().clickedPoint.selectedAttributes[0].value).toBe('black');
        });
    });

    describe('drawing modes', () => {
        it('switches between the SDK drawing and the host drawing', async () => {
            const { embed } = await renderEmbed();
            const element = chartElement();
            const onStatusChange = jest.fn();
            const view = getHeadlessInternals(embed).attachView('viz-a', element, { onStatusChange }, false);
            view.setDrawing(false);
            sendData(embed, 'viz-a');
            expect(element.childElementCount).toBe(0);
            expect(onStatusChange).toHaveBeenLastCalledWith('ready');
            view.setDrawing(true);
            expect(element.querySelector('table')).not.toBeNull();
            view.setDrawing(false);
            expect(element.childElementCount).toBe(0);
            const onData = jest.fn();
            view.setOptions({ onData });
            sendData(embed, 'viz-a');
            expect(onData).toHaveBeenCalled();
            view.dispose();
            view.dispose();
            view.setDrawing(true);
            expect(element.childElementCount).toBe(0);
        });

        it('starts drawing without data, and reports a chart that fails to draw', async () => {
            const { embed } = await renderEmbed();
            const element = chartElement();
            const onError = jest.fn();
            const view = getHeadlessInternals(embed).attachView('viz-a', element, { onError }, false);
            view.setDrawing(true);
            sendData(embed, 'viz-a', {
                vizType: 'CHART', chartType: 'COLUMN', chartUrl: 'https://charts.example.com/bar',
            });
            const iframe = element.querySelector('iframe');
            window.dispatchEvent(new MessageEvent('message', {
                source: iframe.contentWindow,
                origin: 'https://charts.example.com',
                data: { source: 'ts-chart-sdk', eventType: 'RenderError', payload: { error: 'no axis' } },
            }));
            expect(onError).toHaveBeenCalledWith(expect.objectContaining({
                code: EmbedErrorCodes.VIZ_LOAD_FAILED, message: 'The chart couldn\'t draw: no axis',
            }));
        });
    });

    describe('Liveboard changes', () => {
        it('updates filters and resolves once the impacted charts on screen have new data', async () => {
            const { embed, trigger } = await renderEmbed();
            await drawn(embed, 'viz-a');
            const stateEvents = jest.fn();
            embed.on(EmbedEvent.HeadlessStateChanged, stateEvents);
            jest.useFakeTimers();
            const filters = [{ columnName: 'Color', operator: RuntimeFilterOp.IN, values: ['red'] }];
            let done = false;
            const change = embed.updateFilters(filters).then(() => {
                done = true;
            });
            await flush();
            expect(calls(trigger, HostEvent.UpdateFilters)).toEqual([{ filters }]);
            fire(embed, EmbedEvent.FilterChanged, {});
            fire(embed, EmbedEvent.VizesImpacted, { vizIds: ['viz-a'] });
            jest.advanceTimersByTime(5000);
            await flush();
            expect(done).toBe(false);
            sendData(embed, 'viz-a');
            await change;
            expect(embed.getState().liveboardFilters).toEqual(filters);
            expect(stateEvents).toHaveBeenCalledTimes(1);

            await settle(embed.updateFilters([{ columnName: 'Color', operator: RuntimeFilterOp.IN, values: [] }]), () => {
                fire(embed, EmbedEvent.FilterChanged, {});
            });
            expect(embed.getState().liveboardFilters).toEqual([]);
        });

        it('waits for the change to be applied when ThoughtSpot does not say so', async () => {
            const { embed } = await renderEmbed();
            jest.useFakeTimers();
            const change = embed.updateParameters([{ name: 'Window', value: 90 }]);
            await flush();
            jest.advanceTimersByTime(10000);
            await settle(change);
            expect(embed.getState().runtimeParameters).toEqual([{ name: 'Window', value: 90 }]);
        });

        it('fails a change whose new data never arrives, or that ThoughtSpot rejects', async () => {
            const { embed, trigger } = await renderEmbed();
            await drawn(embed, 'viz-a');
            jest.useFakeTimers();
            const change = rejection(embed.updateRuntimeFilters([
                { columnName: 'Region', operator: RuntimeFilterOp.EQ, values: ['East'] },
            ]));
            await flush();
            fire(embed, EmbedEvent.VizesImpacted, { vizIds: ['viz-a'] });
            jest.advanceTimersByTime(60000);
            expect((await change).code).toBe(EmbedErrorCodes.VIZ_LOAD_FAILED);

            trigger.mockRejectedValueOnce(new Error('bad filter'));
            const rejected = rejection(embed.updateFilters([{ columnName: 'X', operator: RuntimeFilterOp.EQ, values: [1] }]));
            await flush();
            expect((await rejected).message).toBe('bad filter');
        });

        it('runs changes one at a time and collapses pending changes to the same columns', async () => {
            const { embed, trigger } = await renderEmbed();
            jest.useFakeTimers();
            const first = embed.updateRuntimeFilters([{ columnName: 'A', operator: RuntimeFilterOp.EQ, values: [1] }]);
            const second = embed.updateRuntimeFilters([{ columnName: 'B', operator: RuntimeFilterOp.EQ, values: [1] }]);
            const third = embed.updateRuntimeFilters([{ columnName: 'B', operator: RuntimeFilterOp.EQ, values: [2] }]);
            await settle(first);
            await settle(Promise.all([second, third]));
            expect(calls(trigger, HostEvent.UpdateRuntimeFilters)).toEqual([
                [{ columnName: 'A', operator: 'EQ', values: [1] }],
                [{ columnName: 'B', operator: 'EQ', values: [2] }],
            ]);
            expect((embed as any).viewConfig.runtimeFilters).toHaveLength(2);
        });

        it('gets filters and parameters once the Liveboard has loaded', async () => {
            const { embed, trigger } = await renderEmbed({}, {
                rendered: false,
                responses: {
                    [HostEvent.GetFilters]: { liveboardFilters: [], runtimeFilters: [] },
                    [HostEvent.GetParameters]: { parameters: [] },
                },
            });
            const filters = embed.getFilters();
            const parameters = embed.getParameters();
            await flush();
            expect(trigger).not.toHaveBeenCalled();
            markRendered(embed);
            expect(await filters).toEqual({ liveboardFilters: [], runtimeFilters: [] });
            expect(await parameters).toEqual({ parameters: [] });
        });
    });

    describe('state', () => {
        const target: HeadlessState = {
            liveboardFilters: [{ columnName: 'Color', operator: RuntimeFilterOp.IN, values: ['red'] }],
            runtimeFilters: [{ columnName: 'Region', operator: RuntimeFilterOp.EQ, values: ['East'] }],
            runtimeParameters: [{ name: 'Window', value: 90 }],
            vizPointFilters: [{ vizId: 'viz-a', filters: [{ columnName: 'Color', operator: 'IN', values: ['red'] }] }],
            includeExcludeFilters: [{ vizId: 'viz-b', filters: [{ columnName: 'Size', operator: 'IN', values: ['S'], negate: true }] }],
            drills: [{ vizId: 'viz-b', path: [{ columnName: 'Ship Mode', value: 'air' }] }],
            activeTabId: 'tab-2',
        };

        it('starts from what it loaded with, and returns a copy', async () => {
            const { embed } = await renderEmbed();
            const state = embed.getState();
            expect(state).toEqual({
                liveboardFilters: [],
                runtimeFilters: [],
                runtimeParameters: [],
                vizPointFilters: [],
                includeExcludeFilters: [],
                drills: [],
                activeTabId: 'tab-1',
            });
            state.drills.push({ vizId: 'x', path: [] });
            expect(embed.getState().drills).toEqual([]);
        });

        it('applies a state in place and fires HeadlessStateChanged before it resolves', async () => {
            const { embed, trigger } = await renderEmbed();
            jest.useFakeTimers();
            const order: string[] = [];
            embed.on(EmbedEvent.HeadlessStateChanged, () => order.push('event'));
            await settle(embed.setState(target).then(() => order.push('resolved')));
            expect(order).toEqual(['event', 'resolved']);
            expect(calls(trigger, HostEvent.UpdateFilters)).toEqual([
                { filters: target.liveboardFilters },
                { filters: target.includeExcludeFilters[0].filters, visualizationId: 'viz-b' },
            ]);
            expect(calls(trigger, HostEvent.UpdateRuntimeFilters)).toEqual([target.runtimeFilters]);
            expect(calls(trigger, HostEvent.UpdateParameters)).toEqual([target.runtimeParameters]);
            expect(calls(trigger, HostEvent.UpdateCrossFilter)).toEqual([{
                vizId: 'viz-a', conditions: [{ columnName: 'Color', operator: 'IN', values: ['red'] }],
            }]);
            expect(calls(trigger, HostEvent.SetHeadlessDrills)).toEqual([{ vizId: 'viz-b', path: target.drills[0].path }]);
            expect(calls(trigger, HostEvent.SetActiveTab)).toEqual([{ tabId: 'tab-2' }]);
            expect(embed.getState()).toEqual(target);

            trigger.mockClear();
            await settle(embed.setState({ ...target, liveboardFilters: [], vizPointFilters: [], drills: [], runtimeFilters: [] }));
            expect(calls(trigger, HostEvent.UpdateFilters)).toEqual([
                { filters: [{ ...target.liveboardFilters[0], values: [] }] },
            ]);
            expect(calls(trigger, HostEvent.UpdateRuntimeFilters)).toEqual([[{ ...target.runtimeFilters[0], values: [] }]]);
            expect(calls(trigger, HostEvent.UpdateCrossFilter)).toEqual([{ vizId: 'viz-a', conditions: [] }]);
            expect(calls(trigger, HostEvent.SetHeadlessDrills)).toEqual([{ vizId: 'viz-b', path: [] }]);
            expect(calls(trigger, HostEvent.UpdateParameters)).toEqual([]);
            expect(calls(trigger, HostEvent.SetActiveTab)).toEqual([]);
        });

        it('loads with an initial state without firing HeadlessStateChanged', async () => {
            const embed = new HeadlessLiveboardEmbed({ liveboardId: 'lb-1', initialState: { ...target, activeTabId: '' } });
            const stateEvents = jest.fn();
            embed.on(EmbedEvent.HeadlessStateChanged, stateEvents);
            await embed.render();
            const trigger = jest.spyOn(embed, 'trigger').mockResolvedValue(undefined);
            markRendered(embed, { activeTabId: 'tab-1' });
            await flush();
            expect(calls(trigger, HostEvent.UpdateFilters)).toHaveLength(2);
            expect(calls(trigger, HostEvent.UpdateRuntimeFilters)).toEqual([]);
            expect(calls(trigger, HostEvent.SetActiveTab)).toEqual([]);
            expect(embed.getState()).toEqual({ ...target, activeTabId: 'tab-1' });
            expect(stateEvents).not.toHaveBeenCalled();
        });

        it('reports an initial state ThoughtSpot rejects, and still loads', async () => {
            const embed = new HeadlessLiveboardEmbed({ liveboardId: 'lb-1', initialState: target });
            await embed.render();
            jest.spyOn(embed, 'trigger').mockRejectedValue(new Error('no such column'));
            const handleError = jest.spyOn(embed as any, 'handleError').mockImplementation(() => undefined);
            markRendered(embed);
            await flush();
            expect(handleError).toHaveBeenCalledWith(expect.objectContaining({ message: 'no such column' }));
            await expect(embed.getFilters()).rejects.toThrow('no such column');
        });
    });

    describe('reload', () => {
        it('reloads the Liveboard, replays the state and resolves when the charts on screen are ready', async () => {
            const { embed, trigger } = await renderEmbed();
            const onStatusChange = jest.fn();
            await drawn(embed, 'viz-a', { onStatusChange });
            jest.useFakeTimers();
            await settle(embed.updateFilters([{ columnName: 'Color', operator: RuntimeFilterOp.IN, values: ['red'] }]), () => {
                fire(embed, EmbedEvent.FilterChanged, {});
            });
            trigger.mockClear();
            let done = false;
            const reloaded = embed.reload().then(() => {
                done = true;
            });
            expect(onStatusChange).toHaveBeenLastCalledWith('updating');
            jest.advanceTimersByTime(100);
            expect(getIFrameEl().src).toContain('vizesOnHostScreen=viz-a');
            markRendered(embed, { visualizations: KNOWN });
            await flush();
            expect(calls(trigger, HostEvent.UpdateFilters)).toEqual([
                { filters: [{ columnName: 'Color', operator: 'IN', values: ['red'] }] },
            ]);
            expect(done).toBe(false);
            sendData(embed, 'viz-a');
            await reloaded;
            expect(onStatusChange).toHaveBeenLastCalledWith('ready');
        });

        it('renders first if it never rendered, and rejects when the Liveboard can\'t load', async () => {
            const embed = new HeadlessLiveboardEmbed({ liveboardId: 'lb-1' });
            const reloaded = rejection(embed.reload());
            await flush();
            fire(embed, EmbedEvent.Error, { message: 'gone' });
            expect(await reloaded).toEqual(expect.objectContaining({ code: EmbedErrorCodes.VIZ_LOAD_FAILED, message: 'gone' }));
        });

        it('reloads the Liveboard from a chart\'s reload after the Liveboard failed', async () => {
            const { embed } = await renderEmbed({}, { rendered: false });
            const { handle } = await drawn(embed, 'viz-a');
            fire(embed, EmbedEvent.Error, { message: 'gone' });
            jest.useFakeTimers();
            const reloaded = handle.reload();
            jest.advanceTimersByTime(100);
            markRendered(embed, { visualizations: KNOWN });
            await flush();
            sendData(embed, 'viz-a');
            await reloaded;
            expect(handle.getData()).toBeDefined();
        });
    });

    it('rejects pending calls and removes every chart on destroy', async () => {
        const { embed } = await renderEmbed({}, { rendered: false });
        const { element, handle } = await drawn(embed, 'viz-a');
        const pending = rejection(embed.getViz('viz-b').reload());
        const listener = jest.fn();
        getHeadlessInternals(embed).onChartChange(listener);
        embed.destroy();
        expect((await pending).message).toBe('The Liveboard was destroyed');
        expect(element.childElementCount).toBe(0);
        expect(disconnect).toHaveBeenCalled();
        expect((await rejection(handle.getUnderlyingData())).message).toBe('The Liveboard was destroyed');
    });
});
