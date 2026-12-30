import {
    BaseViewConfig,
    ColumnValue,
    EmbedErrorCodes,
    EmbedErrorDetailsEvent,
    EmbedErrorSeverity,
    EmbedEvent,
    ErrorDetailsTypes,
    HostEvent,
    MessageCallback,
    MessageOptions,
    RuntimeFilter,
    RuntimeFilterOp,
    RuntimeParameter,
    SearchLiveboardCommonViewConfig,
    VizPoint,
} from '../types';
import type {
    HeadlessChartPoint,
    HeadlessDrillStep,
    HostFilterUpdate,
} from '../contracts/host-event-contracts';
import type {
    EmbedEventPayload,
    HeadlessVizDataPayload,
    LiveboardRenderedData,
    VizesImpactedPayload,
} from '../contracts/embed-event-payloads';
import type {
    GetFiltersResponse,
    GetParametersResponse,
} from '../contracts/ui-passthrough-contracts';
import { ERROR_MESSAGE } from '../errors';
import { isValidCssMargin } from '../utils';
import {
    ChartData,
    ChartPointInput,
    Column,
    PointInteraction,
    Row,
    rowPoint,
    toChartData,
    toTable,
    UnderlyingData,
    Value,
    VizRenderer,
    VizStatus,
} from './headless-chart';
import { TsEmbed, V1Embed } from './ts-embed';

const EMBED_COMPONENT_TYPE = 'HeadlessLiveboardEmbed';
const VIZES_ON_HOST_SCREEN_PARAM = 'vizesOnHostScreen';
const HIDDEN_CONTAINER_STYLE = 'position:absolute;width:0;height:0;overflow:hidden;border:0;';
const DEFAULT_LAZY_LOADING_MARGIN = '500px 0px';
const FULL_SIZE = { width: '100%', height: '100%' };
const BRAIN_RELOAD_DELAY_MS = 100;
const LIVEBOARD_LOAD_TIMEOUT_MS = 60000;
const DATA_TIMEOUT_MS = 60000;
const IMPACT_WAIT_MS = 1500;
const ACK_WAIT_MS = 10000;
const SETTLE_TIMEOUT_MS = 60000;

/**
 * An error of a `HeadlessLiveboardEmbed` or one of its visualizations.
 * @version SDK: 1.56.0 | ThoughtSpot Cloud: 27.3.0.cl
 */
export interface VizError extends EmbedErrorDetailsEvent {
    /** The visualization, when the error is one chart's. */
    vizId?: string;
}

/**
 * The point the user last clicked or right-clicked on a chart.
 * @version SDK: 1.56.0 | ThoughtSpot Cloud: 27.3.0.cl
 */
export interface SelectedPoint {
    vizId: string;
    parentKey: string;
    clickedPoint: VizPoint;
    selectedPoints: VizPoint[];
}

/**
 * A click, double-click, right-click or hover on a point of a chart.
 * @version SDK: 1.56.0 | ThoughtSpot Cloud: 27.3.0.cl
 */
export interface VizPointEvent extends SelectedPoint {
    /** Viewport coordinates, as on a mouse event. */
    clientX: number;
    clientY: number;
    /** On a right-click only: stops the menu for this click. */
    preventDefault(): void;
}

/**
 * Which point actions the user can run on a point: `true` if they can.
 * @version SDK: 1.56.0 | ThoughtSpot Cloud: 27.3.0.cl
 */
export interface MenuActions {
    drillDownOnVizPoint: boolean;
    getUnderlyingDataOnVizPoint: boolean;
    filterOnVizPoint: boolean;
    clearVizPointFilter: boolean;
    includeOnlyOnVizPoint: boolean;
    excludeOnVizPoint: boolean;
    reset: boolean;
}

/**
 * A column a point can be drilled into.
 * @version SDK: 1.56.0 | ThoughtSpot Cloud: 27.3.0.cl
 */
export interface DrillColumn {
    id: string;
    name: string;
}

/**
 * What the user sees on a `HeadlessLiveboardEmbed`, for deep links and undo.
 * @version SDK: 1.56.0 | ThoughtSpot Cloud: 27.3.0.cl
 */
export interface HeadlessState {
    liveboardFilters: HostFilterUpdate[];
    runtimeFilters: RuntimeFilter[];
    runtimeParameters: RuntimeParameter[];
    /** Set by `filterOnVizPoint()`. */
    vizPointFilters: { vizId: string; filters: HostFilterUpdate[] }[];
    /** Set by Include only and Exclude. */
    includeExcludeFilters: { vizId: string; filters: HostFilterUpdate[] }[];
    drills: { vizId: string; path: { columnName: string; value: Value }[] }[];
    activeTabId: string;
}

/**
 * Callbacks for {@link HeadlessLiveboardEmbed.renderViz}.
 * @version SDK: 1.56.0 | ThoughtSpot Cloud: 27.3.0.cl
 */
export interface RenderVizOptions {
    /** Draw the chart yourself: the SDK draws nothing in the element. */
    onData?(chart: ChartData): void;
    onStatusChange?(status: VizStatus): void;
    onError?(error: VizError): void;
    /** SDK-drawn charts only, as are the other point callbacks. */
    onVizPointClick?(event: VizPointEvent): void;
    onVizPointDoubleClick?(event: VizPointEvent): void;
    onVizPointRightClick?(event: VizPointEvent): void;
    onVizPointHover?(event: VizPointEvent | null): void;
}

/**
 * The chart methods of one visualization. Returned by
 * {@link HeadlessLiveboardEmbed.renderViz} and
 * {@link HeadlessLiveboardEmbed.getViz}, and a `HeadlessViz` ref's `current`.
 * @version SDK: 1.56.0 | ThoughtSpot Cloud: 27.3.0.cl
 */
export interface VizHandle {
    readonly vizId: string;
    /** The parentKey of its Liveboard. */
    readonly parentKey: string;
    /** Fetches this chart again; resolves when it is ready. */
    reload(): Promise<void>;
    /** The latest data, or `undefined` until it has loaded. */
    getData(): ChartData | undefined;
    /** The point last clicked or right-clicked on this chart. */
    getSelectedPoint(): SelectedPoint | undefined;
    /** The rows behind the whole chart. */
    getUnderlyingData(): Promise<UnderlyingData>;
    /** Undoes drill-downs, Include only and Exclude on this chart. */
    reset(): Promise<void>;
    /** Removes the filter `filterOnVizPoint()` set on the other charts. */
    clearVizPointFilter(): Promise<void>;
    /** Removes this chart from its element. */
    destroy(): void;
    /** The columns the selected point can be drilled into. */
    getDrillColumnsOnVizPoint(): Promise<DrillColumn[]>;
    /** Drills this chart into a column at the selected point. */
    drillDownOnVizPoint(columnId: string): Promise<void>;
    /** The rows behind the selected point. */
    getUnderlyingDataOnVizPoint(): Promise<UnderlyingData>;
    /** Filters the other charts to the selected point's values. */
    filterOnVizPoint(): Promise<void>;
    /** Keeps only the selected point's values in this chart. */
    includeOnlyOnVizPoint(): Promise<void>;
    /** Removes the selected point's values from this chart. */
    excludeOnVizPoint(): Promise<void>;
}

/**
 * Configuration for {@link HeadlessLiveboardEmbed}.
 * @version SDK: 1.56.0 | ThoughtSpot Cloud: 27.3.0.cl
 * @group Embed components
 */
export interface HeadlessLiveboardConfig {
    /** The Liveboard. */
    liveboardId: string;
    /** Applied on load. */
    runtimeFilters?: RuntimeFilter[];
    /** Applied on load. */
    runtimeParameters?: RuntimeParameter[];
    /**
     * A state from `getState()` to load with. Where it and `runtimeFilters`
     * both set a column, `runtimeFilters` wins.
     */
    initialState?: HeadlessState;
    /** Visualizations to load before, or without, an element on screen. */
    preloadVizIds?: string[];
    /**
     * How far outside the viewport a chart starts loading, as a CSS margin.
     * @default '500px 0px'
     */
    lazyLoadingMargin?: string;
}

