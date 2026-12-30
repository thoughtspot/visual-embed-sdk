'use client';

import React, {
    createContext,
    forwardRef,
    useContext,
    useEffect,
    useImperativeHandle,
    useLayoutEffect,
    useMemo,
    useRef,
    useState,
} from 'react';
import { EmbedErrorCodes } from '../types';
import type { ChartData, Row, VizStatus } from '../embed/headless-chart';
import {
    createVizError,
    getHeadlessInternals,
    HeadlessLiveboardConfig,
    HeadlessLiveboardEmbed,
    isVizPointEventPrevented,
    MenuActions,
    RenderVizOptions,
    VizError,
    VizHandle,
    VizPointEvent,
    VizViewControl,
} from '../embed/headless-liveboard';

const MENU_Z_INDEX = 1000;
const MENU_EDGE_PX = 8;

/**
 * Configuration for {@link useHeadlessLiveboard}.
 * @version SDK: 1.56.0 | ThoughtSpot Cloud: 27.3.0.cl
 */
export type HeadlessLiveboardHookConfig = Omit<HeadlessLiveboardConfig, 'liveboardId'> & {
    /**
     * The name charts use to find this Liveboard. Defaults to the
     * liveboardId; must be unique on the page.
     */
    parentKey?: string;
};

/**
 * What `renderChart` gets.
 * @version SDK: 1.56.0 | ThoughtSpot Cloud: 27.3.0.cl
 */
export interface Chart {
    data: ChartData;
    /** On `error` the last data stays. */
    status: 'ready' | 'updating' | 'error';
    vizHandle: VizHandle;
    /** Sets the selected point to the row and opens the point menu there. */
    openMenu(args: { row: Row; clientX: number; clientY: number }): void;
}

/**
 * What `renderContextMenu` gets when a point is right-clicked.
 * @version SDK: 1.56.0 | ThoughtSpot Cloud: 27.3.0.cl
 */
export interface Menu {
    /** The right-click. */
    eventData: VizPointEvent;
    /** The right-clicked chart. */
    vizHandle: VizHandle;
    open: boolean;
    close(): void;
    enabledActions: MenuActions;
}

/**
 * Render props and point handlers shared by {@link HeadlessLiveboardProvider}
 * and {@link HeadlessViz}.
 * @version SDK: 1.56.0 | ThoughtSpot Cloud: 27.3.0.cl
 */
export interface HeadlessRenderProps {
    /** Draws the chart with your own component; `undefined` keeps ThoughtSpot's chart. */
    renderChart?: (chart: Chart) => React.ReactNode | undefined;
    /** Drawn over a chart until its first data is drawn. */
    renderLoading?: (args: { vizHandle: VizHandle }) => React.ReactNode;
    /** Drawn over a chart while a filter, parameter or drill-down reloads it. */
    renderUpdating?: (args: { vizHandle: VizHandle }) => React.ReactNode;
    /** Drawn over a chart that couldn't load or draw. */
    renderError?: (args: { error: VizError; vizHandle: VizHandle }) => React.ReactNode;
    /** Draws your menu when a point is right-clicked. */
    renderContextMenu?: (menu: Menu) => React.ReactNode;
    onVizPointClick?: (event: VizPointEvent) => void;
    onVizPointDoubleClick?: (event: VizPointEvent) => void;
    /** Called before the menu opens; `event.preventDefault()` stops it. */
    onVizPointRightClick?: (event: VizPointEvent) => void;
    /** Called when the pointer moves onto a point, and with `null` when it leaves. */
    onVizPointHover?: (event: VizPointEvent | null) => void;
}

/**
 * Props of {@link HeadlessLiveboardProvider}.
 * @version SDK: 1.56.0 | ThoughtSpot Cloud: 27.3.0.cl
 */
export interface HeadlessLiveboardProviderProps extends HeadlessRenderProps {
    /** The Liveboard for charts inside that don't set their own parentKey. */
    parentKey?: string;
    children?: React.ReactNode;
}

/**
 * Props of {@link HeadlessViz}.
 * @version SDK: 1.56.0 | ThoughtSpot Cloud: 27.3.0.cl
 */
export interface HeadlessVizProps extends HeadlessRenderProps {
    /** The visualization, as in the Liveboard URL. */
    vizId: string;
    /** The parentKey of a Liveboard from {@link useHeadlessLiveboard}. */
    parentKey?: string;
    className?: string;
    style?: React.CSSProperties;
}

const RENDER_PROP_KEYS: (keyof HeadlessRenderProps)[] = [
    'renderChart',
    'renderLoading',
    'renderUpdating',
    'renderError',
    'renderContextMenu',
    'onVizPointClick',
    'onVizPointDoubleClick',
    'onVizPointRightClick',
    'onVizPointHover',
];

