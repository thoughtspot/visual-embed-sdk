/**
 * Copyright (c) 2022
 *
 * Base classes
 * @summary Base classes
 * @author Ayon Ghosh <ayon.ghosh@thoughtspot.com>
 */

import isEqual from 'lodash/isEqual';
import isEmpty from 'lodash/isEmpty';
import isObject from 'lodash/isObject';
import isPlainObject from 'lodash/isPlainObject';
import forEach from 'lodash/forEach';
import {
    UIPassthroughArrayResponse,
    UIPassthroughEvent,
    UIPassthroughRequest,
} from '../contracts/ui-passthrough-contracts';
// Contract resolution comes from the shared contracts module (the single
// source of truth for event payload shapes) rather than the legacy
// UI-passthrough-only mapping.
import {
    HostEventRequest,
    TriggerData,
    TriggerResponse,
} from '../contracts/host-event-contracts';
import { EmbedEventPayload } from '../contracts/embed-event-payloads';
import {
    isMessageFromIframe,
    postMessageToIframe,
    sendMessageWithResponse,
} from '../utils/transport/iframe-transport';
import { logger } from '../utils/logger';
import { getAuthenticationToken } from '../authToken';
import {
    beginImpersonation,
    endImpersonation,
    getActiveImpersonation,
    ImpersonationDetails,
    ImpersonationEndReason,
    impersonationEmitter,
} from '../impersonation';
import { isTokenRefusedService } from '../utils/authService/authService';
import { reload } from '../utils/processTrigger';
import { AnswerService } from '../utils/graphql/answerService/answerService';
import {
    getEncodedQueryParamsString,
    getCssDimension,
    embedEventStatus,
    setAttributes,
    getCustomisations,
    getRuntimeFilters,
    getDOMNode,
    getFilterQuery,
    getQueryParamString,
    getRuntimeParameters,
    isUndefined,
    getHostEventsConfig,
    getValueFromWindow,
    deserializeParam,
    setParamIfDefined,
} from '../utils';
import { getCustomActions } from '../utils/custom-actions';
import { getDisabledActionReasonParam } from '../utils/actions';
import {
    getThoughtSpotHost,
    URL_MAX_LENGTH,
    DEFAULT_EMBED_WIDTH,
    DEFAULT_EMBED_HEIGHT,
    getV2BasePath,
} from '../config';
import {
    AuthType,
    DOMSelector,
    HostEvent,
    EmbedEvent,
    MessageCallback,
    Action,
    Param,
    EmbedConfig,
    MessageOptions,
    MessageCallbackObj,
    ContextMenuTriggerOptions,
    DefaultAppInitData,
    AllEmbedViewConfig as ViewConfig,
    EmbedErrorDetailsEvent,
    EmbedErrorSeverity,
    ErrorDetailsTypes,
    EmbedErrorCodes,
    MessagePayload,
    ContextType,
    ContextObject,
    PreRenderConfig,
    BaseViewConfig,
} from '../types';
import { uploadMixpanelEvent, MIXPANEL_EVENT } from '../mixpanel-service';
import {
    summarizeCustomizationsForTelemetry,
    summarizeRuntimeDataForTelemetry,
} from '../utils/runtimeTelemetry';
import { getProvidedInitConfig, sanitizeProvidedConfig } from '../utils/providedConfig';
import { reportHostEvent } from '../utils/hostEventTelemetry';
import { processEventData, processAuthFailure } from '../utils/processData';
import { version } from '../utils/sdk-version';
import {
    getAuthPromise,
    renderInQueue,
    handleAuth,
    notifyAuthFailure,
    getInitPromise,
    getIsInitCalled,
    getIsInitCompleted,
} from './base';
import { AuthFailureType } from '../auth';
import { getEmbedConfig } from './embedConfig';
import { ERROR_MESSAGE } from '../errors';
import { PreRenderController, resolvePreRenderConfig } from '../pre-render';
import { getPreauthInfo } from '../utils/sessionInfoService';
import { HostEventClient } from './hostEventClient/host-event-client';
import { getComponentOverridesInitData } from './component-overrides-utils';
import {
    getInterceptInitData,
    handleInterceptEvent,
    processApiInterceptResponse,
    processLegacyInterceptResponse,
} from '../api-intercept';

/** Longer than the delay inside `reload`, which sets the iframe source twice. */
const IMPERSONATION_RELOAD_GUARD_MS = 200;
const reloadingIframes = new WeakSet<HTMLIFrameElement>();
let isStoppingImpersonation = false;

/**
 * Global prefix for all ThoughtSpot postHash Params.
 */
export const THOUGHTSPOT_PARAM_PREFIX = 'ts-';
const TS_EMBED_ID = '_thoughtspot-embed';

// The container applies UpdateEmbedParams through React state, so a delivered
// post is not the same as the params being in effect.
const UPDATE_EMBED_PARAMS_SETTLE_MS = 200;

// The container ignores runtimeFilterParams/runtimeParameterParams unless
// truthy, so null or '' leaves the previous embed's values in place. '&' is
// truthy and parses to {}.
const NO_RUNTIME_PARAMS = '&';

const DESTROY_EMBED_MESSAGE = { type: HostEvent.DestroyEmbed, data: {} };

/**
 * Params kept on the iframe `src` when `excludeConfigFromURL` is set. The rest
 * are sent in the APP_INIT payload.
 * @internal
 */
export const BOOTSTRAP_URL_PARAMS: ReadonlySet<string> = new Set<string>([
    // Marks the app as embedded.
    Param.EmbedApp,
    // The host page URL, used to validate the postMessage origin.
    Param.HostAppUrl,
    // The SDK version.
    Param.Version,
    // The authentication type set in init.
    Param.AuthType,
    // Whether the app signs the user in automatically.
    Param.AutoLogin,
    // Stops the app from redirecting to its login page.
    Param.DisableLoginRedirect,
    // Forces the SAML redirect for EmbeddedSSO.
    Param.ForceSAMLAutoRedirect,
    // Set for cookieless trusted authentication.
    Param.cookieless,
    // Lets the app use the pre-fetched auth info.
    Param.preAuthCache,
    // Tells the app the SDK sends the embed context on iframe load.
    Param.EmbedContext,
    // Blocks access to the full app outside the embed.
    Param.blockNonEmbedFullAppAccess,
    // The org to load, which the auth info depends on.
    Param.OverrideOrgId,
    // The host window height when the iframe loads.
    Param.ViewPortHeight,
    // The host window width when the iframe loads.
    Param.ViewPortWidth,
    // The app's client log level.
    Param.ClientLogLevel,
    // Lets the app override the native console.
    Param.OverrideNativeConsole,
    // An extra Pendo tracking key.
    Param.PendoTrackingKey,
    // The locale for number formatting.
    Param.NumberFormatLocale,
    // The locale for date formatting.
    Param.DateFormatLocale,
    // The currency format.
    Param.CurrencyFormat,
    // The UI language.
    Param.Locale,
    // Turns on dark mode.
    Param.IsDarkMode,
    // Turns on the radiant theme that dark mode needs.
    Param.RadiantThemeEnabled,
    // Marks a SearchEmbed or SearchBarEmbed.
    Param.searchEmbed,
    // Marks a LiveboardEmbed.
    Param.livedBoardEmbed,
    // Marks a SpotterAgentEmbed.
    Param.isSpotterAgentEmbed,
    // Marks a SpotterEmbed.
    Param.SpotterEnabled,
    // Marks an AppEmbed.
    Param.IsFullAppEmbed,
    // Legacy flag for the onBeforeGetVizData API intercept.
    Param.IsOnBeforeGetVizDataInterceptEnabled,
    // Lets the host override links in the app.
    Param.LinkOverride,
    // Turns on version 2 of the link overrides.
    Param.EnableLinkOverridesV2,
    // Stops links from opening in a new tab.
    Param.DisableRedirectionLinksInNewTab,
    // Uses replaceState instead of pushState for app navigation.
    Param.OverrideHistoryState,
    // Shows search results as a table.
    Param.ForceTable,
    // The URL of the custom string IDs file.
    Param.StringIDsUrl,
    // The data sources that search opens with.
    Param.DataSources,
    // Exposes translation IDs in the app.
    Param.ExposeTranslationIDs,
    // The URL of the custom icon sprite.
    Param.IconSpriteUrl,
    // The tag that filters the metadata lists in an AppEmbed.
    Param.Tag,
    // Set when a Liveboard embed shows a single visualization (vizId).
    Param.vizEmbed,
    // Whether search opens with the last-selected data sources.
    Param.UseLastSelectedDataSource,
    // The query mode Spotter opens in.
    Param.DefaultQueryMode,
    // The initial search query. Omitted with excludeSearchTokenStringFromURL.
    Param.searchTokenString,
    // Turns Apps on in the embed. The app reads it at boot, for its routes.
    Param.EnableDataApps,
]);

/**
 * Params sent in the APP_INIT payload instead of the iframe `src`, even without
 * `excludeConfigFromURL`. Each param maps to a check on its value: when the check
 * passes, the value goes in APP_INIT; otherwise it stays on the `src`. Add a param
 * here with its own check to keep it off the URL.
 * @internal
 */
export const APP_INIT_PARAMS: ReadonlyMap<string, (value: unknown) => boolean> = new Map<
    string,
    (value: unknown) => boolean
>([
    // A per-action map can hold a reason for every action, which is
    // too long for a URL. The string form stays on the `src`.
    [Param.DisableActionReason, isPlainObject],
]);

/**
 * The event id map from v2 event names to v1 event id
 * v1 events are the classic embed events implemented in Blink v1
 * We cannot rename v1 event types to maintain backward compatibility
 * @internal
 */
const V1EventMap: Record<string, any> = {};

/**
 * Base class for embedding v2 experience
 * Note: the v2 version of ThoughtSpot Blink is built on the new stack:
 * React+GraphQL
 */
export class TsEmbed {
    /**
     * The DOM node which was inserted by the SDK to either
     * render the iframe or display an error message.
     * This is useful for removing the DOM node when the
     * embed instance is destroyed.
     */
    protected insertedDomEl: Node;

    /**
     * The DOM node where the ThoughtSpot app is to be embedded.
     */
    protected hostElement: HTMLElement;

    /**
     * The key to store the embed instance in the DOM node
     */
    protected embedNodeKey = '__tsEmbed';

    protected embedContainerLoadedKey = '__tsEmbedContainerLoaded';

    protected isAppInitialized = false;

    private initDataParams: Partial<Record<Param, any>> & Record<string, any> = {};

    /**
     * A reference to the iframe within which the ThoughtSpot app
     * will be rendered.
     */
    protected iFrame: HTMLIFrameElement;

    /**
     * Setter for the iframe element
     * @param {HTMLIFrameElement} iFrame HTMLIFrameElement
     */
    protected setIframeElement(iFrame: HTMLIFrameElement): void {
        this.iFrame = iFrame;
        this.hostEventClient.setIframeElement(iFrame);
    }

    protected viewConfig: ViewConfig & {
        visibleTabs?: string[];
        hiddenTabs?: string[];
        showAlerts?: boolean;
    };

    protected embedConfig: EmbedConfig;

    /**
     * The ThoughtSpot hostname or IP address
     */
    protected thoughtSpotHost: string;

    /*
     * This is the base to access ThoughtSpot V2.
     */
    protected thoughtSpotV2Base: string;

    /**
     * A map of event handlers for particular message types triggered
     * by the embedded app; multiple event handlers can be registered
     * against a particular message type.
     */
    private eventHandlerMap: Map<string, MessageCallbackObj[]>;