interface HeadlessFrameConfig
    extends
        Omit<BaseViewConfig, 'primaryAction' | 'frameParams'>,
        Pick<
            SearchLiveboardCommonViewConfig,
            | 'runtimeFilters'
            | 'runtimeParameters'
            | 'excludeRuntimeFiltersfromURL'
            | 'excludeRuntimeParametersfromURL'
        > {
    liveboardId: string;
}

interface Waiter {
    resolve: () => void;
    reject: (error: VizError) => void;
}

interface Settling {
    ackEvent?: EmbedEvent;
    acknowledge: () => void;
    impactKnown: boolean;
    pending: Set<string>;
    finish: () => void;
    fail: (error: Error) => void;
}

interface PendingChange {
    send: () => Promise<unknown>;
    result: Promise<unknown>;
}

interface Selection {
    point: SelectedPoint;
    clicked: HeadlessChartPoint;
    selected: HeadlessChartPoint[];
}

interface VizState {
    vizId: string;
    handle: VizHandle;
    data?: ChartData;
    raw?: HeadlessVizDataPayload;
    dataKey?: string;
    stale: boolean;
    error: VizError | null;
    selection: Selection | null;
    views: Set<VizView>;
    holds: number;
    waiters: Waiter[];
    timer: ReturnType<typeof setTimeout> | null;
    drillColumns?: { key: string; columns: Promise<DrillColumn[]>; resolved?: DrillColumn[] };
}

interface ViewHost {
    onPoint: (view: VizView, interaction: PointInteraction, input: ChartPointInput | null) => void;
}

/** A visualization drawn, or watched for `onData`, in one element. */
export interface VizViewControl {
    setOptions(options: RenderVizOptions): void;
    setDrawing(drawing: boolean): void;
    dispose(): void;
}

/** What the React layer needs from a Liveboard that the public API doesn't offer. */
export interface HeadlessInternals {
    getParentKey(): string;
    setParentKey(parentKey: string): void;
    attachView(vizId: string, element: HTMLElement, options: RenderVizOptions, drawing: boolean): VizViewControl;
    selectRow(vizId: string, row: Row, clientX: number, clientY: number): VizPointEvent | null;
    enabledActions(vizId: string): MenuActions;
    onChartChange(listener: () => void): () => void;
}

const internals = new WeakMap<HeadlessLiveboardEmbed, HeadlessInternals>();

export const getHeadlessInternals = (embed: HeadlessLiveboardEmbed): HeadlessInternals => internals.get(embed);

const preventedEvents = new WeakSet<VizPointEvent>();

export const isVizPointEventPrevented = (event: VizPointEvent): boolean => preventedEvents.has(event);

const VALIDATION_CODES = new Set<EmbedErrorCodes>([
    EmbedErrorCodes.NO_SELECTED_POINT,
    EmbedErrorCodes.PARENT_KEY_NOT_FOUND,
]);

const UNAVAILABLE_CODES = new Set<EmbedErrorCodes>([
    EmbedErrorCodes.VIZ_NOT_FOUND,
    EmbedErrorCodes.VIZ_ACCESS_DENIED,
]);

export const createVizError = (code: EmbedErrorCodes, message: string, vizId?: string): VizError & Error => {
    const error = new Error(message);
    Object.defineProperty(error, 'message', {
        value: message, enumerable: true, writable: true, configurable: true,
    });
    return Object.assign(error, {
        errorType: VALIDATION_CODES.has(code) ? ErrorDetailsTypes.VALIDATION_ERROR : ErrorDetailsTypes.API,
        code,
        severity: EmbedErrorSeverity.SEV3,
        ...(vizId ? { vizId } : {}),
    });
};

const isEmbedErrorCode = (code: unknown): code is EmbedErrorCodes => (
    Object.values(EmbedErrorCodes).includes(code as EmbedErrorCodes)
);

const errorMessage = (error: unknown): string => {
    const message = (error as { message?: unknown })?.message ?? error;
    return Array.isArray(message) ? message.join(', ') : String(message ?? 'unknown error');
};

const asVizError = (error: unknown, vizId?: string): VizError => {
    const code = (error as VizError)?.code;
    if (isEmbedErrorCode(code) && (error as VizError).errorType) {
        const vizError = error as VizError;
        if (vizId && !vizError.vizId) {
            vizError.vizId = vizId;
        }
        return vizError;
    }
    return createVizError(
        isEmbedErrorCode(code) ? code : EmbedErrorCodes.VIZ_LOAD_FAILED,
        errorMessage(error),
        vizId,
    );
};

const responseError = (response: unknown, vizId: string): VizError | null => {
    const error = (response as { error?: unknown })?.error;
    return error ? asVizError(error, vizId) : null;
};

const filterColumn = (filter: HostFilterUpdate): string => filter.columnName ?? filter.column;

const mergeFilters = <T extends { values: unknown[] }>(
    current: T[],
    updates: T[],
    keyOf: (item: T) => string,
): T[] => {
    const merged = new Map(current.map((item) => [keyOf(item), item]));
    updates.forEach((update) => {
        if (update.values?.length) {
            merged.set(keyOf(update), update);
        } else {
            merged.delete(keyOf(update));
        }
    });
    return [...merged.values()];
};

const mergeParameters = (current: RuntimeParameter[], updates: RuntimeParameter[]): RuntimeParameter[] => {
    const merged = new Map(current.map((parameter) => [parameter.name, parameter]));
    updates.forEach((parameter) => merged.set(parameter.name, parameter));
    return [...merged.values()];
};

const sameJson = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

const clone = <T, >(value: T): T => JSON.parse(JSON.stringify(value));

const emptyState = (): HeadlessState => ({
    liveboardFilters: [],
    runtimeFilters: [],
    runtimeParameters: [],
    vizPointFilters: [],
    includeExcludeFilters: [],
    drills: [],
    activeTabId: '',
});

// Each update replaces the one on its column; columns no longer set are sent
// with no values, which removes them.
const filterDiff = <T extends { values: unknown[] }>(
    from: T[],
    to: T[],
    keyOf: (item: T) => string,
): T[] => {
    const target = new Map(to.map((item) => [keyOf(item), item]));
    const removed = from
        .filter((item) => !target.has(keyOf(item)))
        .map((item) => ({ ...item, values: [] as unknown[] }));
    const changed = to.filter((item) => !sameJson(item, from.find((old) => keyOf(old) === keyOf(item))));
    return [...removed, ...changed];
};

const byViz = <T extends { vizId: string }>(items: T[], vizId: string): T | undefined => (
    items.find((item) => item.vizId === vizId)
);

const withViz = <T extends { vizId: string }>(items: T[], vizId: string, item: T | null): T[] => {
    const others = items.filter((existing) => existing.vizId !== vizId);
    return item ? [...others, item] : others;
};

const parseMargin = (margin: string): [number, number, number, number] => {
    const parts = margin.trim().split(/\s+/).map((part) => (part.endsWith('px') || part === '0' ? parseFloat(part) : 0));
    const [top, right = top, bottom = top, left = right] = parts;
    return [top, right, bottom, left];
};

const createHiddenContainer = (): HTMLElement => {
    const element = document.createElement('div');
    element.setAttribute('aria-hidden', 'true');
    element.style.cssText = HIDDEN_CONTAINER_STYLE;
    return element;
};

const resolveElement = (target: HTMLElement | string): HTMLElement | null => {
    if (typeof target !== 'string') {
        return target ?? null;
    }
    return document.querySelector<HTMLElement>(target);
};

const columnsKey = (payload: HeadlessVizDataPayload): string => (
    (payload.columns ?? []).map((column) => column.id).join(',')
);

const toVizPoint = (columns: Column[], point: HeadlessChartPoint): VizPoint => {
    const vizPoint: VizPoint = { selectedAttributes: [], selectedMeasures: [] };
    (point?.tuple ?? []).forEach(({ columnId, value }) => {
        const column = columns.find((candidate) => candidate.id === columnId);
        const entry: ColumnValue = {
            column: { id: columnId, name: column?.name ?? columnId, dataType: column?.dataType ?? '' },
            value: value as ColumnValue['value'],
        };
        (column?.type === 'MEASURE' ? vizPoint.selectedMeasures : vizPoint.selectedAttributes).push(entry);
    });
    return vizPoint;
};

