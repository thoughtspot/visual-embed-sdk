import { DataAppEmbed } from './data-app';
import { SpotterExperienceVersion } from './spotter-utils';
import { TsEmbed } from './ts-embed';
import * as authInstance from '../auth';
import * as processTriggerInstance from '../utils/processTrigger';
import { init } from '../index';
import {
    Action,
    AuthType,
    EmbedErrorCodes,
    EmbedErrorSeverity,
    EmbedEvent,
    ErrorDetailsTypes,
    HostEvent,
    RuntimeFilterOp,
} from '../types';
import { logger } from '../utils/logger';
import {
    getDocumentBody,
    getIFrameSrc,
    getIFrameEl,
    getRootEl,
    defaultParamsWithoutHiddenActions as defaultParams,
    expectUrlMatchesWithParams,
    expectUrlToHaveParamsWithValues,
} from '../test/test-utils';
import { ERROR_MESSAGE } from '../errors';

const thoughtSpotHost = 'tshost';

beforeAll(() => {
    init({
        thoughtSpotHost,
        authType: AuthType.None,
    });
    jest.spyOn(authInstance, 'postLoginService').mockImplementation(() => Promise.resolve(undefined));
    jest.spyOn(window, 'alert');
});

beforeEach(() => {
    document.body.innerHTML = getDocumentBody();
});

