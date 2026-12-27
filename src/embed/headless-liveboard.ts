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
    HeadlessChartPoint,
    HeadlessDrillColumn,
    HostEventRequest,
    HostFilterUpdate,
    TriggerData,
    TriggerResponse,
} from '../contracts/host-event-contracts';
import type {
    HeadlessVizDataPayload,
    VizesImpactedPayload,
} from '../contracts/embed-event-payloads';
import { ERROR_MESSAGE } from '../errors';
import { TsEmbed, V1Embed } from './ts-embed';

const EMBED_COMPONENT_TYPE = 'HeadlessLiveboardEmbed';
const VIZES_ON_HOST_SCREEN_PARAM = 'vizesOnHostScreen';
const HIDDEN_CONTAINER_STYLE = 'position:absolute;width:0;height:0;overflow:hidden;border:0;';
const DEFAULT_VIZ_ATTRIBUTE = 'data-ts-viz-id';
const DEFAULT_VIZ_PRELOAD_MARGIN = '200px';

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
     * Visualizations the host page shows when it first loads. Only these
     * load; the others wait until {@link HeadlessLiveboardEmbed.observeViz}
     * or {@link HeadlessLiveboardEmbed.setVizesOnHostScreen} names them.
     * Omit to load every visualization.
     */
    vizIds?: string[];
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
 * Options for {@link HeadlessLiveboardEmbed.drillDown}.
 * @version SDK: %NEXT_SDK_VERSION% | ThoughtSpot Cloud: 27.3.0.cl
 */
export interface HeadlessDrillDownOptions {
    /** The point clicked, as a Chart SDK chart reports it. */
    clickedPoint?: HeadlessChartPoint;
    /** Other selected points. */
    selectedPoints?: HeadlessChartPoint[];
    /** ID of the column to drill into. */
    columnId: string;
}

const createHiddenContainer = (): HTMLElement => {
    const element = document.createElement('div');
    element.setAttribute('aria-hidden', 'true');
    element.style.cssText = HIDDEN_CONTAINER_STYLE;
    document.body.appendChild(element);
    return element;
};

const columnsKey = (payload: HeadlessVizDataPayload): string => (
    payload.columns.map((column) => column.id).join(',')
);

/**
 * Runs a Liveboard in a hidden frame and hands each visualization's data to
 * the host page, which draws it with its own charts (for example, Chart SDK
 * charts). Filters, parameters and drill-downs work as in a
 * {@link LiveboardEmbed}: the host calls the methods below, and the new data
 * arrives as {@link EmbedEvent.HeadlessVizData}.
 * @version SDK: %NEXT_SDK_VERSION% | ThoughtSpot Cloud: 27.3.0.cl
 * @group Embed components
 * @example
 * ```js
 * import { HeadlessLiveboardEmbed, EmbedEvent } from '@thoughtspot/visual-embed-sdk';
 *
 * // Host chart elements: <div data-ts-viz-id="<viz-id>"></div>
 * const headlessLiveboard = new HeadlessLiveboardEmbed({
 *     liveboardId: '<liveboard-id>',
 *     observeVizElements: true,
 * });
 * headlessLiveboard.on(EmbedEvent.HeadlessVizData, ({ data }) => {
 *     drawChart(data.vizId, data.columns, data.queryData);
 * });
 * await headlessLiveboard.render();
 *
 * await headlessLiveboard.filter([
 *     { columnName: 'Color', operator: 'IN', values: ['almond', 'black'] },
 * ]);
 * ```
 */
export class HeadlessLiveboardEmbed extends V1Embed {
    protected viewConfig: HeadlessLiveboardViewConfig;

    private readonly ownedContainer?: HTMLElement;

    private readonly latestVizData = new Map<string, HeadlessVizDataPayload>();

    private readonly drillColumns = new Map<string, {
        key: string;
        columns: Promise<HeadlessDrillColumn[]>;
    }>();

    private vizesOnHostScreen: Set<string> | null;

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

    constructor(viewConfig: HeadlessLiveboardViewConfig) {
        const { container, observeVizElements, ...config } = viewConfig;
        const ownedContainer = container ? undefined : createHiddenContainer();
        super(container ?? ownedContainer, {
            ...config,
            embedComponentType: EMBED_COMPONENT_TYPE,
            frameParams: { width: '100%', height: '100%' },
        });
        this.ownedContainer = ownedContainer;
        this.vizesOnHostScreen = viewConfig.vizIds ? new Set(viewConfig.vizIds) : null;
        if (observeVizElements) {
            this.autoObserveOptions = observeVizElements === true ? {} : observeVizElements;
        }
        this.registerInternalHandler(EmbedEvent.HeadlessVizData, this.cacheVizData);
        this.registerInternalHandler(EmbedEvent.LiveboardRendered, this.onAppReady);
    }

