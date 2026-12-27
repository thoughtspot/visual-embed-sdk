import {
    BaseViewConfig,
    ContextType,
    EmbedErrorCodes,
    EmbedErrorSeverity,
    EmbedEvent,
    ErrorDetailsTypes,
    HostEvent,
    RuntimeFilter,
    RuntimeParameter,
    SearchLiveboardCommonViewConfig,
} from '../types';
import type {
    CrossFilterCondition,
    HeadlessDrillColumn,
    HostEventRequest,
    HostFilterUpdate,
    TriggerData,
    TriggerResponse,
} from '../contracts/host-event-contracts';
import type {
    HeadlessVizColumn,
    HeadlessVizDataPayload,
    VizesImpactedPayload,
} from '../contracts/embed-event-payloads';
import { ERROR_MESSAGE } from '../errors';
import {
    HeadlessChart,
    HeadlessChartOptions,
    HeadlessChartSlot,
    HeadlessPointTarget,
    HeadlessVizStatus,
    RenderedHeadlessChart,
    toHeadlessChart,
    toRows,
    VIZ_ID_ATTRIBUTE,
} from './headless-chart';
import { ChangeQueue } from './headless-change-queue';
import { TsEmbed, V1Embed } from './ts-embed';

const EMBED_COMPONENT_TYPE = 'HeadlessLiveboardEmbed';
const VIZES_ON_HOST_SCREEN_PARAM = 'vizesOnHostScreen';
const HIDDEN_CONTAINER_STYLE = 'position:absolute;width:0;height:0;overflow:hidden;border:0;';
const DEFAULT_VIZ_PRELOAD_MARGIN = '200px';
const LOAD_TIMEOUT_MS = 60000;
const VIZ_DATA_TIMEOUT_MS = 60000;
const CHANGE_TIMEOUT_MS = 60000;
/** ThoughtSpot sends nothing for a change that affects no visualization. */
const NO_IMPACT_MS = 5000;
const ATTRIBUTE_TYPE = 'ATTRIBUTE';
const NO_TIME_BUCKET = 0;

/**
 * Options for {@link HeadlessLiveboardEmbed.observeVizElements}.
 * @version SDK: %NEXT_SDK_VERSION% | ThoughtSpot Cloud: 27.3.0.cl
 */
export interface ObserveVizElementsOptions {
    /** Element to watch, with everything inside it. Defaults to `document.body`. */
    root?: Element;
    /** Attribute holding an element's visualization ID. Defaults to `data-ts-viz-id`. */
    attribute?: string;
}

/**
 * Configuration for {@link HeadlessLiveboardEmbed}.
 * @version SDK: %NEXT_SDK_VERSION% | ThoughtSpot Cloud: 27.3.0.cl
 * @group Embed components
 */
export interface HeadlessLiveboardViewConfig
    extends
        Omit<BaseViewConfig, 'primaryAction' | 'frameParams'>,
        Pick<
            SearchLiveboardCommonViewConfig,
            | 'runtimeFilters'
            | 'runtimeParameters'
            | 'excludeRuntimeFiltersfromURL'
            | 'excludeRuntimeParametersfromURL'
        > {
    /**
     * ID of the Liveboard.
     */
    liveboardId: string;
    /**
     * Visualizations to load even when no element shows them, for example to
     * have a KPI's value for an alert. The others load when they come on
     * screen. Defaults to none.
     */
    vizIds?: string[];
    /**
     * URL of a Chart SDK chart that draws every visualization passed to
     * {@link HeadlessLiveboardEmbed.renderChart} without its own `chartUrl`
     * or `onData`.
     */
    chartUrl?: string;
    /**
     * Element to hold the hidden ThoughtSpot frame. Defaults to a hidden
     * element appended to `document.body`.
     */
    container?: HTMLElement;
    /**
     * Watch host elements that carry a visualization ID, from
     * {@link HeadlessLiveboardEmbed.render} on, and load only the
     * visualizations on screen. `true` watches `data-ts-viz-id` on the whole
     * page. See {@link HeadlessLiveboardEmbed.observeVizElements}.
     */
    observeVizElements?: boolean | ObserveVizElementsOptions;
    /**
     * How far outside the viewport a visualization starts loading, as a CSS
     * margin. Defaults to `200px`.
     */
    vizPreloadMargin?: string;
}

/**
 * Options for {@link HeadlessLiveboardEmbed.getUnderlyingData}.
 * @version SDK: %NEXT_SDK_VERSION% | ThoughtSpot Cloud: 27.3.0.cl
 */
export interface HeadlessUnderlyingDataTarget extends HeadlessPointTarget {
    /** The most rows to get. Defaults to 100. */
    maxRows?: number;
}

/**
 * The rows behind a point, from {@link HeadlessLiveboardEmbed.getUnderlyingData}.
 * @version SDK: %NEXT_SDK_VERSION% | ThoughtSpot Cloud: 27.3.0.cl
 */
export interface HeadlessUnderlyingData {
    /** The columns, in row order. */
    columns: HeadlessVizColumn[];
    /** One array of values per row, in the order of `columns`. */
    rows: unknown[][];
}

/** What a running change still waits for. */
interface RunningChange {
    vizId?: string;
    /** The affected visualizations are known, and in `waitingFor`. */
    isAffectedKnown: boolean;
    waitingFor: Set<string>;
    resolve: () => void;
    reject: (error: Error) => void;
}