interface ProviderValue extends HeadlessRenderProps {
    parentKey?: string;
}

const ProviderContext = createContext<ProviderValue>({});

interface Registration {
    owner: object;
    embed: HeadlessLiveboardEmbed;
    committed: boolean;
}

const registry = new Map<string, Registration>();
const registryListeners = new Set<() => void>();

const notifyRegistry = () => registryListeners.forEach((listener) => listener());

const duplicateError = (parentKey: string) => new Error(
    `useHeadlessLiveboard: another Liveboard on the page already has parentKey "${parentKey}"`,
);

// Claimed while rendering, so charts rendered in the same pass find it.
// Duplicates are checked on commit, after a replaced Liveboard has released.
const claim = (parentKey: string, owner: object, embed: HeadlessLiveboardEmbed) => {
    const entry = registry.get(parentKey);
    if (!entry || entry.owner === owner) {
        registry.set(parentKey, { owner, embed, committed: Boolean(entry?.committed) });
    }
};

const commit = (parentKey: string, owner: object, embed: HeadlessLiveboardEmbed) => {
    const entry = registry.get(parentKey);
    if (entry && entry.owner !== owner && entry.committed) {
        throw duplicateError(parentKey);
    }
    registry.set(parentKey, { owner, embed, committed: true });
    notifyRegistry();
};

const release = (parentKey: string, owner: object) => {
    if (registry.get(parentKey)?.owner === owner) {
        registry.delete(parentKey);
        notifyRegistry();
    }
};

const resolveLiveboard = (
    ownId: string | undefined,
    providerId: string | undefined,
): HeadlessLiveboardEmbed | VizError => {
    const parentKey = ownId ?? providerId;
    if (parentKey) {
        return registry.get(parentKey)?.embed ?? createVizError(
            EmbedErrorCodes.PARENT_KEY_NOT_FOUND,
            `HeadlessViz: no useHeadlessLiveboard on the page has parentKey "${parentKey}"`,
        );
    }
    if (registry.size === 1) {
        return [...registry.values()][0].embed;
    }
    return createVizError(
        EmbedErrorCodes.PARENT_KEY_NOT_FOUND,
        registry.size
            ? 'HeadlessViz: several Liveboards are on the page; set parentKey'
            : 'HeadlessViz: no useHeadlessLiveboard on the page',
    );
};

/**
 * Creates a headless Liveboard and renders it. A new liveboardId destroys it
 * and creates another, and unmounting destroys it. The configuration is read
 * only when the Liveboard is created.
 * @version SDK: 1.56.0 | ThoughtSpot Cloud: 27.3.0.cl
 * @param liveboardId The Liveboard, as in its URL.
 * @param config Its configuration, and its `parentKey`.
 * @returns A ref whose `current` is the Liveboard, set on the first render and never null.
 * @example
 * ```tsx
 * const sales = useHeadlessLiveboard(SALES_LIVEBOARD_ID);
 * <button onClick={() => sales.current.updateFilters(filters)}>Filter</button>
 * ```
 */
export function useHeadlessLiveboard(
    liveboardId: string,
    config: HeadlessLiveboardHookConfig = {},
): React.MutableRefObject<HeadlessLiveboardEmbed> {
    const owner = useRef({}).current;
    const ref = useRef<HeadlessLiveboardEmbed>(null);
    const createdFor = useRef<string>(null);
    const parentKey = config.parentKey ?? liveboardId;
    if (!ref.current || createdFor.current !== liveboardId) {
        const { parentKey: omitted, ...embedConfig } = config;
        ref.current = new HeadlessLiveboardEmbed({ ...embedConfig, liveboardId });
        createdFor.current = liveboardId;
    }
    const embed = ref.current;
    getHeadlessInternals(embed).setParentKey(parentKey);
    claim(parentKey, owner, embed);

    useLayoutEffect(() => {
        commit(parentKey, owner, embed);
        return () => release(parentKey, owner);
    }, [parentKey, embed]);

    useEffect(() => {
        embed.render().catch(() => undefined);
        return () => embed.destroy();
    }, [embed]);

    return ref;
}

/**
 * Gives the {@link HeadlessViz} components inside it shared render props and
 * point handlers, and a default Liveboard when `parentKey` is set. Adds no
 * element. A HeadlessViz's own prop wins over the closest provider's.
 * @version SDK: 1.56.0 | ThoughtSpot Cloud: 27.3.0.cl
 * @example
 * ```tsx
 * <HeadlessLiveboardProvider renderLoading={() => <Skeleton />}>
 *     <HeadlessViz vizId={REVENUE_VIZ_ID} style={{ height: 320 }} />
 * </HeadlessLiveboardProvider>
 * ```
 */
