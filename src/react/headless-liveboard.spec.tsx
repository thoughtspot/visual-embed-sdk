import React from 'react';
import '@testing-library/jest-dom/extend-expect';
import {
    act, cleanup, fireEvent, render, screen,
} from '@testing-library/react';
import * as auth from '../auth';
import { HeadlessLiveboardEmbed } from '../embed/headless-liveboard';
import { ERROR_MESSAGE } from '../errors';
import { AuthType, EmbedEvent, init } from '../index';
import {
    HeadlessContextMenu,
    HeadlessLiveboardProvider,
    HeadlessLiveboardProviderProps,
    HeadlessViz,
    HeadlessVizChart,
    HeadlessVizProps,
    useHeadlessLiveboard,
} from './index';

// The channel mocked in jest-setup answers at once, which runs React's queued
// work in the middle of a render. Without a channel, React uses timers.
jest.mock('scheduler', () => {
    const channel = global.MessageChannel;
    global.MessageChannel = undefined;
    const scheduler = jest.requireActual('scheduler');
    global.MessageChannel = channel;
    return scheduler;
});

const clickedPoint = { tuple: [{ columnId: 'color', value: 'red' }] };

let liveboard: HeadlessLiveboardEmbed;

const send = (event: EmbedEvent, data: unknown) => act(async () => {
    (liveboard as any).executeCallbacks(event, { data });
});
const sendData = (vizId: string, value = 'red') => send(EmbedEvent.HeadlessVizData, {
    vizId,
    columns: [{ id: 'color', name: 'Color', type: 'ATTRIBUTE' }],
    queryData: [{ data: { columns: ['color'], dataValue: [[value]] } }],
});

type PageProps = {
    provider?: Partial<HeadlessLiveboardProviderProps>;
    viz?: Partial<HeadlessVizProps>;
    config?: Parameters<typeof useHeadlessLiveboard>[1];
};

const OpenMenuButton = ({ rows, openMenu }: HeadlessVizChart) => (
    <button onClick={(e) => openMenu({ clickedPoint, clientX: e.clientX, clientY: e.clientY })}>
        {`chart ${rows[0][0]}`}
    </button>
);

function Page({ provider, viz, config }: PageProps) {
    liveboard = useHeadlessLiveboard('lb-1', config);
    return (
        <HeadlessLiveboardProvider liveboard={liveboard} {...provider}>
            <section>
                <HeadlessViz
                    vizId="viz-a"
                    className="revenue"
                    renderChart={(chart) => <OpenMenuButton {...chart} />}
                    {...viz}
                />
            </section>
        </HeadlessLiveboardProvider>
    );
}

const renderPage = async (props: PageProps = {}) => {
    let page: ReturnType<typeof render>;
    await act(async () => {
        page = render(<Page {...props} />);
    });
    await send(EmbedEvent.LiveboardRendered, {});
    return page;
};

const vizElement = () => document.querySelector('.revenue') as HTMLElement;
const hiddenFrames = () => document.querySelectorAll('iframe');

beforeAll(() => {
    init({ thoughtSpotHost: 'localhost', authType: AuthType.None });
    jest.spyOn(auth, 'postLoginService').mockImplementation(() => Promise.resolve(undefined));
    (window as any).IntersectionObserver = jest.fn(() => ({
        observe: jest.fn(), unobserve: jest.fn(), disconnect: jest.fn(),
    }));
});

afterEach(cleanup);

describe('useHeadlessLiveboard', () => {
    it('keeps one Liveboard while the options are equal, and removes it on unmount', async () => {
        const page = await renderPage({ config: { vizIds: ['viz-a'] } });
        const first = liveboard;
        expect(hiddenFrames()).toHaveLength(1);

        await act(async () => page.rerender(<Page config={{ vizIds: ['viz-a'] }} />));
        expect(liveboard).toBe(first);

        await act(async () => page.rerender(<Page config={{ vizIds: ['viz-b'] }} />));
        expect(liveboard).not.toBe(first);
        expect(hiddenFrames()).toHaveLength(1);

        page.unmount();
        expect(hiddenFrames()).toHaveLength(0);
    });
});

describe('HeadlessViz', () => {
    const ui = {
        renderLoading: () => <p>loading</p>,
        renderUpdating: () => <p>updating</p>,
        renderError: ({ error }: { error: Error }) => <p>{error.message}</p>,
    };

    it('shows the provider\'s UI for each status, over the last data', async () => {
        await renderPage({ provider: ui });
        expect(vizElement()).toHaveTextContent(/^loading$/);
        expect(vizElement()).toHaveAttribute('data-ts-viz-id', 'viz-a');

        await sendData('viz-a');
        expect(vizElement()).toHaveTextContent(/^chart red$/);
        expect(vizElement()).toHaveAttribute('data-ts-status', 'ready');

        await send(EmbedEvent.VizesImpacted, { vizIds: ['viz-a'] });
        expect(vizElement()).toHaveTextContent('chart redupdating');

        await send(EmbedEvent.Error, { vizId: 'viz-a', error: 'No access' });
        expect(vizElement()).toHaveTextContent('chart redNo access');

        await sendData('viz-a', 'blue');
        expect(vizElement()).toHaveTextContent(/^chart blue$/);
    });

    it('prefers its own UI to the provider\'s', async () => {
        await renderPage({ provider: ui, viz: { renderLoading: () => <p>own loader</p> } });
        expect(vizElement()).toHaveTextContent(/^own loader$/);
    });

    it('forgets the old data when it shows another visualization', async () => {
        const page = await renderPage({ provider: ui });
        await sendData('viz-a');
        await act(async () => page.rerender(<Page provider={ui} viz={{ vizId: 'viz-b' }} />));
        expect(vizElement()).toHaveTextContent(/^loading$/);
        expect(vizElement()).toHaveAttribute('data-ts-viz-id', 'viz-b');
        await sendData('viz-a', 'late');
        expect(vizElement()).toHaveTextContent(/^loading$/);
    });

    it('lets the SDK draw the chart when there is no renderChart', async () => {
        await renderPage({ viz: { renderChart: undefined, chartUrl: 'https://charts.example.com/' } });
        await sendData('viz-a');
        expect(vizElement().querySelector('iframe').src).toBe('https://charts.example.com/');
    });

    it('needs a provider or its own Liveboard', () => {
        jest.spyOn(console, 'error').mockImplementationOnce(() => undefined)
            .mockImplementationOnce(() => undefined);
        expect(() => render(<HeadlessViz vizId="viz-a" />)).toThrow(
            ERROR_MESSAGE.HEADLESS_PROVIDER_MISSING,
        );
        expect(() => render(<HeadlessViz vizId="viz-a" liveboard={null} />)).not.toThrow();
    });
});

