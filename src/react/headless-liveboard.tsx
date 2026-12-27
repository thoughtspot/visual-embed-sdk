import React, {
    createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState,
} from 'react';
import useDeepCompareEffect from 'use-deep-compare-effect';
import type {
    GetHeadlessUnderlyingDataResponse,
    HeadlessDrillColumn,
} from '../contracts/host-event-contracts';
import type {
    HeadlessChart,
    HeadlessContextMenuEvent,
    HeadlessVizStatus,
} from '../embed/headless-chart';
import {
    HeadlessLiveboardEmbed,
    HeadlessLiveboardViewConfig,
} from '../embed/headless-liveboard';
import { ERROR_MESSAGE } from '../errors';

const MENU_EDGE_PX = 8;
const MENU_STYLE: React.CSSProperties = {
    position: 'fixed', left: 0, top: 0, zIndex: 1000, outline: 'none',
};
const OVERLAY_STYLE: React.CSSProperties = {
    position: 'absolute', left: 0, top: 0, width: '100%', height: '100%',
};

/**
 * What `renderContextMenu` gets: the point that was right-clicked, and the
 * actions for it. Each action closes the menu, and its promise settles as the
 * method of the same name on {@link HeadlessLiveboardEmbed} does.
 * @version SDK: %NEXT_SDK_VERSION% | ThoughtSpot Cloud: 27.3.0.cl
 */
export interface HeadlessContextMenu extends HeadlessContextMenuEvent {
    /** Gets the columns the visualization can be drilled into. The menu stays open. */
    getDrillColumns(): Promise<HeadlessDrillColumn[]>;
    /** Drills the visualization into a column. */
    drillDown(columnId: string): Promise<void>;
    /** Gets the rows behind the point. */
    getUnderlyingData(options?: { maxRows?: number }): Promise<GetHeadlessUnderlyingDataResponse>;
    /** Filters the other visualizations by the point. */
    crossFilter(): Promise<void>;
    /** Removes this visualization's cross-filter. */
    removeCrossFilter(): Promise<void>;
    /** Undoes the drill-downs on this visualization. */
    reset(): Promise<void>;
    /** Closes the menu. */
    close(): void;
}

/**
 * What `renderChart` of a {@link HeadlessViz} gets.
 * @version SDK: %NEXT_SDK_VERSION% | ThoughtSpot Cloud: 27.3.0.cl
 */
export interface HeadlessVizChart extends HeadlessChart {
    /** On `updating` and `error`, the data is the last that arrived. */
    status: HeadlessVizStatus;
    /** Opens the right-click menu for a point of the host's own chart, and selects it. */
    openMenu(event: Omit<HeadlessContextMenuEvent, 'vizId'>): void;
}

interface HeadlessVizUi {
    /** Drawn over a chart until its first data is drawn. */
    renderLoading?: (viz: { vizId: string }) => React.ReactNode;
    /** Drawn over a chart while a change reloads it. The old chart stays below. */
    renderUpdating?: (viz: { vizId: string }) => React.ReactNode;
    /** Drawn over a chart that could not load or draw. */
    renderError?: (viz: { vizId: string; error: Error }) => React.ReactNode;
    /**
     * Draws the menu for a right-click. It is placed at the click, kept on
     * screen, and closed on Escape or a click outside.
     */
    renderContextMenu?: (menu: HeadlessContextMenu) => React.ReactNode;
}

/**
 * Props of {@link HeadlessLiveboardProvider}.
 * @version SDK: %NEXT_SDK_VERSION% | ThoughtSpot Cloud: 27.3.0.cl
 */
export interface HeadlessLiveboardProviderProps extends HeadlessVizUi {
    /** The Liveboard from {@link useHeadlessLiveboard}. */
    liveboard: HeadlessLiveboardEmbed | null;
    children?: React.ReactNode;
}

/**
 * Props of {@link HeadlessViz}. The `render` props replace the provider's for
 * this visualization.
 * @version SDK: %NEXT_SDK_VERSION% | ThoughtSpot Cloud: 27.3.0.cl
 */
export interface HeadlessVizProps extends HeadlessVizUi {
    /** ID of the visualization. */
    vizId: string;
    /** Shows a visualization of another Liveboard than the provider's. */
    liveboard?: HeadlessLiveboardEmbed | null;
    /** Draws the visualization with the host's own component. */
    renderChart?: (chart: HeadlessVizChart) => React.ReactNode;
    /** URL of the Chart SDK chart that draws this visualization. */
    chartUrl?: string;
    /** Handles a right-click in place of the menu. */
    onContextMenu?: (event: HeadlessContextMenuEvent) => void;
    className?: string;
    /** The chart fills the element, so give it a height here or in CSS. */
    style?: React.CSSProperties;
}

type OpenMenu = (liveboard: HeadlessLiveboardEmbed, event: HeadlessContextMenuEvent) => void;

interface HeadlessLiveboardContextValue {
    liveboard: HeadlessLiveboardEmbed | null;
    ui: HeadlessVizUi;
    openMenu: OpenMenu;
}

const HeadlessLiveboardContext = createContext<HeadlessLiveboardContextValue | null>(null);

