import {
    canChartSdkDraw,
    ChartSdkFrame,
    drawBasicViz,
    RendererCallbacks,
    rowPoint,
    toChartData,
    toTable,
    VizRenderer,
} from './headless-chart';
import type { HeadlessVizDataPayload } from '../contracts/embed-event-payloads';

const CHART_URL = 'https://charts.example.com/bar';
const CHART_ORIGIN = 'https://charts.example.com';

const payload = (overrides: Partial<HeadlessVizDataPayload> = {}): HeadlessVizDataPayload => ({
    vizId: 'viz-1',
    name: 'Revenue by color',
    vizType: 'CHART',
    chartType: 'COLUMN',
    chartUrl: CHART_URL,
    columns: [
        { id: 'c-color', name: 'Color', type: 'ATTRIBUTE', dataType: 'CHAR' },
        { id: 'c-rev', name: 'Revenue', type: 'MEASURE', dataType: 'DOUBLE' },
    ],
    queryData: [{ data: { columns: ['c-color', 'c-rev'], dataValue: [['almond', 1200.5], ['black', 900]] } }],
    ...overrides,
});

const rootEl = () => {
    const root = document.createElement('div');
    document.body.appendChild(root);
    return root;
};

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

const callbacks = (): jest.Mocked<RendererCallbacks> => ({
    onPoint: jest.fn(),
    onDrawn: jest.fn(),
    onFailed: jest.fn(),
});

const fromChart = (iframe: HTMLIFrameElement, eventType: string, data?: unknown, origin = CHART_ORIGIN) => {
    const reply = { postMessage: jest.fn() };
    window.dispatchEvent(new MessageEvent('message', {
        source: iframe.contentWindow,
        origin,
        data: { source: 'ts-chart-sdk', eventType, payload: data },
        ports: [reply as unknown as MessagePort],
    }));
    return reply;
};

// Answers every host → chart message as a Chart SDK chart would.
const answerChart = (iframe: HTMLIFrameElement, replies: Record<string, unknown> = {}) => {
    const sent: { eventType: string; payload: any }[] = [];
    jest.spyOn(iframe.contentWindow as any, 'postMessage').mockImplementation(
        (message: any, _origin: any, transfer: any) => {
            sent.push(message);
            (transfer[0] as MessagePort).postMessage(replies[message.eventType] ?? {});
        },
    );
    return sent;
};

const failChart = (iframe: HTMLIFrameElement) => {
    jest.spyOn(iframe.contentWindow as any, 'postMessage').mockImplementation(
        (_m: any, _o: any, transfer: any) => (transfer[0] as MessagePort)
            .postMessage({ hasError: true, error: 'bad model' }),
    );
};