const isFilterValue = (value: unknown): value is string | number | boolean => (
    typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean'
);

const pointValues = (selection: Selection): Map<string, Array<string | number | boolean>> => {
    const values = new Map<string, Array<string | number | boolean>>();
    [selection.point.clickedPoint, ...selection.point.selectedPoints].forEach((point) => {
        point.selectedAttributes.forEach(({ column, value }) => {
            if (!isFilterValue(value)) {
                return;
            }
            const columnValues = values.get(column.name) ?? [];
            if (!columnValues.includes(value)) {
                columnValues.push(value);
            }
            values.set(column.name, columnValues);
        });
    });
    return values;
};

class VizView implements VizViewControl {
    status: VizStatus | null = null;

    private hasDrawn = false;

    private pendingDraw = false;

    private drawError: VizError | null = null;

    private reportedError: VizError | null = null;

    private renderer: VizRenderer | null = null;

    private disposed = false;

    constructor(
        readonly viz: VizState,
        readonly element: HTMLElement,
        public options: RenderVizOptions,
        private drawing: boolean,
        private readonly host: ViewHost,
        readonly onDispose: (view: VizView) => void,
    ) {}

    start(): void {
        if (this.viz.raw) {
            this.deliver();
        } else {
            this.refresh();
        }
    }

    setOptions(options: RenderVizOptions): void {
        this.options = options;
    }

    deliver(): void {
        if (this.disposed) {
            return;
        }
        this.options.onData?.(this.viz.data);
        if (this.drawing) {
            this.draw();
        } else {
            this.hasDrawn = true;
        }
        this.refresh();
    }

    setDrawing(drawing: boolean): void {
        if (drawing === this.drawing || this.disposed) {
            return;
        }
        this.drawing = drawing;
        this.pendingDraw = false;
        this.drawError = null;
        if (drawing) {
            this.hasDrawn = false;
            if (this.viz.raw) {
                this.draw();
            }
        } else {
            this.dropRenderer();
            this.hasDrawn = Boolean(this.viz.data);
        }
        this.refresh();
    }

    private draw(): void {
        if (!this.renderer) {
            this.renderer = new VizRenderer(this.element, `headless-${this.viz.vizId}`, {
                onPoint: (interaction, input) => {
                    if (!this.disposed) {
                        this.host.onPoint(this, interaction, input);
                    }
                },
                onDrawn: () => {
                    this.hasDrawn = true;
                    this.pendingDraw = false;
                    this.drawError = null;
                    this.refresh();
                },
                onFailed: (error) => {
                    this.pendingDraw = false;
                    this.drawError = createVizError(
                        EmbedErrorCodes.VIZ_LOAD_FAILED,
                        `The chart couldn't draw: ${error.message}`,
                        this.viz.vizId,
                    );
                    this.refresh();
                },
            });
        }
        this.pendingDraw = true;
        this.renderer.draw(this.viz.raw);
    }

    refresh(): void {
        if (this.disposed) {
            return;
        }
        const error = this.viz.error ?? this.drawError;
        let status: VizStatus = 'ready';
        if (error) {
            status = 'error';
        } else if (!this.hasDrawn) {
            status = 'loading';
        } else if (this.viz.stale || this.pendingDraw) {
            status = 'updating';
        }
        if (status !== this.status) {
            this.status = status;
            this.options.onStatusChange?.(status);
        }
        if (error && error !== this.reportedError) {
            this.reportedError = error;
            this.options.onError?.(error);
        }
        if (!error) {
            this.reportedError = null;
        }
    }

    private dropRenderer(): void {
        this.renderer?.destroy();
        this.renderer = null;
    }

    dispose(): void {
        if (this.disposed) {
            return;
        }
        this.disposed = true;
        this.dropRenderer();
        this.onDispose(this);
    }
}

/**
 * Loads a Liveboard without showing it, and draws each visualization in an
 * element of the host page. Filters, parameters and drill-downs work as on
 * the Liveboard; only charts on or near the screen load.
 * @version SDK: 1.56.0 | ThoughtSpot Cloud: 27.3.0.cl
 * @group Embed components
 * @example
 * ```js
 * const liveboard = new HeadlessLiveboardEmbed({ liveboardId });
 * await liveboard.render();
 * liveboard.renderViz(revenueVizId, '#revenue');
 * ```
 */
export class HeadlessLiveboardEmbed extends V1Embed {
    protected viewConfig: HeadlessFrameConfig;

    private readonly hiddenContainer: HTMLElement;

    private parentKey: string;

    private readonly preloadVizIds: Set<string>;

    private readonly lazyLoadingMargin: string;

    private readonly vizzes = new Map<string, VizState>();

    private readonly viewsByElement = new Map<Element, VizView>();

    private readonly visibleViews = new Set<VizView>();

    private intersectionObserver?: IntersectionObserver;

    private sentVizIds = new Set<string>();

    private sentVizesKey: string | null = null;

    private flushScheduled = false;

    private isAppReady = false;

    private knownVizIds: Set<string> | null = null;

    private renderedTabId = '';

    private readyWaiters: Waiter[] = [];

    private loadTimer: ReturnType<typeof setTimeout> | null = null;

    private loadError: VizError | null = null;

    private changeQueue: Promise<unknown> = Promise.resolve();

    private readonly pendingChanges = new Map<string, PendingChange>();

    private settling: Settling | null = null;

    private replayOnReady = false;

    private initialState: HeadlessState | null;

    private state: HeadlessState;

    private lastSelection: Selection | null = null;

    private drillCount = 0;

    private readonly chartChangeListeners = new Set<() => void>();

    constructor(config: HeadlessLiveboardConfig) {
        const {
            liveboardId, initialState, preloadVizIds, lazyLoadingMargin,
        } = config;
        const runtimeFilters = mergeFilters(
            initialState?.runtimeFilters ?? [],
            config.runtimeFilters ?? [],
            (filter) => filter.columnName,
        );
        const runtimeParameters = mergeParameters(
            initialState?.runtimeParameters ?? [],
            config.runtimeParameters ?? [],
        );
        const hiddenContainer = createHiddenContainer();
        const frameConfig: HeadlessFrameConfig = { liveboardId, runtimeFilters, runtimeParameters };
        super(hiddenContainer, {
            ...frameConfig,
            embedComponentType: EMBED_COMPONENT_TYPE,
            frameParams: FULL_SIZE,
        });
        this.hiddenContainer = hiddenContainer;
        this.parentKey = liveboardId;
        this.preloadVizIds = new Set(preloadVizIds ?? []);
        this.lazyLoadingMargin = isValidCssMargin(lazyLoadingMargin) ? lazyLoadingMargin : DEFAULT_LAZY_LOADING_MARGIN;
        this.initialState = initialState ? clone(initialState) : null;
        this.state = { ...emptyState(), runtimeFilters, runtimeParameters };
        this.registerInternalHandler(EmbedEvent.HeadlessVizData, this.onVizData);
        this.registerInternalHandler(EmbedEvent.LiveboardRendered, this.onAppReady);
        this.registerInternalHandler(EmbedEvent.VizesImpacted, this.onVizesImpacted);
        this.registerInternalHandler(EmbedEvent.Error, this.onEmbedError);
        [EmbedEvent.FilterChanged, EmbedEvent.ParameterChanged].forEach((event) => {
            this.registerInternalHandler(event, () => {
                if (this.settling?.ackEvent === event) {
                    this.settling.acknowledge();
                }
            });
        });
        internals.set(this, {
            getParentKey: () => this.parentKey,
            setParentKey: (parentKey) => {
                this.parentKey = parentKey;
            },
            attachView: (vizId, element, options, drawing) => this.attachView(vizId, element, options, drawing),
            selectRow: (vizId, row, clientX, clientY) => this.selectRow(vizId, row, clientX, clientY),
            enabledActions: (vizId) => this.enabledActions(this.vizFor(vizId)),
            onChartChange: (listener) => {
                this.chartChangeListeners.add(listener);
                return () => this.chartChangeListeners.delete(listener);
            },
        });
    }