    /**
     * A flag that is set to true post render.
     */
    protected isRendered: boolean;

    /**
     * A flag to mark if an error has occurred.
     */
    private isError: boolean;

    /**
     * Should we encode URL Query Params using base64 encoding which ThoughtSpot
     * will generate for embedding. This provides additional security to
     * ThoughtSpot clusters against Cross site scripting attacks.
     * @default false
     */
    private shouldEncodeUrlQueryParams = false;

    private defaultHiddenActions = [Action.ReportError];

    /**
     * Owns the pre-render DOM and layout: wrapper, child, container,
     * placeholder and the listeners that keep them aligned. This class keeps
     * the lifecycle (telemetry, events, hand-over) and delegates layout here.
     * Every host callback is read lazily, because subclasses can replace
     * `viewConfig` after this initializer runs.
     */
    private readonly preRenderController: PreRenderController = new PreRenderController({
        getConfig: () => this.getPreRenderConfig(),
        getHostElement: () => this.hostElement,
        getFrameParams: () => this.viewConfig.frameParams,
        isFullHeight: () => !!(this.viewConfig as { fullHeight?: boolean }).fullHeight,
        getPlaceholder: () => this.getPreRenderPlaceHolderElement(),
        getOwner: () => this.getPreRenderObj<TsEmbed>()?.preRenderController,
        syncStyle: () => this.syncPreRenderStyle(),
        getEmbed: () => this,
        getEmbedNodeKey: () => this.embedNodeKey,
        getContainerLoadedKey: () => this.embedContainerLoadedKey,
        getIframe: () => this.iFrame,
        setIframeElement: (iFrame) => this.setIframeElement(iFrame),
        markRendered: () => {
            this.isRendered = true;
        },
        showPreRender: () => {
            this.showPreRender();
        },
        hidePreRender: () => this.hidePreRender(),
    });

    protected hostEventClient: HostEventClient;

    protected isReadyForRenderPromise;
    protected shouldWaitForRenderPromise: boolean;

    /**
     * Handler for fullscreen change events
     */
    private fullscreenChangeHandler: (() => void) | null = null;

    /**
     * Sanitized snapshot of the view config exactly as the developer passed it,
     * before defaults are merged in. Sent with {@link EmbedEvent.GetEmbedConfig},
     * {@link EmbedEvent.GetEmbedContext} and {@link HostEvent.EmbedContext}.
     */
    private readonly providedViewConfig: Record<string, any>;

    constructor(domSelector: DOMSelector, viewConfig?: ViewConfig) {
        this.hostElement = getDOMNode(domSelector);
        this.eventHandlerMap = new Map();
        this.isError = false;
        this.providedViewConfig = sanitizeProvidedConfig(viewConfig);
        this.viewConfig = {
            excludeRuntimeFiltersfromURL: true,
            excludeRuntimeParametersfromURL: true,
            ...viewConfig,
        };
        this.registerAppInit();
        uploadMixpanelEvent(
            MIXPANEL_EVENT.VISUAL_SDK_EMBED_CREATE,
            summarizeRuntimeDataForTelemetry(viewConfig),
        );
        const embedConfig = getEmbedConfig();
        if (embedConfig) {
            this.embedConfig = embedConfig;
            this.thoughtSpotHost = getThoughtSpotHost(embedConfig);
            this.thoughtSpotV2Base = getV2BasePath(embedConfig);
        }
        this.hostEventClient = new HostEventClient(this.iFrame);
        this.shouldWaitForRenderPromise = !getIsInitCompleted();
        const afterInit = () => {
            // Prefer the config captured at construction time; fall back to
            // getEmbedConfig() for the case where init()
            // hadn't been called yet.
            this.embedConfig = embedConfig ?? getEmbedConfig();
            if (!this.embedConfig) {
                logger.error('embedConfig unavailable in afterInit; init() may not have completed');
                return;
            }
            if (!this.embedConfig.authTriggerContainer && !this.embedConfig.useEventForSAMLPopup) {
                this.embedConfig.authTriggerContainer = domSelector;
            }
            this.thoughtSpotHost = getThoughtSpotHost(this.embedConfig);
            this.thoughtSpotV2Base = getV2BasePath(this.embedConfig);
            this.shouldEncodeUrlQueryParams = this.embedConfig.shouldEncodeUrlQueryParams;
        };
        if (!this.shouldWaitForRenderPromise) {
            afterInit();
        } else {
            this.isReadyForRenderPromise = getInitPromise()
                .then(afterInit)
                .catch((err) => {
                    logger.error('SDK init failed before embed could be configured', err);
                    this.throwInitError();
                })
                .finally(() => {
                    this.shouldWaitForRenderPromise = false;
                });
        }
    }

    /**
     * Throws error encountered during initialization.
     */
    private throwInitError() {
        this.handleError({
            errorType: ErrorDetailsTypes.VALIDATION_ERROR,
            message: ERROR_MESSAGE.INIT_SDK_REQUIRED,
            code: EmbedErrorCodes.INIT_ERROR,
            severity: EmbedErrorSeverity.SEV1,
            error: ERROR_MESSAGE.INIT_SDK_REQUIRED,
        });
    }

    /**
     * Handles errors within the SDK
     * @param error The error message or object
     * @param errorDetails The error details
     */
    protected handleError(errorDetails: EmbedErrorDetailsEvent) {
        this.isError = true;
        this.executeCallbacks(EmbedEvent.Error, {
            severity: EmbedErrorSeverity.SEV3,
            ...errorDetails,
        });
        // Log error
        logger.error(errorDetails);
    }

    /**
     * Extracts the type field from the event payload
     * @param event The window message event
     */
    private getEmbedRootElement(): HTMLElement {
        return this.preRenderController.getRootElement(this.hostElement);
    }

    private getEventType(event: MessageEvent) {
        return event.data?.type || event.data?.__type;
    }

    /**
     * Extracts the port field from the event payload
     * @param event  The window message event
     * @returns
     */
    private getEventPort(event: MessageEvent) {
        if (event.ports.length && event.ports[0]) {
            return event.ports[0];
        }
        return null;
    }

    /**
     * Checks if preauth cache is enabled
     * from the view config and embed config
     * @returns boolean
     */
    private isPreAuthCacheEnabled() {
        // Disable preauth cache when:
        // 1. overrideOrgId is present since:
        //    - cached auth info would be for wrong org
        //    - info call response changes for each different overrideOrgId
        // 2. disablePreauthCache is explicitly set to true
        // 3. FullAppEmbed has primary navbar visible since:
        //    - primary navbar requires fresh auth state for navigation
        //    - cached auth may not reflect current user permissions
        const isDisabled =
            this.viewConfig.overrideOrgId !== undefined ||
            this.embedConfig.disablePreauthCache === true ||
            this.isFullAppEmbedWithVisiblePrimaryNavbar();
        return !isDisabled;
    }

    /**
     * Whether the SDK sends {@link HostEvent.EmbedContext} on iframe load and
     * sets the `embedContext` URL flag, so the app knows to wait for it.
     * On unless `disableEmbedContext` is set in the embed config.
     * @returns boolean
     */
    private isEmbedContextEnabled() {
        return this.embedConfig?.disableEmbedContext !== true;
    }

    /**
     * Sends {@link HostEvent.EmbedContext} to the app. A plain postMessage,
     * not {@link TsEmbed.trigger}: nothing replies to it, and the developer
     * did not send it, so it is not reported as a host event.
     */
    private sendEmbedContext() {
        this.getEmbedContextData()
            .then((data) => {
                if (!this.iFrame) return;
                postMessageToIframe(
                    this.iFrame,
                    { type: HostEvent.EmbedContext, data },
                    this.thoughtSpotHost,
                );
            })
            .catch((e) => {
                logger.error(`EmbedContext: failed to send, Error : ${e?.message}`);
            });
    }

    /**
     * Checks if current embed is FullAppEmbed with visible primary navbar
     * @returns boolean
     */
    private isFullAppEmbedWithVisiblePrimaryNavbar(): boolean {
        const appViewConfig = this.viewConfig as any;

        // Check if this is a FullAppEmbed (AppEmbed)
        // showPrimaryNavbar defaults to true if not explicitly set to false
        return (
            appViewConfig.embedComponentType === 'AppEmbed' &&
            appViewConfig.showPrimaryNavbar === true
        );
    }

    /**
     * fix for ts7.sep.cl
     * will be removed for ts7.oct.cl
     * @param event
     * @param eventType
     * @hidden
     */
    private formatEventData(event: MessageEvent, eventType: string) {
        const eventData = {
            ...event.data,
            type: eventType,
        };
        if (!eventData.data) {
            eventData.data = event.data.payload;
        }
        return eventData;
    }

    private subscribedListeners: Record<string, any> = {};

    /**
     * Subscribe to network events (online/offline) that should
     * work regardless of auth status
     */
    private subscribeToNetworkEvents() {
        this.unsubscribeToNetworkEvents();

        const onlineEventListener = (e: Event) => {
            this.trigger(HostEvent.Reload);
        };
        window.addEventListener('online', onlineEventListener);

        const offlineEventListener = (e: Event) => {
            const errorDetails = {
                errorType: ErrorDetailsTypes.NETWORK,
                message: ERROR_MESSAGE.OFFLINE_WARNING,
                code: EmbedErrorCodes.NETWORK_ERROR,
                severity: EmbedErrorSeverity.SEV2,
                offlineWarning: ERROR_MESSAGE.OFFLINE_WARNING,
            };
            this.executeCallbacks(EmbedEvent.Error, errorDetails);
            logger.warn(errorDetails);
        };
        window.addEventListener('offline', offlineEventListener);

        this.subscribedListeners.online = onlineEventListener;
        this.subscribedListeners.offline = offlineEventListener;
    }

    private handleApiInterceptEvent({
        eventData,
        eventPort,
    }: {
        eventData: any;
        eventPort: MessagePort | void;
    }) {
        const executeEvent = (_eventType: EmbedEvent, data: any) => {
            this.executeCallbacks(_eventType, data, eventPort);
        };
        const getUnsavedAnswerTml = async (props: { sessionId?: string; vizId?: string }) => {
            const response = await this.triggerUIPassThrough(
                UIPassthroughEvent.GetUnsavedAnswerTML,
                props,
            );
            return response.filter((item) => item.value)?.[0]?.value;
        };
        handleInterceptEvent({
            eventData,
            executeEvent,
            viewConfig: this.viewConfig,
            getUnsavedAnswerTml,
        });
    }

    private messageEventListener = (event: MessageEvent<any>) => {
        const eventType = this.getEventType(event);
        const eventPort = this.getEventPort(event);
        const eventData = this.formatEventData(event, eventType);
        if (isMessageFromIframe(event, this.iFrame, this.thoughtSpotHost)) {
            const processedEventData = processEventData(
                eventType,
                eventData,
                this.thoughtSpotHost,
                this.getEmbedRootElement(),
            );

            if (eventType === EmbedEvent.ApiIntercept) {
                this.handleApiInterceptEvent({ eventData, eventPort });
                return;
            }

            this.executeCallbacks(eventType, processedEventData, eventPort);
        }
    };
    /**
     * Subscribe to message events that depend on successful iframe setup
     */
    private subscribeToMessageEvents() {
        this.unsubscribeToMessageEvents();

        window.addEventListener('message', this.messageEventListener);

        this.subscribedListeners.message = this.messageEventListener;
        impersonationEmitter.on('started', this.onImpersonationStarted);
        impersonationEmitter.on('ended', this.onImpersonationEnded);
    }

