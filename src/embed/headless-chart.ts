import type { HeadlessChartPoint } from '../contracts/host-event-contracts';
import type { HeadlessVizColumn, HeadlessVizDataPayload } from '../contracts/embed-event-payloads';

const CHART_SDK_SOURCE = 'ts-chart-sdk';
const CHART_REPLY_TIMEOUT_MS = 30000;
const CHART_START_TIMEOUT_MS = 15000;
const MAX_TABLE_ROWS = 100;
const NO_TIME_BUCKET = 'NO_BUCKET';
const ROW_INDEX_ATTRIBUTE = 'data-ts-row';
const ChartColumnType: Record<string, number> = { MEASURE: 1, ATTRIBUTE: 2 };

const ToChart = {
    Initialize: 'Initialize',
    InitializeComplete: 'InitializeComplete',
    ChartModelUpdate: 'ChartModelUpdate',
    TriggerRenderChart: 'TriggerRenderChart',
};

const FromChart = {
    InitStart: 'InitStart',
    OpenContextMenu: 'OpenContextMenu',
    DispatchChartInteraction: 'DispatchChartInteraction',
    ShowToolTip: 'ShowToolTip',
    HideToolTip: 'HideToolTip',
    RenderError: 'RenderError',
};

/**
 * Where a visualization of a `HeadlessLiveboardEmbed` is: `loading` until
 * its first data is drawn, `updating` while a change reloads it, `ready`
 * once the latest data is drawn, and `error` when it couldn't load or draw.
 * @version SDK: 1.56.0 | ThoughtSpot Cloud: 27.3.0.cl
 */
export type VizStatus = 'loading' | 'updating' | 'ready' | 'error';

/**
 * A column of a visualization's data.
 * @version SDK: 1.56.0 | ThoughtSpot Cloud: 27.3.0.cl
 */
export interface Column {
    id: string;
    name: string;
    type: 'ATTRIBUTE' | 'MEASURE';
    /** For example `CHAR`, `INT64`, `DOUBLE` or `DATE`. */
    dataType: string;
}

/**
 * One value of a row.
 * @version SDK: 1.56.0 | ThoughtSpot Cloud: 27.3.0.cl
 */
export type Value = string | number | boolean | null;

/**
 * One row of data, in the order of its columns.
 * @version SDK: 1.56.0 | ThoughtSpot Cloud: 27.3.0.cl
 */
export type Row = Value[];

/**
 * A visualization's latest data.
 * @version SDK: 1.56.0 | ThoughtSpot Cloud: 27.3.0.cl
 */
export interface ChartData {
    vizId: string;
    vizName: string;
    /** For example `COLUMN`, `LINE`, `KPI`, `TABLE` or `HEADLINE`. */
    chartType: string;
    columns: Column[];
    rows: Row[];
}

/**
 * The rows behind a visualization or a point of it.
 * @version SDK: 1.56.0 | ThoughtSpot Cloud: 27.3.0.cl
 */
export interface UnderlyingData {
    columns: Column[];
    rows: Row[];
}

export type PointInteraction = 'click' | 'doubleClick' | 'rightClick' | 'hover';

export interface ChartPointInput {
    clickedPoint: HeadlessChartPoint;
    selectedPoints: HeadlessChartPoint[];
    clientX: number;
    clientY: number;
}

export interface RendererCallbacks {
    onPoint: (interaction: PointInteraction, input: ChartPointInput | null) => void;
    onDrawn: () => void;
    onFailed: (error: Error) => void;
}

type ClientPoint = Partial<Pick<MouseEvent, 'clientX' | 'clientY'>>;

interface ChartMessagePayload {
    type?: string;
    eventPayload?: { clickedPoint?: HeadlessChartPoint; event?: ClientPoint };
    clickedPoint?: HeadlessChartPoint;
    selectedPoints?: HeadlessChartPoint[];
    point?: HeadlessChartPoint;
    event?: ClientPoint;
    error?: unknown;
}

interface ChartMessage {
    eventType?: string;
    payload?: ChartMessagePayload;
    source?: string;
}

interface ChartReply {
    isConfigValid?: boolean;
    defaultChartConfig?: unknown[];
}

const ChartInteraction: Record<string, PointInteraction> = {
    VizPointClick: 'click',
    VizPointDoubleClick: 'doubleClick',
};

interface QueryBatch {
    columns?: string[];
    dataValue?: unknown[][];
}

const firstBatch = (queryData: unknown[]): QueryBatch => (
    (queryData?.[0] as { data?: QueryBatch })?.data ?? {}
);