/** The latest value, for callbacks that outlive the render they were made in. */
const useLatest = <T, >(value: T): React.MutableRefObject<T> => {
    const latest = useRef(value);
    useEffect(() => {
        latest.current = value;
    });
    return latest;
};

const keepOnScreen = (position: number, size: number, screenSize: number): number => (
    Math.max(MENU_EDGE_PX, Math.min(position, screenSize - size - MENU_EDGE_PX))
);

/** Moves the menu to the click. Works by distance, as a transformed parent shifts it. */
const placeMenu = (menu: HTMLElement, { clientX, clientY }: HeadlessContextMenuEvent): void => {
    const {
        left, top, width, height,
    } = menu.getBoundingClientRect();
    const moveX = keepOnScreen(clientX, width, window.innerWidth) - left;
    const moveY = keepOnScreen(clientY, height, window.innerHeight) - top;
    menu.style.left = `${parseFloat(menu.style.left) + moveX}px`;
    menu.style.top = `${parseFloat(menu.style.top) + moveY}px`;
};

interface MenuRequest {
    id: number;
    liveboard: HeadlessLiveboardEmbed;
    event: HeadlessContextMenuEvent;
}

function ContextMenu({ request, render, close }: {
    request: MenuRequest;
    render: (menu: HeadlessContextMenu) => React.ReactNode;
    close: () => void;
}) {
    const root = useRef<HTMLDivElement>(null);
    const { liveboard, event } = request;

    useLayoutEffect(() => {
        const menu = root.current;
        placeMenu(menu, event);
        menu.focus({ preventScroll: true });
        if (typeof ResizeObserver === 'undefined') return undefined;
        const observer = new ResizeObserver(() => placeMenu(menu, event));
        observer.observe(menu);
        return () => observer.disconnect();
    }, [event]);

    useEffect(() => {
        const onKeyDown = (e: KeyboardEvent) => {
            if (e.key === 'Escape') close();
        };
        const onPointerDown = (e: Event) => {
            if (!root.current?.contains(e.target as Node)) close();
        };
        document.addEventListener('keydown', onKeyDown);
        document.addEventListener('pointerdown', onPointerDown);
        // A click in a chart's frame reaches this page only as a loss of focus.
        window.addEventListener('blur', close);
        return () => {
            document.removeEventListener('keydown', onKeyDown);
            document.removeEventListener('pointerdown', onPointerDown);
            window.removeEventListener('blur', close);
        };
    }, [close]);

    const menu = useMemo<HeadlessContextMenu>(() => {
        const closeAnd = <T, >(action: Promise<T>): Promise<T> => {
            close();
            return action;
        };
        return {
            ...event,
            getDrillColumns: () => liveboard.getDrillColumns(event.vizId),
            drillDown: (columnId) => closeAnd(liveboard.drillDown(columnId, event)),
            getUnderlyingData: (options) => closeAnd(
                liveboard.getUnderlyingData({ ...event, maxRows: options?.maxRows }),
            ),
            crossFilter: () => closeAnd(liveboard.crossFilter(event)),
            removeCrossFilter: () => closeAnd(liveboard.removeCrossFilter(event)),
            reset: () => closeAnd(liveboard.resetViz(event.vizId)),
            close,
        };
    }, [liveboard, event, close]);

    return <div ref={root} tabIndex={-1} style={MENU_STYLE}>{render(menu)}</div>;
}

const useContextMenu = (render: HeadlessVizUi['renderContextMenu']) => {
    const [request, setRequest] = useState<MenuRequest | null>(null);
    const nextId = useRef(0);
    const close = useCallback(() => setRequest(null), []);
    const openMenu = useCallback<OpenMenu>((liveboard, event) => {
        nextId.current += 1;
        setRequest({ id: nextId.current, liveboard, event });
    }, []);
    const menu = request && render
        ? <ContextMenu key={request.id} request={request} render={render} close={close} />
        : null;
    return { menu, openMenu };
};

/**
 * React hook that loads a Liveboard in a hidden frame, for the
 * {@link HeadlessViz} components of a page. The Liveboard is removed when the
 * component unmounts.
 * @version SDK: %NEXT_SDK_VERSION% | ThoughtSpot Cloud: 27.3.0.cl
 * @param liveboardId ID of the Liveboard.
 * @param config The options of {@link HeadlessLiveboardEmbed}. Changing one
 * loads the Liveboard again.
 * @returns The Liveboard, or `null` until the component has mounted.
 * @example
 * ```tsx
 * function SalesPage() {
 *     const liveboard = useHeadlessLiveboard('<liveboard-id>');
 *     return (
 *         <HeadlessLiveboardProvider liveboard={liveboard} renderLoading={() => <Skeleton />}>
 *             <HeadlessViz vizId="<viz-id>" chartUrl="<chart-url>" style={{ height: 320 }} />
 *         </HeadlessLiveboardProvider>
 *     );
 * }
 * ```
 */
