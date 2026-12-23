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
    (window as any).IntersectionObserver = jest.fn((callback: ObserverCallback) => {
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

const renderEmbed = async (config: Partial<ConstructorParameters<typeof HeadlessLiveboardEmbed>[0]> = {}) => {
    const embed = new HeadlessLiveboardEmbed({
        liveboardId: 'lb-1',
        container: getRootEl(),
        ...config,
    });
    await embed.render();
    const trigger = jest.spyOn(embed, 'trigger').mockResolvedValue(undefined);
    return { embed, trigger };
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

    it('keeps the host container out of the config sent to ThoughtSpot', async () => {
        const { embed } = await renderEmbed();
        expect((embed as any).viewConfig.container).toBeUndefined();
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