    private registerInternalHandler<E extends EmbedEvent>(
        eventType: E,
        callback: (payload: EmbedEventPayload<E>) => void,
    ) {
        TsEmbed.prototype.on.call(this, eventType, callback, { start: false }, true);
    }

    /**
     * Subscribes to an event, as on every embed.
     * @param event See the Events section of the Headless Liveboard docs.
     * @param callback Gets the event's data.
     */
    public on<E extends EmbedEvent>(
        event: E,
        callback: (payload: EmbedEventPayload<E>, responder?: (data: unknown) => void) => void,
        options?: MessageOptions,
    ): HeadlessLiveboardEmbed {
        super.on(event, callback, options);
        return this;
    }

    /**
     * Unsubscribes from an event.
     * @param event The event.
     * @param callback The callback passed to {@link on}.
     */
    public off(event: EmbedEvent, callback: MessageCallback): HeadlessLiveboardEmbed {
        super.off(event, callback);
        return this;
    }

    private getIFrameSrc(): string {
        const { liveboardId } = this.viewConfig;
        if (!liveboardId) {
            this.handleError({
                errorType: ErrorDetailsTypes.VALIDATION_ERROR,
                message: ERROR_MESSAGE.LIVEBOARD_VIZ_ID_VALIDATION,
                code: EmbedErrorCodes.LIVEBOARD_ID_MISSING,
                severity: EmbedErrorSeverity.SEV1,
                error: ERROR_MESSAGE.LIVEBOARD_VIZ_ID_VALIDATION,
            });
        }
        const vizIds = this.hostScreenVizIds();
        this.sentVizIds = new Set(vizIds);
        this.sentVizesKey = vizIds.join(',');
        const postHashParams = this.getThoughtSpotPostUrlParams(
            { [VIZES_ON_HOST_SCREEN_PARAM]: this.sentVizesKey },
        );
        return `${this.getRootIframeSrc()}/embed/headless-liveboard/${encodeURIComponent(liveboardId)}${postHashParams}`;
    }

    /**
     * Loads the Liveboard. Charts start loading as their elements come on
     * screen. {@link EmbedEvent.LiveboardRendered} fires when it has loaded.
     */
    public async render(): Promise<HeadlessLiveboardEmbed> {
        if (!this.hiddenContainer.isConnected) {
            document.body.appendChild(this.hiddenContainer);
        }
        this.startLoadTimer();
        try {
            await super.render();
            await this.renderV1Embed(this.getIFrameSrc());
        } catch (error) {
            this.failLoad(asVizError(error));
            throw error;
        }
        return this;
    }

    private startLoadTimer(): void {
        this.stopLoadTimer();
        this.loadError = null;
        this.loadTimer = setTimeout(() => {
            this.loadTimer = null;
            this.failLoad(createVizError(EmbedErrorCodes.VIZ_LOAD_FAILED, 'The Liveboard did not load in time'));
        }, LIVEBOARD_LOAD_TIMEOUT_MS);
    }

    private stopLoadTimer(): void {
        if (this.loadTimer) {
            clearTimeout(this.loadTimer);
            this.loadTimer = null;
        }
    }

    private failLoad(error: VizError): void {
        this.stopLoadTimer();
        this.loadError = error;
        this.vizzes.forEach((viz) => {
            if (viz.views.size || viz.waiters.length) {
                this.setVizError(viz, createVizError(error.code, errorMessage(error), viz.vizId));
            }
        });
        const waiters = this.readyWaiters;
        this.readyWaiters = [];
        waiters.forEach((waiter) => waiter.reject(error));
    }

    private waitForApp(): Promise<void> {
        if (this.isAppReady) {
            return Promise.resolve();
        }
        if (this.loadError) {
            return Promise.reject(this.loadError);
        }
        return new Promise((resolve, reject) => {
            this.readyWaiters.push({ resolve, reject });
        });
    }

    private onAppReady = async (payload: { data?: LiveboardRenderedData }) => {
        const rendered = payload?.data ?? {};
        this.stopLoadTimer();
        this.loadError = null;
        this.renderedTabId = rendered.activeTabId ?? '';
        if (Array.isArray(rendered.visualizations)) {
            this.knownVizIds = new Set(rendered.visualizations.map((viz) => viz.vizId));
        }
        try {
            await this.applyStateOnLoad();
        } catch (error) {
            this.handleError({ ...asVizError(error), severity: EmbedErrorSeverity.SEV2 });
        }
        this.isAppReady = true;
        this.vizzes.forEach((viz) => this.checkKnown(viz));
        this.scheduleVizesFlush();
        this.syncDataTimers();
        const waiters = this.readyWaiters;
        this.readyWaiters = [];
        waiters.forEach((waiter) => waiter.resolve());
    };

    private async applyStateOnLoad(): Promise<void> {
        const loaded: HeadlessState = {
            ...emptyState(),
            runtimeFilters: this.state.runtimeFilters,
            runtimeParameters: this.state.runtimeParameters,
            activeTabId: this.renderedTabId,
        };
        let target: HeadlessState | null = null;
        if (this.initialState) {
            target = {
                ...this.initialState,
                runtimeFilters: this.state.runtimeFilters,
                runtimeParameters: this.state.runtimeParameters,
                activeTabId: this.initialState.activeTabId || this.renderedTabId,
            };
            this.initialState = null;
        } else if (this.replayOnReady) {
            target = this.state;
        }
        this.replayOnReady = false;
        if (!target) {
            this.state.activeTabId = this.state.activeTabId || this.renderedTabId;
            return;
        }
        this.state = target;
        await this.sendStateDiff(loaded, target);
    }

    private vizFor(vizId: string): VizState {
        let viz = this.vizzes.get(vizId);
        if (!viz) {
            viz = {
                vizId,
                handle: null,
                stale: false,
                error: null,
                selection: null,
                views: new Set(),
                holds: 0,
                waiters: [],
                timer: null,
            };
            viz.handle = this.createHandle(viz);
            this.vizzes.set(vizId, viz);
            if (this.isAppReady) {
                this.checkKnown(viz);
            } else if (this.loadError) {
                this.setVizError(viz, createVizError(this.loadError.code, errorMessage(this.loadError), vizId));
            }
        }
        return viz;
    }

    private checkKnown(viz: VizState): void {
        if (this.knownVizIds && !this.knownVizIds.has(viz.vizId) && !viz.error) {
            this.setVizError(viz, createVizError(
                EmbedErrorCodes.VIZ_NOT_FOUND,
                `Visualization ${viz.vizId} is not on the Liveboard`,
                viz.vizId,
            ));
        }
    }

    private setVizError(viz: VizState, error: VizError): void {
        viz.error = error;
        viz.stale = false;
        this.stopDataTimer(viz);
        const { waiters } = viz;
        viz.waiters = [];
        waiters.forEach((waiter) => waiter.reject(error));
        viz.views.forEach((view) => view.refresh());
    }

    private onVizData = (payload: { data: HeadlessVizDataPayload }) => {
        const raw = payload?.data;
        if (!raw?.vizId) {
            return;
        }
        const viz = this.vizFor(raw.vizId);
        const dataKey = JSON.stringify([columnsKey(raw), raw.queryData]);
        if (viz.dataKey !== dataKey) {
            viz.selection = null;
        }
        if (viz.drillColumns && viz.drillColumns.key !== columnsKey(raw)) {
            viz.drillColumns = undefined;
        }
        viz.raw = raw;
        viz.data = toChartData(raw);
        viz.dataKey = dataKey;
        viz.stale = false;
        viz.error = null;
        this.stopDataTimer(viz);
        const { waiters } = viz;
        viz.waiters = [];
        waiters.forEach((waiter) => waiter.resolve());
        viz.views.forEach((view) => view.deliver());
        const { settling } = this;
        if (settling?.pending.delete(raw.vizId) && settling.impactKnown && !settling.pending.size) {
            settling.finish();
        }
    };

