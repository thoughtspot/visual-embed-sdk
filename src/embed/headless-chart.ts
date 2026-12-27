import type {
    HeadlessVizColumn,
    HeadlessVizDataPayload,
} from '../contracts/embed-event-payloads';
import type { HeadlessChartPoint } from '../contracts/host-event-contracts';
import { ERROR_MESSAGE } from '../errors';
import { ChartSdkFrame } from './chart-sdk-frame';

export const VIZ_ID_ATTRIBUTE = 'data-ts-viz-id';
const STATUS_ATTRIBUTE = 'data-ts-status';

/**
 * The state of a headless visualization:
 * - `loading`: no data yet, including while it waits to come on screen.
 * - `updating`: a change is reloading it. The old chart stays drawn.
 * - `ready`: the latest data is drawn.
 * - `error`: it could not load or draw. New data makes it `ready` again.
 * @version SDK: %NEXT_SDK_VERSION% | ThoughtSpot Cloud: 27.3.0.cl
 */
export type HeadlessVizStatus = 'loading' | 'updating' | 'ready' | 'error';

/**
 * A visualization's data, ready to draw.
 * @version SDK: %NEXT_SDK_VERSION% | ThoughtSpot Cloud: 27.3.0.cl
 */
export interface HeadlessChart {
    vizId: string;
    /** The visualization's title. */
    name: string;
    vizType: 'CHART' | 'TABLE' | 'HEADLINE';
    /** ThoughtSpot chart type, for example `COLUMN`. Missing for tables and headlines. */
    chartType?: string;
    /** The columns, in row order. IDs can change when the Liveboard reloads. */
    columns: HeadlessVizColumn[];
    /** One array of values per row, in the order of `columns`. */
    rows: unknown[][];
    /** The data as ThoughtSpot sent it: Chart SDK `queryData` and `chartModel`. */
    raw: HeadlessVizDataPayload;
}

/**
 * A visualization, and optionally a point on it, that an action applies to.
 * @version SDK: %NEXT_SDK_VERSION% | ThoughtSpot Cloud: 27.3.0.cl
 */
export interface HeadlessPointTarget {
    vizId: string;
    /** The point, as a Chart SDK chart reports it. */
    clickedPoint?: HeadlessChartPoint;
    /** Other selected points. */
    selectedPoints?: HeadlessChartPoint[];
}

/**
 * A right-click on a headless visualization, in viewport coordinates.
 * @version SDK: %NEXT_SDK_VERSION% | ThoughtSpot Cloud: 27.3.0.cl
 */
export interface HeadlessContextMenuEvent extends HeadlessPointTarget {
    clientX: number;
    clientY: number;
}

/**
 * Options for {@link HeadlessLiveboardEmbed.renderChart}.
 * @version SDK: %NEXT_SDK_VERSION% | ThoughtSpot Cloud: 27.3.0.cl
 */
export interface HeadlessChartOptions {
    /** Draws the data with the host's own chart, on load and on every update. */
    onData?: (chart: HeadlessChart) => void;
    /** Called when the visualization's status changes. */
    onStatusChange?: (status: HeadlessVizStatus) => void;
    /** Called when the visualization cannot load or draw. */
    onError?: (error: Error) => void;
    /** Called on a right-click in a chart drawn from `chartUrl`. */
    onContextMenu?: (event: HeadlessContextMenuEvent) => void;
    /** URL of the Chart SDK chart that draws this visualization. */
    chartUrl?: string;
}

/**
 * A chart drawn by {@link HeadlessLiveboardEmbed.renderChart}.
 * @version SDK: %NEXT_SDK_VERSION% | ThoughtSpot Cloud: 27.3.0.cl
 */
export interface RenderedHeadlessChart {
    /** Removes the chart and stops loading its data. */
    destroy(): void;
}

interface DataBatch {
    data?: { columns?: string[]; dataValue?: unknown[][] };
}

const toRows = (payload: HeadlessVizDataPayload): unknown[][] => {
    const ids = payload.columns.map((column) => column.id);
    const batches = (payload.queryData ?? []) as DataBatch[];
    const batch = batches.find(({ data }) => ids.every((id) => data?.columns?.includes(id)))
        ?? batches[0];
    const batchIds = batch?.data?.columns ?? [];
    const indexes = ids.map((id) => batchIds.indexOf(id));
    return (batch?.data?.dataValue ?? []).map((row) => indexes.map((index) => row[index]));
};

export const toHeadlessChart = (payload: HeadlessVizDataPayload): HeadlessChart => ({
    vizId: payload.vizId,
    name: payload.name ?? '',
    vizType: payload.vizType,
    chartType: payload.chartType,
    columns: payload.columns,
    rows: toRows(payload),
    raw: payload,
});

/** Keeps one visualization drawn in one host element. */
export class HeadlessChartSlot {
    private status: HeadlessVizStatus | null = null;

    private frame: ChartSdkFrame | null = null;

    private latestDraw = 0;

    constructor(
        public readonly vizId: string,
        private readonly element: Element,
        private readonly options: HeadlessChartOptions,
    ) {
        element.setAttribute(VIZ_ID_ATTRIBUTE, vizId);
    }

    /** Shows a status, in place of the outcome of any draw still running. */
    public setStatus(status: HeadlessVizStatus, error?: Error): void {
        this.latestDraw += 1;
        this.showStatus(status, error);
    }

    private showStatus(status: HeadlessVizStatus, error?: Error): void {
        if (status !== this.status) {
            this.status = status;
            this.element.setAttribute(STATUS_ATTRIBUTE, status);
            this.options.onStatusChange?.(status);
        }
        if (error) {
            this.options.onError?.(error);
        }
    }

    /** Draws the data, then shows `ready`, or `error` if it could not be drawn. */
    public async draw(payload: HeadlessVizDataPayload): Promise<void> {
        this.latestDraw += 1;
        const draw = this.latestDraw;
        try {
            if (this.options.onData) {
                this.options.onData(toHeadlessChart(payload));
            } else {
                await this.getFrame().draw(payload);
            }
            if (draw === this.latestDraw) {
                this.showStatus('ready');
            }
        } catch (error) {
            if (draw === this.latestDraw) {
                this.dropFrame();
                this.showStatus('error', error);
            }
        }
    }

    private getFrame(): ChartSdkFrame {
        const { chartUrl, onContextMenu } = this.options;
        if (!chartUrl) {
            throw new Error(ERROR_MESSAGE.HEADLESS_CHART_NOT_DRAWABLE);
        }
        this.frame = this.frame ?? new ChartSdkFrame(
            this.element,
            chartUrl,
            this.vizId,
            (event) => onContextMenu?.({ vizId: this.vizId, ...event }),
        );
        return this.frame;
    }

    /** A chart that failed starts again with the next data. */
    private dropFrame(): void {
        this.frame?.destroy();
        this.frame = null;
    }

    public destroy(): void {
        this.latestDraw += 1;
        this.dropFrame();
        this.element.removeAttribute(VIZ_ID_ATTRIBUTE);
        this.element.removeAttribute(STATUS_ATTRIBUTE);
    }
}