interface VizState {
    status: HeadlessVizStatus;
    error?: Error;
}

const LOADING: VizState = { status: 'loading' };
const RELOADED = new Error(ERROR_MESSAGE.HEADLESS_LIVEBOARD_RELOADED);

const createHiddenContainer = (): HTMLElement => {
    const element = document.createElement('div');
    element.setAttribute('aria-hidden', 'true');
    element.style.cssText = HIDDEN_CONTAINER_STYLE;
    document.body.appendChild(element);
    return element;
};

/** Errors arrive as a string, an `Error`, or either of those in `error`. */
const toError = (error: any): Error => {
    if (error instanceof Error) return error;
    if (typeof error === 'string') return new Error(error);
    if (typeof error?.message === 'string') return new Error(error.message);
    return error?.error
        ? toError(error.error)
        : new Error(ERROR_MESSAGE.HEADLESS_REQUEST_FAILED);
};

/** Waits for an answer. `trigger` resolves with an `Error` when none comes. */
const getAnswer = async <T>(request: Promise<T>): Promise<T> => {
    let answer: T;
    try {
        answer = await request;
    } catch (error) {
        throw toError(error);
    }
    if (answer instanceof Error) throw answer;
    return answer;
};

const columnNames = (items: Array<{ columnName?: string; column?: string; name?: string }>) => (
    items.map((item) => item.columnName ?? item.column ?? item.name).sort().join()
);

const isSameColumn = (a: CrossFilterCondition, b: CrossFilterCondition): boolean => (
    a.columnName === b.columnName
);

const columnsKey = (payload: HeadlessVizDataPayload): string => (
    payload.columns.map((column) => column.id).join(',')
);

/**
 * Runs a Liveboard in a hidden frame and hands each visualization's data to
 * the host page, which draws it with its own charts (for example, Chart SDK
 * charts). Filters, parameters and drill-downs work as in a
 * {@link LiveboardEmbed}.
 *
 * Changes run one at a time, in the order they are called. Each one resolves
 * when the visualizations on screen that it affects have their new data, and
 * rejects when ThoughtSpot refuses it or the data does not arrive.
 * @version SDK: %NEXT_SDK_VERSION% | ThoughtSpot Cloud: 27.3.0.cl
 * @group Embed components
 * @example
 * ```js
 * import { HeadlessLiveboardEmbed } from '@thoughtspot/visual-embed-sdk';
 *
 * // Host page: <div id="revenue"></div>
 * const headlessLiveboard = new HeadlessLiveboardEmbed({
 *     liveboardId: '<liveboard-id>',
 * });
 * await headlessLiveboard.render();
 *
 * headlessLiveboard.renderChart('<viz-id>', '#revenue', {
 *     onData: ({ columns, rows }) => drawChart(columns, rows),
 * });
 * await headlessLiveboard.filter([
 *     { columnName: 'Color', operator: 'IN', values: ['almond', 'black'] },
 * ]);
 * ```
 */
export class HeadlessLiveboardEmbed extends V1Embed {
    protected viewConfig: HeadlessLiveboardViewConfig;

    private readonly ownedContainer?: HTMLElement;

    private readonly chartUrl?: string;

    private readonly latestVizData = new Map<string, HeadlessVizDataPayload>();

    private readonly drillColumns = new Map<string, {
        key: string;
        columns: Promise<HeadlessDrillColumn[]>;
    }>();

    private vizesOnHostScreen: Set<string>;

    private sentVizesOnHostScreen: string | null = null;

    /** The set in the frame's URL, which a reload goes back to. */
    private initialVizesOnHostScreen: string | null = null;

    private flushScheduled = false;

    private intersectionObserver?: IntersectionObserver;

    private readonly observedElements = new Map<Element, string>();

    private readonly visibleElements = new Set<Element>();

    private readonly autoObserveOptions?: ObserveVizElementsOptions;

    private readonly mutationObservers = new Set<MutationObserver>();

    private isAppReady = false;

    private hasStartedRender = false;

    private isReapplyNeeded = false;

    private loadError: Error | null = null;

    private loadTimer?: ReturnType<typeof setTimeout>;

    private readyWaiters: Array<{ resolve: () => void; reject: (error: Error) => void }> = [];

    /** Visualizations the Liveboard has, once it has rendered. */
    private knownVizIds: Set<string> | null = null;

    private readonly vizStates = new Map<string, VizState>();

    private readonly vizDataTimers = new Map<string, ReturnType<typeof setTimeout>>();

    private readonly charts = new Map<Element, HeadlessChartSlot>();

    private readonly changes = new ChangeQueue();

    private runningChange: RunningChange | null = null;

    private selectedPoint?: HeadlessPointTarget;

    private readonly crossFilters = new Map<string, CrossFilterCondition[]>();

    /** Changes to apply again after a reload, each under the columns it set. */
    private readonly appliedChanges = new Map<string, () => Promise<unknown>>();