export const HeadlessLiveboardProvider: React.FC<HeadlessLiveboardProviderProps> = (props) => {
    const parent = useContext(ProviderContext);
    const { parentKey, children } = props;
    const value = useMemo<ProviderValue>(() => {
        const merged: ProviderValue = { ...parent, parentKey: parentKey ?? parent.parentKey };
        RENDER_PROP_KEYS.forEach((key) => {
            if (props[key]) {
                (merged as Record<string, unknown>)[key] = props[key];
            }
        });
        return merged;
    }, [parent, parentKey, ...RENDER_PROP_KEYS.map((key) => props[key])]);
    return <ProviderContext.Provider value={value}>{children}</ProviderContext.Provider>;
};

const MenuLayer: React.FC<{
    clientX: number;
    clientY: number;
    open: boolean;
    onClose: () => void;
    children: React.ReactNode;
}> = ({
    clientX, clientY, open, onClose, children,
}) => {
    const layer = useRef<HTMLDivElement>(null);
    const [position, setPosition] = useState({ left: clientX, top: clientY });
    useLayoutEffect(() => {
        const { width, height } = layer.current.getBoundingClientRect();
        setPosition({
            left: Math.max(MENU_EDGE_PX, Math.min(clientX, window.innerWidth - width - MENU_EDGE_PX)),
            top: Math.max(MENU_EDGE_PX, Math.min(clientY, window.innerHeight - height - MENU_EDGE_PX)),
        });
    }, [clientX, clientY]);
    useEffect(() => {
        if (!open) {
            return undefined;
        }
        const onPointerDown = (event: PointerEvent) => {
            if (!layer.current?.contains(event.target as Node)) {
                onClose();
            }
        };
        const onKeyDown = (event: KeyboardEvent) => {
            if (event.key === 'Escape') {
                onClose();
            }
        };
        document.addEventListener('pointerdown', onPointerDown);
        document.addEventListener('keydown', onKeyDown);
        return () => {
            document.removeEventListener('pointerdown', onPointerDown);
            document.removeEventListener('keydown', onKeyDown);
        };
    }, [open, onClose]);
    return (
        <div
            ref={layer}
            data-ts-headless-menu=""
            style={{
                position: 'fixed', left: position.left, top: position.top, zIndex: MENU_Z_INDEX,
            }}
        >
            {children}
        </div>
    );
};

interface MenuState {
    event: VizPointEvent;
    enabledActions: MenuActions;
    open: boolean;
    closedNode?: React.ReactNode;
}

const FILL: React.CSSProperties = { width: '100%', height: '100%', minHeight: 'inherit' };
const HIDDEN_FILL: React.CSSProperties = {
    position: 'absolute', inset: 0, visibility: 'hidden', pointerEvents: 'none',
};
const OVERLAY: React.CSSProperties = { position: 'absolute', inset: 0 };

const useRegistryVersion = () => {
    const [version, setVersion] = useState(0);
    useLayoutEffect(() => {
        const listener = () => setVersion((current) => current + 1);
        registryListeners.add(listener);
        return () => {
            registryListeners.delete(listener);
        };
    }, []);
    return version;
};

/**
 * Draws one visualization of a headless Liveboard and keeps it current. Its
 * element carries `data-ts-viz-id` and `data-ts-status`. Its ref is the
 * chart's {@link VizHandle}.
 * @version SDK: 1.56.0 | ThoughtSpot Cloud: 27.3.0.cl
 * @example
 * ```tsx
 * const revenue = useEmbedRef<typeof HeadlessViz>();
 * <HeadlessViz vizId={REVENUE_VIZ_ID} ref={revenue} style={{ height: 320 }} />
 * ```
 */