describe('right-click menu', () => {
    const Menu = ({ menu }: { menu: HeadlessContextMenu }) => (
        <div data-testid="menu">
            <button onClick={() => menu.crossFilter()}>Filter</button>
            <button onClick={() => menu.drillDown('size')}>Drill</button>
            <button onClick={() => menu.getDrillColumns()}>Columns</button>
            <button onClick={() => menu.getUnderlyingData({ maxRows: 5 })}>Rows</button>
            <button onClick={() => menu.removeCrossFilter()}>Unfilter</button>
            <button onClick={() => menu.reset()}>Reset</button>
        </div>
    );
    const renderContextMenu = (menu: HeadlessContextMenu) => <Menu menu={menu} />;
    const target = {
        vizId: 'viz-a', clickedPoint, clientX: 30, clientY: 40,
    };
    const rightClick = (at = { clientX: 30, clientY: 40 }) => {
        fireEvent.click(screen.getByText('chart red'), at);
    };
    const renderWithMenu = async (props: PageProps = {}) => {
        const page = await renderPage({ provider: { renderContextMenu }, ...props });
        await sendData('viz-a');
        return page;
    };

    it('opens at the click, selects the point, and closes on Escape or outside', async () => {
        await renderWithMenu();
        rightClick();
        const place = screen.getByTestId('menu').parentElement;
        expect(place).toHaveStyle({ position: 'fixed', left: '30px', top: '40px' });
        expect(place).toHaveFocus();
        expect(liveboard.getSelectedPoint()).toEqual({ vizId: 'viz-a', clickedPoint });

        fireEvent(screen.getByText('Filter'), new Event('pointerdown', { bubbles: true }));
        expect(screen.getByTestId('menu')).toBeInTheDocument();
        fireEvent.keyDown(document, { key: 'Escape' });
        expect(screen.queryByTestId('menu')).toBeNull();

        rightClick();
        fireEvent(document.body, new Event('pointerdown', { bubbles: true }));
        expect(screen.queryByTestId('menu')).toBeNull();
    });

    it('stays on screen near an edge', async () => {
        const size = { width: 200, height: 100 };
        const rect = jest.spyOn(HTMLElement.prototype, 'getBoundingClientRect')
            .mockReturnValue({ left: 0, top: 0, ...size } as DOMRect);
        await renderWithMenu();
        rightClick({ clientX: window.innerWidth - 5, clientY: window.innerHeight - 5 });
        expect(screen.getByTestId('menu').parentElement).toHaveStyle({
            left: `${window.innerWidth - size.width - 8}px`,
            top: `${window.innerHeight - size.height - 8}px`,
        });
        rect.mockRestore();
    });

    it.each([
        ['Filter', 'crossFilter', [target]],
        ['Drill', 'drillDown', ['size', target]],
        ['Rows', 'getUnderlyingData', [{ ...target, maxRows: 5 }]],
        ['Unfilter', 'removeCrossFilter', [target]],
        ['Reset', 'resetViz', ['viz-a']],
    ])('%s runs on the clicked point and closes the menu', async (label, method, args) => {
        await renderWithMenu();
        const action = jest.spyOn(liveboard as any, method).mockResolvedValue(undefined);
        rightClick();
        fireEvent.click(screen.getByText(label));
        expect(action).toHaveBeenCalledWith(...args);
        expect(screen.queryByTestId('menu')).toBeNull();
    });

    it('stays open while it gets the drill columns', async () => {
        await renderWithMenu();
        const getColumns = jest.spyOn(liveboard, 'getDrillColumns').mockResolvedValue([]);
        rightClick();
        fireEvent.click(screen.getByText('Columns'));
        expect(getColumns).toHaveBeenCalledWith('viz-a');
        expect(screen.getByTestId('menu')).toBeInTheDocument();
    });

    it('gives way to the visualization\'s own menu or handler', async () => {
        const page = await renderWithMenu({
            viz: { renderContextMenu: () => <p>own menu</p> },
        });
        rightClick();
        expect(screen.getByText('own menu')).toBeInTheDocument();
        expect(screen.queryByTestId('menu')).toBeNull();
        fireEvent.keyDown(document, { key: 'Escape' });

        const onContextMenu = jest.fn();
        await act(async () => page.rerender(
            <Page provider={{ renderContextMenu }} viz={{ onContextMenu }} />,
        ));
        rightClick();
        expect(onContextMenu).toHaveBeenCalledWith(target);
        expect(screen.queryByTestId('menu')).toBeNull();
    });
});