    /**
     * Adds event listeners for both network and message events.
     * This maintains backward compatibility with the existing method.
     * Adds a global event listener to window for "message" events.
     * ThoughtSpot detects if a particular event is targeted to this
     * embed instance through an identifier contained in the payload,
     * and executes the registered callbacks accordingly.
     */
    private subscribeToEvents() {
        this.subscribeToNetworkEvents();
        this.subscribeToMessageEvents();
    }

    private unsubscribeToNetworkEvents() {
        if (this.subscribedListeners.online) {
            window.removeEventListener('online', this.subscribedListeners.online);
            delete this.subscribedListeners.online;
        }
        if (this.subscribedListeners.offline) {
            window.removeEventListener('offline', this.subscribedListeners.offline);
            delete this.subscribedListeners.offline;
        }
    }

    private unsubscribeToImpersonationEvents() {
        impersonationEmitter.off('started', this.onImpersonationStarted);
        impersonationEmitter.off('ended', this.onImpersonationEnded);
    }

    private unsubscribeToMessageEvents() {
        this.unsubscribeToImpersonationEvents();
        if (this.subscribedListeners.message) {
            window.removeEventListener('message', this.subscribedListeners.message);
            delete this.subscribedListeners.message;
        }
    }

    private unsubscribeToEvents() {
        this.unsubscribeToImpersonationEvents();
        Object.keys(this.subscribedListeners).forEach((key) => {
            window.removeEventListener(key, this.subscribedListeners[key]);
        });
    }

    protected async getAuthTokenForCookielessInit() {
        let authToken = '';
        if (this.embedConfig.authType !== AuthType.TrustedAuthTokenCookieless) return authToken;

        try {
            authToken = await getAuthenticationToken(this.embedConfig);
        } catch (e) {
            processAuthFailure(e, this.getEmbedRootElement());
            throw e;
        }

        return authToken;
    }

    protected async getDefaultAppInitData(): Promise<DefaultAppInitData> {
        const authToken = await this.getAuthTokenForCookielessInit();
        const customActionsResult = getCustomActions([
            ...(this.viewConfig.customActions || []),
            ...(this.embedConfig.customActions || []),
        ]);
        if (customActionsResult.errors.length > 0) {
            this.handleError({
                errorType: ErrorDetailsTypes.VALIDATION_ERROR,
                message: customActionsResult.errors,
                code: EmbedErrorCodes.CUSTOM_ACTION_VALIDATION,
                error: {
                    type: EmbedErrorCodes.CUSTOM_ACTION_VALIDATION,
                    message: customActionsResult.errors,
                },
            });
        }
        const baseInitData = {
            customisations: getCustomisations(this.embedConfig, this.viewConfig),
            authToken,
            runtimeFilterParams: this.viewConfig.excludeRuntimeFiltersfromURL
                ? getRuntimeFilters(this.viewConfig.runtimeFilters)
                : null,
            runtimeParameterParams: this.viewConfig.excludeRuntimeParametersfromURL
                ? getRuntimeParameters(this.viewConfig.runtimeParameters || [])
                : null,
            hiddenHomepageModules: this.viewConfig.hiddenHomepageModules || [],
            reorderedHomepageModules: this.viewConfig.reorderedHomepageModules || [],
            hostConfig: this.embedConfig.hostConfig,
            hiddenHomeLeftNavItems: this.viewConfig?.hiddenHomeLeftNavItems
                ? this.viewConfig?.hiddenHomeLeftNavItems
                : [],
            customVariablesForThirdPartyTools:
                this.embedConfig.customVariablesForThirdPartyTools || {},
            hiddenListColumns: this.viewConfig.hiddenListColumns || [],
            customActions: customActionsResult.actions,
            embedExpiryInAuthToken: this.viewConfig.refreshAuthTokenOnNearExpiry ?? true,
            ...getInterceptInitData(this.viewConfig),
            ...getHostEventsConfig(this.viewConfig),
            ...getComponentOverridesInitData(this.embedConfig, this.viewConfig),
        };

        return baseInitData;
    }

    protected async getAppInitData() {
        return this.getDefaultAppInitData();
    }

    private withInitDataParams(appInitData: Record<string, any>): Record<string, any> {
        if (isEmpty(this.initDataParams)) {
            return appInitData;
        }
        return {
            ...appInitData,
            embedParams: {
                ...this.initDataParams,
                ...(appInitData.embedParams || {}),
            },
        };
    }

    /**
     * Send Custom style as part of payload of APP_INIT
     * @param _
     * @param responder
     */
    private appInitCb = async (_: any, responder: any) => {
        try {
            const appInitData = this.withInitDataParams(await this.getAppInitData());
            this.isAppInitialized = true;
            responder({
                type: EmbedEvent.APP_INIT,
                data: appInitData,
            });
        } catch (e) {
            logger.error(`AppInit failed, Error : ${e?.message}`);
        }
    };

    /**
     * Sends the raw `init()` config and the raw view config together, with
     * top-level auth information removed.
     * @param _
     * @param responder
     */
    private getEmbedConfigCb = (_: any, responder: any) => {
        responder({
            type: EmbedEvent.GetEmbedConfig,
            data: {
                initConfig: getProvidedInitConfig() ?? {},
                viewConfig: this.providedViewConfig,
            },
        });
    };

    /**
     * Builds the embed context: the raw `init()` config and the raw view
     * config, with top-level auth information removed, plus the auth token.
     * For `AuthType.TrustedAuthTokenCookieless`, `authToken` is the current
     * auth token; for other auth types it is an empty string. If getting the
     * token fails, the error is logged and `authToken` is an empty string.
     * @returns The payload for {@link EmbedEvent.GetEmbedContext} and
     * {@link HostEvent.EmbedContext}.
     */
    private async getEmbedContextData() {
        let authToken = '';
        if (this.embedConfig?.authType === AuthType.TrustedAuthTokenCookieless) {
            try {
                authToken = await getAuthenticationToken(this.embedConfig);
            } catch (e) {
                logger.error(`EmbedContext: failed to get auth token, Error : ${e?.message}`);
            }
        }
        return {
            initConfig: getProvidedInitConfig() ?? {},
            viewConfig: this.providedViewConfig,
            authToken,
        };
    }

    /**
     * Replies to {@link EmbedEvent.GetEmbedContext} with the embed context.
     * @param _
     * @param responder
     */
    private getEmbedContextCb = async (_: any, responder: any) => {
        responder({
            type: EmbedEvent.GetEmbedContext,
            data: await this.getEmbedContextData(),
        });
    };

    /**
     * Helper method to refresh/update auth token for TrustedAuthTokenCookieless auth type
     * @param responder - Function to send response back
     * @param eventType - The embed event type to send
     * @param forceRefresh - Whether to force refresh the token
     * @returns Promise that resolves if token was refreshed, rejects otherwise
     */
    private async refreshAuthTokenForCookieless(
        responder: (data: any) => void,
        eventType: EmbedEvent,
        forceRefresh: boolean = false,
    ): Promise<void> {
        const { authType, autoLogin } = this.embedConfig;
        const isAutoLoginTrue = autoLogin ?? authType === AuthType.TrustedAuthTokenCookieless;

        if (isAutoLoginTrue && authType === AuthType.TrustedAuthTokenCookieless) {
            const authToken = await getAuthenticationToken(this.embedConfig, forceRefresh);
            responder({
                type: eventType,
                data: { authToken },
            });
        }
    }

    private handleAuthFailure = (error: Error) => {
        logger.error(`${ERROR_MESSAGE.INVALID_TOKEN_ERROR} Error : ${error?.message}`);
        processAuthFailure(error, this.getEmbedRootElement());
    };

    /**
     * Refresh the auth token if the autoLogin is true and the authType is TrustedAuthTokenCookieless
     * @param _
     * @param responder
     */
    private tokenRefresh = async (
        _: MessagePayload,
        responder: (data: { type: EmbedEvent; data: { authToken: string } }) => void,
    ) => {
        try {
            await this.refreshAuthTokenForCookieless(responder, EmbedEvent.RefreshAuthToken, true);
        } catch (e) {
            this.handleAuthFailure(e);
        }
    };

    /**
     * Sends updated auth token to the iFrame to avoid user logout
     * @param _
     * @param responder
     */
    private updateAuthToken = async (_: MessagePayload, responder: any) => {
        const { authType, autoLogin: autoLoginConfig } = this.embedConfig;
        // Default autoLogin: true for cookieless if undefined/null, otherwise
        // false
        const autoLogin = autoLoginConfig ?? authType === AuthType.TrustedAuthTokenCookieless;

        const impersonation = getActiveImpersonation();
        if (impersonation) {
            // The app also asks after a 5xx. End only when the token is refused, or
            // the page returns to the admin while the server still impersonates.
            if (!(await isTokenRefusedService(this.thoughtSpotHost, impersonation.token))) {
                responder({
                    type: EmbedEvent.AuthExpire,
                    data: { authToken: impersonation.token },
                });
            } else {
                // Also during a stop: the app waits for this answer before it
                // answers the stop.
                endImpersonation(isStoppingImpersonation ? 'stopped' : 'revoked');
            }
            return;
        }

        try {
            await this.refreshAuthTokenForCookieless(responder, EmbedEvent.AuthExpire, false);
        } catch (e) {
            this.handleAuthFailure(e);
        }

        if (autoLogin && authType !== AuthType.TrustedAuthTokenCookieless) {
            handleAuth();
        }
        notifyAuthFailure(AuthFailureType.EXPIRY);
    };

    /**
     * Auto Login and send updated authToken to the iFrame to avoid user session logout
     * @param _
     * @param responder
     */
    private idleSessionTimeout = (_: any, responder: any) => {
        handleAuth()
            .then(async () => {
                let authToken = '';
                try {
                    authToken = await getAuthenticationToken(this.embedConfig);
                    responder({
                        type: EmbedEvent.IdleSessionTimeout,
                        data: { authToken },
                    });
                } catch (e) {
                    this.handleAuthFailure(e);
                }
            })
            .catch((e) => {
                logger.error(`Auto Login failed, Error : ${e?.message}`);
            });
        notifyAuthFailure(AuthFailureType.IDLE_SESSION_TIMEOUT);
    };

    private onImpersonationStarted = (details: ImpersonationDetails) => {
        this.executeCallbacks(EmbedEvent.ImpersonationStarted, { data: details });
        this.reloadForImpersonation();
    };

    private onImpersonationEnded = (
        details: ImpersonationDetails & { reason: ImpersonationEndReason },
    ) => {
        this.executeCallbacks(EmbedEvent.ImpersonationEnded, { data: details });
        this.reloadForImpersonation();
    };

    /**
     * Reloads the iframe so the app starts again as the new user. A pre-rendered
     * iframe can belong to two embed objects, but must reload only once.
     */
    private reloadForImpersonation() {
        const iFrame = this.iFrame;
        if (!iFrame || reloadingIframes.has(iFrame)) return;
        reloadingIframes.add(iFrame);
        reload(iFrame);
        setTimeout(() => reloadingIframes.delete(iFrame), IMPERSONATION_RELOAD_GUARD_MS);
    }