    private onVizesImpacted = (payload: { data: VizesImpactedPayload }) => {
        const vizIds = payload?.data?.vizIds ?? [];
        vizIds.forEach((vizId) => this.markStale(this.vizzes.get(vizId)));
        this.syncDataTimers();
        const { settling } = this;
        if (settling && !settling.impactKnown) {
            settling.acknowledge();
            settling.impactKnown = true;
            vizIds.filter((vizId) => this.sentVizIds.has(vizId))
                .forEach((vizId) => settling.pending.add(vizId));
            if (!settling.pending.size) {
                settling.finish();
            }
        }
    };

    private onEmbedError = (payload: EmbedEventPayload<EmbedEvent.Error>) => {
        const detail = ((payload as { data?: unknown })?.data ?? payload) as Partial<VizError>;
        if (detail?.vizId) {
            const code = UNAVAILABLE_CODES.has(detail.code) ? detail.code : EmbedErrorCodes.VIZ_LOAD_FAILED;
            this.setVizError(
                this.vizFor(detail.vizId),
                createVizError(code, errorMessage(detail), detail.vizId),
            );
            return;
        }
        if (!this.isAppReady && this.isRendered) {
            this.failLoad(createVizError(EmbedErrorCodes.VIZ_LOAD_FAILED, errorMessage(detail ?? 'The Liveboard failed to load')));
        }
    };

    private markStale(viz: VizState | undefined): void {
        if (viz?.data && !viz.error) {
            viz.stale = true;
            viz.views.forEach((view) => view.refresh());
        }
    }

    private hostScreenVizIds(): string[] {
        const vizIds = new Set(this.preloadVizIds);
        this.visibleViews.forEach((view) => vizIds.add(view.viz.vizId));
        this.vizzes.forEach((viz) => {
            if (viz.holds > 0) {
                vizIds.add(viz.vizId);
            }
        });
        return [...vizIds].sort();
    }

    private scheduleVizesFlush(): void {
        if (this.flushScheduled) {
            return;
        }
        this.flushScheduled = true;
        Promise.resolve().then(() => {
            this.flushScheduled = false;
            const vizIds = this.hostScreenVizIds();
            const key = vizIds.join(',');
            if (key === this.sentVizesKey || !this.isRendered || !this.isAppReady) {
                return;
            }
            this.sentVizesKey = key;
            this.sentVizIds = new Set(vizIds);
            this.syncDataTimers();
            Promise.resolve(this.trigger(HostEvent.SetVizesOnHostScreen, { vizIds })).catch(() => undefined);
        });
    }

    private syncDataTimers(): void {
        this.vizzes.forEach((viz) => {
            const wanted = viz.views.size > 0 || viz.holds > 0 || viz.waiters.length > 0;
            const waiting = !viz.data || viz.stale;
            if (this.isAppReady && wanted && waiting && !viz.error && this.sentVizIds.has(viz.vizId)) {
                if (!viz.timer) {
                    viz.timer = setTimeout(() => {
                        viz.timer = null;
                        this.setVizError(viz, createVizError(
                            EmbedErrorCodes.VIZ_LOAD_FAILED,
                            `No data arrived for visualization ${viz.vizId} in time`,
                            viz.vizId,
                        ));
                    }, DATA_TIMEOUT_MS);
                }
            } else {
                this.stopDataTimer(viz);
            }
        });
    }

    private stopDataTimer(viz: VizState): void {
        if (viz.timer) {
            clearTimeout(viz.timer);
            viz.timer = null;
        }
    }

    private nextData(viz: VizState): Promise<void> {
        return new Promise((resolve, reject) => {
            viz.waiters.push({ resolve, reject });
            this.syncDataTimers();
        });
    }

    private isNearViewport(element: Element): boolean {
        const [top, right, bottom, left] = parseMargin(this.lazyLoadingMargin);
        const rect = element.getBoundingClientRect();
        return rect.bottom >= -top
            && rect.right >= -left
            && rect.top <= window.innerHeight + bottom
            && rect.left <= window.innerWidth + right;
    }

    private onIntersection = (entries: IntersectionObserverEntry[]) => {
        entries.forEach((entry) => {
            const view = this.viewsByElement.get(entry.target);
            if (!view) {
                return;
            }
            if (entry.isIntersecting) {
                this.visibleViews.add(view);
            } else {
                this.visibleViews.delete(view);
            }
        });
        this.scheduleVizesFlush();
    };

    private observe(view: VizView): void {
        if (!this.intersectionObserver) {
            this.intersectionObserver = new IntersectionObserver(this.onIntersection, {
                rootMargin: this.lazyLoadingMargin,
            });
        }
        this.viewsByElement.set(view.element, view);
        this.intersectionObserver.observe(view.element);
        if (this.isNearViewport(view.element)) {
            this.visibleViews.add(view);
        }
        this.scheduleVizesFlush();
    }

    private attachView(
        vizId: string,
        element: HTMLElement,
        options: RenderVizOptions,
        drawing: boolean,
    ): VizView {
        this.viewsByElement.get(element)?.dispose();
        const viz = this.vizFor(vizId);
        const view = new VizView(viz, element, options, drawing, {
            onPoint: (source, interaction, input) => this.onViewPoint(source, interaction, input),
        }, (disposed) => this.detachView(disposed));
        viz.views.add(view);
        this.observe(view);
        view.start();
        this.syncDataTimers();
        return view;
    }

    private detachView(view: VizView): void {
        view.viz.views.delete(view);
        if (this.viewsByElement.get(view.element) === view) {
            this.viewsByElement.delete(view.element);
            this.intersectionObserver?.unobserve(view.element);
        }
        this.visibleViews.delete(view);
        this.scheduleVizesFlush();
        this.syncDataTimers();
    }

    /**
     * Draws a visualization in an element and keeps it current, replacing
     * what the element contains. With `onData` the SDK draws nothing there
     * and uses the element only to know when the chart is on screen.
     * Calling it again for the same element replaces the chart there.
     * @param vizId The visualization.
     * @param element The element, or a CSS selector for it.
     * @param options Callbacks.
     * @returns This chart's chart methods.
     */
    public renderViz(vizId: string, element: HTMLElement | string, options: RenderVizOptions = {}): VizHandle {
        const target = resolveElement(element);
        if (!target) {
            throw createVizError(EmbedErrorCodes.VIZ_LOAD_FAILED, `No element found for ${String(element)}`, vizId);
        }
        this.attachView(vizId, target, options, !options.onData);
        return this.vizFor(vizId).handle;
    }

    /**
     * The chart methods of any visualization of this Liveboard, whether or
     * not it is drawn or on screen. Returns the same handle as `renderViz`
     * for that visualization. A wrong vizId still returns a handle, whose
     * methods reject with `VIZ_NOT_FOUND`.
     * @param vizId The visualization.
     */
    public getViz(vizId: string): VizHandle {
        return this.vizFor(vizId).handle;
    }

    private selectionFrom(viz: VizState, clicked: HeadlessChartPoint, selected: HeadlessChartPoint[]): Selection {
        const columns = viz.data?.columns ?? [];
        return {
            clicked,
            selected,
            point: {
                vizId: viz.vizId,
                parentKey: this.parentKey,
                clickedPoint: toVizPoint(columns, clicked),
                selectedPoints: selected.map((point) => toVizPoint(columns, point)),
            },
        };
    }

    private pointEvent(selection: Selection, clientX: number, clientY: number): VizPointEvent {
        const event: VizPointEvent = {
            ...selection.point,
            clientX,
            clientY,
            preventDefault: () => {
                preventedEvents.add(event);
            },
        };
        return event;
    }

    private select(viz: VizState, selection: Selection): void {
        viz.selection = selection;
        this.lastSelection = selection;
    }

    private onViewPoint(view: VizView, interaction: PointInteraction, input: ChartPointInput | null): void {
        const { viz, options } = view;
        if (!input) {
            options.onVizPointHover?.(null);
            return;
        }
        const selection = this.selectionFrom(viz, input.clickedPoint, input.selectedPoints);
        if (interaction !== 'hover') {
            this.select(viz, selection);
        }
        const event = this.pointEvent(selection, input.clientX, input.clientY);
        const handler = {
            click: options.onVizPointClick,
            doubleClick: options.onVizPointDoubleClick,
            rightClick: options.onVizPointRightClick,
            hover: options.onVizPointHover,
        }[interaction];
        handler?.call(options, event);
    }

