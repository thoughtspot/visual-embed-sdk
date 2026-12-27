import type {
    HeadlessVizColumn,
    HeadlessVizDataPayload,
} from '../contracts/embed-event-payloads';
import type { HeadlessChartPoint } from '../contracts/host-event-contracts';
import { ERROR_MESSAGE } from '../errors';
import { ChartSdkFrame, ChartSdkFrameEvent } from './chart-sdk-frame';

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
    /** For example `COLUMN`, `LINE`, `KPI`, `TABLE` or `HEADLINE`. */
    chartType?: string;
    /** The columns, in row order. IDs can change when the Liveboard reloads. */
    columns: HeadlessVizColumn[];
    /** One array of values per row, in the order of `columns`. */
    rows: unknown[][];
    /** Loads the visualization again. See {@link HeadlessLiveboardEmbed.retry}. */
    retry(): Promise<void>;
}

/**
 * A visualization, and optionally a point on it, that an action applies to.
 * @version SDK: %NEXT_SDK_VERSION% | ThoughtSpot Cloud: 27.3.0.cl
 */
export interface HeadlessPointTarget {
    vizId: string;
    /** The point, as one of the `rows` of a {@link HeadlessChart}. */
    row?: unknown[];
    /** The point, as a Chart SDK chart reports it. Ignored when there is a `row`. */
    clickedPoint?: HeadlessChartPoint;
    /** Other selected points. */
    selectedPoints?: HeadlessChartPoint[];
}

/**
 * A click on a point of a headless visualization, in viewport coordinates.
 * @version SDK: %NEXT_SDK_VERSION% | ThoughtSpot Cloud: 27.3.0.cl
 */
export interface HeadlessPointEvent extends HeadlessPointTarget {
    clientX: number;
    clientY: number;
}

/**
 * Handlers for clicks on the points of a chart drawn from `chartUrl`. Each
 * click also selects the point.
 * @version SDK: %NEXT_SDK_VERSION% | ThoughtSpot Cloud: 27.3.0.cl
 */
export interface HeadlessPointHandlers<ContextMenuEventT = HeadlessPointEvent> {
    onPointClick?: (event: HeadlessPointEvent) => void;
    onPointDoubleClick?: (event: HeadlessPointEvent) => void;
    /** Called on a right-click. */
    onPointContextMenu?: (event: ContextMenuEventT) => void;
}

/**
 * Options for {@link HeadlessLiveboardEmbed.renderChart}.
 * @version SDK: %NEXT_SDK_VERSION% | ThoughtSpot Cloud: 27.3.0.cl
 */
export interface HeadlessChartOptions extends HeadlessPointHandlers {
    /** Draws the data with the host's own chart, on load and on every update. */
    onData?: (chart: HeadlessChart) => void;
    /** Called when the visualization's status changes. */
    onStatusChange?: (status: HeadlessVizStatus) => void;
    /** Called when the visualization cannot load or draw. */
    onError?: (error: Error) => void;
    /** URL of the Chart SDK chart that draws this visualization. */
    chartUrl?: string;
}

/**
 * A chart drawn by {@link HeadlessLiveboardEmbed.renderChart}.
 * @version SDK: %NEXT_SDK_VERSION% | ThoughtSpot Cloud: 27.3.0.cl
 */
export interface RenderedHeadlessChart {
    /** Loads the visualization again. See {@link HeadlessLiveboardEmbed.retry}. */
    retry(): Promise<void>;
    /** Removes the chart and stops loading its data. */
    destroy(): void;
}

interface DataBatch {
    data?: { columns?: string[]; dataValue?: unknown[][] };
}

/** The rows of ThoughtSpot's data batches, in the order of `columns`. */
export const toRows = (
    { columns, queryData }: Pick<HeadlessVizDataPayload, 'columns' | 'queryData'>,
): unknown[][] => {
    const ids = columns.map((column) => column.id);
    const batches = (queryData ?? []) as DataBatch[];
    const batch = batches.find(({ data }) => ids.every((id) => data?.columns?.includes(id)))
        ?? batches[0];
    const batchIds = batch?.data?.columns ?? [];
    const indexes = ids.map((id) => batchIds.indexOf(id));
    return (batch?.data?.dataValue ?? []).map((row) => indexes.map((index) => row[index]));
};

export const toHeadlessChart = (
    payload: HeadlessVizDataPayload,
    retry: (vizId: string) => Promise<void>,
): HeadlessChart => ({
    vizId: payload.vizId,
    name: payload.name ?? '',
    chartType: payload.vizType === 'CHART' ? payload.chartType : payload.vizType,
    columns: payload.columns,
    rows: toRows(payload),
    retry: () => retry(payload.vizId),
});

/** What a drawn chart needs from its Liveboard. */
interface ChartOwner {
    retry(vizId: string): Promise<void>;
    selectPoint(target: HeadlessPointTarget): void;
}

/** Keeps one visualization drawn in one host element. */
export class HeadlessChartSlot {
    private status: HeadlessVizStatus | null = null;

    private frame: ChartSdkFrame | null = null;

    private latestDraw = 0;

    constructor(
        public readonly vizId: string,
        private readonly element: Element,
        private readonly options: HeadlessChartOptions,
        private readonly owner: ChartOwner,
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
                this.options.onData(toHeadlessChart(payload, this.owner.retry));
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
        const { chartUrl } = this.options;
        if (!chartUrl) {
            throw new Error(ERROR_MESSAGE.HEADLESS_CHART_NOT_DRAWABLE);
        }
        this.frame = this.frame ?? new ChartSdkFrame(
            this.element,
            chartUrl,
            this.vizId,
            this.onPointEvent,
        );
        return this.frame;
    }

    private onPointEvent = ({ handler, ...point }: ChartSdkFrameEvent) => {
        const event = { vizId: this.vizId, ...point };
        this.owner.selectPoint(event);
        this.options[handler]?.(event);
    };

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