    constructor(viewConfig: HeadlessLiveboardViewConfig) {
        const {
            container, observeVizElements, chartUrl, ...config
        } = viewConfig;
        const ownedContainer = container ? undefined : createHiddenContainer();
        super(container ?? ownedContainer, {
            ...config,
            embedComponentType: EMBED_COMPONENT_TYPE,
            frameParams: { width: '100%', height: '100%' },
        });
        this.ownedContainer = ownedContainer;
        this.chartUrl = chartUrl;
        this.vizesOnHostScreen = new Set(viewConfig.vizIds);
        if (observeVizElements) {
            this.autoObserveOptions = observeVizElements === true ? {} : observeVizElements;
        }
        this.registerInternalHandler(EmbedEvent.HeadlessVizData, this.onVizData);
        this.registerInternalHandler(EmbedEvent.VizesImpacted, this.onVizesImpacted);
        this.registerInternalHandler(EmbedEvent.Error, this.onError);
        this.registerInternalHandler(EmbedEvent.LiveboardRendered, this.onAppReady);
    }

    private registerInternalHandler(eventType: EmbedEvent, callback: (payload: any) => void) {
        TsEmbed.prototype.on.call(this, eventType, callback, { start: false }, true);
    }

    private onAppReady = (payload?: { data?: { visualizations?: Array<{ vizId: string }> } }) => {
        clearTimeout(this.loadTimer);
        this.isAppReady = true;
        this.loadError = null;
        const visualizations = payload?.data?.visualizations;
        this.knownVizIds = visualizations
            ? new Set(visualizations.map(({ vizId }) => vizId))
            : null;
        if (this.isReapplyNeeded) {
            this.isReapplyNeeded = false;
            this.appliedChanges.forEach((send) => getAnswer(send()).catch(this.onError));
        }
        this.scheduleVizesFlush();
        this.vizesOnHostScreen.forEach((vizId) => this.expectVizData(vizId));
        this.charts.forEach(({ vizId }) => this.checkVizExists(vizId));
        const waiters = this.readyWaiters;
        this.readyWaiters = [];
        waiters.forEach(({ resolve }) => resolve());
    };

    private onLoadTimeout = () => {
        this.failLoad(new Error(ERROR_MESSAGE.HEADLESS_LIVEBOARD_NOT_LOADED));
    };

    private failLoad(error: Error): void {
        this.loadError = error;
        this.charts.forEach(({ vizId }) => this.setVizState(vizId, 'error', error));
        const waiters = this.readyWaiters;
        this.readyWaiters = [];
        waiters.forEach(({ reject }) => reject(error));
    }

    private whenReady(): Promise<void> {
        if (this.isAppReady) return Promise.resolve();
        if (this.loadError) return Promise.reject(this.loadError);
        if (!this.hasStartedRender) {
            return Promise.reject(new Error(ERROR_MESSAGE.RENDER_BEFORE_EVENTS_REQUIRED));
        }
        return new Promise((resolve, reject) => {
            this.readyWaiters.push({ resolve, reject });
        });
    }

    private onReload(): void {
        this.isAppReady = false;
        this.loadError = null;
        this.isReapplyNeeded = true;
        this.sentVizesOnHostScreen = this.initialVizesOnHostScreen;
        this.crossFilters.clear();
        this.drillColumns.clear();
        clearTimeout(this.loadTimer);
        this.loadTimer = setTimeout(this.onLoadTimeout, LOAD_TIMEOUT_MS);
        new Set([...this.vizStates.keys(), ...this.vizesOnHostScreen])
            .forEach((vizId) => this.showReloading(vizId));
        this.runningChange?.reject(RELOADED);
    }

    private getVizState(vizId: string): VizState {
        return this.vizStates.get(vizId) ?? LOADING;
    }

    private setVizState(vizId: string, status: HeadlessVizStatus, error?: Error): void {
        this.vizStates.set(vizId, { status, error });
        this.chartsOf(vizId).forEach((chart) => chart.setStatus(status, error));
    }

    private showReloading(vizId: string): void {
        this.setVizState(vizId, this.latestVizData.has(vizId) ? 'updating' : 'loading');
    }

    private chartsOf(vizId: string): HeadlessChartSlot[] {
        return [...this.charts.values()].filter((chart) => chart.vizId === vizId);
    }

    private checkVizExists(vizId: string): void {
        if (this.knownVizIds && !this.knownVizIds.has(vizId)) {
            this.setVizState(vizId, 'error', new Error(ERROR_MESSAGE.HEADLESS_VIZ_NOT_FOUND));
        }
    }

    /** Fails a visualization on screen whose data does not arrive. */
    private expectVizData(vizId: string): void {
        clearTimeout(this.vizDataTimers.get(vizId));
        const { status } = this.getVizState(vizId);
        if (!this.isAppReady || status === 'ready' || status === 'error') return;
        this.vizDataTimers.set(vizId, setTimeout(() => {
            this.setVizState(vizId, 'error', new Error(ERROR_MESSAGE.HEADLESS_VIZ_DATA_TIMED_OUT));
        }, VIZ_DATA_TIMEOUT_MS));
    }

    private stopExpectingVizData(vizId: string): void {
        clearTimeout(this.vizDataTimers.get(vizId));
        this.vizDataTimers.delete(vizId);
        this.finishWaitingFor(vizId);
    }

    private finishWaitingFor(vizId: string): void {
        const change = this.runningChange;
        if (change?.waitingFor.delete(vizId) && change.isAffectedKnown && !change.waitingFor.size) {
            change.resolve();
        }
    }