    private selectRow(vizId: string, row: Row, clientX: number, clientY: number): VizPointEvent | null {
        const viz = this.vizFor(vizId);
        if (!viz.data) {
            return null;
        }
        const selection = this.selectionFrom(viz, rowPoint(viz.data.columns, row), []);
        this.select(viz, selection);
        return this.pointEvent(selection, clientX, clientY);
    }

    private enabledActions(viz: VizState): MenuActions {
        const disabled = new Set(viz.raw?.disabledMenuActions ?? []);
        const hasPoint = Boolean(viz.selection);
        const hasValues = hasPoint && pointValues(viz.selection).size > 0;
        const actions: MenuActions = {
            drillDownOnVizPoint: hasValues,
            getUnderlyingDataOnVizPoint: hasPoint,
            filterOnVizPoint: hasValues,
            clearVizPointFilter: Boolean(byViz(this.state.vizPointFilters, viz.vizId)),
            includeOnlyOnVizPoint: hasValues,
            excludeOnVizPoint: hasValues,
            reset: Boolean(byViz(this.state.drills, viz.vizId) || byViz(this.state.includeExcludeFilters, viz.vizId)),
        };
        (Object.keys(actions) as (keyof MenuActions)[]).forEach((action) => {
            actions[action] = actions[action] && !disabled.has(action);
        });
        return actions;
    }

    private notifyChartChange(): void {
        this.chartChangeListeners.forEach((listener) => listener());
    }

    private emitState(): void {
        this.executeCallbacks(EmbedEvent.HeadlessStateChanged, {
            type: EmbedEvent.HeadlessStateChanged,
            data: { state: this.getState() },
        });
    }

    private syncRuntimeConfig(): void {
        this.viewConfig.runtimeFilters = this.state.runtimeFilters;
        this.viewConfig.runtimeParameters = this.state.runtimeParameters;
    }

    private assertAvailable(viz: VizState): void {
        this.checkKnown(viz);
        if (viz.error && UNAVAILABLE_CODES.has(viz.error.code)) {
            throw viz.error;
        }
    }

    private async checkViz(viz: VizState): Promise<void> {
        try {
            await this.waitForApp();
            this.assertAvailable(viz);
        } catch (error) {
            throw asVizError(error, viz.vizId);
        }
    }

    // Holds the viz on the host screen, so ThoughtSpot has it loaded, for
    // as long as `run` talks to it.
    private async withLoadedViz<T>(viz: VizState, run: () => Promise<T>): Promise<T> {
        try {
            await this.waitForApp();
            this.assertAvailable(viz);
            viz.holds += 1;
            try {
                if (!viz.data || !this.sentVizIds.has(viz.vizId)) {
                    const loaded = this.nextData(viz);
                    this.scheduleVizesFlush();
                    await loaded;
                }
                return await run();
            } finally {
                viz.holds -= 1;
                this.scheduleVizesFlush();
                this.syncDataTimers();
            }
        } catch (error) {
            throw asVizError(error, viz.vizId);
        }
    }

    private withPoint<T>(viz: VizState, run: (selection: Selection) => Promise<T>): Promise<T> {
        const { selection } = viz;
        if (!selection) {
            return Promise.reject(createVizError(
                EmbedErrorCodes.NO_SELECTED_POINT,
                `Visualization ${viz.vizId} has no selected point`,
                viz.vizId,
            ));
        }
        return this.withLoadedViz(viz, () => run(selection));
    }

    private createHandle(viz: VizState): VizHandle {
        const { vizId } = viz;
        const parentKey = () => this.parentKey;
        return {
            vizId,
            get parentKey() {
                return parentKey();
            },
            reload: () => this.reloadViz(viz),
            getData: () => viz.data,
            getSelectedPoint: () => viz.selection?.point,
            getUnderlyingData: () => this.withLoadedViz(viz, () => this.fetchUnderlyingData(viz, null)),
            reset: () => this.resetViz(viz),
            clearVizPointFilter: () => this.clearVizPointFilter(viz),
            destroy: () => [...viz.views].forEach((view) => view.dispose()),
            getDrillColumnsOnVizPoint: () => this.withPoint(viz, () => this.drillColumnsFor(viz)),
            drillDownOnVizPoint: (columnId) => {
                this.notifyChartChange();
                return this.withPoint(viz, (selection) => this.drillDown(viz, selection, columnId));
            },
            getUnderlyingDataOnVizPoint: () => this.withPoint(
                viz,
                (selection) => this.fetchUnderlyingData(viz, selection),
            ),
            filterOnVizPoint: () => {
                this.notifyChartChange();
                return this.withPoint(viz, (selection) => this.filterOnVizPoint(viz, selection));
            },
            includeOnlyOnVizPoint: () => {
                this.notifyChartChange();
                return this.withPoint(viz, (selection) => this.includeExclude(viz, selection, false));
            },
            excludeOnVizPoint: () => {
                this.notifyChartChange();
                return this.withPoint(viz, (selection) => this.includeExclude(viz, selection, true));
            },
        };
    }

    private async reloadViz(viz: VizState): Promise<void> {
        try {
            if (this.loadError) {
                await this.reload();
                if (viz.data && !viz.stale) {
                    return;
                }
            }
            await this.waitForApp();
            this.assertAvailable(viz);
            if (viz.error) {
                viz.error = null;
            }
            viz.stale = Boolean(viz.data);
            viz.views.forEach((view) => view.refresh());
            viz.holds += 1;
            try {
                const loaded = this.nextData(viz);
                if (this.sentVizIds.has(viz.vizId)) {
                    await this.trigger(HostEvent.ReloadHeadlessViz, { vizId: viz.vizId });
                } else {
                    this.scheduleVizesFlush();
                }
                await loaded;
            } finally {
                viz.holds -= 1;
                this.scheduleVizesFlush();
                this.syncDataTimers();
            }
        } catch (error) {
            throw asVizError(error, viz.vizId);
        }
    }

    private async fetchUnderlyingData(viz: VizState, selection: Selection | null): Promise<UnderlyingData> {
        const response = await this.trigger(HostEvent.GetHeadlessUnderlyingData, {
            vizId: viz.vizId,
            ...(selection ? { clickedPoint: selection.clicked, selectedPoints: selection.selected } : {}),
        });
        const error = responseError(response, viz.vizId);
        if (error) {
            throw error;
        }
        return toTable(response?.columns, response?.queryData);
    }

    private drillColumnsFor(viz: VizState): Promise<DrillColumn[]> {
        const key = viz.raw ? columnsKey(viz.raw) : '';
        if (viz.drillColumns?.key === key) {
            return viz.drillColumns.columns;
        }
        const entry: VizState['drillColumns'] = { key, columns: null };
        entry.columns = Promise.resolve(
            this.trigger(HostEvent.GetHeadlessDrillColumns, { vizId: viz.vizId }),
        ).then((response) => {
            const error = responseError(response, viz.vizId);
            if (error) {
                throw error;
            }
            const columns = (response?.columns ?? []).map(({ id, name }) => ({ id, name }));
            entry.resolved = columns;
            if (!columns.length && viz.drillColumns === entry) {
                viz.drillColumns = undefined;
            }
            return columns;
        }).catch((error) => {
            if (viz.drillColumns === entry) {
                viz.drillColumns = undefined;
            }
            throw error;
        });
        viz.drillColumns = entry;
        return entry.columns;
    }

    private async drillDown(viz: VizState, selection: Selection, columnId: string): Promise<void> {
        this.drillCount += 1;
        await this.queueChange(`drill:${this.drillCount}`, async () => {
            this.markStale(viz);
            this.syncDataTimers();
            await this.trigger(HostEvent.HeadlessDrilldown, {
                vizId: viz.vizId,
                clickedPoint: selection.clicked,
                selectedPoints: selection.selected,
                columnGuid: columnId,
            });
            const column = viz.drillColumns?.resolved?.find((candidate) => candidate.id === columnId);
            const value: unknown = selection.point.clickedPoint.selectedAttributes[0]?.value ?? null;
            const step: HeadlessDrillStep = {
                columnName: column?.name ?? columnId,
                value: isFilterValue(value) ? value : (value === null ? null : JSON.stringify(value)),
            };
            const path = [...(byViz(this.state.drills, viz.vizId)?.path ?? []), step];
            this.state.drills = withViz(this.state.drills, viz.vizId, { vizId: viz.vizId, path });
            this.emitState();
        }, [viz.vizId]);
    }