    /**
     * Starts impersonation through the app, then switches every embed to the token.
     * @param data
     */
    private async startImpersonation(data: any): Promise<ImpersonationDetails> {
        if (this.embedConfig.authType !== AuthType.TrustedAuthTokenCookieless) {
            throw new Error(ERROR_MESSAGE.IMPERSONATION_AUTH_TYPE);
        }
        if (!data?.userIdentifier) {
            throw new Error(ERROR_MESSAGE.IMPERSONATION_USER_REQUIRED);
        }
        if (getActiveImpersonation()) {
            throw new Error(ERROR_MESSAGE.IMPERSONATION_ALREADY_ACTIVE);
        }
        const startedAtMillis = Date.now();
        const response: any = await this.hostEventClient.triggerHostEvent(
            HostEvent.StartImpersonation,
            { userIdentifier: data.userIdentifier } as any,
        );
        // The transport resolves with an Error when the app does not answer.
        if (response instanceof Error) throw response;
        const { impersonationToken, ...details } = response?.data ?? {};
        if (!impersonationToken) {
            throw new Error(ERROR_MESSAGE.IMPERSONATION_NO_TOKEN);
        }
        return beginImpersonation({
            token: impersonationToken,
            targetUserIdentifier: details.targetUserIdentifier,
            targetUserName: details.targetUserName,
            sessionStartTimeInMillis: details.sessionStartTimeInMillis,
            sessionEndTimeInMillis: details.sessionEndTimeInMillis,
        }, startedAtMillis);
    }

    /**
     * Stops the impersonation of this page, or, as the admin, one that this page no
     * longer holds the token of (for example after a browser refresh).
     * @param data
     */
    private async stopImpersonation(data?: any): Promise<void> {
        const userIdentifier =
            getActiveImpersonation()?.targetUserIdentifier ?? data?.userIdentifier;
        if (!userIdentifier) {
            throw new Error(ERROR_MESSAGE.IMPERSONATION_USER_REQUIRED);
        }
        isStoppingImpersonation = true;
        try {
            const response: any = await this.hostEventClient.triggerHostEvent(
                HostEvent.StopImpersonation,
                { userIdentifier } as any,
            );
            if (response instanceof Error) throw response;
        } finally {
            isStoppingImpersonation = false;
            // Go back to the admin even if the call failed.
            endImpersonation('stopped');
        }
    }

    private exitImpersonation = async (payload?: MessagePayload) => {
        if (payload?.data?.stopped) {
            // The app already stopped it on the server.
            endImpersonation('stopped');
            return;
        }
        try {
            await this.stopImpersonation();
        } catch (e) {
            logger.error(`Stop impersonation failed, Error : ${e?.message ?? e}`);
        }
    };

    /**
     * Register APP_INIT event and sendback init payload
     */
    private registerAppInit = () => {
        this.on(EmbedEvent.APP_INIT, this.appInitCb, { start: false }, true);
        this.on(EmbedEvent.GetEmbedConfig, this.getEmbedConfigCb, { start: false }, true);
        this.on(EmbedEvent.GetEmbedContext, this.getEmbedContextCb, { start: false }, true);
        this.on(EmbedEvent.AuthExpire, this.updateAuthToken, { start: false }, true);
        this.on(EmbedEvent.IdleSessionTimeout, this.idleSessionTimeout, { start: false }, true);

        const embedListenerReadyHandler = this.createEmbedContainerHandler(
            EmbedEvent.EmbedListenerReady,
        );
        this.on(EmbedEvent.EmbedListenerReady, embedListenerReadyHandler, { start: false }, true);

        const authInitHandler = this.createEmbedContainerHandler(EmbedEvent.AuthInit);
        this.on(EmbedEvent.AuthInit, authInitHandler, { start: false }, true);
        this.on(EmbedEvent.RefreshAuthToken, this.tokenRefresh, { start: false }, true);
        this.on(EmbedEvent.ExitImpersonation, this.exitImpersonation, { start: false }, true);
    };

    /**
     * Constructs the base URL string to load the ThoughtSpot app.
     * @param query
     */
    protected getEmbedBasePath(query: string): string {
        let queryString = query.startsWith('?') ? query : `?${query}`;
        if (this.shouldEncodeUrlQueryParams) {
            queryString = `?base64UrlEncodedFlags=${getEncodedQueryParamsString(
                queryString.substr(1),
            )}`;
        }
        const basePath = [this.thoughtSpotHost, this.thoughtSpotV2Base, queryString]
            .filter((x) => x.length > 0)
            .join('/');

        return `${basePath}#`;
    }

    protected async getUpdateEmbedParamsObject() {
        const queryParams = this.getEmbedParamsObject();
        // Values are URL-serialized (e.g. dataSources as '["guid"]'); parse
        // them back so the event payload matches a URL load (SCAL-334713).
        Object.keys(queryParams).forEach((key) => {
            queryParams[key] = deserializeParam(queryParams[key]);
        });
        const { embedParams, ...appInitData }: Record<string, any> = await this.getAppInitData();
        return {
            ...this.viewConfig,
            ...queryParams,
            ...appInitData,
            // The app reads these top-level, as it flattens APP_INIT's copy.
            ...embedParams,
            // A show cycle has no URL to carry these, so the payload always
            // states them — including "none", which is the case that leaks the
            // previous filters.
            runtimeFilterParams:
                getFilterQuery(this.viewConfig.runtimeFilters ?? []) || NO_RUNTIME_PARAMS,
            runtimeParameterParams:
                getRuntimeParameters(this.viewConfig.runtimeParameters ?? [])
                || NO_RUNTIME_PARAMS,
        };
    }

    /**
     * Common query params set for all the embed modes.
     * @param queryParams
     * @returns queryParams
     */
    protected getBaseQueryParams(queryParams: Record<any, any> = {}) {
        let hostAppUrl = window?.location?.host || '';

        // The below check is needed because TS Cloud firewall, blocks
        // localhost/127.0.0.1 in any url param.
        if (hostAppUrl.includes('localhost') || hostAppUrl.includes('127.0.0.1')) {
            hostAppUrl = 'local-host';
        }
        const blockNonEmbedFullAppAccess = this.embedConfig.blockNonEmbedFullAppAccess ?? true;
        queryParams[Param.EmbedApp] = true;
        queryParams[Param.HostAppUrl] = encodeURIComponent(hostAppUrl);
        queryParams[Param.ViewPortHeight] = window.innerHeight;
        queryParams[Param.ViewPortWidth] = window.innerWidth;
        queryParams[Param.Version] = version;
        queryParams[Param.AuthType] = this.embedConfig.authType;
        queryParams[Param.blockNonEmbedFullAppAccess] = blockNonEmbedFullAppAccess;
        queryParams[Param.AutoLogin] = this.embedConfig.autoLogin;
        if (this.embedConfig.disableLoginRedirect === true || this.embedConfig.autoLogin === true) {
            queryParams[Param.DisableLoginRedirect] = true;
        }
        if (this.embedConfig.authType === AuthType.EmbeddedSSO) {
            queryParams[Param.ForceSAMLAutoRedirect] = true;
        }
        if (this.embedConfig.authType === AuthType.TrustedAuthTokenCookieless) {
            queryParams[Param.cookieless] = true;
        }
        if (this.embedConfig.pendoTrackingKey) {
            queryParams[Param.PendoTrackingKey] = this.embedConfig.pendoTrackingKey;
        }
        if (this.embedConfig.numberFormatLocale) {
            queryParams[Param.NumberFormatLocale] = this.embedConfig.numberFormatLocale;
        }
        if (this.embedConfig.dateFormatLocale) {
            queryParams[Param.DateFormatLocale] = this.embedConfig.dateFormatLocale;
        }
        if (this.embedConfig.currencyFormat) {
            queryParams[Param.CurrencyFormat] = this.embedConfig.currencyFormat;
        }
        // The view config wins over init, so an embed can opt out of a dark
        // mode set in `init`. `??` and not `||`, so that an explicit `false`
        // overrides an init-level `true`.
        const isDarkMode = this.viewConfig.isDarkMode ?? this.embedConfig.isDarkMode;
        setParamIfDefined(queryParams, Param.IsDarkMode, isDarkMode, true);
        // The app's dark mode lives in its radiant theme, so turn that on too.
        if (isDarkMode) {
            queryParams[Param.RadiantThemeEnabled] = true;
        }

        const {
            disabledActions,
            disabledActionReason,
            hiddenActions,
            visibleActions,
            hiddenTabs,
            visibleTabs,
            showAlerts,
            additionalFlags: additionalFlagsFromView,
            locale,
            customizations,
            contextMenuTrigger,
            linkOverride,
            enableLinkOverridesV2,
            insertInToSlide,
            disableRedirectionLinksInNewTab,
            overrideOrgId,
            overrideHistoryState,
            exposeTranslationIDs,
            primaryAction,
        } = this.viewConfig;

        const { additionalFlags: additionalFlagsFromInit } = this.embedConfig;

        const additionalFlags = {
            ...additionalFlagsFromInit,
            ...additionalFlagsFromView,
        };

        if (Array.isArray(visibleActions) && Array.isArray(hiddenActions)) {
            this.handleError({
                errorType: ErrorDetailsTypes.VALIDATION_ERROR,
                message: ERROR_MESSAGE.CONFLICTING_ACTIONS_CONFIG,
                code: EmbedErrorCodes.CONFLICTING_ACTIONS_CONFIG,
                error: ERROR_MESSAGE.CONFLICTING_ACTIONS_CONFIG,
            });
            return queryParams;
        }

        if (Array.isArray(visibleTabs) && Array.isArray(hiddenTabs)) {
            this.handleError({
                errorType: ErrorDetailsTypes.VALIDATION_ERROR,
                message: ERROR_MESSAGE.CONFLICTING_TABS_CONFIG,
                code: EmbedErrorCodes.CONFLICTING_TABS_CONFIG,
                error: ERROR_MESSAGE.CONFLICTING_TABS_CONFIG,
            });
            return queryParams;
        }
        if (primaryAction) {
            queryParams[Param.PrimaryAction] = primaryAction;
        }

        if (disabledActions?.length) {
            queryParams[Param.DisableActions] = disabledActions;
        }
        setParamIfDefined(
            queryParams,
            Param.DisableActionReason,
            getDisabledActionReasonParam(disabledActionReason),
        );
        if (exposeTranslationIDs) {
            queryParams[Param.ExposeTranslationIDs] = exposeTranslationIDs;
        }
        queryParams[Param.HideActions] = [...this.defaultHiddenActions, ...(hiddenActions ?? [])];
        if (Array.isArray(visibleActions)) {
            queryParams[Param.VisibleActions] = visibleActions;
        }
        if (Array.isArray(hiddenTabs)) {
            queryParams[Param.HiddenTabs] = hiddenTabs;
        }
        if (Array.isArray(visibleTabs)) {
            queryParams[Param.VisibleTabs] = visibleTabs;
        }
        /**
         * Default behavior for context menu will be left-click
         *  from version 9.2.0.cl the user have an option to override context
         *  menu click
         */
        if (contextMenuTrigger === ContextMenuTriggerOptions.LEFT_CLICK) {
            queryParams[Param.ContextMenuTrigger] = 'left';
        } else if (contextMenuTrigger === ContextMenuTriggerOptions.RIGHT_CLICK) {
            queryParams[Param.ContextMenuTrigger] = 'right';
        } else if (contextMenuTrigger === ContextMenuTriggerOptions.BOTH_CLICKS) {
            queryParams[Param.ContextMenuTrigger] = 'both';
        }

        const embedCustomizations = this.embedConfig.customizations;
        const spriteUrl = customizations?.iconSpriteUrl || embedCustomizations?.iconSpriteUrl;
        if (spriteUrl) {
            queryParams[Param.IconSpriteUrl] = spriteUrl.replace('https://', '');
        }

        const stringIDsUrl =
            customizations?.content?.stringIDsUrl || embedCustomizations?.content?.stringIDsUrl;
        if (stringIDsUrl) {
            queryParams[Param.StringIDsUrl] = stringIDsUrl;
        }

        if (showAlerts !== undefined) {
            queryParams[Param.ShowAlerts] = showAlerts;
        }
        if (locale !== undefined) {
            queryParams[Param.Locale] = locale;
        }

        if (!disableRedirectionLinksInNewTab && (enableLinkOverridesV2 || linkOverride)) {
            queryParams[Param.EnableLinkOverridesV2] = true;
            queryParams[Param.LinkOverride] = true;
        }
        if (insertInToSlide) {
            queryParams[Param.ShowInsertToSlide] = insertInToSlide;
        }
        if (disableRedirectionLinksInNewTab) {
            queryParams[Param.DisableRedirectionLinksInNewTab] = disableRedirectionLinksInNewTab;
        }
        if (overrideOrgId !== undefined) {
            queryParams[Param.OverrideOrgId] = overrideOrgId;
        }
        if (overrideHistoryState !== undefined) {
            queryParams[Param.OverrideHistoryState] = overrideHistoryState;
        }

        if (this.isPreAuthCacheEnabled()) {
            queryParams[Param.preAuthCache] = true;
        }

        if (this.isEmbedContextEnabled()) {
            queryParams[Param.EmbedContext] = true;
        }

        queryParams[Param.OverrideNativeConsole] = true;
        queryParams[Param.ClientLogLevel] = this.embedConfig.logLevel;

        if (isObject(additionalFlags) && !isEmpty(additionalFlags)) {
            Object.assign(queryParams, additionalFlags);
        }

        // Do not add any flags below this, as we want additional flags to
        // override other flags

        return queryParams;
    }