describe('DataAppEmbed', () => {
    it('loads the App embed route on the v2 shell, without enableDataApps', async () => {
        const embed = new DataAppEmbed(getRootEl(), { dataAppId: 'app-1' });
        await embed.render();
        expectUrlMatchesWithParams(
            getIFrameSrc(),
            `http://${thoughtSpotHost}/v2/?${defaultParams}#/embed/insights/apps/app-1`,
        );
    });

    it('URL-encodes the App id in the path', async () => {
        const embed = new DataAppEmbed(getRootEl(), { dataAppId: 'a/../b' });
        await embed.render();
        expect(getIFrameSrc()).toContain('#/embed/insights/apps/a%2F..%2Fb');
    });

    it('raises a validation error and renders no frame without an App id', async () => {
        const embed = new DataAppEmbed(getRootEl(), { dataAppId: '' });
        const handleError = jest.spyOn(embed as any, 'handleError').mockImplementation(() => undefined);
        await embed.render();
        expect(handleError).toHaveBeenCalledWith({
            errorType: ErrorDetailsTypes.VALIDATION_ERROR,
            message: ERROR_MESSAGE.DATA_APP_ID_MISSING,
            code: EmbedErrorCodes.DATA_APP_ID_MISSING,
            severity: EmbedErrorSeverity.SEV1,
            error: ERROR_MESSAGE.DATA_APP_ID_MISSING,
        });
        expect(getIFrameEl()).toBeNull();
        expect((embed as any).isRendered).toBeFalsy();
    });

    it('keeps the view config defaults set by the base class', () => {
        const embed = new DataAppEmbed(getRootEl(), { dataAppId: 'app-1' });
        expect((embed as any).viewConfig).toMatchObject({
            embedComponentType: 'dataApp',
            dataAppId: 'app-1',
            excludeRuntimeFiltersfromURL: true,
            excludeRuntimeParametersfromURL: true,
        });
    });

    it('sends runtime filters and parameters at init, never in the URL', async () => {
        const embed = new DataAppEmbed(getRootEl(), {
            dataAppId: 'app-1',
            runtimeFilters: [
                { columnName: 'Region', operator: RuntimeFilterOp.IN, values: ['West', 'East'] },
            ],
            runtimeParameters: [{ name: 'Discount', value: 10 }],
            // Asking for the URL is overridden: a URL would keep them in
            // history and logs.
            excludeRuntimeFiltersfromURL: false,
            excludeRuntimeParametersfromURL: false,
        } as any);
        await embed.render();
        expect(getIFrameSrc()).not.toContain('col1');
        expect(getIFrameSrc()).not.toContain('param1');
        const initData = await (embed as any).getAppInitData();
        expect(initData.runtimeFilterParams).toBe('col1=Region&op1=IN&val1=West&val1=East');
        expect(initData.runtimeParameterParams).toBe('param1=Discount&paramVal1=10');
    });

    it('sends the Spotter experience version the host opted in to', async () => {
        const embed = new DataAppEmbed(getRootEl(), {
            dataAppId: 'app-1',
            spotterExperienceVersion: SpotterExperienceVersion.SPOTTER_2026_11,
        });
        await embed.render();
        expect(new URL(getIFrameSrc()).searchParams.get('spotterExperienceVersion')).toBe(
            SpotterExperienceVersion.SPOTTER_2026_11,
        );
    });

    it('sends no Spotter experience version when the host does not opt in', async () => {
        const embed = new DataAppEmbed(getRootEl(), { dataAppId: 'app-1' });
        await embed.render();
        expect(new URL(getIFrameSrc()).searchParams.has('spotterExperienceVersion')).toBe(false);
    });

    it('sends the Spotter panel options, with starter prompts at init only', async () => {
        const starterPrompts = {
            enable: true,
            dataApp: [{ label: 'Top regions', prompt: 'Which regions sold the most?' }],
        };
        const embed = new DataAppEmbed(getRootEl(), {
            dataAppId: 'app-1',
            showSpotterLimitations: true,
            spotterChatConfig: { starterPrompts },
        });
        await embed.render();
        const params = new URL(getIFrameSrc()).searchParams;
        expect(params.get('showSpotterLimitations')).toBe('true');
        // The switch travels with the prompts, not as the legacy URL flag.
        expect(params.has('enableStarterPrompts')).toBe(false);
        expect(decodeURIComponent(getIFrameSrc())).not.toContain('Which regions sold the most?');
        const initData = await (embed as any).getAppInitData();
        expect(initData.embedParams.starterPrompts).toEqual(starterPrompts);
    });

    it('sends no Spotter panel options when the host sets none', async () => {
        const embed = new DataAppEmbed(getRootEl(), { dataAppId: 'app-1' });
        await embed.render();
        const params = new URL(getIFrameSrc()).searchParams;
        expect(params.has('showSpotterLimitations')).toBe(false);
        const initData = await (embed as any).getAppInitData();
        expect(initData.embedParams?.starterPrompts).toBeUndefined();
    });

    it('opens in dark appearance when isDarkMode is set', async () => {
        const embed = new DataAppEmbed(getRootEl(), { dataAppId: 'app-1', isDarkMode: true });
        await embed.render();
        const params = new URL(getIFrameSrc()).searchParams;
        expect(params.get('isDarkMode')).toBe('true');
        expect(params.get('radiantThemeEnabled')).toBe('true');
    });

    it('sends the styles set on the embed at init', async () => {
        const style = {
            customCSSUrl: 'https://cdn.example.com/app-theme.css',
            customCSS: {
                variables: { '--ts-var-root-background': '#f6f8fa' },
                rules_UNSTABLE: { h1: { 'font-weight': '600' } },
            },
        };
        const embed = new DataAppEmbed(getRootEl(), {
            dataAppId: 'app-1',
            customizations: { style },
        });
        await embed.render();
        const initData = await (embed as any).getAppInitData();
        expect(initData.customisations.style).toEqual(style);
    });

    it('ignores fullHeight with a warning', () => {
        const warn = jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
        const embed = new DataAppEmbed(getRootEl(), {
            dataAppId: 'app-1',
            fullHeight: true,
        } as any);
        expect(warn).toHaveBeenCalledTimes(1);
        expect((embed as any).viewConfig.fullHeight).toBe(false);
        warn.mockRestore();
    });

    it('sends UpdateDataAppControls as given, with no App id or context', async () => {
        const embed = new DataAppEmbed(getRootEl(), { dataAppId: 'app-1' });
        await embed.render();
        const send = jest
            .spyOn((embed as any).hostEventClient, 'triggerHostEvent')
            .mockResolvedValue(undefined);
        const payload = {
            controls: [
                { id: 'depot', value: { op: 'in', values: ['Austin'] } },
                { id: 'region', value: null },
            ],
        };

        await embed.trigger(HostEvent.UpdateDataAppControls, payload);

        expect(send).toHaveBeenCalledWith('UpdateDataAppControls', payload, undefined);
    });

    describe('App header', () => {
        it.each([
            [true, 'true'],
            [false, 'false'],
        ])('puts hideDataAppHeader=%p in the frame URL', async (value, text) => {
            const embed = new DataAppEmbed(getRootEl(), {
                dataAppId: 'app-1',
                hideDataAppHeader: value,
            });
            await embed.render();
            expect(new URL(getIFrameSrc()).searchParams.get('hideDataAppHeader')).toBe(text);
        });

        it('leaves hideDataAppHeader out of the URL when unset', async () => {
            const embed = new DataAppEmbed(getRootEl(), { dataAppId: 'app-1' });
            await embed.render();
            expect(new URL(getIFrameSrc()).searchParams.has('hideDataAppHeader')).toBe(false);
        });

        // The payload also spreads the view config; a non-boolean value
        // shows that the param handling, which sends a boolean, ran.
        it.each([
            ['yes', true],
            [false, false],
            [undefined, undefined],
        ])('sends hideDataAppHeader=%p in UpdateEmbedParams as %p', async (value, expected) => {
            const embed = new DataAppEmbed(getRootEl(), {
                dataAppId: 'app-1',
                ...(value === undefined ? {} : { hideDataAppHeader: value as any }),
            });

            const params = await (embed as any).getUpdateEmbedParamsObject();

            expect(params.hideDataAppHeader).toBe(expected);
            expect('hideDataAppHeader' in params).toBe(expected !== undefined);
        });

        it.each([
            [
                'hidden and disabled',
                {
                    hiddenActions: [Action.Remove, Action.MakeACopy],
                    disabledActions: [Action.Share],
                    disabledActionReason: 'Not here',
                },
                {
                    hideAction: JSON.stringify([Action.ReportError, Action.Remove, Action.MakeACopy]),
                    disableAction: JSON.stringify([Action.Share]),
                    disableHint: 'Not here',
                },
            ],
            [
                'visible',
                { visibleActions: [Action.Share, Action.Present] },
                { visibleAction: JSON.stringify([Action.Share, Action.Present]) },
            ],
        ])('sends the %s header actions to the App page as JSON', async (_, options, expected) => {
            const embed = new DataAppEmbed(getRootEl(), { dataAppId: 'app-1', ...options });
            await embed.render();
            expectUrlToHaveParamsWithValues(getIFrameSrc(), expected);
        });

        it('raises CONFLICTING_ACTIONS_CONFIG and loads no App with hidden and visible actions', async () => {
            const loggerError = jest.spyOn(logger, 'error').mockImplementation(() => undefined);
            const onError = jest.fn();
            const embed = new DataAppEmbed(getRootEl(), {
                dataAppId: 'app-1',
                hiddenActions: [Action.Remove],
                visibleActions: [Action.Share],
            });
            embed.on(EmbedEvent.Error, onError);

            try {
                await embed.render();

                expect(onError).toHaveBeenCalledWith(
                    expect.objectContaining({
                        errorType: ErrorDetailsTypes.VALIDATION_ERROR,
                        code: EmbedErrorCodes.CONFLICTING_ACTIONS_CONFIG,
                    }),
                    expect.anything(),
                );
                expect(getIFrameEl()).toBeNull();
            } finally {
                loggerError.mockRestore();
            }
        });

        it('passes a rejected UpdateDataAppName on as Error', () => {
            const onError = jest.fn();
            const embed = new DataAppEmbed(getRootEl(), { dataAppId: 'app-1' });
            embed.on(EmbedEvent.Error, onError);

            (embed as any).executeCallbacks(EmbedEvent.Error, {
                type: EmbedEvent.Error,
                data: {
                    errorType: 'VALIDATION_ERROR',
                    code: 'HOST_EVENT_VALIDATION',
                    message: 'UpdateDataAppName needs a name that is not empty.',
                },
            });

            expect(onError).toHaveBeenCalledTimes(1);
        });

        it('passes a failed App load on as Error, with the code in EmbedErrorCodes', () => {
            const onError = jest.fn();
            const embed = new DataAppEmbed(getRootEl(), { dataAppId: 'app-1' });
            embed.on(EmbedEvent.Error, onError);

            // As ThoughtSpot sends it, so the code is a literal here.
            (embed as any).executeCallbacks(EmbedEvent.Error, {
                type: EmbedEvent.Error,
                data: {
                    dataAppId: 'app-1',
                    errorType: 'API',
                    code: 'DATA_APP_LOAD_FAILED',
                    message: 'Apps are not enabled.',
                },
            });

            expect(onError).toHaveBeenCalledTimes(1);
            expect(onError.mock.calls[0][0].data).toMatchObject({
                errorType: ErrorDetailsTypes.API,
                code: EmbedErrorCodes.DATA_APP_LOAD_FAILED,
            });
        });

        it('sends UpdateDataAppName with the name only, and no App id', async () => {
            const embed = new DataAppEmbed(getRootEl(), { dataAppId: 'app-1' });
            await embed.render();
            const send = jest
                .spyOn((embed as any).hostEventClient, 'triggerHostEvent')
                .mockResolvedValue(undefined);

            await embed.trigger(HostEvent.UpdateDataAppName, { name: 'Regional sales' });

            expect(send).toHaveBeenCalledWith(
                HostEvent.UpdateDataAppName,
                { name: 'Regional sales' },
                undefined,
            );
        });
    });

    it.each([
        [
            HostEvent.UpdateRuntimeFilters,
            [{ columnName: 'Region', operator: RuntimeFilterOp.EQ, values: ['West'] }],
            'UPDATE_RUNTIME_FILTERS_VALIDATION',
        ],
        [HostEvent.UpdateParameters, [{ name: 'Discount', value: 10 }], 'UPDATE_PARAMETERS_VALIDATION'],
        [
            HostEvent.UpdateDataAppControls,
            { controls: [{ id: 'depot', value: null }] },
            'UPDATE_DATA_APP_CONTROLS_VALIDATION',
        ],
    ])('resolves a refused %s with success false, without rejecting', async (event, payload, code) => {
        const embed = new DataAppEmbed(getRootEl(), { dataAppId: 'app-1' });
        await embed.render();
        const refusal = {
            success: false,
            errorType: 'VALIDATION_ERROR',
            code,
            message: 'No App session was open.',
        };
        const send = jest.spyOn(processTriggerInstance, 'processTrigger').mockResolvedValue(refusal);

        await expect(embed.trigger(event as HostEvent, payload as any)).resolves.toEqual(refusal);
        expect(send).toHaveBeenCalledWith(expect.anything(), event, expect.anything(), payload, undefined);
        send.mockRestore();
    });

    describe('navigateToDataApp', () => {
        it('navigates to the App and keeps the filters and parameters', async () => {
            const embed = new DataAppEmbed(getRootEl(), {
                dataAppId: 'app-1',
                runtimeFilters: [{ columnName: 'Region', operator: RuntimeFilterOp.EQ, values: ['West'] }],
            });
            await embed.render();
            const trigger = jest.spyOn(embed as any, 'trigger').mockResolvedValue(undefined);

            await embed.navigateToDataApp('app/2');

            // Like navigateToLiveboard(): Navigate only, no UpdateEmbedParams.
            expect(trigger).toHaveBeenCalledTimes(1);
            expect(trigger).toHaveBeenCalledWith(HostEvent.Navigate, 'embed/insights/apps/app%2F2');
            expect((embed as any).viewConfig.runtimeFilters).toHaveLength(1);
        });

        it('opens a shown pre-render\'s App once its filters and parameters apply', async () => {
            const embed = new DataAppEmbed(getRootEl(), { dataAppId: 'app-2' });
            const navigate = jest.spyOn(embed, 'navigateToDataApp').mockResolvedValue(undefined);
            let applyParams: () => void = () => undefined;
            const base = jest
                .spyOn(TsEmbed.prototype as any, 'beforePrerenderVisible')
                .mockImplementation(function (this: any) {
                    this.preRenderParamsApplied = new Promise<void>((resolve) => {
                        applyParams = resolve;
                    });
                });
            embed.isEmbedContainerLoaded = true;

            (embed as any).beforePrerenderVisible();
            await Promise.resolve();
            expect(navigate).not.toHaveBeenCalled();

            applyParams();
            await (embed as any).preRenderParamsApplied;
            await Promise.resolve();
            expect(navigate).toHaveBeenCalledWith('app-2');
            base.mockRestore();
        });

        it('renders the App when the embed is not rendered yet', async () => {
            const embed = new DataAppEmbed(getRootEl(), { dataAppId: 'app-1' });
            await embed.navigateToDataApp('app-2');
            expect(getIFrameSrc()).toContain('#/embed/insights/apps/app-2');
        });

        it('raises a validation error instead of navigating without an App id', async () => {
            const embed = new DataAppEmbed(getRootEl(), { dataAppId: 'app-1' });
            await embed.render();
            const handleError = jest.spyOn(embed as any, 'handleError').mockImplementation(() => undefined);
            const trigger = jest.spyOn(embed as any, 'trigger').mockResolvedValue(undefined);

            await embed.navigateToDataApp('');

            expect(handleError).toHaveBeenCalledWith(
                expect.objectContaining({ code: EmbedErrorCodes.DATA_APP_ID_MISSING }),
            );
            expect(trigger).not.toHaveBeenCalled();
            expect((embed as any).viewConfig.dataAppId).toBe('app-1');
        });
    });
});