    private noAttributeValues(viz: VizState): VizError {
        return createVizError(
            EmbedErrorCodes.NO_SELECTED_POINT,
            `The selected point of visualization ${viz.vizId} has no attribute values`,
            viz.vizId,
        );
    }

    private async filterOnVizPoint(viz: VizState, selection: Selection): Promise<void> {
        const values = pointValues(selection);
        if (!values.size) {
            throw this.noAttributeValues(viz);
        }
        const filters: HostFilterUpdate[] = [...values].map(([columnName, columnValues]) => ({
            columnName, operator: RuntimeFilterOp.IN, values: columnValues,
        }));
        await this.queueChange(`crossFilter:${viz.vizId}`, async () => {
            await this.trigger(HostEvent.UpdateCrossFilter, {
                vizId: viz.vizId,
                conditions: filters.map((filter) => ({
                    columnName: filterColumn(filter),
                    operator: filter.operator,
                    values: filter.values as Array<string | number | boolean>,
                })),
            });
            this.state.vizPointFilters = withViz(this.state.vizPointFilters, viz.vizId, { vizId: viz.vizId, filters });
            this.emitState();
        });
    }

    private async clearVizPointFilter(viz: VizState): Promise<void> {
        this.notifyChartChange();
        await this.checkViz(viz);
        if (!byViz(this.state.vizPointFilters, viz.vizId)) {
            return;
        }
        try {
            await this.queueChange(`crossFilter:${viz.vizId}`, async () => {
                await this.trigger(HostEvent.UpdateCrossFilter, { vizId: viz.vizId, conditions: [] });
                this.state.vizPointFilters = withViz(this.state.vizPointFilters, viz.vizId, null);
                this.emitState();
            });
        } catch (error) {
            throw asVizError(error, viz.vizId);
        }
    }

    private async includeExclude(viz: VizState, selection: Selection, exclude: boolean): Promise<void> {
        const values = pointValues(selection);
        if (!values.size) {
            throw this.noAttributeValues(viz);
        }
        const current = byViz(this.state.includeExcludeFilters, viz.vizId)?.filters ?? [];
        const updates: HostFilterUpdate[] = [...values].map(([columnName, columnValues]) => {
            const existing = current.find((filter) => filterColumn(filter) === columnName);
            const merged = exclude && existing?.negate
                ? [...new Set([...existing.values, ...columnValues])]
                : columnValues;
            return {
                columnName,
                operator: RuntimeFilterOp.IN,
                values: merged as Array<string | number | boolean>,
                ...(exclude ? { negate: true } : {}),
            };
        });
        await this.queueChange(`includeExclude:${viz.vizId}`, async () => {
            this.markStale(viz);
            this.syncDataTimers();
            await this.trigger(HostEvent.UpdateFilters, { filters: updates, visualizationId: viz.vizId });
            const filters = mergeFilters(current, updates, filterColumn);
            this.state.includeExcludeFilters = withViz(
                this.state.includeExcludeFilters,
                viz.vizId,
                { vizId: viz.vizId, filters },
            );
            this.emitState();
        }, [viz.vizId]);
    }

    private resetViz(viz: VizState): Promise<void> {
        this.notifyChartChange();
        const drills = byViz(this.state.drills, viz.vizId);
        const includeExclude = byViz(this.state.includeExcludeFilters, viz.vizId);
        if (!drills && !includeExclude) {
            return this.checkViz(viz);
        }
        return this.withLoadedViz(viz, () => this.queueChange(`reset:${viz.vizId}`, async () => {
            this.markStale(viz);
            this.syncDataTimers();
            if (drills) {
                await this.trigger(HostEvent.SetHeadlessDrills, { vizId: viz.vizId, path: [] });
                this.state.drills = withViz(this.state.drills, viz.vizId, null);
            }
            if (includeExclude) {
                await this.trigger(HostEvent.UpdateFilters, {
                    filters: includeExclude.filters.map((filter) => ({ ...filter, values: [] })),
                    visualizationId: viz.vizId,
                });
                this.state.includeExcludeFilters = withViz(this.state.includeExcludeFilters, viz.vizId, null);
            }
            this.emitState();
        }, [viz.vizId]).then(() => undefined));
    }

    private async sendStateDiff(from: HeadlessState, to: HeadlessState): Promise<void> {
        const liveboardFilters = filterDiff(from.liveboardFilters, to.liveboardFilters, filterColumn);
        if (liveboardFilters.length) {
            await this.trigger(HostEvent.UpdateFilters, { filters: liveboardFilters });
        }
        const runtimeFilters = filterDiff(from.runtimeFilters, to.runtimeFilters, (filter) => filter.columnName);
        if (runtimeFilters.length) {
            await this.trigger(HostEvent.UpdateRuntimeFilters, runtimeFilters);
        }
        const parameters = to.runtimeParameters.filter(
            (parameter) => !sameJson(parameter, from.runtimeParameters.find((old) => old.name === parameter.name)),
        );
        if (parameters.length) {
            await this.trigger(HostEvent.UpdateParameters, parameters);
        }
        const vizIds = (key: 'vizPointFilters' | 'includeExcludeFilters' | 'drills') => [
            ...new Set([...from[key], ...to[key]].map((item) => item.vizId)),
        ];
        await vizIds('vizPointFilters').reduce(async (previous, vizId) => {
            await previous;
            const before = byViz(from.vizPointFilters, vizId)?.filters ?? [];
            const after = byViz(to.vizPointFilters, vizId)?.filters ?? [];
            if (!sameJson(before, after)) {
                await this.trigger(HostEvent.UpdateCrossFilter, {
                    vizId,
                    conditions: after.map((filter) => ({
                        columnName: filterColumn(filter),
                        operator: filter.operator,
                        values: filter.values as Array<string | number | boolean>,
                    })),
                });
            }
        }, Promise.resolve());
        await vizIds('includeExcludeFilters').reduce(async (previous, vizId) => {
            await previous;
            const filters = filterDiff(
                byViz(from.includeExcludeFilters, vizId)?.filters ?? [],
                byViz(to.includeExcludeFilters, vizId)?.filters ?? [],
                filterColumn,
            );
            if (filters.length) {
                await this.trigger(HostEvent.UpdateFilters, { filters, visualizationId: vizId });
            }
        }, Promise.resolve());
        await vizIds('drills').reduce(async (previous, vizId) => {
            await previous;
            const path = byViz(to.drills, vizId)?.path ?? [];
            if (!sameJson(byViz(from.drills, vizId)?.path ?? [], path)) {
                await this.trigger(HostEvent.SetHeadlessDrills, { vizId, path });
            }
        }, Promise.resolve());
        if (to.activeTabId && to.activeTabId !== from.activeTabId) {
            await this.trigger(HostEvent.SetActiveTab, { tabId: to.activeTabId });
        }
    }

    /**
     * Sets Liveboard filters, as the filter bar would. Each filter replaces
     * the one on its column; empty `values` removes the column's filter.
     * @param filters One per column.
     */
    public updateFilters(filters: HostFilterUpdate[]): Promise<void> {
        this.notifyChartChange();
        const key = filters.map(filterColumn).sort().join(',');
        return this.queueChange(`filters:${key}`, async () => {
            await this.trigger(HostEvent.UpdateFilters, { filters });
            this.state.liveboardFilters = mergeFilters(this.state.liveboardFilters, filters, filterColumn);
            this.emitState();
        }, [], EmbedEvent.FilterChanged).then(() => undefined);
    }