export const HeadlessViz = forwardRef<VizHandle, HeadlessVizProps>((props, ref) => {
    const provider = useContext(ProviderContext);
    const {
        vizId, parentKey, className, style,
    } = props;
    useRegistryVersion();
    const [checked, setChecked] = useState(false);
    useLayoutEffect(() => setChecked(true), []);
    const resolved = resolveLiveboard(parentKey, provider.parentKey);
    if (!(resolved instanceof HeadlessLiveboardEmbed) && checked) {
        throw resolved;
    }
    const embed = resolved instanceof HeadlessLiveboardEmbed ? resolved : null;
    const handle = embed ? embed.getViz(vizId) : null;
    useImperativeHandle(ref, () => handle, [handle]);

    const pick = <K extends keyof HeadlessRenderProps>(key: K): HeadlessRenderProps[K] => props[key] ?? provider[key];
    const latest = useRef<HeadlessRenderProps>({});
    latest.current = Object.fromEntries(RENDER_PROP_KEYS.map((key) => [key, pick(key)]));

    const element = useRef<HTMLDivElement>(null);
    const view = useRef<VizViewControl>(null);
    const [status, setStatus] = useState<VizStatus>('loading');
    const [error, setError] = useState<VizError | null>(null);
    const [data, setData] = useState<ChartData | null>(null);
    const [menu, setMenu] = useState<MenuState | null>(null);

    const menuRef = useRef(menu);
    menuRef.current = menu;
    const closeMenu = useRef<() => void>(null);
    closeMenu.current = () => {
        const current = menuRef.current;
        if (!current?.open || !handle) {
            return;
        }
        const closed: MenuState = {
            ...current,
            open: false,
            closedNode: latest.current.renderContextMenu?.({
                eventData: current.event,
                vizHandle: handle,
                open: false,
                close: () => undefined,
                enabledActions: current.enabledActions,
            }),
        };
        menuRef.current = closed;
        setMenu(closed);
    };
    const onCloseMenu = useMemo(() => () => closeMenu.current(), []);

    const openMenu = (event: VizPointEvent) => {
        latest.current.onVizPointRightClick?.(event);
        if (isVizPointEventPrevented(event) || !latest.current.renderContextMenu || !embed) {
            return;
        }
        setMenu({
            event,
            enabledActions: getHeadlessInternals(embed).enabledActions(vizId),
            open: true,
        });
    };
    const rightClick = useRef(openMenu);
    rightClick.current = openMenu;

    useEffect(() => {
        if (!embed || !element.current) {
            return undefined;
        }
        setStatus('loading');
        setError(null);
        setData(null);
        setMenu(null);
        const options: RenderVizOptions = {
            onData: setData,
            onStatusChange: setStatus,
            onError: setError,
            onVizPointClick: (event) => latest.current.onVizPointClick?.(event),
            onVizPointDoubleClick: (event) => latest.current.onVizPointDoubleClick?.(event),
            onVizPointRightClick: (event) => rightClick.current(event),
            onVizPointHover: (event) => latest.current.onVizPointHover?.(event),
        };
        const control = getHeadlessInternals(embed).attachView(vizId, element.current, options, true);
        view.current = control;
        return () => {
            control.dispose();
            view.current = null;
        };
    }, [embed, vizId]);

    useEffect(() => {
        if (!menu?.open || !embed) {
            return undefined;
        }
        return getHeadlessInternals(embed).onChartChange(onCloseMenu);
    }, [menu?.open, embed]);

    const renderChart = latest.current.renderChart;
    const chartNode = renderChart && data && handle ? renderChart({
        data,
        status: status === 'loading' ? 'ready' : status,
        vizHandle: handle,
        openMenu: ({ row, clientX, clientY }) => {
            const event = embed && getHeadlessInternals(embed).selectRow(vizId, row, clientX, clientY);
            if (event) {
                rightClick.current(event);
            }
        },
    }) : undefined;
    const ownChart = chartNode !== undefined;

    useEffect(() => {
        view.current?.setDrawing(!ownChart);
    }, [ownChart, embed, vizId]);

    let overlay: React.ReactNode = null;
    if (handle && status === 'loading') {
        overlay = latest.current.renderLoading?.({ vizHandle: handle });
    } else if (handle && status === 'updating') {
        overlay = latest.current.renderUpdating?.({ vizHandle: handle });
    } else if (handle && status === 'error') {
        overlay = latest.current.renderError?.({
            error: error ?? createVizError(EmbedErrorCodes.VIZ_LOAD_FAILED, 'The chart failed', vizId),
            vizHandle: handle,
        });
    }

    let menuNode: React.ReactNode = null;
    if (menu && handle) {
        menuNode = menu.open ? latest.current.renderContextMenu?.({
            eventData: menu.event,
            vizHandle: handle,
            open: true,
            close: onCloseMenu,
            enabledActions: menu.enabledActions,
        }) : menu.closedNode;
    }

    return (
        <div
            className={className}
            style={{ position: 'relative', ...style }}
            data-ts-viz-id={vizId}
            data-ts-status={status}
        >
            <div ref={element} style={ownChart ? HIDDEN_FILL : FILL} />
            {ownChart ? <div style={FILL}>{chartNode}</div> : null}
            {overlay !== null && overlay !== undefined
                ? <div data-ts-headless-overlay="" style={OVERLAY}>{overlay}</div>
                : null}
            {menu && menuNode !== null && menuNode !== undefined ? (
                <MenuLayer
                    clientX={menu.event.clientX}
                    clientY={menu.event.clientY}
                    open={menu.open}
                    onClose={onCloseMenu}
                >
                    {menuNode}
                </MenuLayer>
            ) : null}
        </div>
    );
});

HeadlessViz.displayName = 'HeadlessViz';