    private onVizData = (payload: { data: HeadlessVizDataPayload }) => {
        const vizData = payload?.data;
        if (!vizData?.vizId) {
            return;
        }
        const { vizId } = vizData;
        const previous = this.latestVizData.get(vizId);
        this.latestVizData.set(vizId, vizData);
        const cached = this.drillColumns.get(vizId);
        if (cached && cached.key !== columnsKey(vizData)) {
            this.drillColumns.delete(vizId);
        }
        if (
            this.selectedPoint?.vizId === vizId
            && previous && columnsKey(previous) !== columnsKey(vizData)
        ) {
            this.selectedPoint = undefined;
        }
        this.vizStates.set(vizId, { status: 'ready' });
        this.chartsOf(vizId).forEach((chart) => chart.draw(vizData));
        this.stopExpectingVizData(vizId);
    };

    private onVizesImpacted = (payload: { data: VizesImpactedPayload }) => {
        const vizIds = payload?.data?.vizIds ?? [];
        const onScreen = vizIds.filter((vizId) => this.vizesOnHostScreen.has(vizId));
        vizIds.forEach((vizId) => this.showReloading(vizId));
        onScreen.forEach((vizId) => this.expectVizData(vizId));
        const change = this.runningChange;
        if (change && !change.vizId) {
            change.isAffectedKnown = true;
            onScreen.forEach((vizId) => change.waitingFor.add(vizId));
            if (!change.waitingFor.size) change.resolve();
        }
    };

    /** Errors from ThoughtSpot carry their details in `data`; the SDK's own do not. */
    private onError = (payload: any) => {
        const details = payload?.data ?? payload;
        if (details?.code === EmbedErrorCodes.NETWORK_ERROR) return;
        const error = toError(details);
        if (details?.vizId) {
            this.setVizState(details.vizId, 'error', error);
            if (this.runningChange?.vizId === details.vizId) this.runningChange.reject(error);
            this.stopExpectingVizData(details.vizId);
        } else if (!this.runningChange?.isAffectedKnown) {
            this.runningChange?.reject(error);
        }
    };

    private vizesOnHostScreenKey(): string {
        return [...this.vizesOnHostScreen].sort().join(',');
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
        const vizes = this.vizesOnHostScreenKey();
        this.sentVizesOnHostScreen = vizes;
        this.initialVizesOnHostScreen = vizes;
        const postHashParams = this.getThoughtSpotPostUrlParams({
            [VIZES_ON_HOST_SCREEN_PARAM]: vizes,
        });
        return `${this.getRootIframeSrc()}/embed/headless-liveboard/${encodeURIComponent(liveboardId)}${postHashParams}`;
    }

    /**
     * Loads the Liveboard in the hidden frame.
     */
    public async render(): Promise<HeadlessLiveboardEmbed> {
        this.hasStartedRender = true;
        this.loadTimer = setTimeout(this.onLoadTimeout, LOAD_TIMEOUT_MS);
        if (this.autoObserveOptions) {
            this.observeVizElements(this.autoObserveOptions);
        }
        await super.render();
        await this.renderV1Embed(this.getIFrameSrc());
        return this;
    }

    /**
     * Triggers an event on the hidden Liveboard. A {@link HostEvent.Reload}
     * loads it again, and it then gets the filters, the parameters and the
     * visualizations on screen again. Cross-filters and drill-downs are lost.
     * @param messageType The event to trigger.
     * @param data The event's payload.
     * @param context The context to trigger the event in.
     */
    public async trigger<
        HostEventT extends HostEvent,
        PayloadT = HostEventRequest<HostEventT>,
        ContextT extends ContextType = ContextType,
    >(
        messageType: HostEventT,
        data?: TriggerData<HostEventT>,
        context?: ContextT,
    ): Promise<TriggerResponse<PayloadT, HostEventT, ContextT>> {
        if (messageType === HostEvent.Reload) {
            this.onReload();
        }
        return super.trigger<HostEventT, PayloadT, ContextT>(messageType, data, context);
    }

    /**
     * Sets the visualizations the host page shows. Only these load and
     * reload; calls made in the same task are sent as one update, an
     * unchanged set is not sent, and a set made before the Liveboard has
     * rendered is sent once it has.
     * @param vizIds IDs of the visualizations on the host screen.
     */
    public setVizesOnHostScreen(vizIds: string[]): Promise<void> {
        const previous = this.vizesOnHostScreen;
        this.vizesOnHostScreen = new Set(vizIds);
        previous.forEach((vizId) => {
            if (!this.vizesOnHostScreen.has(vizId)) this.stopExpectingVizData(vizId);
        });
        this.vizesOnHostScreen.forEach((vizId) => {
            if (!previous.has(vizId)) this.expectVizData(vizId);
        });
        return this.scheduleVizesFlush();
    }

    private scheduleVizesFlush(): Promise<void> {
        if (this.flushScheduled) {
            return Promise.resolve();
        }
        this.flushScheduled = true;
        return Promise.resolve().then(async () => {
            this.flushScheduled = false;
            const key = this.vizesOnHostScreenKey();
            if (key === this.sentVizesOnHostScreen || !this.isRendered || !this.isAppReady) {
                return;
            }
            this.sentVizesOnHostScreen = key;
            await this.trigger(HostEvent.SetVizesOnHostScreen, {
                vizIds: [...this.vizesOnHostScreen],
            });
        });
    }