    /**
     * Changes runtime filters, as {@link HostEvent.UpdateRuntimeFilters}
     * does on other embeds.
     * @param filters Replace the runtime filters on the same columns.
     */
    public updateRuntimeFilters(filters: RuntimeFilter[]): Promise<void> {
        this.notifyChartChange();
        const key = filters.map((filter) => filter.columnName).sort().join(',');
        return this.queueChange(`runtimeFilters:${key}`, async () => {
            await this.trigger(HostEvent.UpdateRuntimeFilters, filters);
            this.state.runtimeFilters = mergeFilters(this.state.runtimeFilters, filters, (filter) => filter.columnName);
            this.syncRuntimeConfig();
            this.emitState();
        }).then(() => undefined);
    }

    /**
     * Changes parameters, as {@link HostEvent.UpdateParameters} does on
     * other embeds.
     * @param parameters Replace the parameters with the same names.
     */
    public updateParameters(parameters: RuntimeParameter[]): Promise<void> {
        this.notifyChartChange();
        const key = parameters.map((parameter) => parameter.name).sort().join(',');
        return this.queueChange(`parameters:${key}`, async () => {
            await this.trigger(HostEvent.UpdateParameters, parameters);
            this.state.runtimeParameters = mergeParameters(this.state.runtimeParameters, parameters);
            this.syncRuntimeConfig();
            this.emitState();
        }, [], EmbedEvent.ParameterChanged).then(() => undefined);
    }

    /** The filters in use, as {@link HostEvent.GetFilters} returns them. */
    public async getFilters(): Promise<GetFiltersResponse> {
        await this.waitForApp();
        return this.trigger(HostEvent.GetFilters) as unknown as Promise<GetFiltersResponse>;
    }

    /** The parameters in use, as {@link HostEvent.GetParameters} returns them. */
    public async getParameters(): Promise<GetParametersResponse> {
        await this.waitForApp();
        return this.trigger(HostEvent.GetParameters) as unknown as Promise<GetParametersResponse>;
    }

    /**
     * The point the user last clicked or right-clicked on any chart of this
     * Liveboard, with that chart's vizId; `undefined` before the first click.
     */
    public getSelectedPoint(): SelectedPoint | undefined {
        return this.lastSelection?.point;
    }

    /** What the user sees, for deep links and undo. */
    public getState(): HeadlessState {
        return clone(this.state);
    }

    /**
     * Applies a state in place, without a reload. Fires
     * {@link EmbedEvent.HeadlessStateChanged} before it resolves; resolves
     * when the charts on screen are ready.
     * @param state From `getState()` or `HeadlessStateChanged`.
     */
    public setState(state: HeadlessState): Promise<void> {
        this.notifyChartChange();
        const target = { ...emptyState(), ...clone(state) };
        return this.queueChange('state', async () => {
            await this.sendStateDiff(this.state, target);
            this.state = target;
            this.syncRuntimeConfig();
            this.emitState();
        }).then(() => undefined);
    }

    /**
     * Reloads every chart, with the filters and parameters in use. Resolves
     * when the charts on screen are ready.
     */
    public async reload(): Promise<void> {
        if (!this.iFrame) {
            await this.render();
        } else {
            this.reloadBrain();
        }
        const onScreen = new Set(this.hostScreenVizIds());
        const waits = [...this.vizzes.values()]
            .filter((viz) => viz.views.size && onScreen.has(viz.vizId))
            .map((viz) => this.nextData(viz));
        try {
            await Promise.all([this.waitForApp(), ...waits]);
        } catch (error) {
            throw asVizError(error);
        }
    }

    private reloadBrain(): void {
        this.isAppReady = false;
        this.replayOnReady = true;
        this.vizzes.forEach((viz) => {
            if (viz.error?.code === EmbedErrorCodes.VIZ_LOAD_FAILED) {
                viz.error = null;
            }
            this.markStale(viz);
            viz.views.forEach((view) => view.refresh());
        });
        this.syncDataTimers();
        this.startLoadTimer();
        const src = this.getIFrameSrc();
        const { iFrame } = this;
        iFrame.src = '';
        setTimeout(() => {
            iFrame.src = src;
        }, BRAIN_RELOAD_DELAY_MS);
    }

    private queueChange(
        key: string,
        send: () => Promise<unknown>,
        expectedVizIds: string[] = [],
        ackEvent?: EmbedEvent,
    ): Promise<unknown> {
        const pending = this.pendingChanges.get(key);
        if (pending) {
            pending.send = send;
            return pending.result;
        }
        const change = { send } as PendingChange;
        change.result = this.changeQueue.then(() => {
            this.pendingChanges.delete(key);
            return this.applyChange(change.send, expectedVizIds, ackEvent);
        });
        this.pendingChanges.set(key, change);
        this.changeQueue = change.result.catch(() => undefined);
        return change.result;
    }

    // Resolves once every on-screen visualization ThoughtSpot reports as
    // impacted has new data, or when it reports none in IMPACT_WAIT_MS.
    private async applyChange(
        send: () => Promise<unknown>,
        expectedVizIds: string[],
        ackEvent?: EmbedEvent,
    ): Promise<void> {
        await this.waitForApp();
        const timers: Record<'ack' | 'impact' | 'settle', ReturnType<typeof setTimeout> | undefined> = {
            ack: undefined,
            impact: undefined,
            settle: undefined,
        };
        let acknowledged = false;
        let ended = false;
        const settling = {
            ackEvent,
            impactKnown: false,
            pending: new Set(expectedVizIds.filter((vizId) => this.sentVizIds.has(vizId))),
        } as Settling;
        const settled = new Promise<void>((resolve, reject) => {
            const end = () => {
                ended = true;
                clearTimeout(timers.ack);
                clearTimeout(timers.impact);
                clearTimeout(timers.settle);
                if (this.settling === settling) {
                    this.settling = null;
                }
            };
            settling.finish = () => {
                end();
                resolve();
            };
            settling.fail = (error) => {
                end();
                reject(error);
            };
        });
        settling.acknowledge = () => {
            if (acknowledged || ended) {
                return;
            }
            acknowledged = true;
            clearTimeout(timers.ack);
            timers.impact = setTimeout(() => {
                settling.impactKnown = true;
                if (!settling.pending.size) {
                    settling.finish();
                }
            }, IMPACT_WAIT_MS);
        };
        this.settling = settling;
        try {
            await send();
        } catch (error) {
            settling.finish();
            throw asVizError(error);
        }
        this.markOffScreenStale(expectedVizIds);
        if (ended) {
            return;
        }
        timers.settle = setTimeout(() => settling.fail(createVizError(
            EmbedErrorCodes.VIZ_LOAD_FAILED,
            'The change was applied but its new data did not arrive',
        )), SETTLE_TIMEOUT_MS);
        if (!ackEvent) {
            settling.acknowledge();
        } else if (!acknowledged) {
            timers.ack = setTimeout(settling.acknowledge, ACK_WAIT_MS);
        }
        await settled;
    }

    // Off-screen tiles are unmounted in ThoughtSpot, so they query again with
    // the current state when they come back; until then their data is old.
    private markOffScreenStale(vizIds: string[]): void {
        const only = vizIds.length ? new Set(vizIds) : null;
        this.vizzes.forEach((viz) => {
            if (!this.sentVizIds.has(viz.vizId) && (!only || only.has(viz.vizId))) {
                this.markStale(viz);
            }
        });
    }

    /** Removes every chart and stops all updates. */
    public destroy(): void {
        this.stopLoadTimer();
        const destroyed = createVizError(EmbedErrorCodes.VIZ_LOAD_FAILED, 'The Liveboard was destroyed');
        this.isAppReady = false;
        this.loadError = destroyed;
        this.readyWaiters.forEach((waiter) => waiter.reject(destroyed));
        this.readyWaiters = [];
        this.settling?.fail(destroyed);
        this.vizzes.forEach((viz) => {
            [...viz.views].forEach((view) => view.dispose());
            this.stopDataTimer(viz);
            viz.waiters.forEach((waiter) => waiter.reject(destroyed));
            viz.waiters = [];
        });
        this.vizzes.clear();
        this.chartChangeListeners.clear();
        this.lastSelection = null;
        super.destroy();
        this.intersectionObserver?.disconnect();
        this.viewsByElement.clear();
        this.visibleViews.clear();
        this.hiddenContainer.remove();
    }
}