export function useHeadlessLiveboard(
    liveboardId: string,
    config: Omit<HeadlessLiveboardViewConfig, 'liveboardId'> = {},
): HeadlessLiveboardEmbed | null {
    const [liveboard, setLiveboard] = useState<HeadlessLiveboardEmbed | null>(null);
    useDeepCompareEffect(() => {
        const embed = new HeadlessLiveboardEmbed({ ...config, liveboardId });
        embed.render();
        setLiveboard(embed);
        return () => embed.destroy();
    }, [liveboardId, config]);
    return liveboard;
}

/**
 * Gives the {@link HeadlessViz} components inside it their Liveboard, and the
 * loading, error and menu UI they share.
 * @version SDK: %NEXT_SDK_VERSION% | ThoughtSpot Cloud: 27.3.0.cl
 * @example
 * ```tsx
 * <HeadlessLiveboardProvider
 *     liveboard={liveboard}
 *     renderError={({ error }) => <p>{error.message}</p>}
 *     renderContextMenu={(menu) => <button onClick={() => menu.crossFilter()}>Filter</button>}
 * >
 *     <HeadlessViz vizId="<viz-id>" chartUrl="<chart-url>" style={{ height: 320 }} />
 * </HeadlessLiveboardProvider>
 * ```
 */
export function HeadlessLiveboardProvider({
    liveboard, renderLoading, renderUpdating, renderError, renderContextMenu, children,
}: HeadlessLiveboardProviderProps) {
    const { menu, openMenu } = useContextMenu(renderContextMenu);
    const value = useMemo(() => ({
        liveboard,
        ui: { renderLoading, renderUpdating, renderError },
        openMenu,
    }), [liveboard, renderLoading, renderUpdating, renderError, openMenu]);
    return (
        <HeadlessLiveboardContext.Provider value={value}>
            {children}
            {menu}
        </HeadlessLiveboardContext.Provider>
    );
}

interface VizState {
    status: HeadlessVizStatus;
    error?: Error;
}

const drawOverlay = (vizId: string, { status, error }: VizState, ui: HeadlessVizUi) => {
    if (status === 'loading') return ui.renderLoading?.({ vizId });
    if (status === 'updating') return ui.renderUpdating?.({ vizId });
    if (status === 'error' && error) return ui.renderError?.({ vizId, error });
    return null;
};

/**
 * Draws one visualization of a headless Liveboard and keeps it current. It
 * loads while it is on screen. Its element has the `data-ts-viz-id` and
 * `data-ts-status` attributes, to style its state.
 * @version SDK: %NEXT_SDK_VERSION% | ThoughtSpot Cloud: 27.3.0.cl
 * @example
 * ```tsx
 * <HeadlessViz
 *     vizId="<viz-id>"
 *     renderChart={({ columns, rows }) => <MyChart columns={columns} rows={rows} />}
 * />
 * ```
 */
export function HeadlessViz({
    vizId, liveboard: ownLiveboard, renderChart, chartUrl, onContextMenu, className, style, ...ownUi
}: HeadlessVizProps) {
    const context = useContext(HeadlessLiveboardContext);
    if (!context && ownLiveboard === undefined) {
        throw new Error(ERROR_MESSAGE.HEADLESS_PROVIDER_MISSING);
    }
    const liveboard = ownLiveboard === undefined ? context.liveboard : ownLiveboard;
    const root = useRef<HTMLDivElement>(null);
    const [state, setState] = useState<VizState>({ status: 'loading' });
    const [chart, setChart] = useState<HeadlessChart | null>(null);
    const ownMenu = useContextMenu(ownUi.renderContextMenu);
    const isDrawnByHost = !!renderChart;

    const showMenu = useLatest((event: HeadlessContextMenuEvent) => {
        if (onContextMenu) {
            onContextMenu(event);
        } else if (ownUi.renderContextMenu || !context) {
            ownMenu.openMenu(liveboard, event);
        } else {
            context.openMenu(liveboard, event);
        }
    });

    useEffect(() => {
        setState({ status: 'loading' });
        setChart(null);
        if (!liveboard) return undefined;
        const rendered = liveboard.renderChart(vizId, root.current, {
            chartUrl,
            ...(isDrawnByHost && { onData: setChart }),
            onStatusChange: (status) => setState({ status }),
            onError: (error) => setState({ status: 'error', error }),
            onContextMenu: (event) => showMenu.current(event),
        });
        return () => rendered.destroy();
    }, [liveboard, vizId, chartUrl, isDrawnByHost, showMenu]);

    const openMenu: HeadlessVizChart['openMenu'] = (event) => {
        const target = { ...event, vizId };
        liveboard.selectPoint(target);
        showMenu.current(target);
    };
    const overlay = drawOverlay(vizId, state, {
        renderLoading: ownUi.renderLoading ?? context?.ui.renderLoading,
        renderUpdating: ownUi.renderUpdating ?? context?.ui.renderUpdating,
        renderError: ownUi.renderError ?? context?.ui.renderError,
    });
    return (
        <>
            <div ref={root} className={className} style={{ position: 'relative', ...style }}>
                {chart && renderChart?.({ ...chart, status: state.status, openMenu })}
                {overlay && <div style={OVERLAY_STYLE}>{overlay}</div>}
            </div>
            {ownMenu.menu}
        </>
    );
}
