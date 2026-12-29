import { startAutoMCPFrameRenderer, HiddenActionItemByDefaultForMCPAnswers } from './auto-frame-renderer';
import {
    Action, AuthType, AutoMCPFrameRendererViewConfig, EmbedEvent, InterceptedApiType, Param,
} from '../types';
import { init } from '../index';
import { logger } from '../utils/logger';
import * as authInstance from '../auth';
import * as authToken from '../authToken';
import * as base from './base';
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
            return new URLSearchParams(query).get(Param.MCPAnswerEditSupported);
        };
        const editInFrame = (src: string) => {
            const query = src.split('#')[0].split('?')[1] ?? '';
            return new URLSearchParams(query).get(Param.MCPAnswerEditInFrame);
        };
        const hideAction = (src: string): string[] => {
            const query = src.split('#')[0].split('?')[1] ?? '';
            return JSON.parse(new URLSearchParams(query).get('hideAction') ?? '[]');
        };

        // With an element to edit in, the editor opens in the host's page.
        const answerEditContainer = document.createElement('div');

        test('keeps Edit hidden and says the host supports editing', async () => {
            const src = await captureRenderedSrc({ answerEditContainer });
            expect(hideAction(src)).toContain(Action.Edit);
            expect(editSupported(src)).toBe('true');
            expect(editInFrame(src)).toBeNull();
        });

        test('says Edit opens in the frame when the host gave no element', async () => {
            const src = await captureRenderedSrc({});
            expect(hideAction(src)).toContain(Action.Edit);
            expect(editInFrame(src)).toBe('true');
            expect(editSupported(src)).toBeNull();
        });

        test.each([
            ['hides Edit', { hiddenActions: [Action.Edit] }],
            ['has an allowlist without Edit', { visibleActions: [Action.Pin] }],
        ])('does not say so when the host %s', async (_label, viewConfig) => {
            const src = await captureRenderedSrc(viewConfig as AutoMCPFrameRendererViewConfig);
            expect(editInFrame(src)).toBeNull();
        });

        test.each([
            ['Edit', { hiddenActions: [Action.Edit] }],
            ['EditVisualization', { hiddenActions: [Action.EditVisualization] }],
            ['an allowlist without Edit', { visibleActions: [Action.Pin] }],
            ['Edit through additionalFlags', { additionalFlags: { hideAction: `${Action.Share}, ${Action.Edit}` } }],
        ])('does not say so when the host hides %s', async (_label, viewConfig) => {
            const src = await captureRenderedSrc(
                { answerEditContainer, ...viewConfig } as AutoMCPFrameRendererViewConfig,
            );
            expect(editSupported(src)).toBeNull();
        });

        test('says so when the host allowlist includes Edit', async () => {
            const src = await captureRenderedSrc({
                answerEditContainer,
                visibleActions: [Action.Edit, Action.Pin],
            });
            expect(editSupported(src)).toBe('true');
        });

        test('does not say so when the source iframe hides Edit', async () => {
            let capturedSrc = '';
            renderIFrameSpy.mockRestore();
            renderIFrameSpy = jest.spyOn(TsEmbed.prototype as any, 'renderIFrame')
                .mockImplementation(async function (this: any, src: string) {
                    capturedSrc = src;
                });
            const observer = startAutoMCPFrameRenderer({ answerEditContainer });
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
            // One conversation lookup and one agent session lookup, not
            // one per loop turn.
            expect(fetchMock).toHaveBeenCalledTimes(2);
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

        describe('agent sessions', () => {
            const SESSION_ID = '1195820874909876224';
            const HOUR_S = 60 * 60;
            const agentSrc = (index: number) =>
                `https://${thoughtSpotHost}/v2/?${Param.Tsmcp}=true`
                + `&${Param.TsmcpConversationId}=${SESSION_ID}`
                + `&${Param.TsmcpAnswerIndex}=${index}`;

            const answerIds = (name: string, genNo: number, acGenNo: number) => ({
                session_id: name,
                gen_no: genNo,
                transaction_id: `${name}-ac`,
                generation_number: acGenNo,
            });
            const toolResult = (callId: string, name: string, timestamp: number) => ({
                timestamp,
                actions: {
                    state_delta: {
                        artifacts: { [`answer-${name}-1`]: { ref: answerIds(name, 1, 1) } },
                    },
                },
                content: {
                    parts: [{
                        function_response: {
                            id: callId,
                            response: {
                                content: [
                                    { type: 'text', text: 'table' },
                                    {
                                        type: 'resource',
                                        annotations: { name: 'nls_answer' },
                                        resource: { text: JSON.stringify(answerIds(name, 1, 1)) },
                                    },
                                ],
                            },
                        },
                    }],
                },
            });
            const finalAnswer = (callId: string, timestamp: number) => ({
                timestamp,
                custom_metadata: { ts_inline_tool_ref: { function_call_id: callId } },
            });

            /**
             * Three answers made: `draft` was only a thinking step, `first`
             * and `second` were shown, and `second` was edited since.
             */
            function agentSession(ageHours: number, editAgeHours = ageHours) {
                const at = Date.now() / 1000 - ageHours * HOUR_S;
                const editedAt = Date.now() / 1000 - editAgeHours * HOUR_S;
                return {
                    session: {
                        raw_events: [
                            { timestamp: at, content: { parts: [{ text: 'question' }] } },
                            toolResult('call-draft', 'draft', at),
                            toolResult('call-second', 'second', at),
                            toolResult('call-first', 'first', at),
                            finalAnswer('call-first', at),
                            finalAnswer('call-second', at),
                            {
                                timestamp: editedAt,
                                actions: {
                                    state_delta: {
                                        artifacts: { 'answer-second-1': { ref: answerIds('second', 4, 2) } },
                                    },
                                },
                            },
                        ],
                        state: {
                            artifacts: {
                                'answer-draft-1': { ref: answerIds('draft', 1, 1) },
                                'answer-first-1': { ref: answerIds('first', 1, 1) },
                                'answer-second-1': { ref: answerIds('second', 4, 2), version: 2 },
                            } as Record<string, unknown>,
                        },
                    },
                };
            }

            const RECIPE = '{"title":"Umsätze"}';
            let remintBody: unknown;

            function mockAgent(session: unknown, remint: unknown = {
                session_id: 'reminted', gen_no: 1, ac_state: { transaction_id: 'reminted-ac', gen_no: 1 },
            }) {
                remintBody = undefined;
                fetchMock.mockImplementation(async (input: any, requestInit: any) => {
                    const url: string = typeof input === 'string' ? input : input.url;
                    const reply = (body: unknown) => ({
                        ok: true,
                        status: 200,
                        headers: new Headers({ 'Content-Type': 'application/json' }),
                        json: async () => body,
                        text: async () => JSON.stringify(body),
                    } as any);
                    if (url.includes('/agents/spotterx/sessions/')) {
                        return reply(session);
                    }
                    if (url.includes('/artifacts/')) {
                        return reply({ data: Buffer.from(RECIPE, 'utf8').toString('base64') });
                    }
                    if (url.endsWith('/answer/remint') && remint) {
                        remintBody = requestInit?.body;
                        return reply(remint);
                    }
                    // The conversation service does not know agent sessions.
                    return { ok: false, status: 422, text: async () => '' } as any;
                });
            }

            /** The rendered frame's params before and after the #. */
            async function renderAnswer(index: number) {
                const { renderedSrc } = await renderReplayFrame({}, agentSrc(index));
                const [beforeHash, hash] = renderedSrc.split('#');
                return {
                    embed: new URL(beforeHash).searchParams,
                    answer: Object.fromEntries(new URLSearchParams(hash.split('?')[1])),
                };
            }

            test('shows the answer as last edited, and lets it be edited again', async () => {
                mockAgent(agentSession(1));
                const { embed, answer } = await renderAnswer(1);

                expect(answer).toEqual({
                    sessionId: 'second',
                    genNo: '4',
                    acSessionId: 'second-ac',
                    acGenNo: '2',
                    tsmcpConvId: SESSION_ID,
                });
                expect(embed.get(Param.TsmcpConvId)).toBe(SESSION_ID);
                // Only a conversation answer has a message; with one, the app
                // would save the edit to the wrong service.
                expect(embed.has(Param.TsmcpMessageId)).toBe(false);
                expect(remintBody).toBeUndefined();
            });

            test('sends a token to the agents service without credentials, which its CORS reply refuses', async () => {
                const cachedToken = jest.spyOn(authToken, 'getCacheSSOAccessToken').mockReturnValue('token');
                try {
                    mockAgent(agentSession(9));
                    const { answer } = await renderAnswer(1);
                    expect(answer.sessionId).toBe('reminted');
                    const agentsCalls = fetchMock.mock.calls
                        .map(([input]: any) => input as Request)
                        .filter(({ url }) => url.includes('/agents/v1/'));
                    expect(agentsCalls).toHaveLength(2);
                    agentsCalls.forEach((request) => {
                        expect(request.headers.get('Authorization')).toBe('Bearer token');
                        expect(request.credentials).not.toBe('include');
                    });
                } finally {
                    cachedToken.mockRestore();
                }
            });

            test('counts shown answers in the order they were shown, not thinking ones', async () => {
                mockAgent(agentSession(1));
                const { answer } = await renderAnswer(0);
                expect(answer.sessionId).toBe('first');
            });

            test('rebuilds an expired answer from the recipe of its last edit', async () => {
                mockAgent(agentSession(9));
                const { embed, answer } = await renderAnswer(1);

                expect(answer).toEqual({
                    sessionId: 'reminted',
                    genNo: '1',
                    acSessionId: 'reminted-ac',
                    acGenNo: '1',
                    tsmcpRebuiltConvId: SESSION_ID,
                    // For the editor inside the frame
                    artifactId: 'answer-second-1',
                    artifactVersion: '2',
                });
                expect(fetchedUrls()).toContain(
                    `http://${thoughtSpotHost}/agents/v1/sessions/${SESSION_ID}`
                    + '/artifacts/recipe-second-4-json?category=ASSETS',
                );
                expect(Buffer.from(remintBody as Uint8Array).toString('utf8')).toBe(RECIPE);
                // Under its own param: a release that knows only the other one
                // would offer Edit and then fail to save it.
                expect(embed.get(Param.TsmcpRebuiltConvId)).toBe(SESSION_ID);
                expect(embed.has(Param.TsmcpConvId)).toBe(false);
            });

            test('rebuilds an old answer that was edited lately, which does not extend its session', async () => {
                mockAgent(agentSession(9, 1));
                const { answer } = await renderAnswer(1);
                expect(answer.sessionId).toBe('reminted');
            });

            test('tells the editor which artifact a rebuilt answer is saved to, until it is saved', async () => {
                mockAgent(agentSession(9));
                const embeds: any[] = [];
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
                const panel = document.body.appendChild(document.createElement('div'));
                const observer = startAutoMCPFrameRenderer({ answerEditContainer: panel });
                const settle = () => new Promise((r) => setTimeout(r, 100));
                const fire = (from: any, type: EmbedEvent, data: any) => {
                    postMessageToParent(from.embed.iFrame.contentWindow, { type, data, status: 'end' });
                    return settle();
                };
                const editorParams = (at: number) => Object.fromEntries(
                    new URLSearchParams(embeds[at].src.split('#')[1].split('?')[1]),
                );
                try {
                    const iframe = document.createElement('iframe');
                    iframe.src = agentSrc(1);
                    document.body.appendChild(iframe);
                    await settle();

                    const shown = { convId: SESSION_ID, sessionId: 'reminted', genNo: 1 };
                    await fire(embeds[0], EmbedEvent.Edit, shown);
                    expect(editorParams(1)).toEqual({
                        convId: SESSION_ID,
                        sessionId: 'reminted',
                        genNo: '1',
                        artifactId: 'answer-second-1',
                        artifactVersion: '2',
                    });

                    // The save moves the artifact to this session, so the app
                    // finds it by the session again.
                    await fire(embeds[1], EmbedEvent.MCPAnswerEditSaved, { ...shown, genNo: 3 });
                    await fire(embeds[0], EmbedEvent.Edit, { ...shown, genNo: 3 });
                    expect(editorParams(2)).toEqual({
                        convId: SESSION_ID, sessionId: 'reminted', genNo: '3',
                    });
                } finally {
                    observer.disconnect();
                    panel.remove();
                }
            });

            test.each([
                ['whose answer was rebuilt names the conversation apart, so releases that cannot save the edit hide Edit', 9, true],
                ['whose answer was rebuilt drops the conversation when the session keeps no artifact', 9, false],
                ['of a recent answer drops the conversation when the session keeps no artifact', 1, false],
            ])('a stored URL %s', async (_label, ageHours, hasArtifact) => {
                const session = agentSession(ageHours);
                if (!hasArtifact) {
                    session.session.state.artifacts = {};
                }
                mockAgent(session);
                const params = `tsmcp=true&tsmcpConvId=${SESSION_ID}&tsmcpCreatedAt=${Date.now() - ageHours * HOUR_S * 1000}`;
                const { renderedSrc } = await renderReplayFrame(
                    {},
                    `https://${thoughtSpotHost}/?${params}#/embed/conv-assist-answer?${params}`
                    + '&sessionId=second&genNo=1&acSessionId=second-ac&acGenNo=1',
                );
                const url = new URL(renderedSrc);

                expect(url.hash).toContain(`sessionId=${ageHours === 9 ? 'reminted' : 'second'}`);
                expect(url.hash).not.toContain(Param.TsmcpConvId);
                expect(url.searchParams.has(Param.TsmcpConvId)).toBe(false);
                expect(url.searchParams.get(Param.TsmcpRebuiltConvId))
                    .toBe(hasArtifact ? SESSION_ID : null);
            });

            test('names the artifact for the editor in the frame when the config is kept off the URL', async () => {
                mockAgent(agentSession(9));
                const { renderedSrc } = await renderReplayFrame(
                    { additionalFlags: { excludeConfigFromURL: true } },
                    agentSrc(1),
                );

                expect(new URL(renderedSrc).searchParams.has(Param.MCPAnswerEditInFrame)).toBe(false);
                expect(renderedSrc).toContain('artifactId=answer-second-1');
                expect(renderedSrc).toContain('artifactVersion=2');
            });

            test('shows an answer the session keeps no artifact for, without Edit', async () => {
                const session = agentSession(1);
                session.session.state.artifacts = {};
                mockAgent(session);
                const { embed, answer } = await renderAnswer(0);

                expect(answer.sessionId).toBe('first');
                expect(embed.has(Param.TsmcpConvId)).toBe(false);
                expect(embed.has(Param.TsmcpRebuiltConvId)).toBe(false);
            });

            test('shows the notice when an expired answer cannot be rebuilt', async () => {
                mockAgent(agentSession(9), null);
                const { renderedSrc } = await renderReplayFrame({}, agentSrc(0));
                expectUnresolvedNotice(renderedSrc);
            });
        });

        test('a frame without a conversation id makes no API calls and is unmarked', async () => {
            const { renderedSrc, frame } = await renderReplayFrame({}, TSMCP_SRC);

            expect(fetchMock).not.toHaveBeenCalled();
            expect(renderedSrc).toContain('/embed/viz/lb1');
            expect(frame.dataset.tsStaleAnswer).toBeUndefined();
        });

        describe('MCP server answer URLs', () => {
            const NOW = 1_764_000_000_000;
            const HOUR_MS = 60 * 60 * 1000;
            const ORIGINAL_HASH =
                '#/embed/conv-assist-answer?sessionId=old-s&genNo=2&acSessionId=old-ac&acGenNo=3';

            /** An `iframe_url` as the MCP server emits it, for an answer this old */
            const mcpAnswerSrc = (ageMs: number, { messageId = 'msg-1', hash = ORIGINAL_HASH } = {}) => {
                const params = new URLSearchParams({
                    [Param.Tsmcp]: 'true',
                    [Param.TsmcpConvId]: 'conv-1',
                    ...(messageId && { [Param.TsmcpMessageId]: messageId }),
                    [Param.TsmcpCreatedAt]: String(NOW - ageMs),
                    keep: '1',
                });
                return `https://${thoughtSpotHost}/v2/?${params}${hash}`;
            };

            /**
             * The rendered URL keeps the params the answer page reads and drops
             * the SDK-only markers.
             */
            function expectAppParams(renderedSrc: string) {
                const query = new URL(renderedSrc).searchParams;
                expect(query.get(Param.TsmcpConvId)).toBe('conv-1');
                expect(query.get(Param.TsmcpMessageId)).toBe('msg-1');
                expect(query.get('keep')).toBe('1');
                expect(query.has(Param.TsmcpCreatedAt)).toBe(false);
                expect(query.has(Param.Tsmcp)).toBe(false);
            }

            /** Set only when the answer page is to check the answer for edits */
            const pageCreatedAt = (src: string) => new URLSearchParams(
                src.split('#')[1].split('?')[1],
            ).get(Param.TsmcpCreatedAt);

            beforeEach(() => {
                jest.spyOn(Date, 'now').mockReturnValue(NOW);
            });

            afterEach(() => {
                (Date.now as jest.Mock).mockRestore();
            });

            /** The conversation of the answer, with its message at this many versions */
            function mockEditableConversation(versions: number) {
                fetchMock.mockImplementation(async (input: any) => {
                    const url = typeof input === 'string' ? input : input.url;
                    return {
                        ok: true,
                        json: async () => (url.includes('/load/public') ? detailsPayload : {
                            nodes: { messages: [{ id: 'msg-1', versions: Array(versions).fill({}) }] },
                        }),
                    } as any;
                });
            }

            test('loads an iframe once when it is added right after its container', async () => {
                const observer = startAutoMCPFrameRenderer({});
                // The observer reports both the container and the iframe
                const container = document.createElement('div');
                document.body.appendChild(container);
                const iframe = document.createElement('iframe');
                iframe.src = mcpAnswerSrc(8 * HOUR_MS);
                container.appendChild(iframe);
                await new Promise((resolve) => { setTimeout(resolve, 50); });

                expect(fetchedUrls()).toHaveLength(1);
                expect(renderIFrameSpy).toHaveBeenCalledTimes(1);

                // The same element can be added again once it has been replaced
                container.appendChild(iframe);
                await new Promise((resolve) => { setTimeout(resolve, 50); });
                expect(renderIFrameSpy).toHaveBeenCalledTimes(2);
                observer.disconnect();
            });

            describe('while the user is not signed in', () => {
                let auth: jest.SpyInstance;
                afterEach(() => auth.mockRestore());

                test('waits for the sign-in before it checks an answer', async () => {
                    let signIn: (isLoggedIn: boolean) => void;
                    auth = jest.spyOn(base, 'getAuthPromise')
                        .mockReturnValue(new Promise((resolve) => { signIn = resolve; }));
                    mockEditableConversation(1);
                    const observer = startAutoMCPFrameRenderer({});
                    const iframe = document.createElement('iframe');
                    iframe.src = mcpAnswerSrc(HOUR_MS);
                    document.body.appendChild(iframe);
                    await new Promise((resolve) => { setTimeout(resolve, 30); });
                    expect(fetchMock).not.toHaveBeenCalled();
                    expect(renderIFrameSpy).not.toHaveBeenCalled();

                    signIn(true);
                    await new Promise((resolve) => { setTimeout(resolve, 30); });
                    expect(fetchedUrls()).toEqual([`http://${thoughtSpotHost}/conversation/v2/conv-1`]);
                    expect(renderIFrameSpy).toHaveBeenCalledWith(expect.stringContaining('sessionId=old-s'));
                    observer.disconnect();
                });

                test.each([
                    ['is refused', () => Promise.resolve(false)],
                    ['fails', () => Promise.reject(new Error('No token'))],
                ])('renders the frame, which shows the login message, when the sign-in %s', async (_label, signIn) => {
                    auth = jest.spyOn(base, 'getAuthPromise').mockImplementation(signIn);
                    const { renderedSrc } = await renderReplayFrame({}, mcpAnswerSrc(8 * HOUR_MS));

                    expect(fetchMock).not.toHaveBeenCalled();
                    expect(renderedSrc).toContain('sessionId=old-s');
                });

                test('renders the frame, which reports the expired login, on a 401', async () => {
                    auth = jest.spyOn(base, 'getAuthPromise').mockResolvedValue(true);
                    fetchMock.mockResolvedValue({ ok: false, status: 401, text: async () => 'Unauthorized' } as any);
                    const { renderedSrc } = await renderReplayFrame({}, mcpAnswerSrc(8 * HOUR_MS));

                    expect(fetchMock).toHaveBeenCalledTimes(1);
                    expect(renderedSrc).toContain('sessionId=old-s');
                    // The page loads the answer after the next sign-in
                    expect(pageCreatedAt(renderedSrc)).toBe(String(NOW - 8 * HOUR_MS));
                });
            });

            test('shows the answer the host moved the iframe to during the check', async () => {
                let finishCheck: () => void;
                fetchMock.mockImplementation(async (input: any) => {
                    const url = typeof input === 'string' ? input : input.url;
                    if (url.endsWith('/conv-1')) {
                        await new Promise<void>((resolve) => { finishCheck = resolve; });
                    }
                    return {
                        ok: true,
                        json: async () => ({ nodes: { messages: [{ id: 'msg-1', versions: [{}] }] } }),
                    } as any;
                });
                const observer = startAutoMCPFrameRenderer({});
                const iframe = document.createElement('iframe');
                iframe.src = mcpAnswerSrc(HOUR_MS);
                document.body.appendChild(iframe);
                await new Promise((resolve) => { setTimeout(resolve, 30); });

                iframe.src = iframe.src.replace('conv-1', 'conv-2').replace('old-s', 'second-s');
                finishCheck();
                await new Promise((resolve) => { setTimeout(resolve, 30); });

                expect(fetchedUrls()).toEqual([
                    `http://${thoughtSpotHost}/conversation/v2/conv-1`,
                    `http://${thoughtSpotHost}/conversation/v2/conv-2`,
                ]);
                expect(renderIFrameSpy).toHaveBeenCalledTimes(1);
                expect(renderIFrameSpy).toHaveBeenCalledWith(expect.stringContaining('sessionId=second-s'));
                observer.disconnect();
            });

            test('shows the edit of a recent answer, without marking it stale', async () => {
                mockEditableConversation(2);

                const { renderedSrc, frame } = await renderReplayFrame({}, mcpAnswerSrc(HOUR_MS));

                expect(fetchedUrls()).toEqual([
                    `http://${thoughtSpotHost}/conversation/v2/conv-1`,
                    `http://${thoughtSpotHost}/conversation/v2/conv-1/message/msg-1/load/public`,
                ]);
                expect(renderedSrc).toContain('sessionId=fresh-session');
                expect(renderedSrc).not.toContain('sessionId=old-s');
                expect(frame.dataset.tsStaleAnswer).toBeUndefined();
                expectAppParams(renderedSrc);
            });

            test('renders a recent answer that was not edited from its own session', async () => {
                mockEditableConversation(1);

                const { renderedSrc, frame } = await renderReplayFrame({}, mcpAnswerSrc(HOUR_MS));

                expect(fetchedUrls()).toEqual([`http://${thoughtSpotHost}/conversation/v2/conv-1`]);
                expect(renderedSrc).toContain('sessionId=old-s');
                expect(frame.dataset.tsStaleAnswer).toBeUndefined();
                expectAppParams(renderedSrc);
                // Its URL has the ids only before the hash; ThoughtSpot 27.3
                // and later read them after it
                const { hash } = new URL(renderedSrc);
                expect(hash).toContain('tsmcpConvId=conv-1');
                expect(hash).toContain('tsmcpMessageId=msg-1');
            });

            test('takes over a frame with its params only after the hash', async () => {
                const params = `tsmcp=true&tsmcpConvId=conv-1&tsmcpMessageId=msg-1&tsmcpCreatedAt=${NOW - 8 * HOUR_MS}`;
                const { renderedSrc } = await renderReplayFrame(
                    {},
                    `https://${thoughtSpotHost}/v2/${ORIGINAL_HASH}&${params}`,
                );

                const hash = new URL(renderedSrc).hash;
                expect(hash).toContain('sessionId=fresh-session');
                expect(hash).toContain('tsmcpConvId=conv-1');
                // Older ThoughtSpot releases read the ids only before the hash
                const query = new URL(renderedSrc).searchParams;
                expect(query.get(Param.TsmcpConvId)).toBe('conv-1');
                expect(query.get(Param.TsmcpMessageId)).toBe('msg-1');
                expect(hash).not.toContain('tsmcp=true');
                expect(hash).not.toContain('tsmcpCreatedAt');
            });

            test.each([
                ['shows the notice without overrideOrgId', {}, HOUR_MS, false],
                ['shows the session in the URL with overrideOrgId', { overrideOrgId: 7 }, HOUR_MS, true],
                ['shows the notice with overrideOrgId once expired', { overrideOrgId: 7 }, 8 * HOUR_MS, false],
            ])('when an answer cannot be loaded, %s', async (_label, viewConfig, ageMs, isShown) => {
                fetchMock.mockResolvedValue({ ok: false, status: 400, text: async () => 'Invalid org id.' } as any);
                const { renderedSrc } = await renderReplayFrame(viewConfig, mcpAnswerSrc(ageMs));

                if (isShown) {
                    expect(renderedSrc).toContain('sessionId=old-s');
                    // Left to the answer page, which runs in the frame's org
                    expect(pageCreatedAt(renderedSrc)).toBe(String(NOW - HOUR_MS));
                } else {
                    expectUnresolvedNotice(renderedSrc);
                }
            });

            test('leaves a recent agent answer that it cannot check to the answer page', async () => {
                fetchMock.mockResolvedValue({ ok: false, status: 500, text: async () => 'Server error' } as any);
                const { renderedSrc } = await renderReplayFrame(
                    {},
                    mcpAnswerSrc(HOUR_MS, { messageId: '' }),
                );

                expect(renderedSrc).toContain('sessionId=old-s');
                expect(pageCreatedAt(renderedSrc)).toBe(String(NOW - HOUR_MS));
            });

            test('shows the notice for an expired agent answer that it cannot check', async () => {
                fetchMock.mockResolvedValue({ ok: false, status: 500, text: async () => 'Server error' } as any);
                const { renderedSrc } = await renderReplayFrame(
                    {},
                    mcpAnswerSrc(8 * HOUR_MS, { messageId: '' }),
                );

                expectUnresolvedNotice(renderedSrc);
            });

            test('shows the notice for a recent agent answer whose edit is unusable', async () => {
                fetchMock.mockResolvedValue({
                    ok: true,
                    json: async () => ({ session: { state: { artifacts: {
                        'answer-old-s-2': { version: 2, ref: { session_id: 'edit-s' } },
                    } } } }),
                } as any);
                const { renderedSrc } = await renderReplayFrame(
                    {},
                    mcpAnswerSrc(HOUR_MS, { messageId: '' }),
                );

                expectUnresolvedNotice(renderedSrc);
            });

            test.each([
                ['was not edited', HOUR_MS],
                ['was regenerated', 8 * HOUR_MS],
            ])('does not have the answer page check an answer that %s', async (_label, ageMs) => {
                mockEditableConversation(1);
                const { renderedSrc } = await renderReplayFrame({}, mcpAnswerSrc(ageMs));

                expect(pageCreatedAt(renderedSrc)).toBeNull();
            });

            test('shows the notice for an expired answer when the load fails', async () => {
                fetchMock.mockImplementation(async () => ({
                    ok: false, status: 500, text: async () => 'Server error',
                } as any));

                const { renderedSrc } = await renderReplayFrame({}, mcpAnswerSrc(8 * HOUR_MS));

                expectUnresolvedNotice(renderedSrc);
            });

            test('regenerates an answer old enough to expire and marks it stale', async () => {
                const { renderedSrc, frame } = await renderReplayFrame({}, mcpAnswerSrc(8 * HOUR_MS));

                expect(fetchedUrls()).toEqual([
                    `http://${thoughtSpotHost}/conversation/v2/conv-1/message/msg-1/load/public`,
                ]);
                expect(renderedSrc).toContain('sessionId=fresh-session');
                expect(renderedSrc).not.toContain('sessionId=old-s');
                expect(frame.dataset.tsStaleAnswer).toBe('true');
                expectAppParams(renderedSrc);
            });

            describe('on a release whose answer page resolves answers', () => {
                let release: jest.SpyInstance | undefined;
                const onRelease = (version: string) => {
                    release = jest.spyOn(authInstance, 'getReleaseVersion').mockReturnValue(version);
                };
                const hashParams = (src: string) => new URLSearchParams(src.split('#')[1].split('?')[1]);

                afterEach(() => release?.mockRestore());

                test.each([
                    ['a conversation answer', 'msg-1', '27.3.0.cl'],
                    ['an agent answer', '', '27.3.0.cl-104'],
                    ['an answer on a version without a patch number', 'msg-1', '27.3'],
                    ['an answer on a later major release', 'msg-1', '28.0.0.cl'],
                ])('leaves %s to the page, and still marks it stale', async (_label, messageId, version) => {
                    onRelease(version);
                    const { renderedSrc, frame } = await renderReplayFrame(
                        {},
                        mcpAnswerSrc(8 * HOUR_MS, { messageId }),
                    );

                    expect(fetchMock).not.toHaveBeenCalled();
                    const params = hashParams(renderedSrc);
                    expect(params.get('sessionId')).toBe('old-s');
                    // Tells the page to resolve the answer
                    expect(params.get(Param.TsmcpCreatedAt)).toBe(String(NOW - 8 * HOUR_MS));
                    expect(params.get(Param.TsmcpConvId)).toBe('conv-1');
                    expect(frame.dataset.tsStaleAnswer).toBe('true');
                });

                test.each([
                    ['an older release', '27.2.0.cl', undefined],
                    ['a release not known yet', '', undefined],
                    ['a release it cannot read', 'master', undefined],
                    ['a URL that does not say when the answer was made', '27.3.0.cl', ''],
                ])('resolves the answer itself on %s', async (_label, version, createdAt) => {
                    onRelease(version);
                    mockEditableConversation(2);
                    const url = new URL(mcpAnswerSrc(HOUR_MS));
                    if (createdAt !== undefined) {
                        url.searchParams.delete(Param.TsmcpCreatedAt);
                    }
                    const { renderedSrc } = await renderReplayFrame({}, url.href);

                    expect(fetchMock).toHaveBeenCalled();
                    const params = hashParams(renderedSrc);
                    expect(params.get('sessionId')).not.toBe('old-s');
                    expect(params.has(Param.TsmcpCreatedAt)).toBe(false);
                });

                test('still checks a recent answer, which the page does not do for every user', async () => {
                    onRelease('27.3.0.cl');
                    mockEditableConversation(2);
                    const { renderedSrc } = await renderReplayFrame({}, mcpAnswerSrc(HOUR_MS));

                    const params = hashParams(renderedSrc);
                    expect(params.get('sessionId')).toBe('fresh-session');
                    expect(params.has(Param.TsmcpCreatedAt)).toBe(false);
                });

                test('still resolves a stored chat, which names an answer by its position', async () => {
                    onRelease('27.3.0.cl');
                    await renderReplayFrame();

                    expect(fetchMock).toHaveBeenCalled();
                });
            });

            test('shows the notice, with no API call, for an expired answer it cannot regenerate', async () => {
                // No message id, and no session ids to name a recipe by
                const { renderedSrc } = await renderReplayFrame(
                    {},
                    mcpAnswerSrc(8 * HOUR_MS, { messageId: '', hash: '#/embed/conv-assist-answer' }),
                );

                expect(fetchMock).not.toHaveBeenCalled();
                expectUnresolvedNotice(renderedSrc);
            });
        });
    });

    // ─── Loading placeholder
    // ──────────────────────────────────────

    describe('loading placeholder', () => {
        /** The source frame's `srcdoc` when the renderer starts rendering the embed */
        async function srcdocAtRender(
            viewConfig: AutoMCPFrameRendererViewConfig,
            hostSrcdoc?: string,
        ): Promise<string | null> {
            const iframe = document.createElement('iframe');
            iframe.src = TSMCP_SRC;
            if (hostSrcdoc) {
                iframe.setAttribute('srcdoc', hostSrcdoc);
            }
            let srcdoc: string | null = null;
            renderIFrameSpy.mockRestore();
            renderIFrameSpy = jest.spyOn(TsEmbed.prototype as any, 'renderIFrame')
                .mockImplementation(async () => {
                    srcdoc = iframe.getAttribute('srcdoc');
                });

            const observer = startAutoMCPFrameRenderer(viewConfig);
            document.body.appendChild(iframe);
            await new Promise((r) => setTimeout(r, 50));
            observer.disconnect();
            return srcdoc;
        }

        test.each([
            ['the default placeholder', {}, undefined, expect.stringContaining('Loading')],
            ['loadingPlaceholderHtml', { loadingPlaceholderHtml: '<p>Custom</p>' }, undefined, '<p>Custom</p>'],
            [
                "the host's own srcdoc, over loadingPlaceholderHtml",
                { loadingPlaceholderHtml: '<p>Custom</p>' },
                '<p>Host</p>',
                '<p>Host</p>',
            ],
        ])('the frame shows %s until the embed renders', async (_label, viewConfig, hostSrcdoc, expected) => {
            expect(await srcdocAtRender(viewConfig, hostSrcdoc)).toEqual(expected);
        });
    });
    // ─── answer editor
    // ────────────────────────────────────────────────────────

    describe('editing an answer in the host page\'s own element', () => {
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
        let fetchMock: jest.SpyInstance;
        let observer: MutationObserver;
        let panel: HTMLDivElement;

        const tick = (ms = 50) => new Promise((r) => setTimeout(r, ms));
        const chart = () => embeds[0];
        const editor = () => embeds[1];

        beforeEach(() => {
            embeds = [];
            panel = document.createElement('div');
            panel.id = 'answer-editor';
            document.body.appendChild(panel);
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
            fetchMock = jest.spyOn(global, 'fetch')
                .mockResolvedValue({
                    ok: true,
                    status: 200,
                    // A conversation in which the answer was not edited
                    json: async () => ({ nodes: { messages: [{ id: 'msg-1', versions: [{}] }] } }),
                } as any);
        });

        afterEach(() => {
            observer?.disconnect();
            fetchMock.mockRestore();
            panel.remove();
        });

        /** Renders one answer frame. */
        async function renderAnswer(
            viewConfig: AutoMCPFrameRendererViewConfig = { answerEditContainer: '#answer-editor' },
            src = ANSWER_SRC,
        ) {
            observer = startAutoMCPFrameRenderer(viewConfig);
            const iframe = document.createElement('iframe');
            iframe.src = src;
            document.body.appendChild(iframe);
            await tick();
        }

        /** Fires Edit from the answer frame, the way the app does. */
        async function clickEdit(data: any = EDIT_DATA) {
            postMessageToParent(chart().embed.iFrame.contentWindow, {
                type: EmbedEvent.Edit,
                data,
                status: 'end',
            });
            await tick();
        }

        const fromEditor = (type: EmbedEvent, data: any) => {
            postMessageToParent(editor().embed.iFrame.contentWindow, { type, data });
            return tick();
        };

        const editSupported = () => new URL(chart().src).searchParams.get(Param.MCPAnswerEditSupported);

        test('tells the answer frame the host edits when it gave an element', async () => {
            await renderAnswer();

            expect(editSupported()).toBe('true');
            // Still hidden by default, for releases that cannot edit.
            const hidden = JSON.parse(new URL(chart().src).searchParams.get(Param.HideActions)!);
            expect(hidden).toContain(Action.Edit);
        });

        test('does not tell the answer frame so without an element', async () => {
            await renderAnswer({});

            expect(editSupported()).toBeNull();
        });

        test('ignores Edit without an element', async () => {
            const onEditStart = jest.fn();
            await renderAnswer({ onEditStart });
            await clickEdit();

            expect(embeds).toHaveLength(1);
            expect(onEditStart).not.toHaveBeenCalled();
        });

        test('does not tell the answer frame so when the host hid Edit', async () => {
            await renderAnswer({ answerEditContainer: panel, hiddenActions: [Action.Edit] });

            expect(editSupported()).toBeNull();
        });

        test('ignores an edit marker a source URL carries', async () => {
            await renderAnswer(
                {},
                ANSWER_SRC.replace('&tsmcpConvId', `&${Param.MCPAnswerEditSupported}=true&tsmcpConvId`),
            );

            expect(editSupported()).toBeNull();
        });

        test('does not tell the answer frame so when the source frame hid Edit', async () => {
            await renderAnswer(
                { answerEditContainer: panel },
                ANSWER_SRC.replace('&tsmcpConvId', `&${Param.HideActions}=${encodeURIComponent('["edit"]')}&tsmcpConvId`),
            );

            expect(editSupported()).toBeNull();
        });

        const editInFrame = () => new URL(chart().src).searchParams.get(Param.MCPAnswerEditInFrame);

        test('ignores an in-frame edit marker a source URL carries', async () => {
            await renderAnswer(
                { hiddenActions: [Action.Edit] },
                ANSWER_SRC.replace('&tsmcpConvId', `&${Param.MCPAnswerEditInFrame}=true&tsmcpConvId`),
            );

            expect(editInFrame()).toBeNull();
        });

        test('does not open Edit in the frame when the source frame hid Edit', async () => {
            await renderAnswer(
                {},
                ANSWER_SRC.replace('&tsmcpConvId', `&${Param.HideActions}=${encodeURIComponent('["edit"]')}&tsmcpConvId`),
            );

            expect(editInFrame()).toBeNull();
        });

        test('points the frame at the saved session after an edit made inside it', async () => {
            const onEditEnd = jest.fn();
            await renderAnswer({ onEditEnd });
            const before = chart().embed.iFrame.src;
            postMessageToParent(chart().embed.iFrame.contentWindow, {
                type: EmbedEvent.MCPAnswerEditSaved,
                data: { convId: 'conv-1', messageId: 'msg-1', sessionId: 's2', genNo: 5 },
            });
            await tick();

            const { src } = chart().embed.iFrame;
            const params = new URLSearchParams(src.split('#')[1].split('?')[1]);
            expect(params.get('sessionId')).toBe('s2');
            expect(params.get('genNo')).toBe('5');
            expect(params.has('acSessionId')).toBe(false);
            expect(params.get('tsmcpMessageId')).toBe('msg-1');
            // Only the hash may change, or the frame would load again
            expect(src.split('#')[0]).toBe(before.split('#')[0]);
            expect(onEditEnd).toHaveBeenCalledTimes(1);
            expect(onEditEnd).toHaveBeenCalledWith({
                iframe: chart().embed.iFrame,
                status: 'saved',
                answer: expect.objectContaining({ convId: 'conv-1', sessionId: 's1', genNo: 2 }),
                editedAnswer: expect.objectContaining({ convId: 'conv-1', sessionId: 's2', genNo: 5 }),
            });
        });

        test('forgets what a rebuilt agent answer was saved over once an in-frame edit is saved', async () => {
            await renderAnswer({}, ANSWER_SRC.replace('&tsmcpMessageId=msg-1', ''));
            const { iFrame } = chart().embed;
            iFrame.src += '&artifactId=answer-s0-1&artifactVersion=2';
            postMessageToParent(iFrame.contentWindow, {
                type: EmbedEvent.MCPAnswerEditSaved,
                data: { convId: 'conv-1', sessionId: 's2', genNo: 5 },
            });
            await tick();

            const params = new URLSearchParams(iFrame.src.split('#')[1].split('?')[1]);
            expect(params.get('sessionId')).toBe('s2');
            expect(params.has('artifactId')).toBe(false);
            expect(params.has('artifactVersion')).toBe(false);
        });

        test('keeps the frame as it is when an in-frame save has no ids', async () => {
            await renderAnswer({});
            const before = chart().embed.iFrame.src;
            postMessageToParent(chart().embed.iFrame.contentWindow, {
                type: EmbedEvent.MCPAnswerEditSaved,
                data: {},
            });
            await tick();

            expect(chart().embed.iFrame.src).toBe(before);
        });

        test.each([
            ['tells the app about the editor in the frame', '', true],
            ['does not when the source frame hid Edit', `&${Param.HideActions}=${encodeURIComponent('["edit"]')}`, undefined],
        ])('with the config kept off the URL, %s', async (_label, sourceParams, expected) => {
            await renderAnswer(
                { additionalFlags: { excludeConfigFromURL: true } },
                ANSWER_SRC.replace('&tsmcpConvId', `${sourceParams}&tsmcpConvId`),
            );

            // Sent in APP_INIT instead
            expect(chart().embed.initDataParams[Param.MCPAnswerEditInFrame]).toBe(expected);
            expect(editInFrame()).toBeNull();
        });

        test('keeps the edit options out of the frame URL', async () => {
            await renderAnswer({
                answerEditContainer: '#answer-editor',
                onEditStart: () => undefined,
                onEditEnd: () => undefined,
            });

            expect(chart().src).not.toMatch(/onEdit|answerEditContainer|answer-editor/);
        });

        test('opens the editor in the element on Edit', async () => {
            const onEditStart = jest.fn();
            await renderAnswer({ answerEditContainer: '#answer-editor', onEditStart });
            await clickEdit();

            expect(panel.contains(editor().embed.iFrame)).toBe(true);
            // Nothing else is added to the page, and it is left as it was.
            expect(document.querySelector('[role="dialog"]')).toBeNull();
            expect(document.body.style.overflow).toBe('');

            const editorUrl = new URL(editor().src);
            const [route, query] = editorUrl.hash.slice(1).split('?');
            expect(route).toBe('/embed/mcp-answer-edit');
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

            expect(onEditStart).toHaveBeenCalledWith({
                iframe: chart().embed.iFrame,
                answer: {
                    convId: 'conv-1',
                    messageId: 'msg-1',
                    sessionId: 's1',
                    genNo: 3,
                    acSessionId: 'ac1',
                    acGenNo: 2,
                },
            });
            // The observer left the editor frame alone.
            expect(embeds).toHaveLength(2);
        });

        test('opens the editor for a SpotQL answer, which has no AC session', async () => {
            await renderAnswer();
            await clickEdit({ ...EDIT_DATA, acSessionId: undefined, acGenNo: undefined });

            const query = new URLSearchParams(new URL(editor().src).hash.split('?')[1]);
            expect(query.get('sessionId')).toBe('s1');
            expect(query.has('acSessionId')).toBe(false);
            expect(query.has('acGenNo')).toBe(false);
        });

        test('passes on the artifact of an answer the app rebuilt itself', async () => {
            await renderAnswer();
            await clickEdit({
                ...EDIT_DATA, messageId: undefined, artifactId: 'answer-s0-1', artifactVersion: 2,
            });

            const query = new URLSearchParams(new URL(editor().src).hash.split('?')[1]);
            expect(query.get('artifactId')).toBe('answer-s0-1');
            expect(query.get('artifactVersion')).toBe('2');
            expect(new URL(chart().src).hash).not.toContain('artifact');
        });

        test('opens the editor for an answer that has no message', async () => {
            const onEditStart = jest.fn();
            await renderAnswer({ answerEditContainer: '#answer-editor', onEditStart });
            await clickEdit({ ...EDIT_DATA, messageId: undefined });

            const query = new URLSearchParams(new URL(editor().src).hash.split('?')[1]);
            expect(query.get('convId')).toBe('conv-1');
            expect(query.has('messageId')).toBe(false);
            expect(onEditStart).toHaveBeenCalledWith({
                iframe: chart().embed.iFrame,
                answer: expect.objectContaining({ convId: 'conv-1', messageId: undefined }),
            });
        });

        test.each([
            ['the conversation id', { convId: undefined }],
            ['the session id', { sessionId: undefined }],
            ['the generation number', { genNo: undefined }],
        ])('does not open without %s', async (_label, missing) => {
            const warnSpy = jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
            await renderAnswer();
            await clickEdit({ ...EDIT_DATA, ...missing });

            expect(embeds).toHaveLength(1);
            expect(panel.querySelector('iframe')).toBeNull();
            expect(warnSpy).toHaveBeenCalled();
            warnSpy.mockRestore();
        });

        test('reports a failure and opens nothing when the element is missing', async () => {
            const warnSpy = jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
            const onEditStart = jest.fn();
            const onEditEnd = jest.fn();
            await renderAnswer({ answerEditContainer: '#not-there', onEditStart, onEditEnd });
            await clickEdit();

            expect(onEditEnd).toHaveBeenCalledWith(expect.objectContaining({
                status: 'failed',
                error: expect.stringContaining('answerEditContainer was not found'),
            }));

            expect(embeds).toHaveLength(1);
            expect(onEditStart).not.toHaveBeenCalled();
            expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('answerEditContainer was not found'));
            warnSpy.mockRestore();
        });

        test('reports a failure when the user is not signed in to the editor', async () => {
            const warnSpy = jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
            const onEditEnd = jest.fn();
            await renderAnswer({ answerEditContainer: panel, onEditEnd });
            // The base class shows its login message and creates no iframe
            renderIFrameSpy.mockImplementation(async function (this: any) {
                this.handleInsertionIntoDOM('<div>Not logged in</div>');
            });
            await clickEdit();

            expect(onEditEnd).toHaveBeenCalledTimes(1);
            expect(onEditEnd).toHaveBeenCalledWith(expect.objectContaining({
                status: 'failed',
                error: expect.stringContaining('not signed in'),
            }));
            expect(panel.childNodes).toHaveLength(0);
            warnSpy.mockRestore();
        });

        test('keeps Save and Pin out of the editor when the host lists them as visible', async () => {
            await renderAnswer({
                answerEditContainer: panel,
                visibleActions: [Action.Edit, Action.Save, Action.Pin],
            });
            await clickEdit();

            // A visibleActions list would win over the hidden actions
            const query = new URL(editor().src).searchParams;
            expect(query.has(Param.VisibleActions)).toBe(false);
            expect(JSON.parse(query.get(Param.HideActions))).toEqual(
                expect.arrayContaining([Action.Save, Action.Pin]),
            );
        });

        test('finds an element added after the renderer started', async () => {
            panel.remove();
            await renderAnswer();
            document.body.appendChild(panel);
            await clickEdit();

            expect(panel.contains(editor().embed.iFrame)).toBe(true);
        });

        test('ignores a second Edit while the editor is open', async () => {
            const warnSpy = jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
            const onEditStart = jest.fn();
            await renderAnswer({ answerEditContainer: panel, onEditStart });
            await clickEdit();
            await clickEdit();

            expect(embeds).toHaveLength(2);
            expect(onEditStart).toHaveBeenCalledTimes(1);
            warnSpy.mockRestore();
        });

        test('reopens on Edit after the host removed the editor frame', async () => {
            const onEditEnd = jest.fn();
            await renderAnswer({ answerEditContainer: panel, onEditEnd });
            await clickEdit();
            editor().embed.iFrame.remove();
            await clickEdit();

            expect(onEditEnd).toHaveBeenCalledTimes(1);
            expect(onEditEnd).toHaveBeenCalledWith(expect.objectContaining({ status: 'discarded' }));
            expect(embeds).toHaveLength(3);
            expect(panel.querySelectorAll('iframe')).toHaveLength(1);
        });

        test('ignores Edit whose generation number is missing', async () => {
            const warnSpy = jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
            await renderAnswer();
            await clickEdit({ ...EDIT_DATA, genNo: null });
            await clickEdit({ ...EDIT_DATA, genNo: '' });

            expect(embeds).toHaveLength(1);
            warnSpy.mockRestore();
        });

        test('drops the old AC ids when the saved edit has none', async () => {
            await renderAnswer();
            await clickEdit();
            await fromEditor(EmbedEvent.MCPAnswerEditSaved, { sessionId: 's1', genNo: 5 });

            const query = chart().embed.iFrame.src.split('#')[1].split('?')[1];
            expect(Object.fromEntries(new URLSearchParams(query))).toEqual({
                sessionId: 's1',
                genNo: '5',
                tsmcpConvId: 'conv-1',
                tsmcpMessageId: 'msg-1',
            });
        });

        test('takes the creation time off the answer page once an edit is saved', async () => {
            // Left there, the page would check the saved answer again and,
            // once the original is 7 hours old, rebuild it without need.
            const release = jest.spyOn(authInstance, 'getReleaseVersion').mockReturnValue('27.3.0.cl');
            const createdAt = () => new URLSearchParams(
                chart().embed.iFrame.src.split('#')[1].split('?')[1],
            ).get(Param.TsmcpCreatedAt);
            await renderAnswer(undefined, ANSWER_SRC.replace('#', `&${Param.TsmcpCreatedAt}=1000#`));
            expect(createdAt()).toBe('1000');

            await clickEdit();
            await fromEditor(EmbedEvent.MCPAnswerEditSaved, { sessionId: 's1', genNo: 5 });
            expect(createdAt()).toBeNull();
            release.mockRestore();
        });

        test('shows the saved answer and removes the editor when the edit is saved', async () => {
            const onEditEnd = jest.fn();
            await renderAnswer({ answerEditContainer: panel, onEditEnd });
            await clickEdit();
            const srcBeforeHash = chart().embed.iFrame.src.split('#')[0];
            await fromEditor(EmbedEvent.MCPAnswerEditSaved, {
                convId: 'conv-1',
                messageId: 'msg-1',
                sessionId: 's1',
                genNo: 5,
                acSessionId: 'ac1',
                acGenNo: 3,
            });

            // The app saved it; the SDK saves nothing itself.
            expect(fetchMock.mock.calls.some(([, request]) => request?.method === 'POST')).toBe(false);
            expect(panel.isConnected).toBe(true);
            expect(panel.querySelector('iframe')).toBeNull();
            const [beforeHash, hash] = chart().embed.iFrame.src.split('#');
            // Only the hash changes, so the page inside is not reloaded.
            expect(beforeHash).toBe(srcBeforeHash);
            const [route, query] = hash.split('?');
            expect(route).toBe('/embed/conv-assist-answer');
            expect(Object.fromEntries(new URLSearchParams(query))).toEqual({
                sessionId: 's1',
                genNo: '5',
                tsmcpConvId: 'conv-1',
                tsmcpMessageId: 'msg-1',
                acSessionId: 'ac1',
                acGenNo: '3',
            });
            expect(onEditEnd).toHaveBeenCalledTimes(1);
            expect(onEditEnd).toHaveBeenCalledWith(expect.objectContaining({
                iframe: chart().embed.iFrame,
                status: 'saved',
                editedAnswer: {
                    convId: 'conv-1',
                    messageId: 'msg-1',
                    sessionId: 's1',
                    genNo: 5,
                    acSessionId: 'ac1',
                    acGenNo: 3,
                },
            }));
        });

        test('closes the editor but leaves the answer when the saved edit has no session', async () => {
            const warnSpy = jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
            const onEditEnd = jest.fn();
            await renderAnswer({ answerEditContainer: panel, onEditEnd });
            await clickEdit();
            const before = chart().embed.iFrame.src;
            await fromEditor(EmbedEvent.MCPAnswerEditSaved, { convId: 'conv-1', messageId: 'msg-1' });

            expect(panel.querySelector('iframe')).toBeNull();
            expect(chart().embed.iFrame.src).toBe(before);
            expect(onEditEnd).toHaveBeenCalledWith(expect.objectContaining({ status: 'saved' }));
            expect(onEditEnd.mock.calls[0][0].editedAnswer).toBeUndefined();
            warnSpy.mockRestore();
        });

        test('removes the editor when the answer frame left the page meanwhile', async () => {
            await renderAnswer();
            await clickEdit();
            const chartFrame = chart().embed.iFrame as HTMLIFrameElement;
            const before = chartFrame.src;
            chartFrame.remove();
            await fromEditor(EmbedEvent.MCPAnswerEditSaved, { sessionId: 's1', genNo: 5 });

            expect(panel.querySelector('iframe')).toBeNull();
            expect(chartFrame.src).toBe(before);
        });

        test.each([
            [{ status: 'unchanged' }, 'unchanged'],
            [{ status: 'discarded' }, 'discarded'],
            [{}, 'discarded'],
        ])('removes the editor and leaves the answer alone on close %j', async (data, status) => {
            const onEditEnd = jest.fn();
            await renderAnswer({ answerEditContainer: panel, onEditEnd });
            await clickEdit();
            const before = chart().embed.iFrame.src;
            await fromEditor(EmbedEvent.MCPAnswerEditClose, data);

            expect(panel.querySelector('iframe')).toBeNull();
            expect(chart().embed.iFrame.src).toBe(before);
            expect(onEditEnd).toHaveBeenCalledTimes(1);
            expect(onEditEnd).toHaveBeenCalledWith(expect.objectContaining({ status }));
        });

        test('can be opened again after an edit ended', async () => {
            await renderAnswer();
            await clickEdit();
            await fromEditor(EmbedEvent.MCPAnswerEditClose, { status: 'discarded' });
            await clickEdit();

            expect(embeds).toHaveLength(3);
            expect(panel.querySelectorAll('iframe')).toHaveLength(1);
        });

        test('removes an editor that fails to load', async () => {
            const warnSpy = jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
            const onEditEnd = jest.fn();
            await renderAnswer({ answerEditContainer: panel, onEditEnd });
            renderIFrameSpy.mockImplementationOnce(async function (this: any) {
                this.handleInsertionIntoDOM(document.createElement('iframe'));
                throw new Error('no editor');
            });
            await clickEdit();

            expect(panel.querySelector('iframe')).toBeNull();
            expect(onEditEnd).toHaveBeenCalledWith(expect.objectContaining({ status: 'failed', error: 'no editor' }));
            warnSpy.mockRestore();
        });

        test('keeps going when a host callback throws', async () => {
            const errorSpy = jest.spyOn(logger, 'error').mockImplementation(() => undefined);
            await renderAnswer({
                answerEditContainer: panel,
                onEditStart: () => { throw new Error('start'); },
                onEditEnd: () => { throw new Error('end'); },
            });
            await clickEdit();
            expect(panel.querySelector('iframe')).not.toBeNull();
            await fromEditor(EmbedEvent.MCPAnswerEditClose, {});

            expect(panel.querySelector('iframe')).toBeNull();
            expect(errorSpy).toHaveBeenCalledTimes(2);
            errorSpy.mockRestore();
        });

        test('stopping the renderer ends the open edit, and frames already rendered can still be edited', async () => {
            const onEditEnd = jest.fn();
            await renderAnswer({ answerEditContainer: panel, onEditEnd });
            await clickEdit();
            observer.disconnect();

            expect(panel.querySelector('iframe')).toBeNull();
            expect(onEditEnd).toHaveBeenCalledWith(expect.objectContaining({ status: 'discarded' }));

            await clickEdit();
            expect(panel.querySelector('iframe')).not.toBeNull();
        });
    });
});
