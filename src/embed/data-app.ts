import {
    Action,
    BaseViewConfig,
    customCssInterface,
    CustomisationsInterface,
    CustomStyles,
    DefaultAppInitData,
    DisabledActionReasonMap,
    EmbedErrorCodes,
    EmbedErrorSeverity,
    EmbedEvent,
    ErrorDetailsTypes,
    HostEvent,
    Param,
    RuntimeFilter,
    RuntimeParameter,
} from '../types';
import { CustomCssVariables } from '../css-variables';
import { ERROR_MESSAGE } from '../errors';
import { getQueryParamString, setParamIfDefined } from '../utils';
import { logger } from '../utils/logger';
import { SpotterChatViewConfig } from './conversation';
import {
    buildStarterPromptsAppInitData,
    SpotterExperienceVersion,
    withEmbedParams,
} from './spotter-utils';
import { TsEmbed } from './ts-embed';

/**
 * CSS variables that style an App: the ThoughtSpot variables in
 * {@link CustomCssVariables}, and the CSS custom properties the App itself
 * reads. An App's own variables are named by its author, so any name that
 * starts with `--` is accepted.
 * @version SDK: %NEXT_SDK_VERSION% | ThoughtSpot Cloud: 27.2.0.cl
 * @group Embed components
 */
export type DataAppCssVariables = CustomCssVariables & {
    [name: `--${string}`]: string;
};

/**
 * Customizations for an App. Same as {@link CustomisationsInterface}, except
 * that `style.customCSS.variables` also accepts the App's own CSS variables.
 * @version SDK: %NEXT_SDK_VERSION% | ThoughtSpot Cloud: 27.2.0.cl
 * @group Embed components
 */
export interface DataAppCustomizations extends Omit<CustomisationsInterface, 'style'> {
    style?: Omit<CustomStyles, 'customCSS'> & {
        customCSS?: Omit<customCssInterface, 'variables'> & {
            variables?: DataAppCssVariables;
        };
    };
}

/**
 * The view configuration for an embedded App.
 * @version SDK: 1.55.0 | ThoughtSpot Cloud: 26.12.0.cl
 * @group Embed components
 */