    /**
     * Constructs the base URL string to load v1 of the ThoughtSpot app.
     * This is used for embedding Liveboards, visualizations, and full application.
     * @param queryString The query string to append to the URL.
     * @param isAppEmbed A Boolean parameter to specify if you are embedding
     * the full application.
     */
    protected getV1EmbedBasePath(queryString: string): string {
        const queryParams = this.shouldEncodeUrlQueryParams
            ? `?base64UrlEncodedFlags=${getEncodedQueryParamsString(queryString)}`
            : `?${queryString}`;
        const host = this.thoughtSpotHost;
        const path = `${host}/${queryParams}#`;
        return path;
    }

    protected getEmbedParams() {
        const queryParams = this.getUrlQueryParamsObject();
        return getQueryParamString(queryParams);
    }

    protected getEmbedParamsObject() {
        const params = this.getBaseQueryParams();
        return params;
    }

    protected getUrlQueryParamsObject(): Record<any, any> {
        const queryParams = this.getEmbedParamsObject();
        const isConfigExcluded = this.isConfigExcludedFromUrl();
        const urlParams: Record<any, any> = {};
        const excludedParams: Partial<Record<Param, any>> & Record<string, any> = {};
        forEach(queryParams, (value, key) => {
            const isAppInitParam = APP_INIT_PARAMS.get(key)?.(value) ?? false;
            if (isAppInitParam || (isConfigExcluded && !BOOTSTRAP_URL_PARAMS.has(key))) {
                excludedParams[key] = deserializeParam(value);
            } else {
                urlParams[key] = value;
            }
        });
        this.initDataParams = excludedParams;
        return urlParams;
    }

    protected getRootIframeSrc() {
        const query = this.getEmbedParams();
        return this.getEmbedBasePath(query);
    }

    protected createIframeEl(frameSrc: string): HTMLIFrameElement {
        const iFrame = document.createElement('iframe');

        iFrame.src = frameSrc;
        iFrame.id = TS_EMBED_ID;
        iFrame.setAttribute('data-ts-iframe', 'true');

        // according to screenfull.js documentation
        // allowFullscreen, webkitallowfullscreen and mozallowfullscreen must be
        // true
        iFrame.allowFullscreen = true;
        // eslint-disable-next-line @typescript-eslint/ban-ts-comment
        // @ts-ignore
        iFrame.webkitallowfullscreen = true;
        // eslint-disable-next-line @typescript-eslint/ban-ts-comment
        // @ts-ignore
        iFrame.mozallowfullscreen = true;
        // eslint-disable-next-line @typescript-eslint/ban-ts-comment
        // @ts-ignore
        iFrame.allow = 'clipboard-read; clipboard-write; fullscreen; local-network-access;';

        const frameParams = this.viewConfig.frameParams;
        const { height: frameHeight, width: frameWidth, ...restParams } = frameParams || {};
        const width = getCssDimension(frameWidth || DEFAULT_EMBED_WIDTH);
        const height = getCssDimension(frameHeight || DEFAULT_EMBED_HEIGHT);
        setAttributes(iFrame, restParams);

        iFrame.style.width = `${width}`;
        iFrame.style.height = `${height}`;
        // Set minimum height to the frame so that,
        // scaling down on the fullheight doesn't make it too small.
        iFrame.style.minHeight = `${height}`;
        iFrame.style.border = '0';
        iFrame.name = 'ThoughtSpot Embedded Analytics';
        return iFrame;
    }

    protected getPreRenderConfig(): PreRenderConfig {
        return resolvePreRenderConfig(this.viewConfig as BaseViewConfig);
    }

    /**
     * Returns true if this embed instance is configured for pre-rendering.
     */
    protected isPreRenderEmbed() {
        return this.preRenderController.isEnabled();
    }
    protected handleInsertionIntoDOM(child: string | Node): void {
        if (this.isPreRenderEmbed()) {
            this.preRenderController.insertIntoDOM(child);
        } else {
            this.insertIntoDOM(child);
        }
        if (this.insertedDomEl instanceof Node) {
            (this.insertedDomEl as any)[this.embedNodeKey] = this;
        }
        this.preRenderController.takeOver();
    }

    /**
     * Renders the embedded ThoughtSpot app in an iframe and sets up
     * event listeners.
     * @param url - The URL of the embedded ThoughtSpot app.
     */
    protected async renderIFrame(url: string): Promise<any> {
        if (this.isError) {
            return null;
        }
        if (!this.thoughtSpotHost) {
            this.throwInitError();
        }
        if (url.length > URL_MAX_LENGTH) {
            // warn: The URL is too long
        }

        return renderInQueue((nextInQueue) => {
            const initTimestamp = Date.now();

            this.executeCallbacks(EmbedEvent.Init, {
                data: {
                    timestamp: initTimestamp,
                },
                type: EmbedEvent.Init,
            });

            uploadMixpanelEvent(MIXPANEL_EVENT.VISUAL_SDK_RENDER_START);

            // Always subscribe to network events, regardless of auth status
            this.subscribeToNetworkEvents();

            return getAuthPromise()
                ?.then((isLoggedIn: boolean) => {
                    if (!isLoggedIn) {
                        this.handleInsertionIntoDOM(this.embedConfig.loginFailedMessage);
                        this.handleError({
                            errorType: ErrorDetailsTypes.API,
                            message: ERROR_MESSAGE.LOGIN_FAILED,
                            code: EmbedErrorCodes.LOGIN_FAILED,
                            severity: EmbedErrorSeverity.SEV1,
                            error: ERROR_MESSAGE.LOGIN_FAILED,
                        });
                        nextInQueue();
                        return;
                    }

                    this.setIframeElement(this.iFrame || this.createIframeEl(url));
                    this.iFrame.addEventListener('load', () => {
                        nextInQueue();
                        const loadTimestamp = Date.now();
                        this.executeCallbacks(EmbedEvent.Load, {
                            data: {
                                timestamp: loadTimestamp,
                            },
                            type: EmbedEvent.Load,
                        });
                        uploadMixpanelEvent(MIXPANEL_EVENT.VISUAL_SDK_RENDER_COMPLETE, {
                            elWidth: this.iFrame.clientWidth,
                            elHeight: this.iFrame.clientHeight,
                            timeTookToLoad: loadTimestamp - initTimestamp,
                        });
                        // Send the embed context so the app does not
                        // have to ask for it.
                        if (this.isEmbedContextEnabled()) {
                            this.sendEmbedContext();
                        }
                        // Send info event  if preauth cache is enabled
                        if (this.isPreAuthCacheEnabled()) {
                            getPreauthInfo().then((data) => {
                                if (data?.info) {
                                    this.trigger(HostEvent.InfoSuccess, data);
                                }
                            });
                        }

                        // Setup fullscreen change handler after iframe is
                        // loaded and ready
                        this.setupFullscreenChangeHandler();
                    });
                    this.iFrame.addEventListener('error', () => {
                        nextInQueue();
                    });
                    this.handleInsertionIntoDOM(this.iFrame);
                    const prefetchIframe = document.querySelectorAll('.prefetchIframe');
                    if (prefetchIframe.length) {
                        prefetchIframe.forEach((el) => {
                            el.remove();
                        });
                    }
                    // Subscribe to message events only after successful
                    // auth and iframe setup
                    this.subscribeToMessageEvents();
                })
                .catch((error) => {
                    nextInQueue();
                    uploadMixpanelEvent(MIXPANEL_EVENT.VISUAL_SDK_RENDER_FAILED, {
                        error: JSON.stringify(error),
                    });
                    this.handleInsertionIntoDOM(this.embedConfig.loginFailedMessage);
                    this.handleError({
                        errorType: ErrorDetailsTypes.API,
                        message: error.message || ERROR_MESSAGE.LOGIN_FAILED,
                        code: EmbedErrorCodes.LOGIN_FAILED,
                        severity: EmbedErrorSeverity.SEV1,
                        error: error,
                    });
                });
        });
    }

    protected insertIntoDOM(child: string | Node): void {
        if (this.viewConfig.insertAsSibling) {
            if (typeof child === 'string') {
                const div = document.createElement('div');
                div.innerHTML = child;
                div.id = TS_EMBED_ID;

                child = div;
            }
            if (this.hostElement.nextElementSibling?.id === TS_EMBED_ID) {
                this.hostElement.nextElementSibling.remove();
            }
            this.hostElement.parentElement.insertBefore(child, this.hostElement.nextSibling);
            this.insertedDomEl = child;
        } else if (typeof child === 'string') {
            this.hostElement.innerHTML = child;
            this.insertedDomEl = this.hostElement.children[0];
        } else {
            this.hostElement.innerHTML = '';
            this.hostElement.appendChild(child);
            this.insertedDomEl = child;
        }
    }

    /**
     * Sets the height of the iframe
     * @param height The height in pixels
     */
    protected setIFrameHeight(height: number | string): void {
        const next = getCssDimension(height);
        if (this.preRenderController.applyHeight(next)) {
            return;
        }
        // normal (non-preRender) mode: size the iframe directly
        this.iFrame.style.height = next;
    }

    /**
     * We can process the customer given payload before sending it to the embed port
     * Embed event handler -> responder -> createEmbedEventResponder -> send response
     * @param eventPort The event port for a specific MessageChannel
     * @param eventType The event type
     * @returns
     */
    protected createEmbedEventResponder = (
        eventPort: MessagePort | void,
        eventType: EmbedEvent,
    ) => {
        const getPayloadToSend = (payload: any) => {
            if (eventType === EmbedEvent.OnBeforeGetVizDataIntercept) {
                return processLegacyInterceptResponse(payload);
            }
            if (eventType === EmbedEvent.ApiIntercept) {
                return processApiInterceptResponse(payload);
            }
            return payload;
        };
        return (payload: any) => {
            const payloadToSend = getPayloadToSend(payload);
            this.triggerEventOnPort(eventPort, payloadToSend);
        };
    };