const toValue = (value: unknown): Value => {
    if (value === undefined || value === null) {
        return null;
    }
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
        return value;
    }
    return JSON.stringify(value);
};

const toColumn = (column: HeadlessVizColumn): Column => ({
    id: column.id,
    name: column.name ?? column.id,
    type: column.type === 'MEASURE' ? 'MEASURE' : 'ATTRIBUTE',
    dataType: column.dataType ?? '',
});

/** Converts columns and Chart SDK `QueryData` into columns and rows. */
export const toTable = (columns: HeadlessVizColumn[] = [], queryData: unknown[] = []): UnderlyingData => {
    const batch = firstBatch(queryData);
    const ids = batch.columns ?? columns.map((column) => column.id);
    return {
        columns: ids.map((id) => toColumn(columns.find((column) => column.id === id) ?? { id })),
        rows: (batch.dataValue ?? []).map((row) => row.map(toValue)),
    };
};

export const toChartData = (payload: HeadlessVizDataPayload): ChartData => ({
    vizId: payload.vizId,
    vizName: payload.name ?? '',
    chartType: payload.chartType ?? (payload.vizType === 'CHART' ? '' : payload.vizType),
    ...toTable(payload.columns, payload.queryData),
});

/** The point of a row, as charts report points. */
export const rowPoint = (columns: Column[], row: unknown[]): HeadlessChartPoint => ({
    tuple: columns.map((column, index) => ({ columnId: column.id, value: row[index] })),
});

/**
 * Whether a Chart SDK chart can draw this data: a chart with at least one
 * attribute and one measure.
 */
export const canChartSdkDraw = (payload: HeadlessVizDataPayload): boolean => {
    if (payload.vizType !== 'CHART' || payload.chartType === 'KPI' || !firstBatch(payload.queryData).dataValue?.length) {
        return false;
    }
    const types = payload.columns.map((column) => column.type);
    return types.includes('ATTRIBUTE') && types.includes('MEASURE');
};

// Column ids change on every reload: match a chart by name and role.
const shapeKey = (payload: HeadlessVizDataPayload): string => payload.columns
    .map((column) => `${column.name}:${column.type}`)
    .join('|');

const formatValue = (value: Value): string => {
    if (typeof value === 'number') {
        return value.toLocaleString(undefined, { maximumFractionDigits: 2 });
    }
    return value === null ? '—' : String(value);
};

const element = (tag: string, text?: string): HTMLElement => {
    const node = document.createElement(tag);
    if (text !== undefined) {
        node.textContent = text;
    }
    return node;
};

const drawNumber = (root: HTMLElement, label: string, value: Value) => {
    const number = element('div', formatValue(value));
    number.style.cssText = 'font-size:2.4em;font-weight:600;line-height:1.1;';
    root.append(number, element('div', label));
};

const drawTable = (root: HTMLElement, data: UnderlyingData) => {
    const table = element('table');
    table.style.cssText = 'border-collapse:collapse;width:100%;font-size:0.9em;';
    const head = element('tr');
    data.columns.forEach((column) => head.append(element('th', column.name)));
    const thead = element('thead');
    thead.append(head);
    const body = element('tbody');
    data.rows.slice(0, MAX_TABLE_ROWS).forEach((row, index) => {
        const tr = element('tr');
        tr.setAttribute(ROW_INDEX_ATTRIBUTE, String(index));
        row.forEach((value) => tr.append(element('td', formatValue(value))));
        body.append(tr);
    });
    table.append(thead, body);
    const scroller = element('div');
    scroller.style.cssText = 'overflow:auto;max-height:100%;';
    scroller.append(table);
    root.append(scroller);
};

/**
 * Draws data no Chart SDK chart is set up for: a number for headlines and
 * KPIs, a table for the rest. Returns the rows it drew as a table, if any.
 */
export const drawBasicViz = (root: HTMLElement, payload: HeadlessVizDataPayload): UnderlyingData | null => {
    root.replaceChildren();
    const data = toTable(payload.columns, payload.queryData);
    if (!data.rows.length) {
        root.append(element('div', 'No data'));
        return null;
    }
    if (payload.vizType === 'HEADLINE') {
        drawNumber(root, data.columns[0]?.name ?? '', data.rows[0][0]);
        return null;
    }
    if (payload.chartType === 'KPI') {
        const measure = Math.max(0, data.columns.findIndex((column) => column.type === 'MEASURE'));
        drawNumber(root, data.columns[measure]?.name ?? '', data.rows[data.rows.length - 1][measure]);
        return null;
    }
    drawTable(root, data);
    return data;
};