export interface DataAppEmbedViewConfig {
    /**
     * The ID of the App to embed. The App opens on its published version.
     *
     * Supported embed types: `DataAppEmbed`
     * @version SDK: 1.55.0 | ThoughtSpot Cloud: 26.12.0.cl
     * @example
     * ```js
     * const embed = new DataAppEmbed('#tsEmbed', {
     *    dataAppId: '<app-id>',
     * });
     * ```
     */
    dataAppId: string;
    /**
     * Hides the header above the App, with the App's name and its actions,
     * so that the App fills the frame.
     *
     * Supported embed types: `DataAppEmbed`
     * @version SDK: 1.55.1 | ThoughtSpot Cloud: 26.12.0.cl
     * @default false
     * @example
     * ```js
     * const embed = new DataAppEmbed('#tsEmbed', {
     *    dataAppId: '<app-id>',
     *    hideDataAppHeader: true,
     * });
     * ```
     */
    hideDataAppHeader?: boolean;
    /**
     * The actions to remove from the embedded App. Hidden actions are not
     * shown at all.
     *
     * The list applies to every action in the embedded App: in the App
     * header, `Action.Present` (the **Present** item of the **More** menu),
     * and elsewhere, such as the Spotter chat button.
     *
     * Use either this or {@link visibleActions}, not both. If both are set,
     * the App does not load, and {@link EmbedEvent.Error} is emitted with the
     * code `CONFLICTING_ACTIONS_CONFIG`.
     *
     * Supported embed types: `DataAppEmbed`
     * @version SDK: 1.55.1 | ThoughtSpot Cloud: 26.12.0.cl
     * @example
     * ```js
     * const embed = new DataAppEmbed('#tsEmbed', {
     *    dataAppId: '<app-id>',
     *    hiddenActions: [Action.Present],
     * });
     * ```
     */
    hiddenActions?: Action[];
    /**
     * The actions to disable in the embedded App. Disabled actions are grayed
     * out: still shown, but they cannot be clicked. The list applies to every
     * action in the embedded App, as {@link hiddenActions} describes.
     *
     * Supported embed types: `DataAppEmbed`
     * @version SDK: 1.55.1 | ThoughtSpot Cloud: 26.12.0.cl
     * @example
     * ```js
     * const embed = new DataAppEmbed('#tsEmbed', {
     *    dataAppId: '<app-id>',
     *    disabledActions: [Action.Present],
     *    disabledActionReason: 'Presenting is turned off for your account',
     * });
     * ```
     */
    disabledActions?: Action[];
    /**
     * The tooltip to show on the actions in {@link disabledActions}: one
     * string for every action, or a {@link DisabledActionReasonMap} to give
     * each action its own reason.
     *
     * Supported embed types: `DataAppEmbed`
     * @version SDK: 1.55.1 | ThoughtSpot Cloud: 26.12.0.cl
     * @example
     * ```js
     * const embed = new DataAppEmbed('#tsEmbed', {
     *    dataAppId: '<app-id>',
     *    disabledActions: [Action.Present],
     *    disabledActionReason: {
     *        [Action.Present]: 'Presenting is turned off for your account',
     *        GENERIC_REASON: 'Not available here',
     *    },
     * });
     * ```
     */
    disabledActionReason?: string | DisabledActionReasonMap;
    /**
     * The only actions to show in the embedded App: every action not listed
     * is hidden, anywhere in the App. That covers `Action.Present` in the App
     * header and the rest of the App, such as the Spotter chat button, as
     * {@link hiddenActions} describes.
     *
     * Use either this or {@link hiddenActions}, not both. If both are set, the
     * App does not load, and {@link EmbedEvent.Error} is emitted with the code
     * `CONFLICTING_ACTIONS_CONFIG`.
     *
     * Supported embed types: `DataAppEmbed`
     * @version SDK: 1.55.1 | ThoughtSpot Cloud: 26.12.0.cl
     * @example
     * ```js
     * const embed = new DataAppEmbed('#tsEmbed', {
     *    dataAppId: '<app-id>',
     *    visibleActions: [Action.Present],
     * });
     * ```
     */
    visibleActions?: Action[];
    /**
     * Runtime filters applied to every ThoughtSpot data step of the App, on
     * top of the filters the viewer picks in it. A filter names a column of
     * the step's Model; a step whose Model has no such column is not
     * filtered by it, as on a Liveboard. Filters are sent when the App opens,
     * never in the URL: `excludeRuntimeFiltersfromURL` is always on.
     *
     * Every filter needs at least one value. A filter without values is
     * refused: the App does not open.
     *
     * Runtime filters do not reach the App's agent steps that ask Spotter,
     * or data from connectors. While any are set, the App's Spotter chat is
     * not shown.
     *
     * To change them after the App opens, use `HostEvent.UpdateRuntimeFilters`.
     * Filters merge by column: a filter on a new column is added, one on a
     * column already filtered replaces it. Nothing can be removed from an
     * open App.
     *
     * Supported embed types: `DataAppEmbed`
     * @version SDK: 1.55.1 | ThoughtSpot Cloud: 26.12.0.cl
     * @example
     * ```js
     * const embed = new DataAppEmbed('#tsEmbed', {
     *    dataAppId: '<app-id>',
     *    runtimeFilters: [
     *        { columnName: 'Region', operator: RuntimeFilterOp.IN, values: ['West', 'East'] },
     *    ],
     * });
     * ```
     */
    runtimeFilters?: RuntimeFilter[];
    /**
     * Runtime parameter values applied to every ThoughtSpot data step of the
     * App whose Model defines the parameter. Sent when the App opens, never in
     * the URL: `excludeRuntimeParametersfromURL` is always on.
     *
     * To change a hidden parameter after the App opens, use
     * `HostEvent.UpdateParameters`. Parameters merge by name, and nothing can
     * be removed from an open App. A parameter the viewer sees is one of the
     * App's controls: set it with `HostEvent.UpdateDataAppControls`.
     *
     * Supported embed types: `DataAppEmbed`
     * @version SDK: 1.55.1 | ThoughtSpot Cloud: 26.12.0.cl
     * @example
     * ```js
     * const embed = new DataAppEmbed('#tsEmbed', {
     *    dataAppId: '<app-id>',
     *    runtimeParameters: [{ name: 'Discount', value: 10 }],
     * });
     * ```
     */
    runtimeParameters?: RuntimeParameter[];
    /**
     * The Spotter experience version to load for the Spotter panel shown
     * within this embed. Without it the App shows no Spotter panel, whatever
     * the ThoughtSpot instance is set to.
     *
     * Supported embed types: `DataAppEmbed`
     * @version SDK: 1.55.1 | ThoughtSpot Cloud: 26.12.0.cl
     * @example
     * ```js
     * const embed = new DataAppEmbed('#tsEmbed', {
     *    dataAppId: '<app-id>',
     *    spotterExperienceVersion: SpotterExperienceVersion.SPOTTER_2026_11,
     * });
     * ```
     */
    spotterExperienceVersion?: SpotterExperienceVersion;
    /**
     * Starter prompts for the App's Spotter panel, shown while the chat is
     * empty. Turn them on with `starterPrompts.enable`, and set up to 4 in
     * `starterPrompts.dataApp`. Without `dataApp`, the panel shows the
     * prompts in `starterPrompts.quick`, as a Liveboard's panel does, and the
     * default ones when that is unset too. Set `spotterExperienceVersion`
     * too: without it the App shows no Spotter panel.
     *
     * Supported embed types: `DataAppEmbed`
     * @version SDK: %NEXT_SDK_VERSION% | ThoughtSpot Cloud: 27.2.0.cl
     * @example
     * ```js
     * const embed = new DataAppEmbed('#tsEmbed', {
     *    dataAppId: '<app-id>',
     *    spotterExperienceVersion: SpotterExperienceVersion.SPOTTER_2026_11,
     *    spotterChatConfig: {
     *        starterPrompts: {
     *            enable: true,
     *            dataApp: [
     *                { label: 'Top regions', prompt: 'Which regions sold the most?' },
     *            ],
     *        },
     *    },
     * });
     * ```
     */
    spotterChatConfig?: Pick<SpotterChatViewConfig, 'starterPrompts'>;
    /**
     * Shows Spotter's limitations text under the chat input in the App's
     * Spotter panel. Set `spotterExperienceVersion` too: without it the App
     * shows no Spotter panel.
     *
     * Supported embed types: `DataAppEmbed`
     * @version SDK: %NEXT_SDK_VERSION% | ThoughtSpot Cloud: 27.2.0.cl
     * @default false
     * @example
     * ```js
     * const embed = new DataAppEmbed('#tsEmbed', {
     *    dataAppId: '<app-id>',
     *    spotterExperienceVersion: SpotterExperienceVersion.SPOTTER_2026_11,
     *    showSpotterLimitations: true,
     * });
     * ```
     */
    showSpotterLimitations?: boolean;
    /**
     * Opens the App, its header and its Spotter panel in dark appearance
     * when `true`, overriding the `isDarkMode` value passed to `init`. To
     * switch after the App opens, use `HostEvent.UpdateTheme`.
     *
     * An App built with one appearance, or set to one, keeps it.
     *
     * Supported embed types: `DataAppEmbed`
     * @version SDK: %NEXT_SDK_VERSION% | ThoughtSpot Cloud: 27.2.0.cl
     * @example
     * ```js
     * const embed = new DataAppEmbed('#tsEmbed', {
     *    dataAppId: '<app-id>',
     *    isDarkMode: true,
     * });
     * // Later, when your application switches theme
     * embed.trigger(HostEvent.UpdateTheme, { isDarkMode: false });
     * ```
     */
    isDarkMode?: boolean;
    /**
     * Styles the App with custom CSS: variables, rules and a CSS file. The
     * styles apply inside the App as well as to the header and the Spotter
     * panel around it. Values set here take precedence over the
     * `customizations` passed to `init`.
     *
     * An App's own CSS variables are named by its author: pass the names the
     * App uses in `variables`, next to any ThoughtSpot `--ts-var-*` variable.
     *
     * The `customCSSUrl` file must be served with CORS headers that allow the
     * ThoughtSpot origin. For a font the styles load from another domain, add
     * that domain to the CSP connect-src allowlist of the ThoughtSpot instance.
     *
     * Supported embed types: `DataAppEmbed`
     * @version SDK: %NEXT_SDK_VERSION% | ThoughtSpot Cloud: 27.2.0.cl
     * @example
     * ```js
     * const embed = new DataAppEmbed('#tsEmbed', {
     *    dataAppId: '<app-id>',
     *    customizations: {
     *        style: {
     *            customCSSUrl: 'https://cdn.example.com/app-theme.css',
     *            customCSS: {
     *                variables: {
     *                    // A variable the App's author named
     *                    '--acme-accent': '#2359b6',
     *                    '--ts-var-root-background': '#f6f8fa',
     *                },
     *                rules_UNSTABLE: { 'h1': { 'font-weight': '600' } },
     *            },
     *        },
     *    },
     * });
     * ```
     */
    customizations?: DataAppCustomizations;
}