    protected shouldSkipEvent(eventType: EmbedEvent, data: any): boolean {
        const errorType = data?.errorType ?? data?.data?.code;
        if (
            eventType === EmbedEvent.Error &&
            errorType === EmbedErrorCodes.HOST_EVENT_VALIDATION &&
            (!getHostEventsConfig(this.viewConfig).useHostEventsV2 ||
                getHostEventsConfig(this.viewConfig).shouldBypassPayloadValidation)
        ) {
            logger.warn(`Host Event Validation failed: ${data?.data?.message}`);
            return true;
        }
        return false;
    }
    /**
     * Executes all registered event handlers for a particular event type
     * @param eventType The event type
     * @param data The payload invoked with the event handler
     * @param eventPort The event Port for a specific MessageChannel
     */
    protected executeCallbacks(
        eventType: EmbedEvent,
        data: any,
        eventPort?: MessagePort | void,
    ): void {
        if (this.shouldSkipEvent(eventType, data)) return;
        const eventHandlers = this.eventHandlerMap.get(eventType) || [];
        const allHandlers = this.eventHandlerMap.get(EmbedEvent.ALL) || [];
        const callbacks = [...eventHandlers, ...allHandlers];
        const dataStatus = data?.status || embedEventStatus.END;
        callbacks.forEach((callbackObj) => {
            if (
                // When start status is true it trigger only start releated
                // payload
                (callbackObj.options.start && dataStatus === embedEventStatus.START) ||
                // When start status is false it trigger only end releated
                // payload
                (!callbackObj.options.start && dataStatus === embedEventStatus.END)
            ) {
                const responder = this.createEmbedEventResponder(eventPort, eventType);
                callbackObj.callback(data, responder);
            }
        });
    }

    /**
     * Returns the ThoughtSpot hostname or IP address.
     */
    protected getThoughtSpotHost(): string {
        return this.thoughtSpotHost;
    }

    /**
     * Gets the v1 event type (if applicable) for the EmbedEvent type
     * @param eventType The v2 event type
     * @returns The corresponding v1 event type if one exists
     * or else the v2 event type itself
     */
    protected getCompatibleEventType(eventType: EmbedEvent): EmbedEvent {
        return V1EventMap[eventType] || eventType;
    }

    /**
     * Registers an event listener to trigger an alert when the ThoughtSpot app
     * sends an event of a particular message type to the host application.
     * @param messageType The message type
     * @param callback A callback as a function
     * @param options The message options
     * @param isSelf
     * @param isRegisteredBySDK
     * @example
     * ```js
     * tsEmbed.on(EmbedEvent.Error, (data) => {
     *   console.error(data);
     * });
     * ```
     * @example
     * ```js
     * tsEmbed.on(EmbedEvent.Save, (data) => {
     *   console.log("Answer save clicked", data);
     * }, {
     *   start: true // This will trigger the callback on start of save
     * });
     * ```
     */
    public on<EmbedEventT extends EmbedEvent>(
        messageType: EmbedEventT,
        callback: (
            payload: EmbedEventPayload<EmbedEventT>,
            responder?: (data: any) => void,
        ) => void,
        options: MessageOptions = { start: false },
        isRegisteredBySDK = false,
    ): typeof TsEmbed.prototype {
        uploadMixpanelEvent(`${MIXPANEL_EVENT.VISUAL_SDK_ON}-${messageType}`, {
            isRegisteredBySDK,
        });
        if (this.isRendered) {
            logger.warn('Please register event handlers before calling render');
        }
        const callbacks = this.eventHandlerMap.get(messageType) || [];
        callbacks.push({ options, callback });
        this.eventHandlerMap.set(messageType, callbacks);
        return this;
    }

    /**
     * Removes an event listener for a particular event type.
     * @param messageType The message type
     * @param callback The callback to remove
     * @example
     * ```js
     * const errorHandler = (data) => { console.error(data); };
     * tsEmbed.on(EmbedEvent.Error, errorHandler);
     * tsEmbed.off(EmbedEvent.Error, errorHandler);
     * ```
     */
    public off(messageType: EmbedEvent, callback: MessageCallback): typeof TsEmbed.prototype {
        const callbacks = this.eventHandlerMap.get(messageType) || [];
        const index = callbacks.findIndex((cb) => cb.callback === callback);
        if (index > -1) {
            callbacks.splice(index, 1);
        }
        return this;
    }

    /**
     * Triggers an event on specific Port registered against
     * for the EmbedEvent
     * @param eventType The message type
     * @param data The payload to send
     * @param eventPort
     * @param payload
     */
    private triggerEventOnPort(eventPort: MessagePort | void, payload: any) {
        if (eventPort) {
            try {
                eventPort.postMessage({
                    type: payload.type,
                    data: payload.data,
                });
            } catch (e) {
                eventPort.postMessage({ error: e });
                logger.log(e);
            }
        } else {
            logger.log('Event Port is not defined');
        }
    }

    /**
     * @hidden
     * Internal state to track if the embed container is loaded.
     * This is used to trigger events after the embed container is loaded.
     */
    public isEmbedContainerLoaded = false;

    /**
     * @hidden
     * Internal state to track the callbacks to be executed after the embed container
     * is loaded.
     * This is used to trigger events after the embed container is loaded.
     */
    private embedContainerReadyCallbacks: Array<() => void> = [];

    private createdPreRender = false;

    protected getPreRenderObj<T extends TsEmbed>(): T {
        return this.preRenderController.getOwnerEmbed<T>();
    }

    private markEmbedContainerLoaded() {
        this.isEmbedContainerLoaded = true;
        this.preRenderController.markContainerLoaded();
    }

    private checkEmbedContainerLoaded() {
        if (this.isEmbedContainerLoaded) return true;

        if (this.preRenderController.isContainerLoaded()) {
            this.isEmbedContainerLoaded = true;
            return true;
        }

        // Older builds stamped the flag on the instance, not the wrapper.
        const preRenderObj = this.getPreRenderObj<TsEmbed>();
        if (preRenderObj && preRenderObj.isEmbedContainerLoaded) {
            this.isEmbedContainerLoaded = true;
        }

        return this.isEmbedContainerLoaded;
    }
    private executeEmbedContainerReadyCallbacks() {
        logger.debug('executePendingEvents', this.embedContainerReadyCallbacks);
        this.embedContainerReadyCallbacks.forEach((callback) => {
            callback?.();
        });
        this.embedContainerReadyCallbacks = [];
    }

    /**
     * Executes a callback after the embed container is loaded.
     * @param callback The callback to execute
     */
    protected executeAfterEmbedContainerLoaded(callback: () => void) {
        if (this.checkEmbedContainerLoaded()) {
            callback?.();
        } else {
            logger.debug('pushing callback to embedContainerReadyCallbacks', callback);
            this.embedContainerReadyCallbacks.push(callback);
        }
    }

    protected createEmbedContainerHandler =
        (source: EmbedEvent.AuthInit | EmbedEvent.EmbedListenerReady) => () => {
            const processEmbedContainerReady = () => {
                logger.debug('processEmbedContainerReady');
                this.markEmbedContainerLoaded();
                this.executeEmbedContainerReadyCallbacks();
            };
            if (source === EmbedEvent.AuthInit) {
                const AUTH_INIT_FALLBACK_DELAY = 1000;
                // Wait for 1 second to ensure the embed container is loaded
                // This is a workaround to ensure the embed container is loaded
                // this is needed until all clusters have EmbedListenerReady
                // event
                setTimeout(processEmbedContainerReady, AUTH_INIT_FALLBACK_DELAY);
            } else if (source === EmbedEvent.EmbedListenerReady) {
                processEmbedContainerReady();
            }
        };

    /**
     * Triggers an event to the embedded app
     *
     * Payload typing: from SDK 1.52.0 (ThoughtSpot Cloud 26.9.0.cl), unknown fields
     * on a known event's payload fail to compile. From SDK 1.54.0 (26.11.0.cl) the
     * payload is checked strictly against the event contract — update call sites now.
     * @param {HostEvent} messageType The event type
     * @param {TriggerData} data The payload, typed against the event's contract
     * @param {ContextType} context Optional context type to specify the context from which the event is triggered.
     * Use ContextType.Search for search answer context, ContextType.Answer for answer/explore context,
     * ContextType.Liveboard for liveboard context, or ContextType.Spotter for spotter context.
     * Available from SDK version 1.45.2 | ThoughtSpot: 26.3.0.cl
     * @returns A promise that resolves with the response from the embedded app
     * @example
     * ```js
     * // Trigger Pin event with context (SDK: 1.45.2+)
     * import { HostEvent, ContextType } from '@thoughtspot/visual-embed-sdk';
     * embed.trigger(HostEvent.Pin, {
     *   vizId: "123",
     *   liveboardId: "456"
     * }, ContextType.Search);
     * ```
     * @version SDK: 1.45.2 | ThoughtSpot: 26.3.0.cl (for context parameter)
     */
    public async trigger<
        HostEventT extends HostEvent,
        PayloadT = HostEventRequest<HostEventT>,
        ContextT extends ContextType = ContextType,
    >(
        messageType: HostEventT,
        // Contract shape is the contextual type: payload fields autocomplete
        // and unknown fields on object literals are flagged. Strict checks
        // land in SDK 1.54.0 — see TriggerData.
        data: TriggerData<HostEventT> = {} as any,
        context?: ContextT,
    ): Promise<TriggerResponse<PayloadT, HostEventT, ContextT>> {
        reportHostEvent({
            hostEvent: messageType,
            payload: data,
            context,
            embedComponentType: this.viewConfig?.embedComponentType,
        });

        if (!this.isRendered) {
            this.handleError({
                errorType: ErrorDetailsTypes.VALIDATION_ERROR,
                message: ERROR_MESSAGE.RENDER_BEFORE_EVENTS_REQUIRED,
                code: EmbedErrorCodes.RENDER_NOT_CALLED,
                error: ERROR_MESSAGE.RENDER_BEFORE_EVENTS_REQUIRED,
            });
            return null;
        }

        if (!messageType) {
            this.handleError({
                errorType: ErrorDetailsTypes.VALIDATION_ERROR,
                message: ERROR_MESSAGE.HOST_EVENT_TYPE_UNDEFINED,
                code: EmbedErrorCodes.HOST_EVENT_TYPE_UNDEFINED,
                error: ERROR_MESSAGE.HOST_EVENT_TYPE_UNDEFINED,
            });
            return null;
        }

        // Check if iframe exists before triggering -
        // this prevents the error when auth fails
        if (!this.iFrame) {
            logger.debug(
                `Cannot trigger ${messageType} - iframe not available (likely due to auth failure)`,
            );
            return null;
        }

        if (messageType === HostEvent.StartImpersonation) {
            return this.startImpersonation(data) as any;
        }
        if (messageType === HostEvent.StopImpersonation) {
            return this.stopImpersonation(data) as any;
        }

        // send an empty object, this is needed for liveboard default handlers
        return this.hostEventClient.triggerHostEvent(messageType, data, context).catch(
            (
                err: Error & {
                    isValidationError?: boolean;
                    embedErrorDetails?: {
                        errorType: ErrorDetailsTypes;
                        message: string;
                        code: EmbedErrorCodes;
                        error: string;
                    };
                },
            ): Promise<null> => {
                if (err?.isValidationError) {
                    const errorDetails = err.embedErrorDetails ?? {
                        errorType: ErrorDetailsTypes.VALIDATION_ERROR,
                        message: err.message || ERROR_MESSAGE.UPDATEFILTERS_INVALID_PAYLOAD,
                        code: EmbedErrorCodes.UPDATEFILTERS_INVALID_PAYLOAD,
                        error: err.message,
                    };
                    this.handleError(errorDetails);
                }
                throw err;
            },
        );
    }

