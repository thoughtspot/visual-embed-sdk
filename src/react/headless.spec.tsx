import '../test/async-message-channel';
import React from 'react';
import '@testing-library/jest-dom';
import {
    act, cleanup, fireEvent, render, screen,
} from '@testing-library/react';
import * as authInstance from '../auth';
import { init } from '../index';
import { AuthType, EmbedErrorCodes, EmbedEvent } from '../types';
import { HeadlessLiveboardEmbed, VizHandle, VizPointEvent } from '../embed/headless-liveboard';
import type { HeadlessVizDataPayload } from '../contracts/embed-event-payloads';
import {
    Chart,
    HeadlessLiveboardHookConfig,
    HeadlessLiveboardProvider,
    HeadlessViz,
    Menu,
    useHeadlessLiveboard,
} from './headless';

let created: HeadlessLiveboardEmbed[] = [];

beforeAll(() => {
    jest.spyOn(authInstance, 'postLoginService').mockImplementation(() => Promise.resolve(undefined));
    init({ thoughtSpotHost: 'tshost', authType: AuthType.None });
    (window as any).IntersectionObserver = jest.fn(() => ({
        observe: jest.fn(), unobserve: jest.fn(), disconnect: jest.fn(),
    }));
    jest.spyOn(HeadlessLiveboardEmbed.prototype, 'render').mockImplementation(function fakeRender(this: HeadlessLiveboardEmbed) {
        created.push(this);
        return Promise.resolve(this);
    });
});

beforeEach(() => {
    created = [];
    jest.clearAllMocks();
});

afterEach(cleanup);

const COLUMNS = [
    { id: 'c-color', name: 'Color', type: 'ATTRIBUTE', dataType: 'CHAR' },
    { id: 'c-rev', name: 'Revenue', type: 'MEASURE', dataType: 'DOUBLE' },
];

const fire = (embed: HeadlessLiveboardEmbed, event: EmbedEvent, data: unknown) => act(() => {
    (embed as any).executeCallbacks(event, { type: event, data });
});

const sendData = (embed: HeadlessLiveboardEmbed, vizId: string, overrides: Partial<HeadlessVizDataPayload> = {}) => fire(
    embed,
    EmbedEvent.HeadlessVizData,
    {
        vizId,
        name: `Viz ${vizId}`,
        vizType: 'TABLE',
        columns: COLUMNS,
        queryData: [{ data: { columns: ['c-color', 'c-rev'], dataValue: [['almond', 10], ['black', 20]] } }],
        ...overrides,
    },
);

const Liveboard: React.FC<{
    id: string;
    config?: HeadlessLiveboardHookConfig;
    onRef?: (ref: React.MutableRefObject<HeadlessLiveboardEmbed>) => void;
    children?: React.ReactNode;
}> = ({
    id, config, onRef, children,
}) => {
    const ref = useHeadlessLiveboard(id, config);
    onRef?.(ref);
    return <>{children}</>;
};

class Boundary extends React.Component<{ onError: (error: unknown) => void }, { failed: boolean }> {
    state = { failed: false };

    static getDerivedStateFromError() {
        return { failed: true };
    }

    componentDidCatch(error: unknown) {
        this.props.onError(error);
    }

    render() {
        return this.state.failed ? null : this.props.children;
    }
}

const renderError = (ui: React.ReactElement) => {
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const onError = jest.fn();
    render(<Boundary onError={onError}>{ui}</Boundary>);
    consoleError.mockRestore();
    return onError.mock.calls[0]?.[0];
};

const vizElement = (vizId = 'viz-a') => document.querySelector(`[data-ts-viz-id="${vizId}"]`) as HTMLElement;

const rightClickRow = (row = 0, vizId = 'viz-a') => act(() => {
    const cell = vizElement(vizId).querySelectorAll('tbody tr')[row].firstElementChild;
    fireEvent.contextMenu(cell, { clientX: 40, clientY: 50 });
});

const menuLayer = () => document.querySelector('[data-ts-headless-menu]') as HTMLElement;