    /**
     * Loads a visualization while `element` is on screen, and stops loading
     * it when the element scrolls away. Elements entering and leaving in
     * the same task are sent as one update.
     * @param element The host element that draws the visualization.
     * @param vizId ID of the visualization.
     * @returns A function that stops observing the element.
     */
    public observeViz(element: Element, vizId: string): () => void {
        if (!this.intersectionObserver) {
            this.intersectionObserver = new IntersectionObserver(this.onIntersection, {
                rootMargin: this.viewConfig.vizPreloadMargin ?? DEFAULT_VIZ_PRELOAD_MARGIN,
            });
        }
        this.observedElements.set(element, vizId);
        this.intersectionObserver.observe(element);
        if (this.visibleElements.has(element)) {
            this.syncObservedVizes();
        }
        return () => this.unobserveViz(element);
    }

    /**
     * Watches every element inside `root` that carries a visualization ID
     * attribute, including elements added, removed or retagged later, and
     * loads only the visualizations whose elements are on screen.
     *
     * Elements already on screen are found straight away, so the first load
     * fetches only them.
     * @param options The element to watch and the attribute to read.
     * @returns A function that stops watching.
     * @example
     * ```js
     * // <div data-ts-viz-id="viz-1"></div>
     * const stop = headlessLiveboard.observeVizElements();
     * ```
     */
    public observeVizElements(options: ObserveVizElementsOptions = {}): () => void {
        const root = options.root ?? document.body;
        const attribute = options.attribute ?? VIZ_ID_ATTRIBUTE;
        const selector = `[${attribute}]`;
        const watched = new Set<Element>();

        const tagged = (node: Node): Element[] => {
            if (!(node instanceof Element)) {
                return [];
            }
            const found = [...node.querySelectorAll(selector)];
            return node.matches(selector) ? [node, ...found] : found;
        };
        const watch = (element: Element) => {
            const vizId = element.getAttribute(attribute);
            if (!vizId) {
                return;
            }
            watched.add(element);
            this.observeViz(element, vizId);
        };
        const forget = (element: Element) => {
            if (watched.delete(element)) {
                this.unobserveViz(element);
            }
        };

        const initial = tagged(root);
        initial.forEach(watch);
        const onScreen = initial.filter((element) => this.isNearViewport(element));
        if (initial.length) {
            onScreen.forEach((element) => this.visibleElements.add(element));
            this.syncObservedVizes();
        }

        const mutationObserver = new MutationObserver((records) => {
            records.forEach((record) => {
                if (record.type === 'attributes') {
                    forget(record.target as Element);
                    watch(record.target as Element);
                    return;
                }
                record.removedNodes.forEach((node) => tagged(node).forEach(forget));
                record.addedNodes.forEach((node) => tagged(node).forEach(watch));
            });
        });
        mutationObserver.observe(root, {
            childList: true,
            subtree: true,
            attributes: true,
            attributeFilter: [attribute],
        });
        this.mutationObservers.add(mutationObserver);

        return () => {
            mutationObserver.disconnect();
            this.mutationObservers.delete(mutationObserver);
            [...watched].forEach(forget);
        };
    }

    private isNearViewport(element: Element): boolean {
        const margin = parseFloat(this.viewConfig.vizPreloadMargin ?? DEFAULT_VIZ_PRELOAD_MARGIN) || 0;
        const rect = element.getBoundingClientRect();
        return rect.bottom >= -margin
            && rect.right >= -margin
            && rect.top <= window.innerHeight + margin
            && rect.left <= window.innerWidth + margin;
    }

    /**
     * Stops observing an element passed to {@link observeViz}.
     * @param element The host element.
     */
    public unobserveViz(element: Element): void {
        this.intersectionObserver?.unobserve(element);
        this.observedElements.delete(element);
        if (this.visibleElements.delete(element)) {
            this.syncObservedVizes();
        }
    }

    private onIntersection = (entries: IntersectionObserverEntry[]) => {
        entries.forEach((entry) => {
            if (entry.isIntersecting) {
                this.visibleElements.add(entry.target);
            } else {
                this.visibleElements.delete(entry.target);
            }
        });
        this.syncObservedVizes();
    };

    private syncObservedVizes(): void {
        const vizIds = [...this.visibleElements]
            .map((element) => this.observedElements.get(element))
            .filter(Boolean);
        this.setVizesOnHostScreen([...new Set([...(this.viewConfig.vizIds ?? []), ...vizIds])]);
    }

    /**
     * Draws a visualization in a host element and keeps it current. It loads
     * while the element is on screen. Calling it again for the same element
     * replaces the chart there.
     *
     * The element gets `data-ts-viz-id` and `data-ts-status`, so its state can
     * be styled.
     * @param vizId ID of the visualization.
     * @param target The element to draw in, or a selector for it.
     * @param options How to draw it: `onData` for the host's own chart, or
     * `chartUrl` for a Chart SDK chart.
     * @returns The chart, to load it again with `retry()` or remove it with
     * `destroy()`.
     * @example
     * ```js
     * const chart = headlessLiveboard.renderChart('<viz-id>', '#revenue', {
     *     onData: ({ columns, rows }) => drawChart(columns, rows),
     *     onStatusChange: (status) => showLoader(status === 'loading'),
     * });
     * chart.destroy();
     * ```
     */
    public renderChart(
        vizId: string,
        target: Element | string,
        options: HeadlessChartOptions = {},
    ): RenderedHeadlessChart {
        const element = typeof target === 'string' ? document.querySelector(target) : target;
        if (!element) {
            throw new Error(ERROR_MESSAGE.HEADLESS_CHART_ELEMENT_NOT_FOUND);
        }
        this.charts.get(element)?.destroy();
        const chart = new HeadlessChartSlot(vizId, element, {
            ...options,
            chartUrl: options.chartUrl ?? this.chartUrl,
        }, {
            retry: this.retry,
            selectPoint: this.selectPoint,
        });
        this.charts.set(element, chart);
        this.observeViz(element, vizId);
        this.showLatest(chart);
        return {
            retry: () => this.retry(vizId),
            destroy: () => {
                if (this.charts.get(element) !== chart) return;
                this.charts.delete(element);
                chart.destroy();
                this.unobserveViz(element);
            },
        };
    }