    /**
     * Triggers an event to the embedded app, skipping the UI flow.
     * @param {UIPassthroughEvent} apiName - The name of the API to be triggered.
     * @param {UIPassthroughRequest} parameters - The parameters to be passed to the API.
     * @returns {Promise<UIPassthroughRequest>} - A promise that resolves with the response
     * from the embedded app.
     */
    public async triggerUIPassThrough<UIPassthroughEventT extends UIPassthroughEvent>(
        apiName: UIPassthroughEventT,
        parameters: UIPassthroughRequest<UIPassthroughEventT>,
    ): Promise<UIPassthroughArrayResponse<UIPassthroughEventT>> {
        const response = this.hostEventClient.triggerUIPassthroughApi(apiName, parameters);
        return response;
    }

    /**
     * Marks the ThoughtSpot object to have been rendered
     * Needs to be overridden by subclasses to do the actual
     * rendering of the iframe.
     * @param args
     */
    public async render(): Promise<TsEmbed> {
        uploadMixpanelEvent(MIXPANEL_EVENT.VISUAL_SDK_RENDER_CALLED, {
            embedComponentType: this.viewConfig.embedComponentType,
        });
        uploadMixpanelEvent(MIXPANEL_EVENT.VISUAL_SDK_INIT_ACTIONS, {
            embedComponentType: this.viewConfig.embedComponentType,
            hiddenActions: this.viewConfig.hiddenActions ?? [],
            visibleActions: this.viewConfig.visibleActions ?? [],
            disabledActions: this.viewConfig.disabledActions ?? [],
        });
        uploadMixpanelEvent(MIXPANEL_EVENT.VISUAL_SDK_CUSTOMIZATIONS, {
            embedComponentType: this.viewConfig.embedComponentType,
            ...summarizeCustomizationsForTelemetry(this.embedConfig, this.viewConfig),
        });
        if (!getIsInitCalled()) {
            logger.error(ERROR_MESSAGE.RENDER_CALLED_BEFORE_INIT);
        }
        if (this.shouldWaitForRenderPromise) await this.isReadyForRenderPromise;
        this.isRendered = true;

        return this;
    }

    public getIframeSrc(): string {
        return '';
    }

    protected handleRenderForPrerender() {
        return this.render();
    }

    /**
     * Context object for the embedded component.
     * @returns {ContextObject} The current context object containing the page type and object ids.
     * @example
     * ```js
     * const context = await embed.getCurrentContext();
     * console.log(context);
     *
     * // Example output
     * {
     *   stack: [
     *     {
     *       name: 'Liveboard',
     *       type: ContextType.Liveboard,
     *       objectIds: {
     *         liveboardId: '123',
     *       },
     *     },
     *   ],
     *   currentContext: {
     *     name: 'Liveboard',
     *     type: ContextType.Liveboard,
     *     objectIds: {
     *       liveboardId: '123',
     *     },
     *   },
     * }
     * ```
     * @version SDK: 1.45.2 | ThoughtSpot: 26.3.0.cl
     */
    public async getCurrentContext(): Promise<ContextObject> {
        return new Promise((resolve) => {
            this.executeAfterEmbedContainerLoaded(async () => {
                const context = await this.trigger(HostEvent.GetPageContext, {});
                resolve(context);
            });
        });
    }

    /**
     * Generates the event name for a "Subscribed" embed event.
     *
     * This helper appends the "Subscribed" suffix to a given host or action event,
     * allowing you to listen for subscription lifecycle events in a consistent format.
     *
     * @param eventName - The host or action event to generate the subscribed event name for.
     * @returns The formatted event name (e.g., "Save Subscribed").
     *
     * @version SDK: 1.47.2 | ThoughtSpot: 26.3.0.cl
     */
    public subscribedEvent(eventName: HostEvent | Action): string {
        return `${eventName} ${EmbedEvent.Subscribed}`;
    }

    /**
     * Creates the preRender shell
     * @param showPreRenderByDefault - Show the preRender after render, hidden by default
     * @param replaceExistingPreRender - Discard any existing preRender with the same ID
     * and create a new iframe from this embed's config. By default, the existing
     * preRender is reused.
     */
    public async preRender(
        showPreRenderByDefault = false,
        replaceExistingPreRender = false,
    ): Promise<TsEmbed> {
        uploadMixpanelEvent(MIXPANEL_EVENT.VISUAL_SDK_PRE_RENDER, {
            showPreRenderByDefault,
            replaceExistingPreRender,
        });
        if (!this.getPreRenderConfig().id) {
            logger.error(ERROR_MESSAGE.PRERENDER_ID_MISSING);
            return this;
        }
        this.preRenderController.markPreRendering(showPreRenderByDefault);
        this.dropStalePreRender();

        const isAlreadyRendered = this.preRenderController.connect();
        if (isAlreadyRendered && !replaceExistingPreRender) {
            if (showPreRenderByDefault) {
                this.showPreRender();
            }
            return this;
        }
        this.createdPreRender = true;

        if (isAlreadyRendered) {
            // connect() adopted the existing iframe, and renderIFrame() reuses
            // an iframe it already has. Drop it so a new one is created.
            this.setIframeElement(undefined);
        }

        return this.handleRenderForPrerender();
    }

    /**
     * Get the Post Url Params for THOUGHTSPOT from the current
     * host app URL.
     * THOUGHTSPOT URL params starts with a prefix "ts-"
     * @version SDK: 1.14.0 | ThoughtSpot: 8.4.0.cl, 8.4.1-sw
     */
    public getThoughtSpotPostUrlParams(
        additionalParams: { [key: string]: string | number } = {},
    ): string {
        const urlHash = window.location.hash;
        const queryParams = window.location.search;
        const postHashParams = urlHash.split('?');
        const postURLParams = postHashParams[postHashParams.length - 1];
        const queryParamsObj = new URLSearchParams(queryParams);
        const postURLParamsObj = new URLSearchParams(postURLParams);
        const params = new URLSearchParams();

        const addKeyValuePairCb = (value: string, key: string): void => {
            if (key.startsWith(THOUGHTSPOT_PARAM_PREFIX)) {
                params.append(key, value);
            }
        };
        queryParamsObj.forEach(addKeyValuePairCb);
        postURLParamsObj.forEach(addKeyValuePairCb);
        Object.entries(additionalParams).forEach(([k, v]) => params.append(k, v as string));

        let tsParams = params.toString();
        tsParams = tsParams ? `?${tsParams}` : '';

        return tsParams;
    }

    /**
     * Destroys the ThoughtSpot embed, and remove any nodes from the DOM.
     * @version SDK: 1.19.1 | ThoughtSpot: *
     */
    public destroy(): void {
        try {
            this.removeFullscreenChangeHandler();
            if (this.isRendered && this.preRenderController.isConnected()) {
                this.teardownPreRender();
                return;
            }
            this.unsubscribeToEvents();
            if (!this.isRendered) {
                this.preRenderController.destroy();
                return;
            }
            const { waitForCleanupOnDestroy, cleanupTimeout } = getEmbedConfig();
            if (!waitForCleanupOnDestroy) {
                this.postDestroyEmbed();
                this.removeEmbedFromDom();
                return;
            }
            const { insertedDomEl } = this;
            Promise.race([
                this.postDestroyEmbedAndWait(cleanupTimeout),
                new Promise((resolve) => setTimeout(resolve, cleanupTimeout)),
            ])
                .catch((e) => {
                    logger.log('Error destroying TS Embed', e);
                })
                .finally(() => {
                    try {
                        this.removeEmbedFromDom(insertedDomEl);
                    } catch (e) {
                        logger.log('Error removing DOM element on destroy', e);
                    }
                });
        } catch (e) {
            logger.log('Error destroying TS Embed', e);
        }
    }

    // Both post synchronously: trigger() only posts after a few awaits, and a
    // detached iframe has no contentWindow, so the event would be dropped.
    private postDestroyEmbed(): void {
        this.reportDestroyEmbed();
        if (!this.iFrame) {
            return;
        }
        postMessageToIframe(
            this.iFrame,
            DESTROY_EMBED_MESSAGE,
            getEmbedConfig().thoughtSpotHost,
            new MessageChannel(),
        );
    }

    private postDestroyEmbedAndWait(timeoutMs: number): Promise<unknown> {
        this.reportDestroyEmbed();
        if (!this.iFrame) {
            return Promise.resolve(null);
        }
        return sendMessageWithResponse(
            this.iFrame,
            DESTROY_EMBED_MESSAGE,
            getEmbedConfig().thoughtSpotHost,
            timeoutMs,
        );
    }

    private reportDestroyEmbed(): void {
        reportHostEvent({
            hostEvent: HostEvent.DestroyEmbed,
            payload: {},
            embedComponentType: this.viewConfig?.embedComponentType,
        });
    }

    private removeEmbedFromDom(insertedDomEl = this.insertedDomEl): void {
        this.preRenderController.destroy();
        insertedDomEl?.parentNode?.removeChild(insertedDomEl);
    }

    // The SDK owns a pre-rendered iframe, so by default it keeps it alive
    // (hidden) until the app has cancelled pending requests.
    private async teardownPreRender(): Promise<void> {
        const preRenderConfig = this.getPreRenderConfig();
        const waitForCleanup = preRenderConfig.waitForCleanupOnDestroy ?? true;
        const cleanupTimeout = preRenderConfig.cleanupTimeout ?? getEmbedConfig().cleanupTimeout;
        this.hidePreRender();
        // A show during the wait below replaces insertedDomEl with a new
        // placeholder, which must survive.
        const { insertedDomEl } = this;
        const removePreRender = this.preRenderController.release();
        try {
            if (waitForCleanup) {
                await Promise.race([
                    this.postDestroyEmbedAndWait(cleanupTimeout),
                    new Promise((resolve) => setTimeout(resolve, cleanupTimeout)),
                ]);
            } else {
                this.postDestroyEmbed();
            }
        } catch (e) {
            logger.log('Error destroying TS Embed', e);
        }
        try {
            removePreRender();
            insertedDomEl?.parentNode?.removeChild(insertedDomEl);
        } catch (e) {
            logger.log('Error removing DOM element on destroy', e);
        }
    }

    /**
     * Replaces the pre-rendered iframe with a fresh one under the same
     * pre-render id, to free the memory a long-lived pre-render builds up.
     *
     * The old iframe is hidden at once, sent {@link HostEvent.DestroyEmbed} so
     * it can cancel pending requests, and removed once it acknowledges or
     * `cleanupTimeout` passes. The new one keeps the old one's visibility:
     * shown with this embed's content if the old one was showing, hidden
     * otherwise.
     * @example
     * ```js
     * await liveboardEmbed.resetPreRender();
     * ```
     * @version SDK: 1.55.2 | ThoughtSpot: *
     */
    public async resetPreRender(): Promise<TsEmbed> {
        this.dropStalePreRender();
        if (!this.preRenderController.isConnected()) {
            logger.warn('resetPreRender needs a pre-rendered embed. Call preRender first.');
            return this;
        }
        const wasShown = this.preRenderController.isRevealed();
        await this.teardownPreRender();
        // render() reuses this.iFrame; drop it so the reset builds a new one.
        this.iFrame = undefined;
        return this.preRender(wasShown, true);
    }