/** The host side of the Chart SDK protocol, for one chart frame. */
export class ChartSdkFrame {
    readonly iframe: HTMLIFrameElement;

    readonly shape: string;

    private readonly origin: string;

    private payload: HeadlessVizDataPayload;

    private chartConfig: unknown[] = [];

    private ready = false;

    private readonly startTimer: ReturnType<typeof setTimeout>;

    constructor(
        root: HTMLElement,
        chartUrl: string,
        private readonly componentId: string,
        payload: HeadlessVizDataPayload,
        private readonly callbacks: RendererCallbacks,
    ) {
        const url = new URL(chartUrl, window.location.href);
        this.origin = url.origin;
        this.payload = payload;
        this.shape = shapeKey(payload);
        this.iframe = document.createElement('iframe');
        this.iframe.title = payload.name ?? componentId;
        this.iframe.style.cssText = 'width:100%;height:100%;border:0;display:block;';
        this.iframe.src = url.href;
        this.startTimer = setTimeout(
            () => this.callbacks.onFailed(new Error(`chart at ${url.href} did not start`)),
            CHART_START_TIMEOUT_MS,
        );
        window.addEventListener('message', this.receive);
        root.replaceChildren(this.iframe);
    }

    private model() {
        return {
            columns: this.payload.columns.map((column) => ({
                id: column.id,
                name: column.name,
                type: ChartColumnType[column.type ?? ''] ?? 0,
                dataType: column.dataType,
                timeBucket: NO_TIME_BUCKET,
                format: null as null,
            })),
            data: this.payload.queryData,
            config: { chartConfig: this.chartConfig },
            visualProps: {},
            sortInfo: [] as unknown[],
        };
    }

    private send(eventType: string, payload: unknown = {}): Promise<ChartReply> {
        const channel = new MessageChannel();
        return new Promise((resolve, reject) => {
            const timer = setTimeout(
                () => reject(new Error(`${eventType}: no reply from chart`)),
                CHART_REPLY_TIMEOUT_MS,
            );
            channel.port1.onmessage = (event) => {
                clearTimeout(timer);
                channel.port1.close();
                if (event.data?.hasError) {
                    reject(new Error(String(event.data.error)));
                } else {
                    resolve(event.data);
                }
            };
            this.iframe.contentWindow?.postMessage(
                { eventType, payload },
                this.origin,
                [channel.port2],
            );
        });
    }

    private toInput(
        clickedPoint: HeadlessChartPoint | undefined,
        selectedPoints: HeadlessChartPoint[] | undefined,
        event: ClientPoint | undefined,
    ): ChartPointInput | null {
        if (!clickedPoint) {
            return null;
        }
        const frameRect = this.iframe.getBoundingClientRect();
        return {
            clickedPoint,
            selectedPoints: selectedPoints ?? [],
            clientX: frameRect.left + (event?.clientX ?? 0),
            clientY: frameRect.top + (event?.clientY ?? 0),
        };
    }

    // Right-clicks come as OpenContextMenu; clicks as DispatchChartInteraction.
    private receive = (event: MessageEvent<ChartMessage>) => {
        if (event.source !== this.iframe.contentWindow
            || event.origin !== this.origin
            || event.data?.source !== CHART_SDK_SOURCE) {
            return;
        }
        event.ports[0]?.postMessage({ hasError: false });
        const { eventType } = event.data;
        const payload = event.data.payload ?? {};
        if (eventType === FromChart.InitStart) {
            clearTimeout(this.startTimer);
            this.handshake().catch(this.callbacks.onFailed);
        } else if (eventType === FromChart.OpenContextMenu) {
            this.emit('rightClick', this.toInput(payload.clickedPoint, payload.selectedPoints, payload.event));
        } else if (eventType === FromChart.DispatchChartInteraction) {
            const interaction = ChartInteraction[payload.type ?? ''];
            const detail = payload.eventPayload;
            if (interaction) {
                this.emit(interaction, this.toInput(detail?.clickedPoint, [], detail?.event));
            }
        } else if (eventType === FromChart.ShowToolTip) {
            this.emit('hover', this.toInput(payload.point, [], payload.event));
        } else if (eventType === FromChart.HideToolTip) {
            this.callbacks.onPoint('hover', null);
        } else if (eventType === FromChart.RenderError) {
            this.callbacks.onFailed(new Error(String(payload.error ?? 'the chart failed to draw')));
        }
    };

    private emit(interaction: PointInteraction, input: ChartPointInput | null): void {
        if (input) {
            this.callbacks.onPoint(interaction, input);
        }
    }