    private showLatest(chart: HeadlessChartSlot): void {
        const { vizId } = chart;
        if (this.loadError) {
            chart.setStatus('error', this.loadError);
            return;
        }
        const vizData = this.latestVizData.get(vizId);
        const { status, error } = this.getVizState(vizId);
        chart.setStatus(vizData ? 'loading' : status, vizData ? undefined : error);
        if (vizData) chart.draw(vizData);
        if (vizData && status !== 'ready') chart.setStatus(status, error);
        this.checkVizExists(vizId);
    }

    /**
     * The latest data of a visualization, or `undefined` if none has arrived
     * yet. {@link EmbedEvent.HeadlessVizData} has it as ThoughtSpot sent it.
     * @param vizId ID of the visualization.
     */
    public getVizData(vizId: string): HeadlessChart | undefined {
        const vizData = this.latestVizData.get(vizId);
        return vizData && toHeadlessChart(vizData, this.retry);
    }

    /**
     * Loads one visualization again, for example after an error. It keeps its
     * filters and drill-downs, and must be on screen. If the Liveboard itself
     * did not load, this reloads the Liveboard.
     * @param vizId ID of the visualization.
     */
    public retry = async (vizId: string): Promise<void> => {
        if (this.loadError) {
            await this.reload();
            return;
        }
        await this.changes.add(() => this.apply(() => this.loadVizAgain(vizId), vizId));
    };

    /** ThoughtSpot loads what comes on screen, so take it off and put it back. */
    private async loadVizAgain(vizId: string): Promise<void> {
        const others = [...this.vizesOnHostScreen].filter((id) => id !== vizId);
        await getAnswer(this.trigger(HostEvent.SetVizesOnHostScreen, { vizIds: others }));
        this.sentVizesOnHostScreen = null;
        await this.scheduleVizesFlush();
    }

    /**
     * Loads the Liveboard again, and applies the filters and parameters again.
     * Cross-filters and drill-downs are lost. Resolves once the visualizations
     * on screen have loaded.
     */
    public reload(): Promise<void> {
        return this.changes.add(async () => {
            this.trigger(HostEvent.Reload);
            await this.whenReady();
            const isLoading = (vizId: string) => (
                ['loading', 'updating'].includes(this.getVizState(vizId).status)
            );
            await this.waitForChange({
                isAffectedKnown: !this.appliedChanges.size,
                waitingFor: new Set([...this.vizesOnHostScreen].filter(isLoading)),
            });
        });
    }

    /**
     * Adds a change to the queue, so changes never overlap. A change to the
     * same columns that has not started yet gives way to this one.
     */
    private change(send: () => Promise<unknown>, key: string): Promise<void> {
        return this.changes.add(async () => {
            await this.apply(send);
            this.appliedChanges.set(key, send);
        }, key);
    }

    /**
     * Sends a change and waits for its data. A change to the whole Liveboard
     * that a reload interrupts is sent again; one to a single visualization
     * is not, because the reload also undid what it built on.
     */
    private async apply(send: () => Promise<unknown>, vizId?: string): Promise<void> {
        await this.whenReady();
        if (vizId && !this.vizesOnHostScreen.has(vizId)) {
            throw new Error(ERROR_MESSAGE.HEADLESS_VIZ_NOT_ON_SCREEN);
        }
        try {
            await this.sendAndWait(send, vizId);
        } catch (error) {
            if (error !== RELOADED || vizId) throw error;
            await this.apply(send);
        }
    }

    private async sendAndWait(send: () => Promise<unknown>, vizId?: string): Promise<void> {
        if (!vizId) {
            // Some events are never answered: only a refusal counts.
            await this.waitForChange({ isAffectedKnown: false, waitingFor: new Set() }, send);
            return;
        }
        const before = this.getVizState(vizId);
        this.showReloading(vizId);
        try {
            await this.waitForChange(
                { vizId, isAffectedKnown: true, waitingFor: new Set([vizId]) },
                () => getAnswer(send()),
            );
        } catch (error) {
            // Its own error, or a reload, has already changed its state.
            if (error !== RELOADED && this.getVizState(vizId).status !== 'error') {
                this.setVizState(vizId, before.status, before.error);
            }
            throw error;
        }
    }

    private async waitForChange(
        expected: Omit<RunningChange, 'resolve' | 'reject'>,
        send?: () => Promise<unknown>,
    ): Promise<void> {
        const timers: Array<ReturnType<typeof setTimeout>> = [];
        try {
            await new Promise<void>((resolve, reject) => {
                const change: RunningChange = { ...expected, resolve, reject };
                const resolveIfDone = () => {
                    if (change.isAffectedKnown && !change.waitingFor.size) resolve();
                };
                this.runningChange = change;
                timers.push(
                    setTimeout(
                        () => reject(new Error(ERROR_MESSAGE.HEADLESS_CHANGE_TIMED_OUT)),
                        CHANGE_TIMEOUT_MS,
                    ),
                    setTimeout(() => {
                        change.isAffectedKnown = true;
                        resolveIfDone();
                    }, NO_IMPACT_MS),
                );
                resolveIfDone();
                send?.().catch((error) => reject(toError(error)));
            });
        } finally {
            timers.forEach(clearTimeout);
            this.runningChange = null;
        }
    }

