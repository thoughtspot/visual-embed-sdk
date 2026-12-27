import type { HeadlessVizDataPayload } from '../contracts/embed-event-payloads';
import type { HeadlessChartPoint } from '../contracts/host-event-contracts';
import { ERROR_MESSAGE } from '../errors';

const CHART_MESSAGE_SOURCE = 'ts-chart-sdk';
const HOST_MESSAGE_SOURCE = 'ts-host-app';
const START_TIMEOUT_MS = 15000;
const REPLY_TIMEOUT_MS = 30000;
const FRAME_STYLE = 'display:block;width:100%;height:100%;border:0;';
const SUPPORTED_PROTOCOLS = ['http:', 'https:'];
const COLUMN_TYPES: Record<string, number> = { MEASURE: 1, ATTRIBUTE: 2 };

enum ToChart {
    Initialize = 'Initialize',
    GetDataQuery = 'GetDataQuery',
    ChartModelUpdate = 'ChartModelUpdate',
    InitializeComplete = 'InitializeComplete',
    TriggerRenderChart = 'TriggerRenderChart',
}

enum FromChart {
    InitStart = 'InitStart',
    GetDataForQuery = 'GetDataForQuery',
    OpenContextMenu = 'OpenContextMenu',
    DispatchChartInteraction = 'DispatchChartInteraction',
}

type PointHandler = 'onPointClick' | 'onPointDoubleClick' | 'onPointContextMenu';

/** Right-clicks come as `OpenContextMenu`, which also has the selected points. */
const INTERACTION_HANDLERS: Record<string, PointHandler> = {
    VizPointClick: 'onPointClick',
    VizPointDoubleClick: 'onPointDoubleClick',
};

interface QueryData {
    data: { columns: string[]; dataValue: unknown[][] };
    totalRowCount?: number;
}

interface ChartQuery {
    queryColumns: Array<{ id: string }>;
}

interface ChartConfigModel {
    columns?: unknown[];
    visualProps?: unknown;
    sortInfo?: unknown[];
    config?: { chartConfig?: unknown[] };
}

interface ChartReply {
    hasError?: boolean;
    error?: unknown;
    isConfigValid?: boolean;
    defaultChartConfig?: unknown[];
    queries?: ChartQuery[];
}

interface PointDetail {
    clickedPoint?: HeadlessChartPoint;
    selectedPoints?: HeadlessChartPoint[];
    event?: { clientX?: number; clientY?: number };
}

export interface ChartSdkFrameEvent {
    handler: PointHandler;
    clickedPoint?: HeadlessChartPoint;
    selectedPoints?: HeadlessChartPoint[];
    clientX: number;
    clientY: number;
}

const toChartUrl = (chartUrl: string): URL => {
    const url = new URL(chartUrl, window.location.href);
    if (!SUPPORTED_PROTOCOLS.includes(url.protocol)) {
        throw new Error(ERROR_MESSAGE.HEADLESS_CHART_URL_INVALID);
    }
    return url;
};

const toChartModel = (payload: HeadlessVizDataPayload): ChartConfigModel => (
    (payload.chartModel as ChartConfigModel) ?? {
        columns: payload.columns.map((column) => ({
            ...column,
            type: COLUMN_TYPES[column.type] ?? 0,
        })),
        config: { chartConfig: [] },
        visualProps: {},
        sortInfo: [],
    }
);

/** The rows one chart query asks for, in the order of its columns. */
const selectRows = (batches: QueryData[], query: ChartQuery): QueryData => {
    const ids = query.queryColumns.map((column) => column.id);
    const batch = batches.find(({ data }) => ids.every((id) => data.columns.includes(id)));
    if (!batch) {
        throw new Error(ERROR_MESSAGE.HEADLESS_CHART_ROWS_MISSING);
    }
    const indexes = ids.map((id) => batch.data.columns.indexOf(id));
    return {
        ...batch,
        data: {
            columns: ids,
            dataValue: batch.data.dataValue.map((row) => indexes.map((index) => row[index])),
        },
    };
};

const columnsKey = (payload: HeadlessVizDataPayload): string => (
    payload.columns.map((column) => column.id).join(',')
);

/**
 * Hosts one Chart SDK chart: loads its page in a frame, and takes ThoughtSpot's
 * side of the Chart SDK protocol for it.
 */
export class ChartSdkFrame {
    private readonly iFrame: HTMLIFrameElement;

    private readonly url: URL;

    private latest: HeadlessVizDataPayload;

    private drawing: HeadlessVizDataPayload;

    private drawnColumns: string | null = null;

    private config: unknown[] | null = null;

    private readonly started: Promise<void>;

    private markStarted: () => void;

    private startTimer: ReturnType<typeof setTimeout>;

    private lastDraw: Promise<void> = Promise.resolve();