/**
 * Embed a single ThoughtSpot App by its ID.
 *
 * The App fills its container element: `fullHeight` is not supported. Apps
 * must be turned on for the ThoughtSpot instance.
 *
 * The header above the App shows the App's name and a **More** menu with
 * **Present**. Hide or disable **Present** (`Action.Present`), and actions
 * in the rest of the App such as the Spotter chat button and a tile's query
 * details, with `hiddenActions`, `disabledActions` (with
 * `disabledActionReason`) and `visibleActions`. Hide the whole header with
 * `hideDataAppHeader`, and set the name it shows with
 * `HostEvent.UpdateDataAppName`.
 * @version SDK: 1.55.0 | ThoughtSpot Cloud: 26.12.0.cl
 * @group Embed components
 * @example
 * ```js
 * const embed = new DataAppEmbed('#tsEmbed', {
 *   dataAppId: '<app-id>',
 * });
 * embed.render();
 * ```
 * @example
 * ```js
 * // Configure the App header
 * const embed = new DataAppEmbed('#tsEmbed', {
 *   dataAppId: '<app-id>',
 *   disabledActions: [Action.Present],
 *   disabledActionReason: 'Presenting is turned off for your account',
 * });
 * embed.render();
 *
 * // Show another name in the header. The App is not renamed.
 * embed.trigger(HostEvent.UpdateDataAppName, { name: 'Regional sales' });
 * ```
 */