    /**
     * Applies filters to the Liveboard, as {@link HostEvent.UpdateFilters}
     * does. The filters must already be on the Liveboard.
     * @param filters The filters to apply.
     */
    public filter(filters: HostFilterUpdate[]): Promise<void> {
        return this.change(
            () => this.trigger(HostEvent.UpdateFilters, { filters }),
            `filter:${columnNames(filters)}`,
        );
    }

    /**
     * Applies runtime filters, as {@link HostEvent.UpdateRuntimeFilters} does.
     * @param filters The runtime filters to apply.
     */
    public updateRuntimeFilters(filters: RuntimeFilter[]): Promise<void> {
        return this.change(
            () => this.trigger(HostEvent.UpdateRuntimeFilters, filters),
            `runtimeFilter:${columnNames(filters)}`,
        );
    }

    /**
     * Sets parameter values, as {@link HostEvent.UpdateParameters} does.
     * @param parameters The parameters to set.
     */
    public updateParameters(parameters: RuntimeParameter[]): Promise<void> {
        return this.change(
            () => this.trigger(HostEvent.UpdateParameters, parameters),
            `parameter:${columnNames(parameters)}`,
        );
    }

    /**
     * Gets the values a filter can take, for the host's own filter picker. At
     * most 500 are returned.
     * @param columnName The column of a filter that is on the Liveboard.
     * @param search Only values that contain this text.
     */
    public async getFilterValues(columnName: string, search?: string): Promise<string[]> {
        await this.whenReady();
        const answer = await getAnswer(this.trigger(
            HostEvent.GetHeadlessFilterValues,
            { columnName, ...(search && { search }) },
        ));
        return answer?.values ?? [];
    }

    /**
     * Gets the filters applied to the Liveboard.
     */
    public getFilters() {
        return this.trigger(HostEvent.GetFilters);
    }

    /**
     * Gets the Liveboard's parameters.
     */
    public getParameters() {
        return this.trigger(HostEvent.GetParameters);
    }

    /**
     * The point clicked last, in a chart drawn from `chartUrl` or in a React
     * `HeadlessViz`. Point actions use it when they get no target. It is
     * forgotten when the visualization's columns change.
     */
    public getSelectedPoint(): HeadlessPointTarget | undefined {
        return this.selectedPoint;
    }

    /** @hidden */
    public selectPoint = (target: HeadlessPointTarget): void => {
        const { vizId, clickedPoint, selectedPoints } = this.toChartPoint(target);
        this.selectedPoint = { vizId, clickedPoint, selectedPoints };
    };

    /** Turns a `row` into the point that ThoughtSpot takes. */
    private toChartPoint({ row, ...target }: HeadlessPointTarget): HeadlessPointTarget {
        const columns = this.latestVizData.get(target.vizId)?.columns ?? [];
        return row
            ? { ...target, clickedPoint: { tuple: columns.map(({ id }, i) => ({ columnId: id, value: row[i] })) } }
            : target;
    }

    private getTarget(target?: HeadlessPointTarget): HeadlessPointTarget {
        const point = target ?? this.selectedPoint;
        if (!point) {
            throw new Error(ERROR_MESSAGE.HEADLESS_NO_POINT_SELECTED);
        }
        return this.toChartPoint(point);
    }

    /**
     * The point's attribute values, by column. ThoughtSpot cannot filter by
     * measures or by dates grouped into periods, so these are left out.
     */
    private getFilterConditions(target: HeadlessPointTarget): CrossFilterCondition[] {
        const vizData = this.latestVizData.get(target.vizId);
        const model = vizData?.chartModel as { columns?: Array<{ id: string; timeBucket?: number }> };
        const buckets = new Map(model?.columns?.map(({ id, timeBucket }) => [id, timeBucket]));
        const points = [target.clickedPoint, ...(target.selectedPoints ?? [])].filter(Boolean);
        const conditions = (vizData?.columns ?? [])
            .filter(({ id, type }) => (
                type === ATTRIBUTE_TYPE && (buckets.get(id) ?? NO_TIME_BUCKET) === NO_TIME_BUCKET
            ))
            .map(({ id, name }) => {
                const values = points
                    .flatMap(({ tuple }) => tuple.filter(({ columnId }) => columnId === id))
                    .map(({ value }) => value as string | number | boolean)
                    .filter((value) => value !== null && value !== undefined);
                return { columnName: name, values: [...new Set(values)] };
            })
            .filter(({ values }) => values.length);
        if (!conditions.length) {
            throw new Error(ERROR_MESSAGE.HEADLESS_POINT_NOT_FILTERABLE);
        }
        return conditions;
    }