    private registerInternalHandler(eventType: EmbedEvent, callback: (payload: any) => void) {
        TsEmbed.prototype.on.call(this, eventType, callback, { start: false }, true);
    }

    private onAppReady = () => {
        this.isAppReady = true;
        this.scheduleVizesFlush();
    };

    private cacheVizData = (payload: { data: HeadlessVizDataPayload }) => {
        const vizData = payload?.data;
        if (!vizData?.vizId) {
            return;
        }
        this.latestVizData.set(vizData.vizId, vizData);
        const cached = this.drillColumns.get(vizData.vizId);
        if (cached && cached.key !== columnsKey(vizData)) {
            this.drillColumns.delete(vizData.vizId);
        }
    };

    private vizesOnHostScreenKey(): string | null {
        return this.vizesOnHostScreen ? [...this.vizesOnHostScreen].sort().join(',') : null;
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
        const postHashParams = this.getThoughtSpotPostUrlParams(
            vizes === null ? {} : { [VIZES_ON_HOST_SCREEN_PARAM]: vizes },
        );
        return `${this.getRootIframeSrc()}/embed/headless-liveboard/${encodeURIComponent(liveboardId)}${postHashParams}`;
    }

    /**
     * Loads the Liveboard in the hidden frame.
     */
    public async render(): Promise<HeadlessLiveboardEmbed> {
        if (this.autoObserveOptions) {
            this.observeVizElements(this.autoObserveOptions);
        }
        await super.render();
        await this.renderV1Embed(this.getIFrameSrc());
        return this;
    }

    /**
     * Triggers an event on the hidden Liveboard. A {@link HostEvent.Reload}
     * loads it again, and it then gets the visualizations on screen again.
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
            this.isAppReady = false;
            this.sentVizesOnHostScreen = this.initialVizesOnHostScreen;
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
        this.vizesOnHostScreen = new Set(vizIds);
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
                vizIds: [...(this.vizesOnHostScreen ?? [])],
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
        return () => this.unobserveViz(element);
    }

    /**
     * Watches every element inside `root` that carries a visualization ID
     * attribute, including elements added, removed or retagged later, and
     * loads only the visualizations whose elements are on screen.
     *
     * Elements already on screen are found straight away, so the first load
     * fetches only them. If no tagged element exists yet, what loads first
     * is left as configured by `vizIds`.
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
        const attribute = options.attribute ?? DEFAULT_VIZ_ATTRIBUTE;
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
        this.setVizesOnHostScreen([...new Set(vizIds)]);
    }

    /**
     * The latest data sent for a visualization, or `undefined` if none has
     * arrived yet. Lets a chart mounted late draw without waiting.
     * @param vizId ID of the visualization.
     */
    public getVizData(vizId: string): HeadlessVizDataPayload | undefined {
        return this.latestVizData.get(vizId);
    }

    /**
     * Applies filters to the Liveboard, as {@link HostEvent.UpdateFilters}
     * does. Affected visualizations send {@link EmbedEvent.VizesImpacted},
     * then their new data.
     * @param filters The filters to apply.
     */
    public filter(filters: HostFilterUpdate[]) {
        return this.trigger(HostEvent.UpdateFilters, { filters });
    }

    /**
     * Applies runtime filters, as {@link HostEvent.UpdateRuntimeFilters} does.
     * @param filters The runtime filters to apply.
     */
    public updateRuntimeFilters(filters: RuntimeFilter[]) {
        return this.trigger(HostEvent.UpdateRuntimeFilters, filters);
    }

    /**
     * Sets parameter values, as {@link HostEvent.UpdateParameters} does.
     * @param parameters The parameters to set.
     */
    public updateParameters(parameters: RuntimeParameter[]) {
        return this.trigger(HostEvent.UpdateParameters, parameters);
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
     * Gets the columns a visualization can be drilled into. The answer is
     * cached until the visualization's columns change, and concurrent calls
     * share one request.
     * @param vizId ID of the visualization.
     */
    public getDrillColumns(vizId: string): Promise<HeadlessDrillColumn[]> {
        const vizData = this.latestVizData.get(vizId);
        const key = vizData ? columnsKey(vizData) : '';
        const cached = this.drillColumns.get(vizId);
        if (cached && cached.key === key) {
            return cached.columns;
        }
        const columns = Promise.resolve(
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
     * Drills a visualization down from the points a chart reports. The new
     * data arrives as {@link EmbedEvent.HeadlessVizData}.
     * @param vizId ID of the visualization.
     * @param options The points and the column to drill into.
     */
    public drillDown(vizId: string, options: HeadlessDrillDownOptions) {
        const { clickedPoint, selectedPoints, columnId } = options;
        return this.trigger(HostEvent.HeadlessDrilldown, {
            vizId,
            clickedPoint,
            selectedPoints,
            columnGuid: columnId,
        });
    }

    /**
     * Removes the hidden frame and stops observing host elements.
     */
    public destroy(): void {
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