describe('headless charts', () => {
    beforeEach(() => {
        document.body.innerHTML = '';
    });

    describe('data', () => {
        it('turns a payload into chart data in row order', () => {
            expect(toChartData(payload({
                queryData: [{ data: { columns: ['c-rev', 'c-color'], dataValue: [[1, 'almond'], [2, { d: 1 }]] } }],
            }))).toEqual({
                vizId: 'viz-1',
                vizName: 'Revenue by color',
                chartType: 'COLUMN',
                columns: [
                    { id: 'c-rev', name: 'Revenue', type: 'MEASURE', dataType: 'DOUBLE' },
                    { id: 'c-color', name: 'Color', type: 'ATTRIBUTE', dataType: 'CHAR' },
                ],
                rows: [[1, 'almond'], [2, '{"d":1}']],
            });
        });

        it('fills in what ThoughtSpot leaves out', () => {
            const data = toChartData(payload({
                name: undefined,
                chartType: undefined,
                vizType: 'TABLE',
                columns: [{ id: 'c-x' }],
                queryData: [],
            }));
            expect(data).toEqual({
                vizId: 'viz-1',
                vizName: '',
                chartType: 'TABLE',
                columns: [{ id: 'c-x', name: 'c-x', type: 'ATTRIBUTE', dataType: '' }],
                rows: [],
            });
            expect(toChartData(payload({ chartType: undefined })).chartType).toBe('');
            expect(toTable(undefined, [{ data: { columns: ['gone'], dataValue: [[undefined]] } }])).toEqual({
                columns: [{ id: 'gone', name: 'gone', type: 'ATTRIBUTE', dataType: '' }],
                rows: [[null]],
            });
        });

        it('makes the point of a row', () => {
            const { columns } = toChartData(payload());
            expect(rowPoint(columns, ['almond', 3])).toEqual({
                tuple: [{ columnId: 'c-color', value: 'almond' }, { columnId: 'c-rev', value: 3 }],
            });
        });

        it('hands charts with an attribute and a measure to the Chart SDK', () => {
            expect(canChartSdkDraw(payload())).toBe(true);
            expect(canChartSdkDraw(payload({ chartType: 'KPI' }))).toBe(false);
            expect(canChartSdkDraw(payload({ vizType: 'TABLE' }))).toBe(false);
            expect(canChartSdkDraw(payload({ columns: [{ id: 'c-rev', type: 'MEASURE' }] }))).toBe(false);
            expect(canChartSdkDraw(payload({ queryData: [] }))).toBe(false);
        });
    });

    describe('basic drawing', () => {
        it('draws a headline as a number', () => {
            const root = rootEl();
            expect(drawBasicViz(root, payload({
                vizType: 'HEADLINE',
                columns: [{ id: 'c-rev', name: 'Revenue', type: 'MEASURE' }],
                queryData: [{ data: { columns: ['c-rev'], dataValue: [[211185441.4]] } }],
            }))).toBeNull();
            expect(root.textContent).toContain('211,185,441.4');
            expect(root.textContent).toContain('Revenue');
        });

        it('draws a KPI chart as its latest value', () => {
            const root = rootEl();
            drawBasicViz(root, payload({ chartType: 'KPI' }));
            expect(root.textContent).toBe('900Revenue');
            drawBasicViz(root, payload({ chartType: 'KPI', columns: [{ id: 'c-color' }, { id: 'c-rev' }] }));
            expect(root.textContent).toBe('blackc-color');
        });

        it('draws anything else as a table, as text', () => {
            const root = rootEl();
            const table = drawBasicViz(root, payload({
                queryData: [{ data: { dataValue: [['<b>x</b>', null], ['y', true]] } }],
            }));
            expect(table.rows).toHaveLength(2);
            expect([...root.querySelectorAll('th')].map((th) => th.textContent)).toEqual(['Color', 'Revenue']);
            expect(root.querySelector('b')).toBeNull();
            expect([...root.querySelectorAll('td')].map((td) => td.textContent))
                .toEqual(['<b>x</b>', '—', 'y', 'true']);
        });

        it('says when there is no data', () => {
            const root = rootEl();
            drawBasicViz(root, payload({ queryData: [] }));
            expect(root.textContent).toBe('No data');
        });
    });

    describe('Chart SDK frame', () => {
        it('initializes the chart with its default config and renders', async () => {
            const root = rootEl();
            const events = callbacks();
            const frame = new ChartSdkFrame(root, CHART_URL, 'cmp-1', payload(), events);
            expect(root.querySelector('iframe').src).toBe(CHART_URL);
            const sent = answerChart(frame.iframe, {
                Initialize: { isConfigValid: false, defaultChartConfig: [{ key: 'column' }] },
            });

            const ack = fromChart(frame.iframe, 'InitStart');
            await flush();
            expect(ack.postMessage).toHaveBeenCalledWith({ hasError: false });
            expect(sent.map((m) => m.eventType)).toEqual([
                'Initialize', 'ChartModelUpdate', 'InitializeComplete', 'TriggerRenderChart',
            ]);
            expect(sent[0].payload.chartModel.columns).toEqual([
                expect.objectContaining({ id: 'c-color', type: 2 }),
                expect.objectContaining({ id: 'c-rev', type: 1 }),
            ]);
            expect(sent[1].payload.chartModel.config.chartConfig).toEqual([{ key: 'column' }]);
            expect(events.onDrawn).toHaveBeenCalledTimes(1);

            await frame.update(payload({ name: 'next', columns: [{ id: 'c-odd', type: 'OTHER' }] }));
            expect(sent.slice(4).map((m) => m.eventType)).toEqual(['ChartModelUpdate', 'TriggerRenderChart']);
            expect(sent[4].payload.chartModel.columns[0].type).toBe(0);
            expect(events.onDrawn).toHaveBeenCalledTimes(2);
            frame.destroy();
            expect(root.querySelector('iframe')).toBeNull();
        });

        it('skips the config update when the chart accepts it, and waits for the handshake', async () => {
            const root = rootEl();
            const frame = new ChartSdkFrame(root, CHART_URL, 'cmp-1', payload({ name: undefined }), callbacks());
            expect(frame.iframe.title).toBe('cmp-1');
            const sent = answerChart(frame.iframe, { Initialize: { isConfigValid: true } });
            await frame.update(payload());
            expect(sent).toEqual([]);
            fromChart(frame.iframe, 'InitStart');
            await flush();
            expect(sent.map((m) => m.eventType)).toEqual(['Initialize', 'InitializeComplete', 'TriggerRenderChart']);
        });

        it('reports a chart that fails, never starts or reports a render error', async () => {
            jest.useFakeTimers();
            const events = callbacks();
            const silent = new ChartSdkFrame(rootEl(), CHART_URL, 'cmp-1', payload(), events);
            jest.advanceTimersByTime(15000);
            expect(events.onFailed).toHaveBeenCalledWith(expect.objectContaining({
                message: expect.stringContaining('did not start'),
            }));
            silent.destroy();
            jest.useRealTimers();

            const failing = callbacks();
            const frame = new ChartSdkFrame(rootEl(), CHART_URL, 'cmp-1', payload(), failing);
            failChart(frame.iframe);
            fromChart(frame.iframe, 'InitStart');
            await new Promise((resolve) => setTimeout(resolve, 10));
            expect(failing.onFailed).toHaveBeenCalledWith(new Error('bad model'));

            fromChart(frame.iframe, 'RenderError', { error: 'no axis' });
            expect(failing.onFailed).toHaveBeenLastCalledWith(new Error('no axis'));
            fromChart(frame.iframe, 'RenderError');
            expect(failing.onFailed).toHaveBeenLastCalledWith(new Error('the chart failed to draw'));
        });

        it('times out a chart that does not answer', async () => {
            jest.useFakeTimers();
            const events = callbacks();
            const frame = new ChartSdkFrame(rootEl(), CHART_URL, 'cmp-1', payload(), events);
            jest.spyOn(frame.iframe.contentWindow as any, 'postMessage').mockImplementation(() => undefined);
            fromChart(frame.iframe, 'InitStart');
            jest.advanceTimersByTime(30000);
            await Promise.resolve();
            await Promise.resolve();
            expect(events.onFailed).toHaveBeenCalledWith(new Error('Initialize: no reply from chart'));
            jest.useRealTimers();
        });

        it('reports clicks, right-clicks and hovers in page coordinates', () => {
            const events = callbacks();
            const frame = new ChartSdkFrame(rootEl(), CHART_URL, 'cmp-1', payload(), events);
            frame.iframe.getBoundingClientRect = () => ({ left: 100, top: 50 } as DOMRect);
            const clickedPoint = { tuple: [{ columnId: 'c-color', value: 'almond' }] };

            fromChart(frame.iframe, 'OpenContextMenu', {
                clickedPoint, selectedPoints: [clickedPoint], event: { clientX: 20, clientY: 30 },
            });
            expect(events.onPoint).toHaveBeenLastCalledWith('rightClick', {
                clickedPoint, selectedPoints: [clickedPoint], clientX: 120, clientY: 80,
            });
            fromChart(frame.iframe, 'DispatchChartInteraction', {
                type: 'VizPointClick', eventPayload: { clickedPoint, event: { clientX: 1, clientY: 2 } },
            });
            expect(events.onPoint).toHaveBeenLastCalledWith('click', {
                clickedPoint, selectedPoints: [], clientX: 101, clientY: 52,
            });
            fromChart(frame.iframe, 'DispatchChartInteraction', {
                type: 'VizPointDoubleClick', eventPayload: { clickedPoint },
            });
            expect(events.onPoint).toHaveBeenLastCalledWith('doubleClick', expect.objectContaining({ clientX: 100 }));
            fromChart(frame.iframe, 'ShowToolTip', { point: clickedPoint, event: { clientX: 0, clientY: 0 } });
            expect(events.onPoint).toHaveBeenLastCalledWith('hover', expect.objectContaining({ clickedPoint }));
            fromChart(frame.iframe, 'HideToolTip');
            expect(events.onPoint).toHaveBeenLastCalledWith('hover', null);
            expect(events.onPoint).toHaveBeenCalledTimes(5);

            fromChart(frame.iframe, 'OpenContextMenu', {});
            fromChart(frame.iframe, 'DispatchChartInteraction', { type: 'PointerDown' });
            fromChart(frame.iframe, 'DispatchChartInteraction');
            fromChart(frame.iframe, 'OpenContextMenu', { clickedPoint }, 'https://evil.example.com');
            fromChart(frame.iframe, 'UpdateVisualProps');
            expect(events.onPoint).toHaveBeenCalledTimes(5);
        });
    });

    describe('VizRenderer', () => {
        it('uses the Chart SDK when ThoughtSpot sends a chart and falls back otherwise', () => {
            const root = rootEl();
            const events = callbacks();
            const renderer = new VizRenderer(root, 'cmp', events);
            renderer.draw(payload());
            const iframe = root.querySelector('iframe');
            expect(iframe).not.toBeNull();
            expect(events.onDrawn).not.toHaveBeenCalled();

            renderer.draw(payload({ queryData: [{ data: { dataValue: [['coral', 1]] } }] }));
            expect(root.querySelector('iframe')).toBe(iframe);

            renderer.draw(payload({ columns: [{ id: 'c-x', name: 'Ship Mode', type: 'ATTRIBUTE' }, { id: 'c-rev', name: 'Revenue', type: 'MEASURE' }] }));
            expect(root.querySelector('iframe')).not.toBe(iframe);

            renderer.draw(payload({ vizType: 'TABLE' }));
            expect(root.querySelector('iframe')).toBeNull();
            expect(root.querySelector('table')).not.toBeNull();
            expect(events.onDrawn).toHaveBeenCalledTimes(1);

            renderer.draw(payload({ chartUrl: undefined }));
            expect(root.querySelector('table')).not.toBeNull();
            renderer.destroy();
            expect(root.childElementCount).toBe(0);
        });

        it('reports a failed chart update', async () => {
            const root = rootEl();
            const events = callbacks();
            const renderer = new VizRenderer(root, 'cmp', events);
            renderer.draw(payload());
            const iframe = root.querySelector('iframe');
            answerChart(iframe, { Initialize: { isConfigValid: true } });
            fromChart(iframe, 'InitStart');
            await flush();
            failChart(iframe);
            renderer.draw(payload({ queryData: [{ data: { dataValue: [['coral', 1]] } }] }));
            await new Promise((resolve) => setTimeout(resolve, 10));
            expect(events.onFailed).toHaveBeenCalledWith(new Error('bad model'));
        });

        it('reports clicks, double-clicks, right-clicks and hovers on table rows', () => {
            const root = rootEl();
            const events = callbacks();
            const renderer = new VizRenderer(root, 'cmp', events);
            renderer.draw(payload({ chartUrl: undefined }));
            const cell = root.querySelectorAll('tbody td')[2];
            const point = { tuple: [{ columnId: 'c-color', value: 'black' }, { columnId: 'c-rev', value: 900 }] };

            cell.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 5, clientY: 6 }));
            expect(events.onPoint).toHaveBeenLastCalledWith('click', {
                clickedPoint: point, selectedPoints: [], clientX: 5, clientY: 6,
            });
            cell.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
            expect(events.onPoint).toHaveBeenLastCalledWith('doubleClick', expect.objectContaining({ clickedPoint: point }));
            const contextMenu = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
            cell.dispatchEvent(contextMenu);
            expect(contextMenu.defaultPrevented).toBe(true);
            expect(events.onPoint).toHaveBeenLastCalledWith('rightClick', expect.objectContaining({ clickedPoint: point }));

            cell.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
            expect(events.onPoint).toHaveBeenLastCalledWith('hover', expect.objectContaining({ clickedPoint: point }));
            cell.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
            root.querySelector('th').dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
            expect(events.onPoint).toHaveBeenLastCalledWith('hover', null);
            cell.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
            root.dispatchEvent(new MouseEvent('mouseleave'));
            expect(events.onPoint).toHaveBeenLastCalledWith('hover', null);
            root.dispatchEvent(new MouseEvent('mouseleave'));
            expect(events.onPoint).toHaveBeenCalledTimes(7);

            root.querySelector('th').dispatchEvent(new MouseEvent('click', { bubbles: true }));
            expect(events.onPoint).toHaveBeenCalledTimes(7);

            renderer.destroy();
            root.dispatchEvent(new MouseEvent('click'));
            expect(events.onPoint).toHaveBeenCalledTimes(7);
        });

        it('reports no points on numbers', () => {
            const root = rootEl();
            const events = callbacks();
            new VizRenderer(root, 'cmp', events).draw(payload({ chartType: 'KPI' }));
            root.firstElementChild.dispatchEvent(new MouseEvent('click', { bubbles: true }));
            expect(events.onPoint).not.toHaveBeenCalled();
        });
    });
});