export class DataAppEmbed extends TsEmbed {
    protected viewConfig: DataAppEmbedViewConfig & BaseViewConfig;

    constructor(container: HTMLElement, viewConfig: DataAppEmbedViewConfig) {
        let config: DataAppEmbedViewConfig & BaseViewConfig = {
            embedComponentType: 'dataApp',
            ...viewConfig,
        };
        // Not in the view config type, but a JS caller can still pass it.
        if ((config as { fullHeight?: boolean }).fullHeight) {
            logger.warn('DataAppEmbed does not support fullHeight; it is ignored.');
            config = { ...config, fullHeight: false } as DataAppEmbedViewConfig;
        }
        // Runtime filters and parameters go in the init message only: a URL
        // would leave them in the browser history and the server logs.
        config = {
            ...config,
            excludeRuntimeFiltersfromURL: true,
            excludeRuntimeParametersfromURL: true,
        } as DataAppEmbedViewConfig & BaseViewConfig;
        super(container, config);
    }

    /**
     * The URL of the App page, on the blink-v2 shell.
     */
    public getIframeSrc(): string {
        const path = this.getDataAppPath(this.viewConfig.dataAppId);
        return `${this.getRootIframeSrc()}/${path}${this.getThoughtSpotPostUrlParams()}`;
    }