describe('useHeadlessLiveboard', () => {
    it('creates the Liveboard on the first render, keeps it, and renders it once', () => {
        const refs: React.MutableRefObject<HeadlessLiveboardEmbed>[] = [];
        const { rerender, unmount } = render(<Liveboard id="lb-1" onRef={(ref) => refs.push(ref)} />);
        const embed = refs[0].current;
        expect(embed).toBeInstanceOf(HeadlessLiveboardEmbed);
        expect(created).toEqual([embed]);
        expect(embed.getViz('viz-a').parentKey).toBe('lb-1');

        rerender(<Liveboard id="lb-1" onRef={(ref) => refs.push(ref)} />);
        expect(refs[1]).toBe(refs[0]);
        expect(refs[1].current).toBe(embed);

        const destroy = jest.spyOn(embed, 'destroy');
        unmount();
        expect(destroy).toHaveBeenCalled();
    });

    it('creates another Liveboard for a new liveboardId and destroys the old one', () => {
        const refs: React.MutableRefObject<HeadlessLiveboardEmbed>[] = [];
        const { rerender } = render(<Liveboard id="lb-1" onRef={(ref) => refs.push(ref)} />);
        const first = refs[0].current;
        const destroy = jest.spyOn(first, 'destroy');
        rerender(<Liveboard id="lb-2" onRef={(ref) => refs.push(ref)} />);
        expect(refs[1].current).not.toBe(first);
        expect(refs[1].current.getViz('viz-a').parentKey).toBe('lb-2');
        expect(destroy).toHaveBeenCalled();
        expect(created).toHaveLength(2);
    });

    it('uses the parentKey it is given', () => {
        const refs: React.MutableRefObject<HeadlessLiveboardEmbed>[] = [];
        render(<Liveboard id="lb-1" config={{ parentKey: 'sales-west' }} onRef={(ref) => refs.push(ref)} />);
        expect(refs[0].current.getViz('viz-a').parentKey).toBe('sales-west');
    });

    it('throws when two Liveboards on the page have the same parentKey', () => {
        const error = renderError(
            <>
                <Liveboard id="lb-1" config={{ parentKey: 'sales' }} />
                <Liveboard id="lb-2" config={{ parentKey: 'sales' }} />
            </>,
        );
        expect(error).toEqual(new Error('useHeadlessLiveboard: another Liveboard on the page already has parentKey "sales"'));
    });

    it('lets a later Liveboard take a parentKey once the first is gone', () => {
        const { rerender } = render(<Liveboard key="a" id="lb-1" config={{ parentKey: 'sales' }} />);
        rerender(<Liveboard key="b" id="lb-2" config={{ parentKey: 'sales' }} />);
        expect(created).toHaveLength(2);
    });
});