    /**
     * Filters the other visualizations by a point's attribute values, as a
     * cross-filter on a Liveboard does. It replaces the cross-filter of the same
     * visualization, and any on the same columns.
     * @param target The point. Defaults to the selected point.
     */
    public async crossFilter(target?: HeadlessPointTarget): Promise<void> {
        const point = this.getTarget(target);
        const { vizId } = point;
        const conditions = this.getFilterConditions(point);
        await this.changes.add(async () => {
            // ThoughtSpot refuses a second cross-filter on a column.
            const replaced = [...this.crossFilters].filter(([id, current]) => (
                id === vizId || current.some((a) => conditions.some((b) => isSameColumn(a, b)))
            ));
            for (const [id] of replaced) {
                await this.clearCrossFilter(id);
            }
            await this.apply(() => this.trigger(HostEvent.UpdateCrossFilter, { vizId, conditions }));
            this.crossFilters.set(vizId, conditions);
        });
    }

    /**
     * Removes a visualization's cross-filter, if it has one.
     * @param target The visualization. Defaults to that of the selected point.
     */
    public async removeCrossFilter(target?: HeadlessPointTarget): Promise<void> {
        const { vizId } = this.getTarget(target);
        await this.changes.add(async () => {
            if (this.crossFilters.has(vizId)) await this.clearCrossFilter(vizId);
        });
    }

    private async clearCrossFilter(vizId: string): Promise<void> {
        await this.apply(() => this.trigger(HostEvent.UpdateCrossFilter, { vizId, conditions: [] }));
        this.crossFilters.delete(vizId);
    }

    /**
     * Gets the rows behind a point, or behind the whole visualization when the
     * target has only a `vizId`. The visualization must be on screen.
     * @param target The point. Defaults to the selected point.
     */
    public async getUnderlyingData(
        target?: HeadlessUnderlyingDataTarget,
    ): Promise<HeadlessUnderlyingData> {
        const { vizId, clickedPoint } = this.getTarget(target);
        await this.whenReady();
        if (!this.vizesOnHostScreen.has(vizId)) {
            throw new Error(ERROR_MESSAGE.HEADLESS_VIZ_NOT_ON_SCREEN);
        }
        const answer = await getAnswer(this.trigger(HostEvent.GetHeadlessUnderlyingData, {
            vizId,
            ...(clickedPoint && { clickedPoint }),
            ...(target?.maxRows && { maxRows: target.maxRows }),
        }));
        return { columns: answer.columns, rows: toRows(answer) };
    }

    /**
     * Gets the columns a visualization can be drilled into. The answer is
     * cached until the visualization's columns change, and concurrent calls
     * share one request.
     * @param target ID of the visualization. Defaults to that of the selected
     * point.
     */
    public async getDrillColumns(target?: string): Promise<HeadlessDrillColumn[]> {
        const vizId = target ?? this.getTarget().vizId;
        const vizData = this.latestVizData.get(vizId);
        const key = vizData ? columnsKey(vizData) : '';
        const cached = this.drillColumns.get(vizId);
        if (cached && cached.key === key) {
            return cached.columns;
        }
        const columns = getAnswer(
            this.trigger(HostEvent.GetHeadlessDrillColumns, { vizId }),
        ).then((response) => {
            const result = response?.columns ?? [];
            if (!result.length) {
                this.drillColumns.delete(vizId);
            }
            return result;
        }, (error) => {
            this.drillColumns.delete(vizId);
            throw error;
        });
        this.drillColumns.set(vizId, { key, columns });
        return columns;
    }

    /**
     * Drills a visualization down from a point. Only that visualization
     * changes, and it must be on screen.
     * @param columnId ID of the column to drill into, from
     * {@link getDrillColumns}.
     * @param target The point. Defaults to the selected point.
     */
    public async drillDown(columnId: string, target?: HeadlessPointTarget): Promise<void> {
        const { vizId, clickedPoint, selectedPoints } = this.getTarget(target);
        await this.changes.add(() => this.apply(() => this.trigger(HostEvent.HeadlessDrilldown, {
            vizId,
            clickedPoint,
            selectedPoints,
            columnGuid: columnId,
        }), vizId));
    }

    /**
     * Undoes every drill-down on a visualization, which must be on screen.
     * @param target ID of the visualization. Defaults to that of the selected
     * point.
     */
    public async resetViz(target?: string): Promise<void> {
        const vizId = target ?? this.getTarget().vizId;
        await this.changes.add(() => this.apply(
            () => this.trigger(HostEvent.ResetHeadlessDrill, { vizId }),
            vizId,
        ));
    }

    /**
     * Removes the hidden frame and every chart, and rejects the changes that
     * have not finished.
     */
    public destroy(): void {
        const error = new Error(ERROR_MESSAGE.HEADLESS_LIVEBOARD_DESTROYED);
        this.changes.close(error);
        this.runningChange?.reject(error);
        this.readyWaiters.forEach(({ reject }) => reject(error));
        this.readyWaiters = [];
        this.isAppReady = false;
        this.loadError = error;
        clearTimeout(this.loadTimer);
        this.vizDataTimers.forEach(clearTimeout);
        this.vizDataTimers.clear();
        this.charts.forEach((chart) => chart.destroy());
        this.charts.clear();
        super.destroy();
        this.intersectionObserver?.disconnect();
        this.mutationObservers.forEach((observer) => observer.disconnect());
        this.mutationObservers.clear();
        this.observedElements.clear();
        this.visibleElements.clear();
        this.latestVizData.clear();
        this.drillColumns.clear();
        this.ownedContainer?.remove();
    }
}

export type { HeadlessVizDataPayload, VizesImpactedPayload };