    /**
     * Host event validation errors always reach `EmbedEvent.Error`: the App
     * has no host events v1 behaviour to keep.
     */
    protected shouldSkipEvent(eventType: EmbedEvent, data: any): boolean {
        return false;
    }

    // Serialized as AppEmbed does, so action lists reach the App page as JSON.
    protected getEmbedParams() {
        return getQueryParamString(this.getUrlQueryParamsObject(), true);
    }

    protected getEmbedParamsObject() {
        const params = this.getBaseQueryParams();
        setParamIfDefined(params, Param.HideDataAppHeader, this.viewConfig.hideDataAppHeader, true);
        setParamIfDefined(
            params,
            Param.SpotterExperienceVersion,
            this.viewConfig.spotterExperienceVersion,
        );
        setParamIfDefined(params, Param.ShowSpotterLimitations, this.viewConfig.showSpotterLimitations, true);
        return params;
    }

    // Starter prompt text goes in the init message, never in the URL.
    protected async getAppInitData(): Promise<DefaultAppInitData> {
        const defaultAppInitData = await super.getAppInitData();
        return withEmbedParams(defaultAppInitData, buildStarterPromptsAppInitData(this.viewConfig));
    }

    private getDataAppPath(dataAppId: string): string {
        return `embed/insights/apps/${encodeURIComponent(dataAppId)}`;
    }

    private reportMissingDataAppId(): void {
        this.handleError({
            errorType: ErrorDetailsTypes.VALIDATION_ERROR,
            message: ERROR_MESSAGE.DATA_APP_ID_MISSING,
            code: EmbedErrorCodes.DATA_APP_ID_MISSING,
            severity: EmbedErrorSeverity.SEV1,
            error: ERROR_MESSAGE.DATA_APP_ID_MISSING,
        });
    }

    public async render(): Promise<DataAppEmbed> {
        if (!this.viewConfig.dataAppId) {
            this.reportMissingDataAppId();
            return this;
        }

        await super.render();
        await this.renderIFrame(this.getIframeSrc());
        return this;
    }

    /**
     * Opens another App in this embed, without reloading the frame.
     *
     * Like `navigateToLiveboard()`, this changes only the App: the runtime
     * filters and runtime parameters stay as they are.
     * @param dataAppId - ID of the App to open.
     * @version SDK: 1.55.1 | ThoughtSpot Cloud: 26.12.0.cl
     * @example
     * ```js
     * dataAppEmbed.navigateToDataApp('<app-id>');
     * ```
     */
    public async navigateToDataApp(dataAppId: string): Promise<void> {
        if (!dataAppId) {
            this.reportMissingDataAppId();
            return;
        }
        this.viewConfig.dataAppId = dataAppId;
        if (this.isRendered) {
            // Not awaited: the App page never answers Navigate.
            this.trigger(HostEvent.Navigate, this.getDataAppPath(dataAppId))
                .catch((error) => logger.warn('Could not navigate to the App', error));
        } else if (this.getPreRenderConfig().id) {
            this.preRender(true);
        } else {
            await this.render();
        }
    }

    protected beforePrerenderVisible(): void {
        super.beforePrerenderVisible();
        this.executeAfterEmbedContainerLoaded(async () => {
            // Wait for this config's filters and parameters, so the App opens
            // under them.
            await this.preRenderParamsApplied;
            this.navigateToDataApp(this.viewConfig.dataAppId);
        });
    }
}