describe('HeadlessViz', () => {
    describe('finding its Liveboard', () => {
        it('uses the only Liveboard on the page, even one rendered after it', () => {
            const refs: React.MutableRefObject<HeadlessLiveboardEmbed>[] = [];
            const vizRef = React.createRef<VizHandle>();
            render(
                <>
                    <HeadlessViz vizId="viz-a" ref={vizRef} />
                    <Liveboard id="lb-1" onRef={(ref) => refs.push(ref)} />
                </>,
            );
            expect(vizRef.current).toBe(refs[0].current.getViz('viz-a'));
        });

        it('uses its own parentKey, then the provider\'s', () => {
            const refs: Record<string, HeadlessLiveboardEmbed> = {};
            const own = React.createRef<VizHandle>();
            const inherited = React.createRef<VizHandle>();
            render(
                <>
                    <Liveboard id="lb-1" onRef={(ref) => { refs.east = ref.current; }} config={{ parentKey: 'east' }} />
                    <Liveboard id="lb-2" onRef={(ref) => { refs.west = ref.current; }} config={{ parentKey: 'west' }} />
                    <HeadlessLiveboardProvider parentKey="west">
                        <HeadlessLiveboardProvider>
                            <HeadlessViz vizId="viz-a" ref={inherited} />
                        </HeadlessLiveboardProvider>
                        <HeadlessViz vizId="viz-b" parentKey="east" ref={own} />
                    </HeadlessLiveboardProvider>
                </>,
            );
            expect(inherited.current.parentKey).toBe('west');
            expect(own.current.parentKey).toBe('east');
            expect(own.current).toBe(refs.east.getViz('viz-b'));
        });

        it('throws PARENT_KEY_NOT_FOUND for a parentKey no Liveboard has', () => {
            const error = renderError(
                <>
                    <Liveboard id="lb-1" />
                    <HeadlessViz vizId="viz-a" parentKey="missing" />
                </>,
            );
            expect(error).toEqual(expect.objectContaining({
                code: EmbedErrorCodes.PARENT_KEY_NOT_FOUND, errorType: 'VALIDATION_ERROR',
            }));
            expect(error.message).toContain('"missing"');
        });

        it('throws when there are several Liveboards and no parentKey, or none at all', () => {
            const several = renderError(
                <>
                    <Liveboard id="lb-1" />
                    <Liveboard id="lb-2" />
                    <HeadlessViz vizId="viz-a" />
                </>,
            );
            expect(several.message).toBe('HeadlessViz: several Liveboards are on the page; set parentKey');
            cleanup();
            const none = renderError(<HeadlessViz vizId="viz-a" />);
            expect(none.message).toBe('HeadlessViz: no useHeadlessLiveboard on the page');
        });
    });

    describe('drawing', () => {
        const setup = (viz: React.ReactElement, providerProps = {}) => {
            let embed: HeadlessLiveboardEmbed;
            const utils = render(
                <Liveboard id="lb-1" onRef={(ref) => { embed = ref.current; }}>
                    <HeadlessLiveboardProvider {...providerProps}>{viz}</HeadlessLiveboardProvider>
                </Liveboard>,
            );
            return { ...utils, embed };
        };

        it('draws ThoughtSpot\'s chart with loading, updating and error overlays', () => {
            const { embed } = setup(
                <HeadlessViz
                    vizId="viz-a"
                    className="tile"
                    style={{ height: 300 }}
                    renderLoading={() => <span>loading…</span>}
                    renderUpdating={() => <span>updating…</span>}
                    renderError={({ error, vizHandle }) => <span>{`${vizHandle.vizId}: ${error.code}`}</span>}
                />,
            );
            const element = vizElement();
            expect(element).toHaveClass('tile');
            expect(element).toHaveStyle({ height: '300px', position: 'relative' });
            expect(element).toHaveAttribute('data-ts-status', 'loading');
            expect(screen.getByText('loading…')).toBeInTheDocument();

            sendData(embed, 'viz-a');
            expect(element).toHaveAttribute('data-ts-status', 'ready');
            expect(element.querySelectorAll('tbody tr')).toHaveLength(2);
            expect(element.querySelector('[data-ts-headless-overlay]')).toBeNull();

            fire(embed, EmbedEvent.VizesImpacted, { vizIds: ['viz-a'] });
            expect(screen.getByText('updating…')).toBeInTheDocument();

            fire(embed, EmbedEvent.Error, { vizId: 'viz-a', code: EmbedErrorCodes.VIZ_ACCESS_DENIED, message: 'no access' });
            expect(element).toHaveAttribute('data-ts-status', 'error');
            expect(screen.getByText(`viz-a: ${EmbedErrorCodes.VIZ_ACCESS_DENIED}`)).toBeInTheDocument();
        });

        it('takes render props from the closest provider, and its own props first', () => {
            let embed: HeadlessLiveboardEmbed;
            render(
                <Liveboard id="lb-1" onRef={(ref) => { embed = ref.current; }}>
                    <HeadlessLiveboardProvider
                        renderLoading={() => <span>outer loading</span>}
                        renderUpdating={() => <span>outer updating</span>}
                    >
                        <HeadlessLiveboardProvider renderLoading={() => <span>inner loading</span>}>
                            <HeadlessViz vizId="viz-a" />
                            <HeadlessViz vizId="viz-b" renderLoading={() => <span>own loading</span>} />
                        </HeadlessLiveboardProvider>
                    </HeadlessLiveboardProvider>
                </Liveboard>,
            );
            expect(vizElement('viz-a')).toHaveTextContent('inner loading');
            expect(vizElement('viz-b')).toHaveTextContent('own loading');
            sendData(embed, 'viz-a');
            fire(embed, EmbedEvent.VizesImpacted, { vizIds: ['viz-a'] });
            expect(vizElement('viz-a')).toHaveTextContent('outer updating');
        });

        it('draws with renderChart, and keeps ThoughtSpot\'s chart when it returns undefined', () => {
            const charts: Chart[] = [];
            const vizRef = React.createRef<VizHandle>();
            const { embed } = setup(
                <>
                    <HeadlessViz
                        vizId="viz-a"
                        ref={vizRef}
                        renderChart={(chart) => {
                            charts.push(chart);
                            return <ul>{chart.data.rows.map((row) => <li key={String(row[0])}>{row[0]}</li>)}</ul>;
                        }}
                    />
                    <HeadlessViz vizId="viz-b" renderChart={() => undefined} />
                </>,
            );
            sendData(embed, 'viz-a');
            sendData(embed, 'viz-b');
            const element = vizElement('viz-a');
            expect(element.querySelector('li:last-child')).toHaveTextContent('black');
            expect(element.querySelector('table')).toBeNull();
            expect(element.firstElementChild).toHaveStyle({ visibility: 'hidden' });
            const chart = charts[charts.length - 1];
            expect(chart.status).toBe('ready');
            expect(chart.vizHandle).toBe(vizRef.current);
            expect(chart.data.vizName).toBe('Viz viz-a');

            fire(embed, EmbedEvent.VizesImpacted, { vizIds: ['viz-a'] });
            expect(charts[charts.length - 1].status).toBe('updating');

            expect(vizElement('viz-b').querySelector('table')).not.toBeNull();
        });

        it('reports point clicks, double-clicks and hovers with the latest handlers', () => {
            const first = jest.fn();
            const second = jest.fn();
            const onVizPointDoubleClick = jest.fn();
            const onVizPointHover = jest.fn();
            let embed: HeadlessLiveboardEmbed;
            const ui = (onVizPointClick: (event: VizPointEvent) => void) => (
                <Liveboard id="lb-1" onRef={(ref) => { embed = ref.current; }}>
                    <HeadlessViz
                        vizId="viz-a"
                        onVizPointClick={onVizPointClick}
                        onVizPointDoubleClick={onVizPointDoubleClick}
                        onVizPointHover={onVizPointHover}
                    />
                </Liveboard>
            );
            const { rerender } = render(ui(first));
            sendData(embed, 'viz-a');
            rerender(ui(second));
            const cell = vizElement().querySelector('tbody td');
            act(() => {
                fireEvent.click(cell);
                fireEvent.doubleClick(cell);
                fireEvent.mouseOver(cell);
            });
            expect(first).not.toHaveBeenCalled();
            expect(second).toHaveBeenCalledWith(expect.objectContaining({ vizId: 'viz-a', parentKey: 'lb-1' }));
            expect(onVizPointDoubleClick).toHaveBeenCalled();
            expect(onVizPointHover).toHaveBeenCalledWith(expect.objectContaining({ vizId: 'viz-a' }));
        });

        it('starts over when its vizId changes', () => {
            let embed: HeadlessLiveboardEmbed;
            const ui = (vizId: string) => (
                <Liveboard id="lb-1" onRef={(ref) => { embed = ref.current; }}>
                    <HeadlessViz vizId={vizId} />
                </Liveboard>
            );
            const { rerender } = render(ui('viz-a'));
            sendData(embed, 'viz-a');
            rerender(ui('viz-b'));
            expect(vizElement('viz-b')).toHaveAttribute('data-ts-status', 'loading');
            expect(vizElement('viz-b').querySelector('table')).toBeNull();
        });
    });

    describe('point menu', () => {
        const menus: Menu[] = [];
        const renderContextMenu = (menu: Menu) => {
            menus.push(menu);
            return (
                <div>
                    <span>{menu.open ? 'menu open' : 'menu closed'}</span>
                    <button type="button" onClick={menu.close}>close</button>
                </div>
            );
        };

        const setup = (props: Partial<React.ComponentProps<typeof HeadlessViz>> = {}) => {
            let embed: HeadlessLiveboardEmbed;
            const vizRef = React.createRef<VizHandle>();
            render(
                <Liveboard id="lb-1" onRef={(ref) => { embed = ref.current; }}>
                    <HeadlessViz vizId="viz-a" ref={vizRef} renderContextMenu={renderContextMenu} {...props} />
                </Liveboard>,
            );
            sendData(embed, 'viz-a');
            return { embed, vizRef };
        };

        beforeEach(() => {
            menus.length = 0;
        });

        it('opens on right-click with the actions that apply, in a fixed layer', () => {
            const onVizPointRightClick = jest.fn();
            const { vizRef } = setup({ onVizPointRightClick });
            rightClickRow(1);
            expect(onVizPointRightClick).toHaveBeenCalled();
            expect(screen.getByText('menu open')).toBeInTheDocument();
            const menu = menus[menus.length - 1];
            expect(menu.vizHandle).toBe(vizRef.current);
            expect(menu.eventData.clickedPoint.selectedAttributes[0].value).toBe('black');
            expect(menu.enabledActions).toEqual({
                drillDownOnVizPoint: true,
                getUnderlyingDataOnVizPoint: true,
                filterOnVizPoint: true,
                clearVizPointFilter: false,
                includeOnlyOnVizPoint: true,
                excludeOnVizPoint: true,
                reset: false,
            });
            expect(menuLayer()).toHaveStyle({ position: 'fixed', left: '40px', top: '50px' });
            expect(vizRef.current.getSelectedPoint().clickedPoint.selectedAttributes[0].value).toBe('black');
        });

        it('closes on Escape and renders the menu once more with open false', () => {
            setup();
            rightClickRow();
            act(() => {
                fireEvent.keyDown(document, { key: 'Enter' });
            });
            expect(screen.getByText('menu open')).toBeInTheDocument();
            const before = menus.length;
            act(() => {
                fireEvent.keyDown(document, { key: 'Escape' });
            });
            expect(screen.getByText('menu closed')).toBeInTheDocument();
            expect(menus.length).toBe(before + 1);
            expect(menus[menus.length - 1].open).toBe(false);
            act(() => {
                menus[menus.length - 1].close();
                fireEvent.keyDown(document, { key: 'Escape' });
            });
            expect(menus.length).toBe(before + 1);
        });

        it('closes on a pointerdown outside it, not inside', () => {
            setup();
            rightClickRow();
            act(() => {
                fireEvent.pointerDown(screen.getByText('menu open'));
            });
            expect(screen.getByText('menu open')).toBeInTheDocument();
            act(() => {
                fireEvent.pointerDown(document.body);
            });
            expect(screen.getByText('menu closed')).toBeInTheDocument();
        });

        it('closes with close()', () => {
            setup();
            rightClickRow();
            act(() => {
                fireEvent.click(screen.getByText('close'));
            });
            expect(screen.getByText('menu closed')).toBeInTheDocument();
        });

        it('closes when a method changes the chart', () => {
            const { vizRef } = setup();
            rightClickRow();
            act(() => {
                vizRef.current.filterOnVizPoint().catch(() => undefined);
            });
            expect(screen.getByText('menu closed')).toBeInTheDocument();
        });

        it('removes the layer when the closed menu renders nothing', () => {
            setup({ renderContextMenu: (menu) => (menu.open ? <span>menu open</span> : null) });
            rightClickRow();
            expect(menuLayer()).not.toBeNull();
            act(() => {
                fireEvent.keyDown(document, { key: 'Escape' });
            });
            expect(menuLayer()).toBeNull();
        });

        it('does not open when the right-click is prevented, or without renderContextMenu', () => {
            setup({ onVizPointRightClick: (event) => event.preventDefault() });
            rightClickRow();
            expect(menus).toEqual([]);
            cleanup();

            const onVizPointRightClick = jest.fn();
            setup({ renderContextMenu: undefined, onVizPointRightClick });
            rightClickRow();
            expect(onVizPointRightClick).toHaveBeenCalled();
            expect(menuLayer()).toBeNull();
        });

        it('opens from renderChart with openMenu on a row', () => {
            const { vizRef } = setup({
                renderChart: ({ data, openMenu }) => (
                    <button type="button" onClick={() => openMenu({ row: data.rows[0], clientX: 5, clientY: 6 })}>
                        open menu
                    </button>
                ),
            });
            act(() => {
                fireEvent.click(screen.getByText('open menu'));
            });
            expect(screen.getByText('menu open')).toBeInTheDocument();
            expect(vizRef.current.getSelectedPoint().clickedPoint.selectedAttributes[0].value).toBe('almond');
            expect(menus[menus.length - 1].eventData).toEqual(expect.objectContaining({ clientX: 5, clientY: 6 }));
        });
    });
});
