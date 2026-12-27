import { ERROR_MESSAGE } from '../errors';
import { ChartSdkFrame } from './chart-sdk-frame';

const CHART_URL = 'https://charts.example.com/bar?theme=dark';
const CHART_ORIGIN = 'https://charts.example.com';

interface FakePort {
    onmessage?: (event: { data: unknown }) => void;
    postMessage: (data: unknown) => void;
    close: () => void;
}

/** jsdom has no MessageChannel. This one delivers as soon as a message is posted. */
class FakeMessageChannel {
    port1: FakePort = { postMessage: jest.fn(), close: jest.fn() };

    port2: FakePort = {
        postMessage: (data) => this.port1.onmessage({ data }),
        close: jest.fn(),
    };
}

const payload = (columnIds: string[], rows: unknown[][] = []) => ({
    vizId: 'viz-a',
    name: 'Revenue',
    vizType: 'CHART',
    columns: columnIds.map((id) => ({ id, name: id, type: 'ATTRIBUTE' })),
    queryData: [{ data: { columns: columnIds, dataValue: rows } }],
} as any);

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('ChartSdkFrame', () => {
    const originalChannel = window.MessageChannel;
    let root: HTMLElement;
    let frame: ChartSdkFrame;
    let sent: Array<{ eventType: string; payload: any }>;
    let answers: Record<string, unknown>;
    const onPointEvent = jest.fn();

    const iFrame = () => root.querySelector('iframe');

    const createFrame = () => {
        frame = new ChartSdkFrame(root, CHART_URL, 'viz-a', onPointEvent);
        iFrame().contentWindow.postMessage = ((message: any, origin: string, [port]: any[]) => {
            expect(origin).toBe(CHART_ORIGIN);
            sent.push(message);
            port.postMessage(answers[message.eventType] ?? { hasError: false });
        }) as any;
    };

    const fromChart = (eventType: string, data?: unknown, overrides: object = {}) => {
        const reply = jest.fn();
        const event = new MessageEvent('message', {
            data: { source: 'ts-chart-sdk', eventType, payload: data },
            origin: CHART_ORIGIN,
            source: iFrame().contentWindow,
            ...overrides,
        });
        Object.defineProperty(event, 'ports', { value: [{ postMessage: reply }] });
        window.dispatchEvent(event);
        return reply;
    };

    const sentTypes = () => sent.map(({ eventType }) => eventType);

    beforeEach(() => {
        (window as any).MessageChannel = FakeMessageChannel;
        root = document.createElement('div');
        document.body.append(root);
        sent = [];
        answers = {
            Initialize: { isConfigValid: true },
            GetDataQuery: { queries: [{ queryColumns: [{ id: 'revenue' }, { id: 'color' }] }] },
        };
        onPointEvent.mockClear();
    });

    afterEach(() => {
        frame?.destroy();
        root.remove();
        window.MessageChannel = originalChannel;
        jest.useRealTimers();
    });

    it('starts the chart once it is ready, and sends rows in the order it asks for', async () => {
        createFrame();
        const drawn = frame.draw(payload(['color', 'revenue'], [['red', 10]]));
        await flush();
        expect(sent).toEqual([]);

        expect(fromChart('InitStart')).toHaveBeenCalledWith({ hasError: false });
        await drawn;
        expect(iFrame().title).toBe('Revenue');
        expect(sentTypes()).toEqual([
            'Initialize', 'GetDataQuery', 'ChartModelUpdate', 'InitializeComplete', 'TriggerRenderChart',
        ]);
        expect(sent[2].payload.chartModel.data[0].data).toEqual({
            columns: ['revenue', 'color'], dataValue: [[10, 'red']],
        });
    });

    it('only updates a running chart, and starts it again when the columns change', async () => {
        createFrame();
        fromChart('InitStart');
        await frame.draw(payload(['color', 'revenue']));
        sent = [];
        await frame.draw(payload(['color', 'revenue']));
        expect(sentTypes()).toEqual(['GetDataQuery', 'ChartModelUpdate', 'TriggerRenderChart']);
        sent = [];
        await frame.draw(payload(['color', 'revenue', 'size']));
        expect(sentTypes()[0]).toBe('Initialize');
    });

    it('draws only the latest data when more arrives before the chart starts', async () => {
        createFrame();
        frame.draw(payload(['color', 'revenue'], [['old', 1]]));
        const latest = frame.draw(payload(['color', 'revenue'], [['new', 2]]));
        fromChart('InitStart');
        await latest;
        const updates = sent.filter(({ eventType }) => eventType === 'ChartModelUpdate');
        expect(updates).toHaveLength(1);
        expect(updates[0].payload.chartModel.data[0].data.dataValue).toEqual([[2, 'new']]);
    });

    it('uses the chart\'s default config when ThoughtSpot\'s does not fit it', async () => {
        const defaultChartConfig = [{ key: 'default' }];
        answers.Initialize = { isConfigValid: false, defaultChartConfig };
        createFrame();
        fromChart('InitStart');
        await frame.draw(payload(['color', 'revenue']));
        expect(sent[1].payload.config).toBe(defaultChartConfig);
    });

    it('rejects when the chart fails or asks for columns the data does not have', async () => {
        createFrame();
        fromChart('InitStart');
        answers.Initialize = { hasError: true, error: 'bad config' };
        await expect(frame.draw(payload(['color', 'revenue']))).rejects.toThrow('bad config');
        answers.Initialize = { isConfigValid: true };
        await expect(frame.draw(payload(['size']))).rejects.toThrow(
            ERROR_MESSAGE.HEADLESS_CHART_ROWS_MISSING,
        );
    });

    it('rejects when the chart never starts', async () => {
        jest.useFakeTimers();
        createFrame();
        const drawn = expect(frame.draw(payload(['color']))).rejects.toThrow(
            ERROR_MESSAGE.HEADLESS_CHART_NOT_STARTED,
        );
        jest.advanceTimersByTime(15000);
        await drawn;
    });

    it('answers the chart\'s own data queries', async () => {
        createFrame();
        fromChart('InitStart');
        await frame.draw(payload(['color', 'revenue'], [['red', 10]]));
        const ask = (id: string) => fromChart('GetDataForQuery', {
            queries: [{ queryColumns: [{ id }] }],
        });
        expect(ask('color')).toHaveBeenCalledWith({
            hasError: false, data: [{ data: { columns: ['color'], dataValue: [['red']] } }],
        });
        expect(ask('size')).toHaveBeenCalledWith({
            hasError: true, error: ERROR_MESSAGE.HEADLESS_CHART_ROWS_MISSING,
        });
    });

    it.each([
        ['onPointContextMenu', 'OpenContextMenu', (point: object) => point],
        ['onPointClick', 'DispatchChartInteraction', (eventPayload: object) => ({
            type: 'VizPointClick', eventPayload,
        })],
        ['onPointDoubleClick', 'DispatchChartInteraction', (eventPayload: object) => ({
            type: 'VizPointDoubleClick', eventPayload,
        })],
    ])('reports %s in page coordinates', (handler, eventType, toPayload) => {
        createFrame();
        iFrame().getBoundingClientRect = () => ({ left: 100, top: 50 } as DOMRect);
        const clickedPoint = { tuple: [{ columnId: 'color', value: 'red' }] };
        fromChart(eventType, toPayload({ clickedPoint, event: { clientX: 5, clientY: 6 } }));
        fromChart('DispatchChartInteraction', { type: 'PointerDown' });
        expect(onPointEvent).toHaveBeenCalledTimes(1);
        expect(onPointEvent).toHaveBeenCalledWith({
            handler, clickedPoint, selectedPoints: undefined, clientX: 105, clientY: 56,
        });
    });

    it('ignores messages from anywhere but the chart, and after destroy', () => {
        createFrame();
        const chartWindow = iFrame().contentWindow;
        expect(fromChart('OpenContextMenu', {}, { origin: 'https://evil.example.com' })).not.toHaveBeenCalled();
        expect(fromChart('OpenContextMenu', {}, { source: window })).not.toHaveBeenCalled();
        frame.destroy();
        expect(iFrame()).toBeNull();
        window.dispatchEvent(new MessageEvent('message', {
            data: { source: 'ts-chart-sdk', eventType: 'OpenContextMenu' },
            origin: CHART_ORIGIN,
            source: chartWindow,
        }));
        expect(onPointEvent).not.toHaveBeenCalled();
    });

    it('refuses a URL that is not http or https', () => {
        expect(() => new ChartSdkFrame(root, 'javascript:alert(1)', 'viz-a', onPointEvent)).toThrow(
            ERROR_MESSAGE.HEADLESS_CHART_URL_INVALID,
        );
        expect(iFrame()).toBeNull();
    });
});