    private async handshake(): Promise<void> {
        const reply = await this.send(ToChart.Initialize, {
            componentId: this.componentId,
            hostUrl: window.location.origin,
            chartModel: this.model(),
            appConfig: {},
        });
        if (!reply?.isConfigValid) {
            this.chartConfig = reply?.defaultChartConfig ?? [];
            await this.send(ToChart.ChartModelUpdate, { chartModel: this.model() });
        }
        await this.send(ToChart.InitializeComplete);
        this.ready = true;
        await this.send(ToChart.TriggerRenderChart);
        this.callbacks.onDrawn();
    }

    async update(payload: HeadlessVizDataPayload): Promise<void> {
        this.payload = payload;
        if (!this.ready) {
            return;
        }
        await this.send(ToChart.ChartModelUpdate, { chartModel: this.model() });
        await this.send(ToChart.TriggerRenderChart);
        this.callbacks.onDrawn();
    }

    destroy(): void {
        clearTimeout(this.startTimer);
        window.removeEventListener('message', this.receive);
        this.iframe.remove();
    }
}

/**
 * Draws one visualization in one element: ThoughtSpot's chart through the
 * Chart SDK when the Liveboard sends a chart URL and the data fits, a number
 * or a table otherwise. Table rows report clicks, right-clicks and hovers.
 */
export class VizRenderer {
    private frame: ChartSdkFrame | null = null;

    private table: UnderlyingData | null = null;

    private hoveredRow: Element | null = null;

    constructor(
        private readonly root: HTMLElement,
        private readonly componentId: string,
        private readonly callbacks: RendererCallbacks,
    ) {
        root.addEventListener('click', this.onRowEvent);
        root.addEventListener('dblclick', this.onRowEvent);
        root.addEventListener('contextmenu', this.onRowEvent);
        root.addEventListener('mouseover', this.onRowHover);
        root.addEventListener('mouseleave', this.onLeave);
    }

    draw(payload: HeadlessVizDataPayload): void {
        if (!payload.chartUrl || !canChartSdkDraw(payload)) {
            this.dropFrame();
            this.table = drawBasicViz(this.root, payload);
            this.callbacks.onDrawn();
            return;
        }
        this.table = null;
        if (this.frame?.shape === shapeKey(payload)) {
            this.frame.update(payload).catch(this.callbacks.onFailed);
            return;
        }
        this.dropFrame();
        this.frame = new ChartSdkFrame(this.root, payload.chartUrl, this.componentId, payload, this.callbacks);
    }

    private rowOf(target: EventTarget | null): Element | null {
        const row = (target as Element | null)?.closest?.(`[${ROW_INDEX_ATTRIBUTE}]`) ?? null;
        return this.table && row ? row : null;
    }

    private rowInput(row: Element, event: MouseEvent): ChartPointInput {
        const values = this.table.rows[Number(row.getAttribute(ROW_INDEX_ATTRIBUTE))];
        return {
            clickedPoint: rowPoint(this.table.columns, values),
            selectedPoints: [],
            clientX: event.clientX,
            clientY: event.clientY,
        };
    }

    private onRowEvent = (event: MouseEvent) => {
        const row = this.rowOf(event.target);
        if (!row) {
            return;
        }
        if (event.type === 'contextmenu') {
            event.preventDefault();
            this.callbacks.onPoint('rightClick', this.rowInput(row, event));
        } else {
            this.callbacks.onPoint(event.type === 'dblclick' ? 'doubleClick' : 'click', this.rowInput(row, event));
        }
    };

    private onRowHover = (event: MouseEvent) => {
        const row = this.rowOf(event.target);
        if (row === this.hoveredRow) {
            return;
        }
        this.hoveredRow = row;
        this.callbacks.onPoint('hover', row ? this.rowInput(row, event) : null);
    };

    private onLeave = () => {
        if (this.hoveredRow) {
            this.hoveredRow = null;
            this.callbacks.onPoint('hover', null);
        }
    };

    private dropFrame(): void {
        this.frame?.destroy();
        this.frame = null;
    }

    destroy(): void {
        this.dropFrame();
        this.table = null;
        this.hoveredRow = null;
        this.root.removeEventListener('click', this.onRowEvent);
        this.root.removeEventListener('dblclick', this.onRowEvent);
        this.root.removeEventListener('contextmenu', this.onRowEvent);
        this.root.removeEventListener('mouseover', this.onRowHover);
        this.root.removeEventListener('mouseleave', this.onLeave);
        this.root.replaceChildren();
    }
}
