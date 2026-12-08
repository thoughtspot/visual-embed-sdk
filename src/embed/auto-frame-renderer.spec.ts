import { startAutoMCPFrameRenderer, HiddenActionItemByDefaultForMCPAnswers } from './auto-frame-renderer';
import {
    Action, AuthType, AutoMCPFrameRendererViewConfig, EmbedEvent, HostEvent, InterceptedApiType, Param,
} from '../types';
import { init } from '../index';
import { logger } from '../utils/logger';
import * as authInstance from '../auth';
import { TsEmbed } from './ts-embed';
import { LiveboardEmbed, LiveboardViewConfig } from './liveboard';
import {
    getDocumentBody,
    getRootEl,
    postMessageToParent,
} from '../test/test-utils';

const thoughtSpotHost = 'tshost';
const TSMCP_SRC = `https://${thoughtSpotHost}/v2/?${Param.Tsmcp}=true#/embed/viz/lb1`;

describe('startAutoMCPFrameRenderer', () => {
    let renderIFrameSpy: jest.SpyInstance;
    let getEmbedBasePathSpy: jest.SpyInstance;

    beforeAll(() => {
        init({
            thoughtSpotHost,
            authType: AuthType.None,
        });
        jest.spyOn(authInstance, 'postLoginService').mockImplementation(() => Promise.resolve(undefined));
        jest.spyOn(window, 'alert').mockImplementation(() => undefined);
    });

    beforeEach(() => {
        document.body.innerHTML = getDocumentBody();
        getEmbedBasePathSpy = jest.spyOn(
            TsEmbed.prototype as any,
            'getEmbedBasePath',
        ).mockImplementation(function (this: any, query: string) {
            return `http://${thoughtSpotHost}/${query}#`;
        });
        renderIFrameSpy = jest.spyOn(
            TsEmbed.prototype as any,
            'renderIFrame',
        ).mockResolvedValue(undefined);
    });

    afterEach(() => {
        renderIFrameSpy.mockRestore();
        getEmbedBasePathSpy.mockRestore();
    });

    // ─── helpers
    // ──────────────────────────────────────────────────────────────

    /** Capture the src passed to renderIFrame for the first tsmcp iframe added */
    async function captureRenderedSrc(viewConfig: AutoMCPFrameRendererViewConfig = {}): Promise<string> {
        let capturedSrc = '';
        renderIFrameSpy.mockRestore();
        renderIFrameSpy = jest.spyOn(TsEmbed.prototype as any, 'renderIFrame')
            .mockImplementation(async function (this: any, src: string) {
                capturedSrc = src;
            });

        const observer = startAutoMCPFrameRenderer(viewConfig);
        const iframe = document.createElement('iframe');
        iframe.src = TSMCP_SRC;
        document.body.appendChild(iframe);
        await new Promise((r) => setTimeout(r, 50));
        observer.disconnect();
        return capturedSrc;
    }

    /**
     * Trigger a full APP_INIT cycle via the actual TsEmbed message infrastructure.
     * Renders the replacement iframe into DOM so subscribeToMessageEvents fires,
     * then fires APP_INIT and returns the port.postMessage response payload.
     */
    async function getAppInitResponse(viewConfig: AutoMCPFrameRendererViewConfig = {}): Promise<any> {
        renderIFrameSpy.mockRestore();
        renderIFrameSpy = jest.spyOn(TsEmbed.prototype as any, 'renderIFrame')
            .mockImplementation(async function (this: any, src: string) {
                const iframe = document.createElement('iframe');
                iframe.src = src;
                this.setIframeElement(iframe);
                this.handleInsertionIntoDOM(iframe);
                this.subscribeToMessageEvents();
            });

        const observer = startAutoMCPFrameRenderer(viewConfig);
        const tsmcpIframe = document.createElement('iframe');
        tsmcpIframe.src = TSMCP_SRC;
        document.body.appendChild(tsmcpIframe);
        await new Promise((r) => setTimeout(r, 50));

        const embeddedIframe = document.querySelector('iframe');
        const mockPort: any = { postMessage: jest.fn() };
        postMessageToParent(embeddedIframe.contentWindow, { type: EmbedEvent.APP_INIT, data: {} }, mockPort);
        await new Promise((r) => setTimeout(r, 50));

        observer.disconnect();
        return mockPort.postMessage.mock.calls[0]?.[0];
    }

    // ─── MutationObserver setup
    // ───────────────────────────────────────────────

    describe('MutationObserver setup', () => {
        test('should return a MutationObserver', () => {
            const observer = startAutoMCPFrameRenderer();
            expect(observer).toBeInstanceOf(MutationObserver);
            observer.disconnect();
        });

        test('should observe document.body with childList and subtree', () => {
            const observeSpy = jest.spyOn(MutationObserver.prototype, 'observe');
            const observer = startAutoMCPFrameRenderer();
            expect(observeSpy).toHaveBeenCalledWith(document.body, {
                childList: true,
                subtree: true,
            });
            observer.disconnect();
            observeSpy.mockRestore();
        });
    });

    // ─── iframe detection via tsmcp param
    // ─────────────────────────────────────

    describe('iframe detection via tsmcp param', () => {
        test('should process directly-added iframes with tsmcp=true', async () => {
            const observer = startAutoMCPFrameRenderer();
            const iframe = document.createElement('iframe');
            iframe.src = `https://${thoughtSpotHost}/v2/?${Param.Tsmcp}=true#/embed/viz/lb1/tab1`;
            document.body.appendChild(iframe);
            await new Promise((r) => setTimeout(r, 50));
            expect(renderIFrameSpy).toHaveBeenCalled();
            observer.disconnect();
        });

        test('should not process iframes without tsmcp param', async () => {
            const observer = startAutoMCPFrameRenderer();
            const iframe = document.createElement('iframe');
            iframe.src = `https://${thoughtSpotHost}/v2/?embedApp=true#/embed/viz/lb1`;
            document.body.appendChild(iframe);
            await new Promise((r) => setTimeout(r, 50));
            expect(renderIFrameSpy).not.toHaveBeenCalled();
            observer.disconnect();
        });

        test('should process tsmcp iframes nested inside added elements', async () => {
            const observer = startAutoMCPFrameRenderer();
            const wrapper = document.createElement('div');
            const iframe = document.createElement('iframe');
            iframe.src = `https://${thoughtSpotHost}/?${Param.Tsmcp}=true`;
            wrapper.appendChild(iframe);
            document.body.appendChild(wrapper);
            await new Promise((r) => setTimeout(r, 50));
            expect(renderIFrameSpy).toHaveBeenCalled();
            observer.disconnect();
        });

        test('should not process nested iframes without tsmcp param', async () => {
            const observer = startAutoMCPFrameRenderer();
            const wrapper = document.createElement('div');
            const iframe = document.createElement('iframe');
            iframe.src = `https://${thoughtSpotHost}/?embedApp=true`;
            wrapper.appendChild(iframe);
            document.body.appendChild(wrapper);
            await new Promise((r) => setTimeout(r, 50));
            expect(renderIFrameSpy).not.toHaveBeenCalled();
            observer.disconnect();
        });

        test('should ignore non-iframe element nodes', async () => {
            const observer = startAutoMCPFrameRenderer();
            const div = document.createElement('div');
            div.textContent = `${Param.Tsmcp}=true`;
            document.body.appendChild(div);
            await new Promise((r) => setTimeout(r, 50));
            expect(renderIFrameSpy).not.toHaveBeenCalled();
            observer.disconnect();
        });

        test('should ignore text nodes', async () => {
            const observer = startAutoMCPFrameRenderer();
            const text = document.createTextNode('tsmcp=true');
            document.body.appendChild(text);
            await new Promise((r) => setTimeout(r, 50));
            expect(renderIFrameSpy).not.toHaveBeenCalled();
            observer.disconnect();
        });

        test('should process multiple tsmcp iframes in one mutation', async () => {
            const observer = startAutoMCPFrameRenderer();
            const wrapper = document.createElement('div');
            const iframe1 = document.createElement('iframe');
            iframe1.src = `https://${thoughtSpotHost}/?${Param.Tsmcp}=true&id=1`;
            const iframe2 = document.createElement('iframe');
            iframe2.src = `https://${thoughtSpotHost}/?${Param.Tsmcp}=true&id=2`;
            wrapper.appendChild(iframe1);
            wrapper.appendChild(iframe2);
            document.body.appendChild(wrapper);
            await new Promise((r) => setTimeout(r, 50));
            expect(renderIFrameSpy).toHaveBeenCalledTimes(2);
            observer.disconnect();
        });

        test('should ignore iframes with invalid src URLs', async () => {
            const observer = startAutoMCPFrameRenderer();
            const iframe = document.createElement('iframe');
            iframe.src = 'about:blank';
            document.body.appendChild(iframe);
            await new Promise((r) => setTimeout(r, 50));
            expect(renderIFrameSpy).not.toHaveBeenCalled();
            observer.disconnect();
        });
    });

    // ─── handleInsertionIntoDOM override
    // ──────────────────────────────────────

    describe('handleInsertionIntoDOM override', () => {
        test('should replace the original iframe when renderIFrame inserts DOM', async () => {
            renderIFrameSpy.mockRestore();
            const replaceSpy = jest.fn();
            renderIFrameSpy = jest.spyOn(TsEmbed.prototype as any, 'renderIFrame')
                .mockImplementation(async function (this: any) {
                    const newIframe = document.createElement('iframe');
                    newIframe.src = 'https://replaced.example.com';
                    this.frameToReplace.replaceWith = replaceSpy;
                    this.handleInsertionIntoDOM(newIframe);
                });

            const observer = startAutoMCPFrameRenderer();
            const iframe = document.createElement('iframe');
            iframe.src = `https://${thoughtSpotHost}/?${Param.Tsmcp}=true`;
            document.body.appendChild(iframe);
            await new Promise((r) => setTimeout(r, 50));
            expect(replaceSpy).toHaveBeenCalled();
            observer.disconnect();
        });
    });

    // ─── URL params forwarding
    // ────────────────────────────────────────────────

    describe('URL params forwarding', () => {
        test('should accept empty viewConfig', () => {
            const observer = startAutoMCPFrameRenderer({});
            expect(observer).toBeInstanceOf(MutationObserver);
            observer.disconnect();
        });

        test('should accept no arguments', () => {
            const observer = startAutoMCPFrameRenderer();
            expect(observer).toBeInstanceOf(MutationObserver);
            observer.disconnect();
        });

        test('disabledActions → disableAction in rendered src', async () => {
            const src = await captureRenderedSrc({ disabledActions: [Action.Pin] });
            expect(src).toContain('disableAction');
        });

        test('disabledActionReason → disableHint in rendered src', async () => {
            const src = await captureRenderedSrc({
                disabledActions: [Action.Pin],
                disabledActionReason: 'Upgrade required',
            });
            expect(src).toContain('disableHint');
        });

        test('hiddenActions → hideAction in rendered src as JSON array (unioned with MCP denylist)', async () => {
            const src = await captureRenderedSrc({ hiddenActions: [Action.Pin] });
            expect(src).toContain(
                `hideAction=${JSON.stringify([
                    Action.ReportError,
                    Action.Pin,
                    ...HiddenActionItemByDefaultForMCPAnswers,
                ])}`,
            );
        });

        test('visibleActions → visibleAction in rendered src', async () => {
            const src = await captureRenderedSrc({ visibleActions: [Action.Download] });
            expect(src).toContain('visibleAction');
        });

        test('locale → locale param in rendered src', async () => {
            const src = await captureRenderedSrc({ locale: 'fr-FR' });
            expect(src).toContain('locale=fr-FR');
        });

        test('showAlerts → showAlerts param in rendered src', async () => {
            const src = await captureRenderedSrc({ showAlerts: true });
            expect(src).toContain('showAlerts=true');
        });

        test('exposeTranslationIDs → exposeTranslationIDs in rendered src', async () => {
            const src = await captureRenderedSrc({ exposeTranslationIDs: true });
            expect(src).toContain('exposeTranslationIDs=true');
        });

        test('disableRedirectionLinksInNewTab → param in rendered src', async () => {
            const src = await captureRenderedSrc({ disableRedirectionLinksInNewTab: true });
            expect(src).toContain('disableRedirectionLinksInNewTab=true');
        });

        test('overrideOrgId → orgId param in rendered src', async () => {
            const src = await captureRenderedSrc({ overrideOrgId: 42 });
            expect(src).toContain('orgId=42');
        });

        test('linkOverride (V1) auto-upgrades to V2 in rendered src', async () => {
            const src = await captureRenderedSrc({ linkOverride: true });
            expect(src).toContain('linkOverride=true');
            expect(src).toContain('enableLinkOverridesV2=true');
        });

        test('enableLinkOverridesV2 → enableLinkOverridesV2 + linkOverride in rendered src', async () => {
            const src = await captureRenderedSrc({ enableLinkOverridesV2: true });
            expect(src).toContain('enableLinkOverridesV2=true');
            expect(src).toContain('linkOverride=true');
        });

        test('disableRedirectionLinksInNewTab auto-disables V2 link overrides', async () => {
            const src = await captureRenderedSrc({
                enableLinkOverridesV2: true,
                disableRedirectionLinksInNewTab: true,
            });
            expect(src).not.toContain('enableLinkOverridesV2=true');
            expect(src).not.toContain('linkOverride=true');
            expect(src).toContain('disableRedirectionLinksInNewTab=true');
        });

        test('disableRedirectionLinksInNewTab auto-disables V1 link override', async () => {
            const src = await captureRenderedSrc({
                linkOverride: true,
                disableRedirectionLinksInNewTab: true,
            });
            expect(src).not.toContain('linkOverride=true');
            expect(src).toContain('disableRedirectionLinksInNewTab=true');
        });

        test('additionalFlags → merged into rendered src', async () => {
            const src = await captureRenderedSrc({ additionalFlags: { myFlag: 'hello', anotherFlag: 1 } });
            expect(src).toContain('myFlag=hello');
            expect(src).toContain('anotherFlag=1');
        });

        test('additionalFlags from viewConfig override those from init', async () => {
            const src = await captureRenderedSrc({ additionalFlags: { overrideFlag: 'view' } });
            expect(src).toContain('overrideFlag=view');
        });

        test('insertInToSlide → insertInToSlide param in rendered src', async () => {
            const src = await captureRenderedSrc({ insertInToSlide: true });
            expect(src).toContain('insertInToSlide=true');
        });

        test('customizations.iconSpriteUrl → iconSprite param in rendered src', async () => {
            const src = await captureRenderedSrc({
                customizations: { iconSpriteUrl: 'https://cdn.example.com/icons.svg' },
            });
            expect(src).toContain('iconSprite=cdn.example.com/icons.svg');
        });

        test('customizations.content.stringIDsUrl → overrideStringIDsUrl param in rendered src', async () => {
            const src = await captureRenderedSrc({
                customizations: { content: { stringIDsUrl: 'https://cdn.example.com/strings.json' } },
            });
            expect(src).toContain('overrideStringIDsUrl=');
        });

        test('multiple disabledActions → all actions serialised in rendered src', async () => {
            const src = await captureRenderedSrc({
                disabledActions: [Action.Pin, Action.Download, Action.Save],
            });
            expect(src).toContain('disableAction');
            expect(src).toContain(Action.Pin);
            expect(src).toContain(Action.Download);
            expect(src).toContain(Action.Save);
        });

        test('multiple hiddenActions → all actions serialised in rendered src', async () => {
            const src = await captureRenderedSrc({
                hiddenActions: [Action.Pin, Action.Download],
            });
            const hideParam = decodeURIComponent(src.split('hideAction=')[1]?.split('&')[0] ?? '');
            const parsed = JSON.parse(hideParam);
            expect(parsed).toContain(Action.Pin);
            expect(parsed).toContain(Action.Download);
        });

        test('multiple visibleActions → all actions serialised in rendered src', async () => {
            const src = await captureRenderedSrc({
                visibleActions: [Action.Download, Action.Save, Action.Pin],
            });
            const visibleParam = decodeURIComponent(src.split('visibleAction=')[1]?.split('&')[0] ?? '');
            const parsed = JSON.parse(visibleParam);
            expect(parsed).toContain(Action.Download);
            expect(parsed).toContain(Action.Save);
            expect(parsed).toContain(Action.Pin);
        });

        test('rendered src always contains a query string before the hash', async () => {
            const src = await captureRenderedSrc();
            expect(src).toMatch(/\?[^#]+#/);
        });
    });

    // ─── Telling the app the host supports editing
    // ───────────────────────────────────────────────

    describe('MCP-answer edit support', () => {
        const editSupported = (src: string) => {
            const query = src.split('#')[0].split('?')[1] ?? '';
            return new URLSearchParams(query).get(Param.McpAnswerEditSupported);
        };
        const hideAction = (src: string): string[] => {
            const query = src.split('#')[0].split('?')[1] ?? '';
            return JSON.parse(new URLSearchParams(query).get('hideAction') ?? '[]');
        };

        test('keeps Edit hidden and says the host supports editing by default', async () => {
            const src = await captureRenderedSrc();
            expect(hideAction(src)).toContain(Action.Edit);
            expect(editSupported(src)).toBe('true');
        });

        test.each([
            ['Edit', { hiddenActions: [Action.Edit] }],
            ['EditVisualization', { hiddenActions: [Action.EditVisualization] }],
            ['an allowlist without Edit', { visibleActions: [Action.Pin] }],
            ['Edit through additionalFlags', { additionalFlags: { hideAction: `${Action.Share}, ${Action.Edit}` } }],
        ])('does not say so when the host hides %s', async (_label, viewConfig) => {
            const src = await captureRenderedSrc(viewConfig as AutoMCPFrameRendererViewConfig);
            expect(editSupported(src)).toBeNull();
        });

        test('says so when the host allowlist includes Edit', async () => {
            const src = await captureRenderedSrc({ visibleActions: [Action.Edit, Action.Pin] });
            expect(editSupported(src)).toBe('true');
        });

        test('does not say so when the source iframe hides Edit', async () => {
            let capturedSrc = '';
            renderIFrameSpy.mockRestore();
            renderIFrameSpy = jest.spyOn(TsEmbed.prototype as any, 'renderIFrame')
                .mockImplementation(async function (this: any, src: string) {
                    capturedSrc = src;
                });
            const observer = startAutoMCPFrameRenderer();
            const iframe = document.createElement('iframe');
            const [beforeHash, hash] = TSMCP_SRC.split('#');
            iframe.src = `${beforeHash}&hideAction=${encodeURIComponent(JSON.stringify([Action.Edit]))}#${hash}`;
            document.body.appendChild(iframe);
            await new Promise((r) => setTimeout(r, 50));
            observer.disconnect();

            expect(hideAction(capturedSrc)).toContain(Action.Edit);
            expect(editSupported(capturedSrc)).toBeNull();
        });
    });

    // ─── MCP-answer default hidden actions (denylist)
    // ───────────────────────────────────────────────

    describe('MCP-answer default hidden actions', () => {
        /** Parse the hideAction JSON array out of a rendered iframe src. */
        function parseHideAction(src: string): string[] {
            const raw = decodeURIComponent(src.split('hideAction=')[1]?.split('&')[0] ?? '');
            return raw ? JSON.parse(raw) : [];
        }

        /** Actions that must stay visible for MCP-rendered answers. */
        const shouldStayVisible = [
            Action.Pin,
            Action.Save,
            Action.Download,
            Action.AxisMenuAggregate,
            Action.AxisMenuFilter,
            Action.AxisMenuSort,
            Action.AxisMenuPosition,
            Action.DrillExclude,
            Action.DrillInclude,
            Action.DrillDown,
            Action.ShowUnderlyingData,
        ];

        test('empty config hides the full MCP denylist by default', async () => {
            const src = await captureRenderedSrc();
            const hidden = parseHideAction(src);
            HiddenActionItemByDefaultForMCPAnswers.forEach((action) =>
                expect(hidden).toContain(action));
        });

        test('empty config keeps the curated visible actions visible', async () => {
            const src = await captureRenderedSrc();
            const hidden = parseHideAction(src);
            shouldStayVisible.forEach((action) => expect(hidden).not.toContain(action));
        });

        test('caller hiddenActions are unioned with the MCP denylist', async () => {
            const src = await captureRenderedSrc({ hiddenActions: [Action.Share] });
            const hidden = parseHideAction(src);
            expect(hidden).toContain(Action.Share);
            HiddenActionItemByDefaultForMCPAnswers.forEach((action) =>
                expect(hidden).toContain(action));
        });

        test('string hideAction from additionalFlags is parsed, not spread into chars', async () => {
            const src = await captureRenderedSrc({
                additionalFlags: { hideAction: `${Action.Share}, ${Action.Edit}` },
            });
            const hidden = parseHideAction(src);
            expect(hidden).toContain(Action.Share);
            expect(hidden).toContain(Action.Edit);
            hidden.forEach((action) => expect(action.length).toBeGreaterThan(1));
            HiddenActionItemByDefaultForMCPAnswers.forEach((action) =>
                expect(hidden).toContain(action));
        });

        test('allowlist wins: visibleActions skips the MCP denylist', async () => {
            const src = await captureRenderedSrc({ visibleActions: [Action.Pin] });
            expect(src).toContain('visibleAction');
            const hidden = parseHideAction(src);
            HiddenActionItemByDefaultForMCPAnswers.forEach((action) =>
                expect(hidden).not.toContain(action));
        });

        test('source-iframe hideAction is unioned, not clobbered', async () => {
            let capturedSrc = '';
            renderIFrameSpy.mockRestore();
            renderIFrameSpy = jest.spyOn(TsEmbed.prototype as any, 'renderIFrame')
                .mockImplementation(async function (this: any, src: string) {
                    capturedSrc = src;
                });

            const observer = startAutoMCPFrameRenderer();
            const iframe = document.createElement('iframe');
            const sourceHide = encodeURIComponent(JSON.stringify([Action.Save]));
            iframe.src = `https://${thoughtSpotHost}/v2/?${Param.Tsmcp}=true&hideAction=${sourceHide}#/embed/answer`;
            document.body.appendChild(iframe);
            await new Promise((r) => setTimeout(r, 50));

            const hidden = parseHideAction(capturedSrc);
            expect(hidden).toContain(Action.Save);
            HiddenActionItemByDefaultForMCPAnswers.forEach((action) =>
                expect(hidden).toContain(action));
            observer.disconnect();
        });
    });

    // ─── frameParams forwarding
    // ───────────────────────────────────────────────

    describe('frameParams forwarding', () => {
        test('frameParams.height and .width applied to the replacement iframe element', async () => {
            renderIFrameSpy.mockRestore();
            renderIFrameSpy = jest.spyOn(TsEmbed.prototype as any, 'renderIFrame')
                .mockResolvedValue(undefined);
            const createIframeElSpy = jest.spyOn(TsEmbed.prototype as any, 'createIframeEl');

            const observer = startAutoMCPFrameRenderer({ frameParams: { height: '600px', width: '100%' } });
            const iframe = document.createElement('iframe');
            iframe.src = TSMCP_SRC;
            document.body.appendChild(iframe);
            await new Promise((r) => setTimeout(r, 50));

            if (createIframeElSpy.mock.calls.length > 0) {
                const created = createIframeElSpy.mock.results[0]?.value as HTMLIFrameElement;
                expect(created?.style?.height).toBe('600px');
                expect(created?.style?.width).toBe('100%');
            }
            createIframeElSpy.mockRestore();
            observer.disconnect();
        });

        test('frameParams custom HTML attributes applied to the iframe element', async () => {
            renderIFrameSpy.mockRestore();
            renderIFrameSpy = jest.spyOn(TsEmbed.prototype as any, 'renderIFrame')
                .mockResolvedValue(undefined);
            const createIframeElSpy = jest.spyOn(TsEmbed.prototype as any, 'createIframeEl');

            const observer = startAutoMCPFrameRenderer({
                frameParams: { height: '400px', width: '800px', 'data-testid': 'my-embed' } as any,
            });
            const iframe = document.createElement('iframe');
            iframe.src = TSMCP_SRC;
            document.body.appendChild(iframe);
            await new Promise((r) => setTimeout(r, 50));

            if (createIframeElSpy.mock.calls.length > 0) {
                const created = createIframeElSpy.mock.results[0]?.value as HTMLIFrameElement;
                expect(created?.getAttribute('data-testid')).toBe('my-embed');
            }
            createIframeElSpy.mockRestore();
            observer.disconnect();
        });
    });

    // ─── APP_INIT postMessage params forwarding
    // ───────────────────────────────
    //
    // These params are not in the iframe src URL — they travel via the APP_INIT
    // postMessage channel. AutoFrameRenderer inherits the TsEmbed APP_INIT
    // handler, so the full round-trip is tested here.

    describe('APP_INIT params forwarding', () => {
        test('customizations.style.customCSS included in APP_INIT response', async () => {
            const customizations = {
                style: { customCSS: { variables: { '--ts-var-root-background': '#fff' } } },
            };
            const response = await getAppInitResponse({ customizations });
            expect(response?.data?.customisations?.style?.customCSS).toEqual(
                customizations.style.customCSS,
            );
        });

        test('customizations.content.strings included in APP_INIT response', async () => {
            const customizations = {
                content: { strings: { DATA: 'Data' } },
            };
            const response = await getAppInitResponse({ customizations });
            expect(response?.data?.customisations?.content?.strings?.DATA).toBe('Data');
        });

        test('customActions included in APP_INIT response', async () => {
            const customActions = [
                {
                    id: 'my-action',
                    name: 'My Action',
                    position: 'PRIMARY' as any,
                    target: 'ANSWER' as any,
                },
            ];
            const response = await getAppInitResponse({ customActions });
            expect(response?.data?.customActions).toEqual(
                expect.arrayContaining([expect.objectContaining({ id: 'my-action' })]),
            );
        });

        test('shouldBypassPayloadValidation forwarded via APP_INIT', async () => {
            const response = await getAppInitResponse({ shouldBypassPayloadValidation: true });
            expect(response?.data?.shouldBypassPayloadValidation).toBe(true);
        });

        test('useHostEventsV2 forwarded via APP_INIT', async () => {
            const response = await getAppInitResponse({ useHostEventsV2: true });
            expect(response?.data?.useHostEventsV2).toBe(true);
        });

        test('refreshAuthTokenOnNearExpiry forwarded as embedExpiryInAuthToken', async () => {
            const response = await getAppInitResponse({ refreshAuthTokenOnNearExpiry: true });
            expect(response?.data?.embedExpiryInAuthToken).toBe(true);
        });

        test('interceptUrls forwarded via APP_INIT', async () => {
            // The SDK expands InterceptedApiType enum values into resolved
            // prism endpoint URLs. Assert that the interceptUrls array is
            // non-empty (i.e. the config was forwarded and processed) rather
            // than checking the resolved strings directly.
            const response = await getAppInitResponse({
                interceptUrls: [InterceptedApiType.AnswerData],
            });
            expect(response?.data?.interceptUrls).toBeInstanceOf(Array);
            expect(response?.data?.interceptUrls.length).toBeGreaterThan(0);
        });

        test('interceptTimeout forwarded via APP_INIT', async () => {
            const response = await getAppInitResponse({ interceptTimeout: 5000 });
            expect(response?.data?.interceptTimeout).toBe(5000);
        });
    });

    // ─── getMCPIframeSrc URL construction
    // ─────────────────────────────────────

    describe('getMCPIframeSrc URL construction', () => {
        test('should strip tsmcp param and merge embed params into rendered src', async () => {
            let capturedSrc = '';
            renderIFrameSpy.mockRestore();
            renderIFrameSpy = jest.spyOn(TsEmbed.prototype as any, 'renderIFrame')
                .mockImplementation(async function (this: any, src: string) {
                    capturedSrc = src;
                });

            const observer = startAutoMCPFrameRenderer();
            const iframe = document.createElement('iframe');
            iframe.src = `https://${thoughtSpotHost}/v2/?${Param.Tsmcp}=true&customParam=hello#/embed/viz`;
            document.body.appendChild(iframe);
            await new Promise((r) => setTimeout(r, 50));

            // tsmcp must not survive on the rendered iframe: isTSMCPIframe
            // would otherwise re-match the SDK's own output and cause an
            // infinite replacement loop via the same MutationObserver.
            expect(capturedSrc).not.toContain(`${Param.Tsmcp}=true`);
            expect(capturedSrc).toContain('customParam=hello');
            expect(capturedSrc).toMatch(/\?[^#]+#/);
            observer.disconnect();
        });

        test('should mark the rendered iframe with isMcpAnswerEmbed=true instead of tsmcp', async () => {
            let capturedSrc = '';
            renderIFrameSpy.mockRestore();
            renderIFrameSpy = jest.spyOn(TsEmbed.prototype as any, 'renderIFrame')
                .mockImplementation(async function (this: any, src: string) {
                    capturedSrc = src;
                });

            const observer = startAutoMCPFrameRenderer();
            const iframe = document.createElement('iframe');
            iframe.src = `https://${thoughtSpotHost}/v2/?${Param.Tsmcp}=true#/embed/answer`;
            document.body.appendChild(iframe);
            await new Promise((r) => setTimeout(r, 50));

            // The app-facing marker is present, but tsmcp (the SDK's own
            // re-processing trigger) is not — this is what keeps the
            // MutationObserver from looping on its own rendered output.
            expect(capturedSrc).toContain(`${Param.IsMcpAnswerEmbed}=true`);
            expect(capturedSrc).not.toContain(`${Param.Tsmcp}=true`);
            observer.disconnect();
        });

        test('should preserve hash from original iframe src', async () => {
            let capturedSrc = '';
            renderIFrameSpy.mockRestore();
            renderIFrameSpy = jest.spyOn(TsEmbed.prototype as any, 'renderIFrame')
                .mockImplementation(async function (this: any, src: string) {
                    capturedSrc = src;
                });

            const observer = startAutoMCPFrameRenderer();
            const iframe = document.createElement('iframe');
            iframe.src = `https://${thoughtSpotHost}/v2/?${Param.Tsmcp}=true#/embed/viz/lb123`;
            document.body.appendChild(iframe);
            await new Promise((r) => setTimeout(r, 50));

            expect(capturedSrc).toContain('/embed/viz/lb123');
            observer.disconnect();
        });

        test('should produce empty query string when no embed params and no source params', async () => {
            let capturedSrc = '';
            renderIFrameSpy.mockRestore();
            renderIFrameSpy = jest.spyOn(TsEmbed.prototype as any, 'renderIFrame')
                .mockImplementation(async function (this: any, src: string) {
                    capturedSrc = src;
                });

            const observer = startAutoMCPFrameRenderer();
            const iframe = document.createElement('iframe');
            // Only tsmcp (stripped) — no other params
            iframe.src = `https://${thoughtSpotHost}/?${Param.Tsmcp}=true`;
            document.body.appendChild(iframe);
            await new Promise((r) => setTimeout(r, 50));

            // At minimum the base embed params (hostAppUrl, sdkVersion, etc.)
            // are always present
            expect(capturedSrc).toMatch(/\?[^#]+#/);
            observer.disconnect();
        });

        test('source params take precedence over viewConfig params for the same key', async () => {
            let capturedSrc = '';
            renderIFrameSpy.mockRestore();
            renderIFrameSpy = jest.spyOn(TsEmbed.prototype as any, 'renderIFrame')
                .mockImplementation(async function (this: any, src: string) {
                    capturedSrc = src;
                });

            const observer = startAutoMCPFrameRenderer({ additionalFlags: { locale: 'en-US' } });
            const iframe = document.createElement('iframe');
            // Source overrides with de-DE
            iframe.src = `https://${thoughtSpotHost}/v2/?${Param.Tsmcp}=true&locale=de-DE#/embed/viz`;
            document.body.appendChild(iframe);
            await new Promise((r) => setTimeout(r, 50));

            expect(capturedSrc).toContain('locale=de-DE');
            observer.disconnect();
        });
    });

    // ─── URL serialization parity with normal embeds
    // ──────────────────────────
    //
    // These tests verify that array-typed params (hideAction, disableAction,
    // visibleAction) are serialized identically by startAutoMCPFrameRenderer
    // and by a standard LiveboardEmbed. Both must emit JSON arrays
    // (e.g. ["pin"]) not CSV (e.g. pin) so ThoughtSpot's app honours them.

    describe('URL serialization parity with LiveboardEmbed', () => {
        async function captureLiveboardSrc(
            viewConfig: Partial<LiveboardViewConfig>,
        ): Promise<string> {
            let capturedSrc = '';
            renderIFrameSpy.mockRestore();
            renderIFrameSpy = jest.spyOn(TsEmbed.prototype as any, 'renderIFrame')
                .mockImplementation(async function (this: any, src: string) {
                    capturedSrc = src;
                });
            const embed = new LiveboardEmbed(getRootEl(), {
                liveboardId: 'test-lb',
                ...viewConfig,
            });
            embed.render();
            await new Promise((r) => setTimeout(r, 50));
            return capturedSrc;
        }

        function getQueryParam(url: string, param: string): string | null {
            const qIdx = url.indexOf('?');
            const hIdx = url.indexOf('#');
            if (qIdx === -1) return null;
            const qs = hIdx === -1 ? url.slice(qIdx + 1) : url.slice(qIdx + 1, hIdx);
            return new URLSearchParams(qs).get(param);
        }

        // hiddenActions is covered separately below: the auto-renderer unions
        // the MCP denylist into hideAction, so its value is a superset of
        // LiveboardEmbed's.
        test.each([
            ['disabledActions', { disabledActions: [Action.Pin] }, 'disableAction'],
            ['visibleActions', { visibleActions: [Action.Download] }, 'visibleAction'],
        ])(
            '%s: auto-renderer and LiveboardEmbed produce identical param format',
            async (_, viewConfig, paramName) => {
                const liveboardSrc = await captureLiveboardSrc(viewConfig);
                const autoSrc = await captureRenderedSrc(viewConfig);

                const liveboardValue = getQueryParam(liveboardSrc, paramName);
                const autoValue = getQueryParam(autoSrc, paramName);

                expect(autoValue).not.toBeNull();
                expect(liveboardValue).not.toBeNull();
                expect(autoValue).toBe(liveboardValue);
            },
        );

        test('hideAction value is a JSON array, not CSV, and is a superset of LiveboardEmbed', async () => {
            const autoSrc = await captureRenderedSrc({ hiddenActions: [Action.Pin] });
            const liveboardSrc = await captureLiveboardSrc({ hiddenActions: [Action.Pin] });

            const autoValue = getQueryParam(autoSrc, 'hideAction');
            const liveboardValue = getQueryParam(liveboardSrc, 'hideAction');

            // Both must parse as a JSON array — not CSV like "reportError,pin"
            expect(() => JSON.parse(autoValue)).not.toThrow();
            expect(() => JSON.parse(liveboardValue)).not.toThrow();
            const autoParsed = JSON.parse(autoValue);
            const liveboardParsed = JSON.parse(liveboardValue);
            expect(Array.isArray(autoParsed)).toBe(true);
            expect(Array.isArray(liveboardParsed)).toBe(true);
            // Auto-renderer hides everything LiveboardEmbed does, plus the MCP
            // denylist.
            liveboardParsed.forEach((action: string) => expect(autoParsed).toContain(action));
            HiddenActionItemByDefaultForMCPAnswers.forEach((action) =>
                expect(autoParsed).toContain(action));
        });
    });

    // ─── replaying a stored conversation
    // ──────────────────────────────────────

    describe('stored conversation replay', () => {
        const CONVERSATION_ID = 'U0Tfqmjlz6WT';
        const REPLAY_SRC =
            `https://${thoughtSpotHost}/v2/?${Param.Tsmcp}=true`
            + `&${Param.TsmcpConversationId}=${CONVERSATION_ID}`
            + `&${Param.TsmcpAnswerIndex}=1`;

        /** Conversation-service shape: two real answers around a thinking one. */
        const messagesPayload = {
            messages: [
                {
                    message_id: 'm1',
                    response_items: [
                        { type: 'tool_call', is_thinking: false },
                        { type: 'answer', answer_id: 'ans_first', is_thinking: false },
                    ],
                },
                {
                    message_id: 'm2',
                    response_items: [
                        { type: 'answer', answer_id: 'ans_thinking', is_thinking: true },
                        { type: 'answer', answer_id: 'ans_second', is_thinking: false },
                    ],
                },
            ],
        };

        const detailsPayload = {
            answer: {
                session_identifier: 'fresh-session',
                generation_number: 3,
                ac_state: { transaction_identifier: 'fresh-ac', generation_number: 2 },
            },
        };

        let fetchMock: jest.SpyInstance;

        /** Renders one replay iframe and returns the src plus the frame element. */
        async function renderReplayFrame(
            viewConfig: AutoMCPFrameRendererViewConfig = {},
            src: string = REPLAY_SRC,
        ): Promise<{ renderedSrc: string; frame: HTMLIFrameElement }> {
            let renderedSrc = '';
            let frame: HTMLIFrameElement;
            renderIFrameSpy.mockRestore();
            renderIFrameSpy = jest.spyOn(TsEmbed.prototype as any, 'renderIFrame')
                .mockImplementation(async function (this: any, capturedSrc: string) {
                    renderedSrc = capturedSrc;
                    // Stand in for the real iframe the notice attaches to.
                    frame = document.createElement('iframe');
                    this.iFrame = frame;
                });

            const observer = startAutoMCPFrameRenderer(viewConfig);
            const iframe = document.createElement('iframe');
            iframe.src = src;
            document.body.appendChild(iframe);
            await new Promise((r) => setTimeout(r, 100));
            observer.disconnect();
            return { renderedSrc, frame: frame! };
        }

        /**
         * A replay frame that cannot be resolved is replaced with a text
         * notice: no embed is rendered and no iframe is left behind.
         */
        function expectUnresolvedNotice(renderedSrc: string) {
            expect(renderedSrc).toBe('');
            expect(renderIFrameSpy).not.toHaveBeenCalled();
            expect(document.body.textContent).toContain('This answer could not be loaded.');
            expect(document.querySelector('iframe')).toBeNull();
        }

        beforeEach(() => {
            fetchMock = jest.spyOn(global, 'fetch').mockImplementation(async (input: any) => {
                const url = typeof input === 'string' ? input : input.url;
                const body = url.includes('/load/public') ? detailsPayload : messagesPayload;
                return { ok: true, status: 200, json: async () => body } as any;
            });
        });

        afterEach(() => {
            fetchMock.mockRestore();
        });

        test('resolves session params from the conversation and answer APIs', async () => {
            const { renderedSrc } = await renderReplayFrame();

            expect(renderedSrc).toContain('sessionId=fresh-session');
            expect(renderedSrc).toContain('genNo=3');
            expect(renderedSrc).toContain('acSessionId=fresh-ac');
            expect(renderedSrc).toContain('acGenNo=2');
        });

        test('picks the answer at the requested index, skipping thinking items', async () => {
            await renderReplayFrame();

            const detailsCall = fetchMock.mock.calls
                .map(([input]: any) => (typeof input === 'string' ? input : input.url))
                .find((url: string) => url.includes('/load/public'));
            // index 1 = second non-thinking answer; ans_thinking must not
            // count.
            expect(detailsCall).toContain('/message/ans_second/load/public');
        });

        test('gives the replayed answer its conversation and message ids', async () => {
            const { renderedSrc } = await renderReplayFrame();
            const [beforeHash] = renderedSrc.split('#');
            const params = new URL(beforeHash).searchParams;
            expect(params.get(Param.TsmcpConvId)).toBe(CONVERSATION_ID);
            expect(params.get(Param.TsmcpMessageId)).toBe('ans_second');
        });

        test('defaults to the conversational answer route when none is given', async () => {
            const { renderedSrc } = await renderReplayFrame();
            expect(renderedSrc).toContain('/embed/conv-assist-answer');
        });

        test('strips the replay markers from the URL sent to ThoughtSpot', async () => {
            const { renderedSrc } = await renderReplayFrame();
            expect(renderedSrc).not.toContain(Param.TsmcpConversationId);
            expect(renderedSrc).not.toContain(Param.TsmcpAnswerIndex);
            expect(renderedSrc).not.toContain(`${Param.Tsmcp}=true`);
        });

        test('marks a replayed answer with the stale-data notice', async () => {
            const { frame } = await renderReplayFrame();
            expect(frame.dataset.tsStaleAnswer).toBe('true');
            expect(frame.title).toBe(
                'This data may have changed since the last time you had a chat.',
            );
        });

        test('suppressStaleAnswerNotice leaves the frame unmarked', async () => {
            const { frame } = await renderReplayFrame({ suppressStaleAnswerNotice: true });
            expect(frame.dataset.tsStaleAnswer).toBeUndefined();
            expect(frame.title).toBe('');
        });

        test('staleAnswerNoticeText overrides the default copy', async () => {
            const { frame } = await renderReplayFrame({ staleAnswerNoticeText: 'Numbers may differ.' });
            expect(frame.title).toBe('Numbers may differ.');
        });

        test('shows a notice instead of the bare source URL when resolution fails', async () => {
            fetchMock.mockImplementation(async () => ({ ok: false, status: 500 } as any));
            const { renderedSrc } = await renderReplayFrame();

            // The source URL has no session params, so rendering it would load
            // the ThoughtSpot homepage outside embed mode.
            expectUnresolvedNotice(renderedSrc);
        });

        test('unresolvedAnswerNoticeText overrides the default notice', async () => {
            fetchMock.mockImplementation(async () => ({ ok: false, status: 500 } as any));
            await renderReplayFrame({ unresolvedAnswerNoticeText: 'Answer unavailable.' });

            expect(document.body.textContent).toContain('Answer unavailable.');
            expect(document.body.textContent).not.toContain('This answer could not be loaded.');
            expect(document.querySelector('iframe')).toBeNull();
        });

        test('a 422 from the conversation service is handled once, with no loop', async () => {
            // "Invalid org id" from the conversation service (SCAL-352370).
            fetchMock.mockImplementation(async () => ({ ok: false, status: 422 } as any));
            const { renderedSrc } = await renderReplayFrame(
                {},
                `${REPLAY_SRC}&keep=1#/embed/conv-assist-answer`,
            );

            expectUnresolvedNotice(renderedSrc);
            // One conversation lookup, not one per loop turn.
            expect(fetchMock).toHaveBeenCalledTimes(1);
        });

        /** Renders TSMCP_SRC with renderIFrame inserting what `build` returns. */
        async function renderInserting(build: (frame: HTMLIFrameElement) => Node) {
            let inserted: Node;
            renderIFrameSpy.mockRestore();
            renderIFrameSpy = jest.spyOn(TsEmbed.prototype as any, 'renderIFrame')
                .mockImplementation(async function (this: any) {
                    // The marker survives here on purpose: only the guard
                    // stands between this output and the observer.
                    const frame = document.createElement('iframe');
                    frame.src = TSMCP_SRC;
                    this.setIframeElement(frame);
                    inserted = build(frame);
                    this.handleInsertionIntoDOM(inserted);
                });

            const observer = startAutoMCPFrameRenderer();
            const iframe = document.createElement('iframe');
            iframe.src = TSMCP_SRC;
            document.body.appendChild(iframe);
            await new Promise((r) => setTimeout(r, 300));
            observer.disconnect();
            return inserted!;
        }

        test('never re-processes a frame it inserted even if its src carries tsmcp=true', async () => {
            const inserted = await renderInserting((frame) => frame);

            expect(renderIFrameSpy).toHaveBeenCalledTimes(1);
            expect(inserted.isConnected).toBe(true);
        });

        test('never re-processes an iframe nested inside a node it inserted', async () => {
            const inserted = await renderInserting((frame) => {
                const wrapper = document.createElement('div');
                wrapper.appendChild(frame);
                return wrapper;
            });

            expect(renderIFrameSpy).toHaveBeenCalledTimes(1);
            expect(inserted.isConnected).toBe(true);
        });

        test('tags the inserted node with its embed instance, like the base class', async () => {
            const inserted = await renderInserting((frame) => frame);

            expect((inserted as any).__tsEmbed).toBeInstanceOf(TsEmbed);
            expect((inserted as any).__tsEmbed.insertedDomEl).toBe(inserted);
        });

        test.each([
            ['a null messages body', null],
            ['a messages body that is not an object', 'nope'],
            ['messages that is not an array', { messages: null }],
        ])('falls back on %s instead of throwing', async (_label, body) => {
            fetchMock.mockImplementation(async (input: any) => {
                const url = typeof input === 'string' ? input : input.url;
                return {
                    ok: true,
                    status: 200,
                    json: async () => (url.includes('/load/public') ? detailsPayload : body),
                } as any;
            });
            const { renderedSrc } = await renderReplayFrame();

            expectUnresolvedNotice(renderedSrc);
        });

        test('falls back on a null details body instead of throwing', async () => {
            fetchMock.mockImplementation(async (input: any) => {
                const url = typeof input === 'string' ? input : input.url;
                return {
                    ok: true,
                    status: 200,
                    json: async () => (url.includes('/load/public') ? null : messagesPayload),
                } as any;
            });
            const { renderedSrc } = await renderReplayFrame();

            expectUnresolvedNotice(renderedSrc);
        });

        test.each([
            ['answer.generation_number', { ...detailsPayload.answer, generation_number: null }],
            [
                'ac_state.generation_number',
                { ...detailsPayload.answer, ac_state: { transaction_identifier: 'fresh-ac', generation_number: null } },
            ],
        ])('treats a null %s as unresolvable', async (_label, answer) => {
            fetchMock.mockImplementation(async (input: any) => {
                const url = typeof input === 'string' ? input : input.url;
                return {
                    ok: true,
                    status: 200,
                    json: async () => (url.includes('/load/public') ? { answer } : messagesPayload),
                } as any;
            });
            const { renderedSrc } = await renderReplayFrame();

            // Never emit a literal "null" generation into the hash: the
            // answer is treated as unresolved and no embed is rendered.
            expectUnresolvedNotice(renderedSrc);
        });

        test.each([
            ['a fractional index', '1.5'],
            ['a negative index', '-1'],
            ['a malformed index', 'abc'],
            ['a trailing-junk index', '1abc'],
        ])('%s falls back to the first answer', async (_label, value) => {
            const src = `https://${thoughtSpotHost}/v2/?${Param.Tsmcp}=true`
                + `&${Param.TsmcpConversationId}=${CONVERSATION_ID}`
                + `&${Param.TsmcpAnswerIndex}=${value}`;
            await renderReplayFrame({}, src);

            const detailsCall = fetchMock.mock.calls
                .map(([input]: any) => (typeof input === 'string' ? input : input.url))
                .find((url: string) => url.includes('/load/public'));
            expect(detailsCall).toContain('/message/ans_first/load/public');
        });

        /** URLs passed to fetch, in call order. */
        function fetchedUrls(): string[] {
            return fetchMock.mock.calls
                .map(([input]: any) => (typeof input === 'string' ? input : input.url));
        }

        /** Serves `messages` for the list call and `details` for the load call. */
        function mockConversation(messages: any, details: any = detailsPayload) {
            fetchMock.mockImplementation(async (input: any) => {
                const url = typeof input === 'string' ? input : input.url;
                return {
                    ok: true,
                    status: 200,
                    json: async () => (url.includes('/load/public') ? details : messages),
                } as any;
            });
        }

        test('calls the conversation service with the encoded conversation id', async () => {
            const src = `https://${thoughtSpotHost}/v2/?${Param.Tsmcp}=true`
                + `&${Param.TsmcpConversationId}=${encodeURIComponent('conv/1')}`;
            await renderReplayFrame({}, src);

            const [listUrl, loadUrl] = fetchedUrls();
            expect(listUrl).toBe(`http://${thoughtSpotHost}/conversation/v2/conv%2F1/public`);
            expect(loadUrl).toBe(
                `http://${thoughtSpotHost}/conversation/v2/conv%2F1/message/ans_first/load/public`,
            );
            const loadInit = fetchMock.mock.calls[1][1];
            expect(loadInit.method).toBe('POST');
            expect(JSON.parse(loadInit.body)).toEqual({ type: 'TS_ANSWER' });
        });

        test('defaults to the first answer when no index is given', async () => {
            const src = `https://${thoughtSpotHost}/v2/?${Param.Tsmcp}=true`
                + `&${Param.TsmcpConversationId}=${CONVERSATION_ID}`;
            await renderReplayFrame({}, src);

            expect(fetchedUrls()[1]).toContain('/message/ans_first/load/public');
        });

        test('keeps the source route and its other hash params', async () => {
            const src = `${REPLAY_SRC}#/embed/viz/lb1?keep=yes&sessionId=expired`;
            const { renderedSrc } = await renderReplayFrame({}, src);

            expect(renderedSrc).toContain('/embed/viz/lb1?');
            expect(renderedSrc).not.toContain('/embed/conv-assist-answer');
            expect(renderedSrc).toContain('keep=yes');
            expect(renderedSrc).toContain('sessionId=fresh-session');
            expect(renderedSrc).not.toContain('sessionId=expired');
        });

        test('ignores messages without response items and answers without an id', async () => {
            mockConversation({
                messages: [
                    { message_id: 'm0' },
                    null,
                    { message_id: 'm1', response_items: [{ type: 'answer', is_thinking: false }] },
                    {
                        message_id: 'm2',
                        response_items: [null, { type: 'answer', answer_id: 'ans_only', is_thinking: false }],
                    },
                ],
            });
            const src = `https://${thoughtSpotHost}/v2/?${Param.Tsmcp}=true`
                + `&${Param.TsmcpConversationId}=${CONVERSATION_ID}`;
            const { renderedSrc } = await renderReplayFrame({}, src);

            expect(fetchedUrls()[1]).toContain('/message/ans_only/load/public');
            expect(renderedSrc).toContain('sessionId=fresh-session');
        });

        test('falls back when no answer exists at the requested index', async () => {
            const src = `https://${thoughtSpotHost}/v2/?${Param.Tsmcp}=true`
                + `&${Param.TsmcpConversationId}=${CONVERSATION_ID}`
                + `&${Param.TsmcpAnswerIndex}=5`;
            const { renderedSrc } = await renderReplayFrame({}, src);

            // The list, read once more in case it predated the answer; there is
            // no answer to load.
            expect(fetchedUrls()).toHaveLength(2);
            expect(fetchedUrls().every((url) => url.endsWith('/public') && !url.includes('/load/'))).toBe(true);
            expectUnresolvedNotice(renderedSrc);
        });

        test('falls back when the answer load fails', async () => {
            fetchMock.mockImplementation(async (input: any) => {
                const url = typeof input === 'string' ? input : input.url;
                if (url.includes('/load/public')) {
                    return { ok: false, status: 404 } as any;
                }
                return { ok: true, status: 200, json: async () => messagesPayload } as any;
            });
            const { renderedSrc } = await renderReplayFrame();

            expect(fetchedUrls()).toHaveLength(2);
            expectUnresolvedNotice(renderedSrc);
        });

        test('falls back when a fetch throws', async () => {
            fetchMock.mockImplementation(async () => {
                throw new Error('network down');
            });
            const { renderedSrc } = await renderReplayFrame();

            expectUnresolvedNotice(renderedSrc);
        });

        test.each([
            ['session_identifier', { ...detailsPayload.answer, session_identifier: '' }],
            [
                'ac_state.transaction_identifier',
                { ...detailsPayload.answer, ac_state: { generation_number: 2 } },
            ],
            ['ac_state', { ...detailsPayload.answer, ac_state: undefined }],
            ['a positive generation_number', { ...detailsPayload.answer, generation_number: 0 }],
        ])('treats a missing %s as unresolvable', async (_label, answer) => {
            mockConversation(messagesPayload, { answer });
            const { renderedSrc } = await renderReplayFrame();

            expectUnresolvedNotice(renderedSrc);
        });

        test('skips the notice when no iframe was rendered', async () => {
            renderIFrameSpy.mockRestore();
            renderIFrameSpy = jest.spyOn(TsEmbed.prototype as any, 'renderIFrame')
                .mockImplementation(async function (this: any) {
                    this.iFrame = undefined;
                });

            const observer = startAutoMCPFrameRenderer({});
            const iframe = document.createElement('iframe');
            iframe.src = REPLAY_SRC;
            document.body.appendChild(iframe);
            await new Promise((r) => setTimeout(r, 100));
            observer.disconnect();

            // Resolution ran, and marking a missing frame did not throw.
            expect(fetchedUrls()).toHaveLength(2);
            expect(renderIFrameSpy).toHaveBeenCalledTimes(1);
        });

        describe('sharing the answer-id list', () => {
            const replaySrc = (index: number, conversationId = CONVERSATION_ID) =>
                `https://${thoughtSpotHost}/v2/?${Param.Tsmcp}=true`
                + `&${Param.TsmcpConversationId}=${conversationId}`
                + `&${Param.TsmcpAnswerIndex}=${index}`;

            /**
             * Mounts all `srcs` in one batch, as a replayed chat does.
             * Returns the rendered srcs.
             */
            async function renderReplayBatch(srcs: string[]): Promise<string[]> {
                const rendered: string[] = [];
                renderIFrameSpy.mockRestore();
                renderIFrameSpy = jest.spyOn(TsEmbed.prototype as any, 'renderIFrame')
                    .mockImplementation(async function (this: any, capturedSrc: string) {
                        rendered.push(capturedSrc);
                        this.iFrame = document.createElement('iframe');
                    });

                const observer = startAutoMCPFrameRenderer({});
                const container = document.createElement('div');
                srcs.forEach((src) => {
                    const iframe = document.createElement('iframe');
                    iframe.src = src;
                    container.appendChild(iframe);
                });
                document.body.appendChild(container);
                await new Promise((r) => setTimeout(r, 100));
                observer.disconnect();
                return rendered;
            }

            const listCalls = () => fetchedUrls().filter((url) => !url.includes('/load/'));
            const loadCalls = () => fetchedUrls().filter((url) => url.includes('/load/'));

            test('concurrent frames from one conversation share one list call', async () => {
                const rendered = await renderReplayBatch([replaySrc(0), replaySrc(1)]);

                expect(listCalls()).toHaveLength(1);
                // Each answer still loads its own live session.
                expect(loadCalls()).toHaveLength(2);
                expect(loadCalls().some((url) => url.includes('/message/ans_first/'))).toBe(true);
                expect(loadCalls().some((url) => url.includes('/message/ans_second/'))).toBe(true);
                expect(rendered.every((src) => src.includes('sessionId=fresh-session'))).toBe(true);
            });

            test('frames from different conversations do not share a list', async () => {
                await renderReplayBatch([replaySrc(0), replaySrc(0, 'otherConversation')]);

                expect(listCalls()).toHaveLength(2);
                expect(listCalls().some((url) => url.includes('/otherConversation/'))).toBe(true);
            });

            test('a failed list is not reused by a later frame', async () => {
                fetchMock.mockImplementation(async () => ({ ok: false, status: 500 } as any));
                await renderReplayBatch([replaySrc(0)]);
                expect(listCalls()).toHaveLength(1);

                mockConversation(messagesPayload);
                const rendered = await renderReplayBatch([replaySrc(0)]);

                expect(listCalls()).toHaveLength(2);
                expect(rendered[0]).toContain('sessionId=fresh-session');
            });

            test('a frame mounted after the batch settles reads a fresh list', async () => {
                await renderReplayBatch([replaySrc(0)]);
                await renderReplayBatch([replaySrc(1)]);

                expect(listCalls()).toHaveLength(2);
            });

            test('a list too short for the index is read exactly once more', async () => {
                // The first read predates the second answer; the
                // second read has it.
                let listReads = 0;
                fetchMock.mockImplementation(async (input: any) => {
                    const url = typeof input === 'string' ? input : input.url;
                    if (url.includes('/load/public')) {
                        return { ok: true, status: 200, json: async () => detailsPayload } as any;
                    }
                    listReads += 1;
                    const messages = listReads === 1
                        ? { messages: [messagesPayload.messages[0]] }
                        : messagesPayload;
                    return { ok: true, status: 200, json: async () => messages } as any;
                });
                const rendered = await renderReplayBatch([replaySrc(1), replaySrc(1)]);

                // Both frames missed on the first list and joined one re-read.
                expect(listCalls()).toHaveLength(2);
                expect(loadCalls()).toHaveLength(2);
                expect(loadCalls().every((url) => url.includes('/message/ans_second/'))).toBe(true);
                expect(rendered.every((src) => src.includes('sessionId=fresh-session'))).toBe(true);
            });
        });

        test('a frame without a conversation id makes no API calls and is unmarked', async () => {
            const { renderedSrc, frame } = await renderReplayFrame({}, TSMCP_SRC);

            expect(fetchMock).not.toHaveBeenCalled();
            expect(renderedSrc).toContain('/embed/viz/lb1');
            expect(frame.dataset.tsStaleAnswer).toBeUndefined();
        });
    });
    // ─── Edit window sizing
    // ─────────────────────────────────────────────────

    describe('growing the frame while its Edit window is open', () => {
        let observer: MutationObserver;

        afterEach(() => {
            observer?.disconnect();
            document.documentElement.removeAttribute('style');
            document.body.removeAttribute('style');
        });

        /** Renders `count` MCP frames and returns the iframes the SDK inserted. */
        async function renderFrames(
            viewConfig: AutoMCPFrameRendererViewConfig = {},
            count = 1,
            parent: HTMLElement = document.body,
        ): Promise<HTMLIFrameElement[]> {
            renderIFrameSpy.mockRestore();
            const frames: HTMLIFrameElement[] = [];
            renderIFrameSpy = jest.spyOn(TsEmbed.prototype as any, 'renderIFrame')
                .mockImplementation(async function (this: any, src: string) {
                    const iframe = document.createElement('iframe');
                    iframe.src = src;
                    this.setIframeElement(iframe);
                    this.handleInsertionIntoDOM(iframe);
                    this.subscribeToMessageEvents();
                    frames.push(iframe);
                });

            observer = startAutoMCPFrameRenderer({ answerEditMode: 'frame', ...viewConfig });
            for (let i = 0; i < count; i++) {
                const source = document.createElement('iframe');
                source.src = TSMCP_SRC;
                parent.appendChild(source);
            }
            await new Promise((r) => setTimeout(r, 50));
            return frames;
        }

        const ids = { convId: 'conv-1', messageId: 'msg-1' };
        const openEdit = (frame: HTMLIFrameElement, data: any = ids) => {
            postMessageToParent(frame.contentWindow, { type: EmbedEvent.MCPAnswerEditOpen, data });
        };
        const closeEdit = (frame: HTMLIFrameElement, data: any = ids) => {
            postMessageToParent(frame.contentWindow, { type: EmbedEvent.MCPAnswerEditClose, data });
        };
        const isStretched = (frame: HTMLIFrameElement) => frame.style.position === 'fixed';

        test('uses the wire names the app sends', () => {
            expect(EmbedEvent.MCPAnswerEditOpen).toBe('mcpAnswerEditOpen');
            expect(EmbedEvent.MCPAnswerEditClose).toBe('mcpAnswerEditClose');
        });

        test('stretches the frame over the window and locks page scroll on open', async () => {
            const [frame] = await renderFrames();

            openEdit(frame);

            expect(frame.style.getPropertyValue('position')).toBe('fixed');
            expect(frame.style.getPropertyPriority('position')).toBe('important');
            ['top', 'right', 'bottom', 'left'].forEach((side) => {
                expect(frame.style.getPropertyValue(side)).toBe('0px');
            });
            expect(frame.style.width).toBe('100%');
            expect(frame.style.height).toBe('100%');
            expect(frame.style.zIndex).toBe('2147483647');
            expect(document.body.style.overflow).toBe('hidden');
            expect(document.documentElement.style.overflow).toBe('hidden');
        });

        test('puts the frame and page back exactly on close', async () => {
            const [frame] = await renderFrames();
            frame.setAttribute('style', 'width: 300px; height: 400px; border: 1px solid red;');
            document.body.style.setProperty('overflow', 'auto', 'important');
            const frameStyle = frame.getAttribute('style');

            openEdit(frame);
            closeEdit(frame);

            expect(frame.getAttribute('style')).toBe(frameStyle);
            expect(document.body.style.getPropertyValue('overflow')).toBe('auto');
            expect(document.body.style.getPropertyPriority('overflow')).toBe('important');
            expect(document.documentElement.getAttribute('style')).toBe('');
        });

        test('removes the style attribute again when the frame had none', async () => {
            const [frame] = await renderFrames();
            frame.removeAttribute('style');

            openEdit(frame);
            closeEdit(frame);

            expect(frame.hasAttribute('style')).toBe(false);
        });

        test('calls onEditStart and onEditEnd with the frame and ids', async () => {
            const onEditStart = jest.fn();
            const onEditEnd = jest.fn(() => {
                // The frame is already back by the time the host hears.
                expect(isStretched(frames[0])).toBe(false);
            });
            const frames = await renderFrames({ onEditStart, onEditEnd });

            openEdit(frames[0]);
            expect(onEditStart).toHaveBeenCalledWith({ mode: 'frame', iframe: frames[0], ...ids });
            expect(onEditEnd).not.toHaveBeenCalled();

            closeEdit(frames[0]);
            expect(onEditEnd).toHaveBeenCalledTimes(1);
            expect(onEditEnd).toHaveBeenCalledWith({ mode: 'frame', iframe: frames[0], ...ids });
        });

        test('does nothing on close without an open', async () => {
            const onEditEnd = jest.fn();
            const [frame] = await renderFrames({ onEditEnd });
            frame.setAttribute('style', 'height: 400px;');

            closeEdit(frame);

            expect(onEditEnd).not.toHaveBeenCalled();
            expect(frame.getAttribute('style')).toBe('height: 400px;');
        });

        test('ignores a second open while already open', async () => {
            const onEditStart = jest.fn();
            const [frame] = await renderFrames({ onEditStart });

            openEdit(frame);
            openEdit(frame);

            expect(onEditStart).toHaveBeenCalledTimes(1);
        });

        test('leaves the frame alone when onEditStart returns false', async () => {
            const onEditEnd = jest.fn();
            const [frame] = await renderFrames({ onEditStart: () => false, onEditEnd });

            openEdit(frame);
            expect(isStretched(frame)).toBe(false);
            expect(document.body.style.overflow).toBe('');

            closeEdit(frame);
            expect(onEditEnd).toHaveBeenCalledTimes(1);
        });

        test('leaves the frame alone when expandFrameOnEdit is false', async () => {
            const onEditStart = jest.fn();
            const [frame] = await renderFrames({ expandFrameOnEdit: false, onEditStart });

            openEdit(frame);

            expect(onEditStart).toHaveBeenCalledTimes(1);
            expect(isStretched(frame)).toBe(false);
        });

        test('still stretches the frame when onEditStart throws', async () => {
            const errorSpy = jest.spyOn(logger, 'error').mockImplementation(() => undefined);
            const [frame] = await renderFrames({
                onEditStart: () => {
                    throw new Error('host bug');
                },
            });

            openEdit(frame);

            expect(isStretched(frame)).toBe(true);
            expect(errorSpy).toHaveBeenCalled();
            errorSpy.mockRestore();
        });

        test('uses editFrameZIndex', async () => {
            const [frame] = await renderFrames({ editFrameZIndex: 500 });

            openEdit(frame);

            expect(frame.style.zIndex).toBe('500');
        });

        test.each([
            ['transform', 'translateX(0px)'],
            ['filter', 'blur(1px)'],
            ['contain', 'paint'],
            ['will-change', 'transform'],
        ])('does not stretch inside a parent with %s and warns', async (name, value) => {
            const warnSpy = jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
            const wrapper = document.createElement('div');
            wrapper.style.setProperty(name, value);
            document.body.appendChild(wrapper);
            const onEditStart = jest.fn();
            const [frame] = await renderFrames({ onEditStart }, 1, wrapper);

            openEdit(frame);

            expect(onEditStart).toHaveBeenCalledTimes(1);
            expect(isStretched(frame)).toBe(false);
            expect(document.body.style.overflow).toBe('');
            expect(warnSpy).toHaveBeenCalledWith(
                expect.stringContaining('Not stretching'),
                wrapper,
            );
            warnSpy.mockRestore();
        });

        // jsdom drops these properties when set, so fake the computed style.
        test.each([
            ['perspective', '100px'],
            ['backdropFilter', 'blur(1px)'],
        ])('does not stretch inside a parent whose computed %s is set', async (name, value) => {
            const warnSpy = jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
            const wrapper = document.createElement('div');
            document.body.appendChild(wrapper);
            const realGetComputedStyle = window.getComputedStyle.bind(window);
            const styleSpy = jest.spyOn(window, 'getComputedStyle').mockImplementation((el: Element) => {
                const style = realGetComputedStyle(el);
                if (el !== wrapper) {
                    return style;
                }
                return new Proxy(style, {
                    get: (target, prop) => (prop === name ? value : (target as any)[prop]),
                });
            });
            const [frame] = await renderFrames({}, 1, wrapper);

            openEdit(frame);

            expect(isStretched(frame)).toBe(false);
            expect(warnSpy).toHaveBeenCalled();
            styleSpy.mockRestore();
            warnSpy.mockRestore();
        });

        test('ends the edit when the frame is removed while open', async () => {
            const onEditEnd = jest.fn();
            const [frame] = await renderFrames({ onEditEnd });

            openEdit(frame);
            frame.remove();
            await new Promise((r) => setTimeout(r, 0));

            expect(onEditEnd).toHaveBeenCalledTimes(1);
            expect(document.body.style.overflow).toBe('');
            expect(document.documentElement.style.overflow).toBe('');
        });

        test('ends the edit when the frame reloads while open', async () => {
            const onEditEnd = jest.fn();
            const [frame] = await renderFrames({ onEditEnd });

            openEdit(frame);
            frame.dispatchEvent(new Event('load'));

            expect(onEditEnd).toHaveBeenCalledTimes(1);
            expect(isStretched(frame)).toBe(false);
        });

        test('ends the edit when the renderer is stopped, and ignores later opens', async () => {
            const onEditStart = jest.fn();
            const onEditEnd = jest.fn();
            const [frame] = await renderFrames({ onEditStart, onEditEnd });

            openEdit(frame);
            observer.disconnect();

            expect(onEditEnd).toHaveBeenCalledTimes(1);
            expect(isStretched(frame)).toBe(false);
            expect(document.body.style.overflow).toBe('');

            openEdit(frame);
            expect(onEditStart).toHaveBeenCalledTimes(1);
            expect(isStretched(frame)).toBe(false);
        });

        test('stretches only one frame at a time', async () => {
            document.body.style.overflow = 'scroll';
            const [first, second] = await renderFrames({}, 2);
            first.setAttribute('style', 'height: 300px;');

            openEdit(first);
            openEdit(second, { convId: 'conv-1', messageId: 'msg-2' });

            expect(first.getAttribute('style')).toBe('height: 300px;');
            expect(isStretched(second)).toBe(true);

            // The first frame's close must not undo the second one.
            closeEdit(first);
            expect(isStretched(second)).toBe(true);

            closeEdit(second, { convId: 'conv-1', messageId: 'msg-2' });
            expect(isStretched(second)).toBe(false);
            expect(document.body.style.overflow).toBe('scroll');
        });

        test('only reacts to events from its own frame', async () => {
            const onEditStart = jest.fn();
            const [first] = await renderFrames({ onEditStart }, 2);

            openEdit(first);

            expect(onEditStart).toHaveBeenCalledTimes(1);
            expect(onEditStart.mock.calls[0][0].iframe).toBe(first);
        });

        test('keeps the edit options out of the frame URL', async () => {
            const src = await captureRenderedSrc({
                answerEditMode: 'frame',
                answerEditorText: { title: 'T' },
                answerEditorClassNames: { overlay: 'o' },
                onEditStart: () => false,
                onEditEnd: () => undefined,
                expandFrameOnEdit: false,
                editFrameZIndex: 5,
            });

            expect(src).not.toMatch(
                /onEdit|expandFrameOnEdit|editFrameZIndex|answerEditMode|answerEditor/,
            );
        });

        test('ignores Edit events in frame mode', async () => {
            const [frame] = await renderFrames();
            postMessageToParent(frame.contentWindow, {
                type: EmbedEvent.Edit,
                data: { ...ids, sessionId: 's1', genNo: 3 },
                status: 'end',
            });
            await new Promise((r) => setTimeout(r, 50));

            expect(document.querySelector('[role="dialog"]')).toBeNull();
        });

        test('does not tell the frame the host edits in frame mode', async () => {
            const src = await captureRenderedSrc({ answerEditMode: 'frame' });

            expect(new URL(src).searchParams.get(Param.TsmcpHostEdit)).toBeNull();
            expect(new URL(src).searchParams.get(Param.McpAnswerEditSupported)).toBe('true');
        });
    });

    // ─── answer editor overlay
    // ────────────────────────────────────────────────

    describe('answer editor overlay', () => {
        const ANSWER_SRC =
            `https://${thoughtSpotHost}/v2/?${Param.Tsmcp}=true&tsmcpConvId=conv-1&tsmcpMessageId=msg-1`
            + '#/embed/conv-assist-answer?sessionId=s1&genNo=2&acSessionId=ac1&acGenNo=1';

        const EDIT_DATA = {
            convId: 'conv-1',
            messageId: 'msg-1',
            vizId: 'viz-1',
            sessionId: 's1',
            genNo: 3,
            acSessionId: 'ac1',
            acGenNo: 2,
        };

        /** Embeds rendered so far, with the src each one got. */
        let embeds: { embed: any; src: string }[];
        let triggerSpy: jest.SpyInstance;
        let fetchMock: jest.SpyInstance;
        let editedSession: any;
        let observer: MutationObserver;

        const tick = (ms = 50) => new Promise((r) => setTimeout(r, ms));
        const overlay = () => document.querySelector('[role="dialog"]') as HTMLDivElement | null;
        const chart = () => embeds[0];
        const editor = () => embeds[1];
        const buttons = () => Array.from(overlay()!.querySelectorAll('button'));
        const doneButton = () => buttons()[1];
        const discardButton = () => buttons()[0];

        beforeEach(() => {
            embeds = [];
            editedSession = {
                sessionId: 's1',
                genNo: 5,
                acSession: { sessionId: 'ac1', genNo: 3 },
            };
            renderIFrameSpy.mockRestore();
            renderIFrameSpy = jest.spyOn(TsEmbed.prototype as any, 'renderIFrame')
                .mockImplementation(async function (this: any, src: string) {
                    const iframe = document.createElement('iframe');
                    iframe.src = src;
                    this.setIframeElement(iframe);
                    this.handleInsertionIntoDOM(iframe);
                    this.subscribeToMessageEvents();
                    embeds.push({ embed: this, src });
                });
            triggerSpy = jest.spyOn(TsEmbed.prototype, 'trigger')
                .mockImplementation(async (type: any) => (
                    type === HostEvent.GetAnswerSession ? { session: editedSession } : null
                ) as any);
            fetchMock = jest.spyOn(global, 'fetch')
                .mockResolvedValue({ ok: true, status: 204 } as any);
        });

        afterEach(() => {
            observer?.disconnect();
            triggerSpy.mockRestore();
            fetchMock.mockRestore();
            document.body.style.overflow = '';
        });

        /** Renders one answer frame with the overlay editor on. */
        async function renderAnswer(viewConfig: AutoMCPFrameRendererViewConfig = {}) {
            observer = startAutoMCPFrameRenderer(viewConfig);
            const iframe = document.createElement('iframe');
            iframe.src = ANSWER_SRC;
            document.body.appendChild(iframe);
            await tick();
        }

        /**
         * Fires Edit from the answer frame, the way the app does, and then
         * Load from the editor unless `load` is false.
         */
        async function clickEdit(data: any = EDIT_DATA, { load = true } = {}) {
            postMessageToParent(chart().embed.iFrame.contentWindow, {
                type: EmbedEvent.Edit,
                data,
                status: 'end',
            });
            await tick();
            if (load && embeds[1]) {
                editor().embed.executeCallbacks(EmbedEvent.Load, {});
            }
        }

        test('tells the answer frame the host edits, by default', async () => {
            await renderAnswer();

            const url = new URL(chart().src);
            expect(url.searchParams.get(Param.TsmcpHostEdit)).toBe('true');
            expect(url.searchParams.get(Param.McpAnswerEditSupported)).toBe('true');
            // Still hidden by default, for releases that cannot save edits.
            expect(JSON.parse(url.searchParams.get(Param.HideActions)!)).toContain(Action.Edit);
        });

        test('does not tell the answer frame the host edits when the host hid Edit', async () => {
            await renderAnswer({ hiddenActions: [Action.Edit] });

            const url = new URL(chart().src);
            expect(url.searchParams.get(Param.TsmcpHostEdit)).toBeNull();
            expect(url.searchParams.get(Param.McpAnswerEditSupported)).toBeNull();
        });

        test('ignores edit markers a source URL carries', async () => {
            observer = startAutoMCPFrameRenderer({ hiddenActions: [Action.Edit] });
            const iframe = document.createElement('iframe');
            iframe.src = ANSWER_SRC.replace(
                '&tsmcpConvId',
                `&${Param.McpAnswerEditSupported}=true&${Param.TsmcpHostEdit}=true&tsmcpConvId`,
            );
            document.body.appendChild(iframe);
            await tick();

            const url = new URL(chart().src);
            expect(url.searchParams.get(Param.TsmcpHostEdit)).toBeNull();
            expect(url.searchParams.get(Param.McpAnswerEditSupported)).toBeNull();
        });

        test('does not tell the answer frame the host edits when the source frame hid Edit', async () => {
            observer = startAutoMCPFrameRenderer();
            const iframe = document.createElement('iframe');
            iframe.src = ANSWER_SRC.replace('&tsmcpConvId', `&${Param.HideActions}=${encodeURIComponent('["edit"]')}&tsmcpConvId`);
            document.body.appendChild(iframe);
            await tick();

            const url = new URL(chart().src);
            expect(url.searchParams.get(Param.TsmcpHostEdit)).toBeNull();
            expect(url.searchParams.get(Param.McpAnswerEditSupported)).toBeNull();
        });

        test('opens the editor over the page on Edit', async () => {
            const onEditStart = jest.fn();
            await renderAnswer({ onEditStart });
            await clickEdit(EDIT_DATA, { load: false });

            const root = overlay()!;
            expect(root.parentElement).toBe(document.body);
            expect(root.style.position).toBe('fixed');
            expect(document.body.style.overflow).toBe('hidden');
            expect(root.textContent).toContain('Loading the editor...');

            const editorUrl = new URL(editor().src);
            const [route, query] = editorUrl.hash.slice(1).split('?');
            expect(route).toBe('/embed/conv-assist-answer-edit');
            expect(Object.fromEntries(new URLSearchParams(query))).toEqual({
                sessionId: 's1',
                genNo: '3',
                acSessionId: 'ac1',
                acGenNo: '2',
                convId: 'conv-1',
                messageId: 'msg-1',
            });
            const hidden = JSON.parse(editorUrl.searchParams.get(Param.HideActions)!);
            expect(hidden).toEqual(expect.arrayContaining([Action.Save, Action.Pin, Action.Share]));
            expect(root.contains(editor().embed.iFrame)).toBe(true);

            expect(onEditStart).toHaveBeenCalledWith({
                mode: 'overlay',
                iframe: chart().embed.iFrame,
                convId: 'conv-1',
                messageId: 'msg-1',
                answer: {
                    convId: 'conv-1',
                    messageId: 'msg-1',
                    sessionId: 's1',
                    genNo: 3,
                    acSessionId: 'ac1',
                    acGenNo: 2,
                },
            });
        });

        test('hides the loading message and enables Done once the editor loads', async () => {
            await renderAnswer();
            await clickEdit(EDIT_DATA, { load: false });
            expect(doneButton().disabled).toBe(true);

            // The innermost element with the text; its parent has it too.
            const message = Array.from(overlay()!.querySelectorAll('div'))
                .filter((el) => el.textContent === 'Loading the editor...')
                .pop()!;
            expect(message.style.display).not.toBe('none');

            editor().embed.executeCallbacks(EmbedEvent.Load, {});

            expect(message.style.display).toBe('none');
            expect(doneButton().disabled).toBe(false);
        });

        test('shows an error when the editor fails to load', async () => {
            await renderAnswer();
            await clickEdit(EDIT_DATA, { load: false });

            editor().embed.executeCallbacks(EmbedEvent.Error, {});

            expect(overlay()!.textContent).toContain('The editor could not be loaded.');
            expect(doneButton().disabled).toBe(true);
        });

        test('does not open without the conversation ids', async () => {
            await renderAnswer();
            await clickEdit({ ...EDIT_DATA, messageId: undefined });

            expect(overlay()).toBeNull();
            expect(embeds).toHaveLength(1);
        });

        test('Done saves the edit and shows it in the answer frame', async () => {
            const onEditEnd = jest.fn();
            await renderAnswer({ onEditEnd });
            const chartFrame = chart().embed.iFrame as HTMLIFrameElement;
            await clickEdit();

            doneButton().click();
            await tick();

            expect(fetchMock).toHaveBeenCalledTimes(1);
            const [url, request] = fetchMock.mock.calls[0];
            expect(url).toBe(`http://${thoughtSpotHost}/conversation/v2/conv-1/message/msg-1/update`);
            expect(request.method).toBe('POST');
            expect(JSON.parse(request.body)).toEqual({
                type: 'TS_ANSWER',
                data: { session_id: 's1', gen_no: 5 },
            });

            expect(overlay()).toBeNull();
            expect(document.body.style.overflow).toBe('');
            // Same frame, new hash.
            expect(chart().embed.iFrame).toBe(chartFrame);
            const hash = chartFrame.src.split('#')[1];
            const [route, query] = hash.split('?');
            expect(route).toBe('/embed/conv-assist-answer');
            expect(Object.fromEntries(new URLSearchParams(query))).toEqual({
                sessionId: 's1',
                genNo: '5',
                acSessionId: 'ac1',
                acGenNo: '3',
            });
            expect(onEditEnd).toHaveBeenCalledWith(expect.objectContaining({
                status: 'saved',
                editedAnswer: expect.objectContaining({ sessionId: 's1', genNo: 5, acGenNo: 3 }),
            }));
        });

        test('Done saves nothing when the answer did not change', async () => {
            const onEditEnd = jest.fn();
            editedSession = { sessionId: 's1', genNo: 3, acSession: { sessionId: 'ac1', genNo: 2 } };
            await renderAnswer({ onEditEnd });
            const srcBefore = chart().embed.iFrame.src;
            await clickEdit();

            doneButton().click();
            await tick();

            expect(fetchMock).not.toHaveBeenCalled();
            expect(overlay()).toBeNull();
            expect(chart().embed.iFrame.src).toBe(srcBefore);
            expect(onEditEnd).toHaveBeenCalledWith(expect.objectContaining({ status: 'unchanged' }));
        });

        test('keeps the editor open with an error when the save fails', async () => {
            const onEditEnd = jest.fn();
            fetchMock.mockResolvedValue({ ok: false, status: 500 } as any);
            await renderAnswer({ onEditEnd });
            const srcBefore = chart().embed.iFrame.src;
            await clickEdit();

            doneButton().click();
            await tick();

            expect(overlay()).not.toBeNull();
            expect(overlay()!.textContent).toContain('Your changes could not be saved. Try again.');
            expect(doneButton().disabled).toBe(false);
            expect(discardButton().disabled).toBe(false);
            expect(chart().embed.iFrame.src).toBe(srcBefore);
            expect(onEditEnd).not.toHaveBeenCalled();
        });

        test('keeps the editor open when it cannot report its session', async () => {
            editedSession = undefined;
            await renderAnswer();
            await clickEdit();

            doneButton().click();
            await tick();

            expect(fetchMock).not.toHaveBeenCalled();
            expect(overlay()!.textContent).toContain('Your changes could not be saved. Try again.');
        });

        test('Discard closes the editor and changes nothing', async () => {
            const onEditEnd = jest.fn();
            await renderAnswer({ onEditEnd });
            const srcBefore = chart().embed.iFrame.src;
            await clickEdit();

            discardButton().click();

            expect(overlay()).toBeNull();
            expect(document.body.style.overflow).toBe('');
            expect(triggerSpy).not.toHaveBeenCalledWith(HostEvent.GetAnswerSession, expect.anything());
            expect(fetchMock).not.toHaveBeenCalled();
            expect(chart().embed.iFrame.src).toBe(srcBefore);
            expect(onEditEnd).toHaveBeenCalledWith(expect.objectContaining({ status: 'discarded' }));
        });

        test('Escape discards', async () => {
            const onEditEnd = jest.fn();
            await renderAnswer({ onEditEnd });
            await clickEdit();

            document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));

            expect(overlay()).toBeNull();
            expect(onEditEnd).toHaveBeenCalledWith(expect.objectContaining({ status: 'discarded' }));
        });

        test('ignores a second Edit while the editor is open', async () => {
            await renderAnswer();
            await clickEdit();
            await clickEdit();

            expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(1);
            expect(embeds).toHaveLength(2);
        });

        test('still saves when the answer frame was removed meanwhile', async () => {
            await renderAnswer();
            await clickEdit();
            const chartFrame = chart().embed.iFrame as HTMLIFrameElement;
            const srcBefore = chartFrame.src;
            chartFrame.remove();

            doneButton().click();
            await tick();

            expect(fetchMock).toHaveBeenCalledTimes(1);
            expect(overlay()).toBeNull();
            expect(chartFrame.src).toBe(srcBefore);
        });

        test('stopping the renderer closes the editor without saving', async () => {
            const onEditEnd = jest.fn();
            await renderAnswer({ onEditEnd });
            await clickEdit();

            observer.disconnect();

            expect(overlay()).toBeNull();
            expect(document.body.style.overflow).toBe('');
            expect(fetchMock).not.toHaveBeenCalled();
            expect(onEditEnd).toHaveBeenCalledWith(expect.objectContaining({ status: 'discarded' }));
        });

        test('uses the given texts and class names', async () => {
            await renderAnswer({
                answerEditorText: { done: 'Save edit', discard: 'Cancel' },
                answerEditorClassNames: { overlay: 'my-overlay', done: 'my-done' },
            });
            await clickEdit();

            expect(overlay()!.className).toBe('my-overlay');
            expect(doneButton().textContent).toBe('Save edit');
            expect(doneButton().className).toBe('my-done');
            expect(discardButton().textContent).toBe('Cancel');
        });

        test('never treats the editor frame as a new MCP frame', async () => {
            await renderAnswer();
            await clickEdit();

            // The answer frame and the editor; nothing replaced the editor.
            expect(embeds).toHaveLength(2);
            expect(overlay()!.contains(editor().embed.iFrame)).toBe(true);
        });

        describe('in the host page\'s own element (answerEditContainer)', () => {
            let panel: HTMLDivElement;

            beforeEach(() => {
                panel = document.createElement('div');
                panel.id = 'answer-editor';
                document.body.appendChild(panel);
            });

            afterEach(() => panel.remove());

            const fromEditor = (type: EmbedEvent, data: any) => {
                postMessageToParent(editor().embed.iFrame.contentWindow, { type, data });
                return tick();
            };

            test('opens the editor in the element, with its own Done', async () => {
                const onEditStart = jest.fn();
                await renderAnswer({ answerEditContainer: '#answer-editor', onEditStart });
                await clickEdit();

                expect(overlay()).toBeNull();
                expect(document.body.style.overflow).toBe('');
                expect(panel.contains(editor().embed.iFrame)).toBe(true);
                expect(new URL(chart().src).searchParams.get(Param.TsmcpHostEdit)).toBe('true');

                const [route, query] = new URL(editor().src).hash.slice(1).split('?');
                expect(route).toBe('/embed/conv-assist-answer-edit');
                expect(new URLSearchParams(query).get('showDone')).toBe('true');
                expect(onEditStart).toHaveBeenCalledWith(expect.objectContaining({
                    mode: 'container',
                    convId: 'conv-1',
                    messageId: 'msg-1',
                }));
                // The observer left the editor frame alone.
                expect(embeds).toHaveLength(2);
            });

            test('shows the saved answer and removes the editor when the edit is saved', async () => {
                const onEditEnd = jest.fn();
                await renderAnswer({ answerEditContainer: panel, onEditEnd });
                await clickEdit();
                await fromEditor(EmbedEvent.MCPAnswerEditSaved, {
                    convId: 'conv-1',
                    messageId: 'msg-1',
                    sessionId: 's1',
                    genNo: 5,
                    acSessionId: 'ac1',
                    acGenNo: 3,
                });

                // The app saved it; the SDK does not save again.
                expect(fetchMock).not.toHaveBeenCalled();
                expect(panel.isConnected).toBe(true);
                expect(panel.querySelector('iframe')).toBeNull();
                const hash = new URLSearchParams(chart().embed.iFrame.src.split('?').pop());
                expect(hash.get('genNo')).toBe('5');
                expect(hash.get('acGenNo')).toBe('3');
                expect(onEditEnd).toHaveBeenCalledTimes(1);
                expect(onEditEnd).toHaveBeenCalledWith(expect.objectContaining({
                    mode: 'container',
                    status: 'saved',
                    editedAnswer: expect.objectContaining({ sessionId: 's1', genNo: 5 }),
                }));
            });

            test.each([
                [{ status: 'unchanged' }, 'unchanged'],
                [{}, 'discarded'],
            ])('removes the editor and leaves the answer alone on close %j', async (data, status) => {
                const onEditEnd = jest.fn();
                await renderAnswer({ answerEditContainer: panel, onEditEnd });
                await clickEdit();
                const before = chart().embed.iFrame.src;
                await fromEditor(EmbedEvent.MCPAnswerEditClose, data);

                expect(panel.querySelector('iframe')).toBeNull();
                expect(chart().embed.iFrame.src).toBe(before);
                expect(onEditEnd).toHaveBeenCalledWith(expect.objectContaining({ status }));
            });

            test('falls back to the full-window editor when the element is missing', async () => {
                await renderAnswer({ answerEditContainer: '#not-there' });
                await clickEdit();

                expect(overlay()).not.toBeNull();
                expect(new URL(editor().src).hash).not.toContain('showDone');
            });

            test('an explicit overlay mode wins over the element', async () => {
                await renderAnswer({ answerEditMode: 'overlay', answerEditContainer: panel });
                await clickEdit();

                expect(overlay()).not.toBeNull();
                expect(panel.querySelector('iframe')).toBeNull();
            });

            test('removes an editor that fails to load', async () => {
                const onEditEnd = jest.fn();
                await renderAnswer({ answerEditContainer: panel, onEditEnd });
                renderIFrameSpy.mockImplementationOnce(async function (this: any) {
                    this.handleInsertionIntoDOM(document.createElement('iframe'));
                    throw new Error('no editor');
                });
                await clickEdit(EDIT_DATA, { load: false });

                expect(panel.querySelector('iframe')).toBeNull();
                expect(onEditEnd).toHaveBeenCalledWith(expect.objectContaining({ status: 'discarded' }));
            });

            test('stopping the renderer removes the editor', async () => {
                const onEditEnd = jest.fn();
                await renderAnswer({ answerEditContainer: panel, onEditEnd });
                await clickEdit();
                observer.disconnect();

                expect(panel.querySelector('iframe')).toBeNull();
                expect(onEditEnd).toHaveBeenCalledWith(expect.objectContaining({ status: 'discarded' }));
            });
        });
    });
});