    constructor(
        root: Element,
        chartUrl: string,
        private readonly vizId: string,
        private readonly onPointEvent: (event: ChartSdkFrameEvent) => void,
    ) {
        this.url = toChartUrl(chartUrl);
        this.started = new Promise((resolve, reject) => {
            this.markStarted = resolve;
            this.startTimer = setTimeout(
                () => reject(new Error(ERROR_MESSAGE.HEADLESS_CHART_NOT_STARTED)),
                START_TIMEOUT_MS,
            );
        });
        this.iFrame = document.createElement('iframe');
        this.iFrame.style.cssText = FRAME_STYLE;
        this.iFrame.src = this.url.href;
        window.addEventListener('message', this.onMessage);
        root.appendChild(this.iFrame);
    }

    /** Draws the data; resolves once the chart has taken it. Draws run one at a time. */
    public draw(payload: HeadlessVizDataPayload): Promise<void> {
        this.latest = payload;
        this.iFrame.title = payload.name ?? '';
        const draw = this.lastDraw.then(async () => {
            await this.started;
            if (this.latest === payload) {
                await this.drawPayload(payload);
            }
        });
        this.lastDraw = draw.catch((): void => undefined);
        return draw;
    }

    private async drawPayload(payload: HeadlessVizDataPayload): Promise<void> {
        this.drawing = payload;
        const key = columnsKey(payload);
        const model = toChartModel(payload);
        const isNewChart = this.drawnColumns !== key;
        this.drawnColumns = null;
        if (isNewChart) {
            const reply = await this.send(ToChart.Initialize, {
                componentId: this.vizId,
                hostUrl: window.location.origin,
                chartModel: { ...model, data: payload.queryData },
                appConfig: {},
            });
            this.config = reply?.isConfigValid ? null : reply?.defaultChartConfig ?? null;
        }
        const config = this.config
            ? { ...model.config, chartConfig: this.config }
            : model.config;
        const { queries } = await this.send(ToChart.GetDataQuery, { config: config?.chartConfig ?? [] });
        await this.send(ToChart.ChartModelUpdate, {
            chartModel: { ...model, config, data: this.selectData(queries) },
        });
        if (isNewChart) {
            await this.send(ToChart.InitializeComplete);
        }
        await this.send(ToChart.TriggerRenderChart);
        this.drawnColumns = key;
    }

    private selectData(queries: ChartQuery[] = []): QueryData[] {
        const batches = this.drawing.queryData as QueryData[];
        return queries.length ? queries.map((query) => selectRows(batches, query)) : batches;
    }

    private send(eventType: ToChart, payload: unknown = {}): Promise<ChartReply> {
        const channel = new MessageChannel();
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                channel.port1.close();
                reject(new Error(ERROR_MESSAGE.HEADLESS_CHART_NOT_ANSWERING));
            }, REPLY_TIMEOUT_MS);
            channel.port1.onmessage = ({ data }: MessageEvent<ChartReply>) => {
                clearTimeout(timer);
                channel.port1.close();
                if (data?.hasError) {
                    reject(new Error(String(data.error)));
                } else {
                    resolve(data);
                }
            };
            this.iFrame.contentWindow?.postMessage(
                { componentId: this.vizId, eventType, payload, source: HOST_MESSAGE_SOURCE },
                this.url.origin,
                [channel.port2],
            );
        });
    }

    private onMessage = (event: MessageEvent) => {
        if (
            event.source !== this.iFrame.contentWindow
            || event.origin !== this.url.origin
            || event.data?.source !== CHART_MESSAGE_SOURCE
        ) {
            return;
        }
        const { eventType, payload } = event.data;
        event.ports[0]?.postMessage(this.reply(eventType, payload));
        if (eventType === FromChart.InitStart) {
            clearTimeout(this.startTimer);
            this.markStarted();
        } else if (eventType === FromChart.OpenContextMenu) {
            this.sendPointEvent('onPointContextMenu', payload);
        } else if (eventType === FromChart.DispatchChartInteraction) {
            const handler = INTERACTION_HANDLERS[payload?.type];
            if (handler) this.sendPointEvent(handler, payload.eventPayload);
        }
    };

    private reply(eventType: string, payload?: { queries?: ChartQuery[] }): unknown {
        if (eventType !== FromChart.GetDataForQuery) {
            return { hasError: false };
        }
        try {
            return { hasError: false, data: this.selectData(payload?.queries) };
        } catch (error) {
            return { hasError: true, error: error.message };
        }
    }

    private sendPointEvent(handler: PointHandler, detail: PointDetail = {}): void {
        const { left, top } = this.iFrame.getBoundingClientRect();
        this.onPointEvent({
            handler,
            clickedPoint: detail.clickedPoint,
            selectedPoints: detail.selectedPoints,
            clientX: left + (detail.event?.clientX ?? 0),
            clientY: top + (detail.event?.clientY ?? 0),
        });
    }

    public destroy(): void {
        clearTimeout(this.startTimer);
        window.removeEventListener('message', this.onMessage);
        this.iFrame.remove();
    }
}