    public getUnderlyingFrameElement(): HTMLIFrameElement {
        return this.iFrame;
    }

    private dropStalePreRender(): void {
        if (this.preRenderController.dropStaleWrapper()) {
            // Its iframe is gone too; render() would otherwise reuse it.
            this.setIframeElement(undefined);
        }
    }

    // Any instance can hide, destroy or reset a shared pre-render without
    // telling the one showing it: only the owner of a shown one counts.
    protected isFrameVisible(): boolean {
        if (!this.preRenderController.isPreRendered) {
            return true;
        }
        return this.preRenderController.isConnected()
            && !!this.iFrame?.isConnected
            && !this.preRenderController.isStale()
            && this.preRenderController.isRevealed()
            && this.getPreRenderObj<TsEmbed>() === this;
    }

    protected isPreRenderHidden(): boolean {
        return this.preRenderController.isConnected()
            && !this.preRenderController.isRevealed();
    }

    /**
     * Prerenders a generic instance of the TS component.
     * This means without the path but with the flags already applied.
     * This is useful for prerendering the component in the background.
     * @version SDK: 1.22.0
     * @returns
     */
    public async prerenderGeneric(): Promise<any> {
        if (!getIsInitCalled()) {
            logger.error(ERROR_MESSAGE.RENDER_CALLED_BEFORE_INIT);
        }
        if (this.shouldWaitForRenderPromise) await this.isReadyForRenderPromise;

        const prerenderFrameSrc = this.getRootIframeSrc();
        this.isRendered = true;
        return this.renderIFrame(prerenderFrameSrc);
    }

    // Subclasses that navigate the pre-render on show must await this before
    // triggering Navigate. Resolves even on failure, so navigation is never
    // blocked.
    protected preRenderParamsApplied: Promise<void> = Promise.resolve();

    protected isConfigExcludedFromUrl(): boolean {
        const flag =
            this.viewConfig.additionalFlags?.excludeConfigFromURL ??
            this.embedConfig.additionalFlags?.excludeConfigFromURL;
        return flag === true || flag === 'true';
    }

    protected async triggerUpdateEmbedParams(): Promise<void> {
        try {
            const params = await this.getUpdateEmbedParamsObject();
            this.trigger(HostEvent.UpdateEmbedParams, params);
        } catch (error) {
            logger.error(ERROR_MESSAGE.UPDATE_PARAMS_FAILED, error);
            this.handleError({
                errorType: ErrorDetailsTypes.API,
                message: error?.message || ERROR_MESSAGE.UPDATE_PARAMS_FAILED,
                code: EmbedErrorCodes.UPDATE_PARAMS_FAILED,
                error: error?.message || error,
            });
        }
    }

    protected beforePrerenderVisible(): void {
        // We can ignore this as its a bit expensive and the newer customers
        // have moved on to UpdateEmbedParams supported clusters
        // this.validatePreRenderViewConfig(this.viewConfig); removed in #517
        logger.debug('triggering UpdateEmbedParams', this.viewConfig);
        // Created synchronously: a queued navigation needs something to await
        // whether the container is already loaded or not.
        this.preRenderParamsApplied = new Promise<void>((resolve) => {
            this.executeAfterEmbedContainerLoaded(async () => {
                try {
                    await this.triggerUpdateEmbedParams();
                } finally {
                    setTimeout(resolve, UPDATE_EMBED_PARAMS_SETTLE_MS);
                }
            });
        });
    }

    /**
     * Displays the pre-rendered component inside the host element.
     * If the component has not been pre-rendered yet, it initiates rendering first.
     * Inserts a placeholder element into the host and positions the pre-render
     * wrapper to overlay it.
     */
    public async showPreRender(): Promise<TsEmbed> {
        uploadMixpanelEvent(MIXPANEL_EVENT.VISUAL_SDK_SHOW_PRE_RENDER, {
            preRenderId: this.getPreRenderConfig().id,
            embedComponentType: this.viewConfig.embedComponentType,
        });

        if (this.shouldWaitForRenderPromise) await this.isReadyForRenderPromise;


        if (!this.getPreRenderConfig().id) {
            logger.error(ERROR_MESSAGE.PRERENDER_ID_MISSING);
            return this;
        }
        this.dropStalePreRender();
        if (!this.preRenderController.isConnected()) {
            // this will call showPreRender down the line
            return this.preRender(true);
        }
        this.isRendered = true;
        this.beforePrerenderVisible();

        const placeholder = this.preRenderController.insertPlaceholder();
        if (placeholder) {
            this.insertedDomEl = placeholder;
            this.preRenderController.trackPlaceholder();
        }
        this.preRenderController.reveal();
        this.subscribeToEvents();

        // Setup fullscreen change handler for prerendered components
        if (this.iFrame) {
            this.setupFullscreenChangeHandler();
        }

        // The instance that called preRender() keeps its handlers; one that
        // only showed the iframe would otherwise handle every message forever.
        const previous = this.getPreRenderObj<TsEmbed>();
        if (previous && previous !== this && !previous.createdPreRender) {
            previous.unsubscribeToEvents();
        }

        // Last, so everything above still sees the instance being taken over
        // from.
        this.preRenderController.takeOver();

        return this;
    }

    protected getPreRenderPlaceHolderElement() {
        return this.insertedDomEl as HTMLDivElement;
    }

    /**
     * Synchronizes the style properties of the PreRender component with the embedding
     * element. This function adjusts the position, width, and height of the PreRender
     * component
     * to match the dimensions and position of the embedding element.
     * @throws {Error} Throws an error if the embedding element (passed as domSelector)
     * is not defined or not found.
     */
    public syncPreRenderStyle(): void {
        this.preRenderController.syncStyle();
    }

    /**
     * Hides the PreRender component if it is available.
     * If the component is not preRendered, it issues a warning.
     */
    public hidePreRender(): void {
        uploadMixpanelEvent(MIXPANEL_EVENT.VISUAL_SDK_HIDE_PRE_RENDER, {
            preRenderId: this.getPreRenderConfig().id,
            embedComponentType: this.viewConfig.embedComponentType,
        });

        logger.debug('HidePreRender Called');
        if (!this.preRenderController.isConnected()) {
            // if the embed component is not preRendered , nothing to hide
            logger.warn('PreRender should be called before hiding it using hidePreRender.');
            return;
        }
        this.preRenderController.conceal();

        this.unsubscribeToEvents();
    }

    /**
     * Retrieves unique HTML element IDs for PreRender-related elements.
     * These IDs are constructed based on the provided 'preRenderId' from 'viewConfig'.
     * @returns {object} An object containing the IDs for the PreRender elements.
     * @property {string} wrapper - The HTML element ID for the PreRender wrapper.
     * @property {string} child - The HTML element ID for the PreRender child.
     */
    public getPreRenderIds(): {
        wrapper: string;
        child: string;
        placeHolder: string;
    } {
        return this.preRenderController.getIds();
    }

    /**
     * Returns the answerService which can be used to make arbitrary graphql calls on top
     * session.
     * @param vizId [Optional] to get for a specific viz in case of a Liveboard.
     * @version SDK: 1.25.0 | ThoughtSpot: 9.10.0
     */
    public async getAnswerService(vizId?: string): Promise<AnswerService> {
        const { session } = await this.trigger(HostEvent.GetAnswerSession, vizId ? { vizId } : {});
        return new AnswerService(session, null, this.embedConfig.thoughtSpotHost);
    }

    /**
     * Set up fullscreen change detection to automatically trigger ExitPresentMode
     * when user exits fullscreen mode
     */
    private setupFullscreenChangeHandler() {
        const embedConfig = getEmbedConfig();
        const disableFullscreenPresentation = embedConfig?.disableFullscreenPresentation ?? true;

        if (disableFullscreenPresentation) {
            return;
        }

        if (this.fullscreenChangeHandler) {
            document.removeEventListener('fullscreenchange', this.fullscreenChangeHandler);
        }

        this.fullscreenChangeHandler = () => {
            const isFullscreen = !!document.fullscreenElement;
            if (!isFullscreen) {
                logger.info('Exited fullscreen mode - triggering ExitPresentMode');
                // Only trigger if iframe is available and contentWindow is
                // accessible
                if (this.iFrame && this.iFrame.contentWindow) {
                    this.trigger(HostEvent.ExitPresentMode);
                } else {
                    logger.debug('Skipping ExitPresentMode - iframe contentWindow not available');
                }
            }
        };

        document.addEventListener('fullscreenchange', this.fullscreenChangeHandler);
    }

    /**
     * Remove fullscreen change handler
     */
    private removeFullscreenChangeHandler() {
        if (this.fullscreenChangeHandler) {
            document.removeEventListener('fullscreenchange', this.fullscreenChangeHandler);
            this.fullscreenChangeHandler = null;
        }
    }
}

/**
 * Base class for embedding v1 experience
 * Note: The v1 version of ThoughtSpot Blink works on the AngularJS stack
 * which is currently under migration to v2
 * @inheritdoc
 */
export class V1Embed extends TsEmbed {
    protected viewConfig: ViewConfig;

    constructor(domSelector: DOMSelector, viewConfig: ViewConfig) {
        super(domSelector, viewConfig);
        this.viewConfig = {
            excludeRuntimeFiltersfromURL: true,
            excludeRuntimeParametersfromURL: true,
            ...viewConfig,
        };
    }

    /**
     * Render the app in an iframe and set up event handlers
     * @param iframeSrc
     */
    protected renderV1Embed(iframeSrc: string): Promise<any> {
        return this.renderIFrame(iframeSrc);
    }

    protected getRootIframeSrc(): string {
        const queryParams = this.getEmbedParams();
        let queryString = queryParams;

        if (!this.viewConfig.excludeRuntimeParametersfromURL) {
            const runtimeParameters = this.viewConfig.runtimeParameters;
            const parameterQuery = getRuntimeParameters(runtimeParameters || []);
            queryString = [parameterQuery, queryParams].filter(Boolean).join('&');
        }

        if (!this.viewConfig.excludeRuntimeFiltersfromURL) {
            const runtimeFilters = this.viewConfig.runtimeFilters;

            const filterQuery = getFilterQuery(runtimeFilters || []);
            queryString = [filterQuery, queryString].filter(Boolean).join('&');
        }
        return this.viewConfig.enableV2Shell_experimental
            ? this.getEmbedBasePath(queryString)
            : this.getV1EmbedBasePath(queryString);
    }

    /**
     * @inheritdoc
     * @example
     * ```js
     * tsEmbed.on(EmbedEvent.Error, (data) => {
     *   console.error(data);
     * });
     * ```
     * @example
     * ```js
     * tsEmbed.on(EmbedEvent.Save, (data) => {
     *   console.log("Answer save clicked", data);
     * }, {
     *   start: true // This will trigger the callback on start of save
     * });
     * ```
     */
    public on<EmbedEventT extends EmbedEvent>(
        messageType: EmbedEventT,
        callback: (
            payload: EmbedEventPayload<EmbedEventT>,
            responder?: (data: any) => void,
        ) => void,
        options: MessageOptions = { start: false },
    ): typeof TsEmbed.prototype {
        // Mirror the base TsEmbed.on generic signature so the enriched
        // EmbedEventPayload (e.g. CustomAction's answerService) flows through
        // the override too, and the class hierarchy stays assignable.
        const eventType = this.getCompatibleEventType(messageType) as EmbedEventT;
        return super.on(eventType, callback, options);
    }

    /**
     * Only for testing purposes.
     * @hidden
     */

    public test__executeCallbacks = this.executeCallbacks;
}
