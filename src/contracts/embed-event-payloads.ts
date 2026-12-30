/**
 * Copyright (c) 2026
 *
 * Typed payload contracts for {@link EmbedEvent}s (ThoughtSpot app -> SDK).
 *
 * The SDK delivers embed events to `embed.on()` callbacks wrapped in the
 * {@link MessagePayload} envelope `{ type, data, status? }`. {@link
 * EmbedEventDataExtension} types the `data` field per event; events absent from
 * it resolve to `any`. Shapes are composed from a few scope mixins so related
 * events share one definition, and each is loose: known fields are typed, and
 * the host may send more, so unknown keys stay `any` (a callback reading an
 * un-typed field keeps compiling).
 *
 * These mirror the host app's `embed-event-schema` (dispatch side). Codify what
 * the host actually sends, not what the docs say, and keep the two in sync.
 * Same additive-only evolution rules as host-event-contracts.ts.
 * @module contracts
 */
import type {
    CustomActionPayload, EmbedEvent, MessagePayload, RuntimeFilter,
} from '../types';
import type { SpotterUsageLimitStatus } from '../embed/conversation';
import type { HeadlessState } from '../embed/headless-liveboard';
import type { DataAppControl } from './host-event-contracts';
// Type-only: AnswerService is an SDK-side enrichment (see
// EmbedEventEnvelopeExtension). Type-only import keeps the contracts subpath
// free of any runtime dependency on the answer-service implementation.
import type { AnswerService } from '../utils/graphql/answerService/answerService';

export interface LiveboardRenderedTabInfo {
    id: string;
    name: string;
}

export interface LiveboardVizInfo {
    /** ID of the tile. It is not the ID of the answer. */
    vizId: string;
    vizName?: string;
    /** Type of the tile, for example `PINNED_ANSWER` or `NOTE_TILE`. */
    vizType?: string;
    /** For example `KPI`, `LINE`, or `NONE` for a table. Note tiles do not have it. */
    chartType?: string;
    /** Note tiles do not have it. */
    answerId?: string;
    dataSourceIds?: string[];
    isTimeSeries?: boolean;
    tabId?: string;
    /** Set when the tile is in a group from `groups`. */
    groupId?: string;
}

export interface LiveboardGroupInfo {
    groupId: string;
    name?: string;
    tabId?: string;
    vizIds: string[];
}

export interface LiveboardRenderedData {
    liveboardId?: string;
    name?: string;
    description?: string;
    activeTabId?: string;
    tabs?: LiveboardRenderedTabInfo[];
    /** Number of tiles in `visualizations`, including Note tiles. */
    vizCount?: number;
    /** The tiles in layout order. Tiles in a group are included. */
    visualizations?: LiveboardVizInfo[];
    groups?: LiveboardGroupInfo[];
    /** GUID of the Personalized View that is applied, if any. */
    activeViewId?: string;
    /** GUID of the default Personalized View, if any. */
    defaultViewId?: string;
    /**
     * Access level of the user to the Liveboard: `MODIFY`,
     * `MODIFY_METADATA_READ_CONTENT`, `READ_METADATA_MODIFY_CONTENT`, `READ_ONLY`,
     * or `NO_ACCESS`.
     */
    objectAccessLevel?: string;
    dataSourceNamesWithNoAccess?: string[];
    personalisedViews?: { viewId: string; viewName: string }[];
    /**
     * Number of filter groups in the Liveboard.
     * To get the filters, use {@link HostEvent.GetFilters}.
     */
    filterGroupCount?: number;
    /** To get the parameters, use {@link HostEvent.GetParameters}. */
    parameterCount?: number;
    [key: string]: any;
}

// ============================================================================
// Scope mixins — the field clusters events share.
// ============================================================================

/**
 * Base for every payload. Known fields are declared on the interfaces below;
 * additional fields the host may send stay `any`, so a callback reading one
 * keeps compiling.
 */
export interface EmbedEventPayloadBase {
    [key: string]: any;
}

/** Present on events raised from a Spotter conversation. */
export interface ConversationScope extends EmbedEventPayloadBase {
    convId?: string;
    messageId?: string;
}

/** The answer session an MCP answer edit was saved as. */
export interface MCPAnswerEditSavedPayload extends ConversationScope {
    sessionId?: string;
    genNo?: number;
    acSessionId?: string;
    acGenNo?: number;
}

/** How the MCP answer editor closed without saving. */
export interface MCPAnswerEditClosePayload extends ConversationScope {
    status?: 'unchanged' | 'discarded';
}

/** Scoped to a single visualization (optionally within a conversation). */
export interface VizScope extends ConversationScope {
    vizId?: string;
}

/** Scoped to a Liveboard. */
export interface LiveboardScope extends EmbedEventPayloadBase {
    liveboardId?: string;
}

/** Scoped to an Answer. */
export interface AnswerScope extends EmbedEventPayloadBase {
    answerId?: string;
    vizId?: string;
}

/** Actions available on a viz within a Liveboard. */
export interface LiveboardVizScope extends LiveboardScope, VizScope {}

/** An empty payload — the event carries no data. */
export type EmptyPayload = Record<string, never>;

// ============================================================================
// Event payloads — one interface per distinct shape.
// ============================================================================

/** The answer data backing the embed, delivered with {@link EmbedEvent.Data}. */
export interface DataEventPayload extends VizScope {
    embedAnswerData?: any;
}

/** {@link EmbedEvent.Error}. `message` may be a single string or a list. */
export interface EmbedErrorPayload extends EmbedEventPayloadBase {
    errorType?: any;
    message?: string | string[];
    code?: any;
    error?: { message?: string };
    errors?: string[];
}

export interface FilterChangedPayload extends EmbedEventPayloadBase {
    liveboardFilters?: any[];
    runtimeFilters?: RuntimeFilter[];
}

export interface CrossFilterChangedPayload extends EmbedEventPayloadBase {
    action?: string;
    filterContentList?: any;
    filterRemoved?: string[];
    removableColumnsFilterContent?: any;
}

export interface ParameterChangedPayload extends ConversationScope {
    parameters?: any[];
}

export interface QueryChangedPayload extends VizScope {
    search?: string;
}

/**
 * Data-source(s) chosen in the picker. The host sends an object; older hosts may
 * send a bare list of worksheet ids, so {@link EmbedEvent.DataSourceSelected}
 * resolves to `string[] | DataSourceSelectedPayload`.
 */
export interface DataSourceSelectedPayload extends EmbedEventPayloadBase {
    worksheetId?: string;
    worksheetName?: string;
    worksheetIds?: string[];
}

/** Shared by {@link EmbedEvent.VizPointClick} and its siblings. */
export interface VizInteractionPayload extends VizScope {
    clickedPoint?: any;
    selectedPoints?: any[];
    embedAnswerData?: any;
}

export interface DrilldownPayload extends ConversationScope {
    drillColumn?: any;
    clickedPoint?: any;
    selectedPoints?: any[];
}

export interface TableVizRenderedPayload extends VizScope {
    id?: string;
    data?: any;
}

export interface SaveEventPayload extends LiveboardVizScope {
    answerId?: string;
}

export interface MakeACopyPayload extends LiveboardVizScope {
    newLiveboardId?: string;
}

/** Downloads, either viz/answer scoped or Liveboard scoped. */
export interface DownloadEventPayload extends VizScope {
    answerId?: string;
    liveboardId?: string;
}

/** TML export/edit/update — answer or Liveboard scoped. */
export interface TmlEventPayload extends EmbedEventPayloadBase {
    answerId?: string;
    liveboardId?: string;
    vizId?: string;
}

export interface AnswerChartSwitcherPayload extends ConversationScope {
    answerId?: string;
    /** The mode switched to (chart or table). */
    chartType?: string;
}

export interface CopyToClipboardPayload extends ConversationScope {
    answerId?: string;
}

export interface PinEventPayload extends VizScope {
    liveboardId?: string;
    containerId?: string;
    answerId?: string;
}

export interface CopyLinkPayload extends LiveboardScope {
    vizId?: string;
    metricId?: any;
}

export interface FavoritePayload extends LiveboardScope {
    isFavorite?: boolean;
}

export interface TestScheduleEmailPayload extends LiveboardScope {
    sendToSelf?: boolean;
}

/** Note: the app sends `liveboardID` (capital ID) for this event. */
export interface RenamePayload extends EmbedEventPayloadBase {
    liveboardID?: string;
    vizId?: string;
    title?: string;
    description?: string;
}

export interface PersonalisedViewPayload extends LiveboardScope {
    viewName?: string;
    viewId?: string;
    isPublic?: boolean;
}

/** Who a Personalized View is open to. */
export interface PersonalizedViewAccess {
    /** Public: everyone who can open the Liveboard can use the view. */
    isPublic?: boolean;
    /** Shared with at least one user or group. */
    isShared?: boolean;
}

/** Sent when a share gives users or groups access to a Personalized View. */
export interface SharePersonalizedViewPayload extends PersonalisedViewPayload {
    /** The view's author. */
    author?: { id?: string; displayName?: string };
    /** `true` when the view was saved and shared in one step. */
    isNewView?: boolean;
    /** Shared with at least one user or group after this share. */
    isShared?: boolean;
    /** The view's access before this share; absent for a new view. */
    previous?: PersonalizedViewAccess;
    /** GUIDs of the users and groups this share gave access. */
    recipientsAdded?: string[];
    /** GUIDs of the users and groups this share removed. */
    recipientsRemoved?: string[];
}

/**
 * Sent when a user copies a link that carries the Liveboard's current
 * changes.
 */
export interface ShareableLinkCreatedPayload extends LiveboardScope {
    /** ID under which the changes are saved. */
    shareId?: string;
    /** The copied link. */
    link?: string;
    /** GUID of the tab the link opens on; empty when there is none. */
    tabId?: string;
    /**
     * GUID of the Personalized View the link opens on; empty when there is
     * none.
     */
    viewId?: string;
}

export interface ExitPresentModePayload extends EmbedEventPayloadBase {
    type?: string;
    data?: any;
}

/** Tab metadata within a Liveboard header. */
export interface LiveboardTabInfo {
    id?: string;
    name?: string;
    vizCount?: number;
    filters?: LiveboardFilterInfo[];
}

/** Ordered tab reference within a Liveboard header. */
export interface LiveboardOrderedTab {
    tabId?: string;
    tabName?: string;
}

/** Individual filter condition within a Liveboard filter. */
export interface LiveboardFilterContent {
    filterType?: string;
    isNegated?: boolean;
    values?: string[];
}

/** Filter applied to a Liveboard or tab. */
export interface LiveboardFilterInfo {
    columnName?: string;
    dataType?: string;
    columnType?: string;
    isEditable?: boolean;
    isMandatory?: boolean;
    dataSource?: string;
    filterContent?: LiveboardFilterContent[];
}

/** Parameter defined on a Liveboard. */
export interface LiveboardParameterInfo {
    id?: string;
    name?: string;
    description?: string;
    dataType?: string;
    defaultValue?: string;
    overrideValue?: string;
    valueType?: string;
}

/** {@link EmbedEvent.DataAppRendered}. */
export interface DataAppRenderedData extends EmbedEventPayloadBase {
    /** The App that was rendered. */
    dataAppId: string;
}

/** {@link EmbedEvent.DataAppReady}. */
export interface DataAppReadyData extends EmbedEventPayloadBase {
    /** The App whose session is open. */
    dataAppId: string;
}

/**
 * A runtime filter in force on the App open in `DataAppEmbed`, in the
 * {@link RuntimeFilter} shape.
 * @version SDK: 1.55.1 | ThoughtSpot Cloud: 26.12.0.cl
 */
export interface DataAppRuntimeFilter {
    /** The column the filter is on. */
    columnName: string;
    /** The operator, upper-cased, such as `EQ` or `IN`. */
    operator: string;
    /** The values, as strings. */
    values: string[];
}

/**
 * A runtime parameter in force on the App open in `DataAppEmbed`.
 * @version SDK: 1.55.1 | ThoughtSpot Cloud: 26.12.0.cl
 */
export interface DataAppRuntimeParameter {
    /** The parameter's name. */
    name: string;
    /** The value, as a string. */
    value: string;
}

/**
 * {@link EmbedEvent.DataAppRuntimeFiltersChanged}.
 * @version SDK: 1.55.1 | ThoughtSpot Cloud: 26.12.0.cl
 */
export interface DataAppRuntimeFiltersChangedPayload extends EmbedEventPayloadBase {
    /** The App whose filters changed. */
    dataAppId: string;
    /** Every runtime filter now in force, not only the ones just sent. */
    runtimeFilters: DataAppRuntimeFilter[];
}

/**
 * {@link EmbedEvent.DataAppRuntimeParametersChanged}.
 * @version SDK: 1.55.1 | ThoughtSpot Cloud: 26.12.0.cl
 */
export interface DataAppRuntimeParametersChangedPayload extends EmbedEventPayloadBase {
    /** The App whose parameters changed. */
    dataAppId: string;
    /** Every runtime parameter now in force, not only the ones just sent. */
    runtimeParameters: DataAppRuntimeParameter[];
}

/**
 * {@link EmbedEvent.DataAppControlsChanged}.
 * @version SDK: 1.55.1 | ThoughtSpot Cloud: 26.12.0.cl
 */
export interface DataAppControlsChangedPayload extends EmbedEventPayloadBase {
    /** The App whose controls changed. */
    dataAppId: string;
    /** Every control's value now, in `UpdateDataAppControls`' `{ id, value }` shape. */
    controls: DataAppControl[];
}

/** {@link EmbedEvent.LiveboardHeaderLoaded}. */
export interface LiveboardHeaderLoadedPayload extends LiveboardScope {
    name?: string;
    description?: string;
    author?: { id?: string; displayName?: string };
    dateCreated?: number;
    dateModified?: number;
    modifiedBy?: string;
    isFavorite?: boolean;
    isDiscoverable?: boolean;
    permission?: string;
    dataSourceAccessLevel?: string;
    orderedTabs?: LiveboardOrderedTab[];
    tabs?: LiveboardTabInfo[];
    liveboardFilters?: LiveboardFilterInfo[];
    parameters?: LiveboardParameterInfo[];
}

export interface LiveboardTopUser {
    id?: string;
    displayName?: string;
}

/**
 * {@link EmbedEvent.LiveboardTopUsersLoaded}. containing the top users info for the
 * Liveboard.
 */
export interface LiveboardTopUsersLoadedPayload extends LiveboardScope {
    topUsers?: LiveboardTopUser[];
}

/** {@link EmbedEvent.AuthInit}. */
export interface AuthInitPayload extends EmbedEventPayloadBase {
    /** Whether authentication was successful. */
    isLoggedIn?: boolean;
}

/** {@link EmbedEvent.SpotterUsageLimitUpgrade}. */
export interface SpotterUsageLimitUpgradePayload extends EmbedEventPayloadBase {
    /**
     * Total number of questions the user has asked, across all sessions.
     * This is not reset per session.
     */
    usageCount: number;
    /**
     * The user's total question limit.
     */
    usageLimit: number;
    /**
     * Where the user's usage stands relative to the limit.
     */
    status: SpotterUsageLimitStatus;
}

/**
 * {@link EmbedEvent.TileClick} and {@link EmbedEvent.TileLoad}: a tile of the
 * App open in `DataAppEmbed`.
 * @version SDK: 1.55.1 | ThoughtSpot Cloud: 26.12.0.cl
 */
export interface DataAppTilePayload extends EmbedEventPayloadBase {
    /** ID of the App the tile belongs to. */
    appId: string;
    /** The tile's ID, unique within the App. */
    tileId: string;
}

/**
 * A ThoughtSpot Model or a connector named in {@link DataAppTileErrorPayload}.
 * @version SDK: 1.55.1 | ThoughtSpot Cloud: 26.12.0.cl
 */
export interface DataAppTileSource {
    /** The source's name. */
    name: string;
}

/**
 * {@link EmbedEvent.TileError}: a tile whose data failed to load, with what
 * the App knows about the failure.
 * @version SDK: 1.55.1 | ThoughtSpot Cloud: 26.12.0.cl
 */
export interface DataAppTileErrorPayload extends DataAppTilePayload {
    /** Error code, for example `connector.not_connected`. */
    errorCode?: string;
    /** The error's kind, for example `auth`, `timeout` or `not_found`. */
    category?: string;
    /** The message the tile shows, at most 240 characters. */
    message?: string;
    /** The ThoughtSpot Models behind the failure; empty when none is named. */
    thoughtspotSources: DataAppTileSource[];
    /** The connectors behind the failure; empty when none is named. */
    connectors: DataAppTileSource[];
}

/**
 * One column of a headless visualization.
 * @version SDK: 1.56.0 | ThoughtSpot Cloud: 27.3.0.cl
 */
export interface HeadlessVizColumn {
    id: string;
    name?: string;
    /** `ATTRIBUTE` or `MEASURE`. */
    type?: string;
    dataType?: string;
}

/**
 * {@link EmbedEvent.HeadlessVizData}: a visualization's data, in the Chart
 * SDK `QueryData` shape.
 * @version SDK: 1.56.0 | ThoughtSpot Cloud: 27.3.0.cl
 */
export interface HeadlessVizDataPayload extends EmbedEventPayloadBase {
    liveboardId?: string;
    vizId: string;
    name?: string;
    vizType: 'CHART' | 'TABLE' | 'HEADLINE';
    /** ThoughtSpot chart type, for example `COLUMN` or `LINE`. */
    chartType?: string;
    columns: HeadlessVizColumn[];
    /** Chart SDK `QueryData[]`. */
    queryData: unknown[];
    /** Chart SDK `ChartModel`, when the visualization is a chart. */
    chartModel?: unknown;
    /** URL of the Chart SDK chart that draws ThoughtSpot's chart for this viz. */
    chartUrl?: string;
    /**
     * Point menu actions the user can't run on this visualization, named as
     * in `MenuActions`.
     */
    disabledMenuActions?: string[];
}

/**
 * {@link EmbedEvent.VizesImpacted}: visualizations whose data is about to
 * change.
 * @version SDK: 1.56.0 | ThoughtSpot Cloud: 27.3.0.cl
 */
export interface VizesImpactedPayload extends EmbedEventPayloadBase {
    liveboardId?: string;
    vizIds: string[];
}

/**
 * {@link EmbedEvent.HeadlessStateChanged}: what the user sees, after a change.
 * @version SDK: 1.56.0 | ThoughtSpot Cloud: 27.3.0.cl
 */
export interface HeadlessStateChangedPayload {
    state: HeadlessState;
}

// ============================================================================
// The map — every typed embed event, grouped by domain.
// ============================================================================

/**
 * Typed `data` field per embed event. Events not listed resolve to `any`.
 */
export interface EmbedEventDataExtension {
    // --- Lifecycle and auth ---
    [EmbedEvent.AuthInit]: AuthInitPayload;
    [EmbedEvent.EmbedListenerReady]: Record<string, any>;
    [EmbedEvent.Error]: EmbedErrorPayload | string;

    // --- Custom actions ---
    /**
     * Fired when a callback-type custom action is triggered. Use
     * `payload.data.id` to identify which action fired; see also
     * {@link CustomActionEventPayload} for the `answerService` enrichment.
     */
    [EmbedEvent.CustomAction]: CustomActionPayload;

    // --- Filters and parameters ---
    [EmbedEvent.FilterChanged]: FilterChangedPayload;
    [EmbedEvent.CrossFilterChanged]: CrossFilterChangedPayload;
    [EmbedEvent.ParameterChanged]: ParameterChangedPayload;

    // --- Visualization interactions ---
    [EmbedEvent.VizPointClick]: VizInteractionPayload;
    [EmbedEvent.VizPointDoubleClick]: VizInteractionPayload;
    [EmbedEvent.VizPointRightClick]: VizInteractionPayload;
    [EmbedEvent.Drilldown]: DrilldownPayload;
    [EmbedEvent.TableVizRendered]: TableVizRenderedPayload;

    // --- Data and query ---
    [EmbedEvent.Data]: DataEventPayload;
    [EmbedEvent.QueryChanged]: string | QueryChangedPayload;

    // --- Answer and viz actions ---
    [EmbedEvent.Save]: SaveEventPayload;
    [EmbedEvent.Edit]: LiveboardVizScope;
    [EmbedEvent.Present]: LiveboardVizScope;
    [EmbedEvent.Explore]: LiveboardVizScope;
    [EmbedEvent.MakeACopy]: MakeACopyPayload;
    [EmbedEvent.AnswerDelete]: AnswerScope;
    [EmbedEvent.AnswerChartSwitcher]: AnswerChartSwitcherPayload;
    [EmbedEvent.CopyToClipboard]: CopyToClipboardPayload;
    [EmbedEvent.SpotIQAnalyze]: AnswerScope;
    [EmbedEvent.ShowUnderlyingData]: AnswerScope;
    [EmbedEvent.AddToCoaching]: VizScope;
    [EmbedEvent.Pin]: PinEventPayload;

    // --- Downloads ---
    [EmbedEvent.Download]: VizScope;
    [EmbedEvent.DownloadAsPng]: DownloadEventPayload;
    [EmbedEvent.DownloadAsCsv]: DownloadEventPayload;
    [EmbedEvent.DownloadAsXlsx]: DownloadEventPayload;
    [EmbedEvent.DownloadAsPdf]: DownloadEventPayload;
    [EmbedEvent.DownloadLiveboardAsContinuousPDF]: LiveboardScope;

    // --- TML ---
    [EmbedEvent.ExportTML]: TmlEventPayload;
    [EmbedEvent.EditTML]: TmlEventPayload;
    [EmbedEvent.UpdateTML]: TmlEventPayload;

    // --- Liveboard actions ---
    [EmbedEvent.Cancel]: LiveboardScope;
    [EmbedEvent.Delete]: LiveboardScope;
    [EmbedEvent.Schedule]: LiveboardScope;
    [EmbedEvent.SchedulesList]: LiveboardScope;
    [EmbedEvent.SendTestScheduleEmail]: TestScheduleEmailPayload;
    [EmbedEvent.LiveboardInfo]: LiveboardScope;
    [EmbedEvent.AIHighlights]: LiveboardScope;
    [EmbedEvent.Rename]: RenamePayload;
    [EmbedEvent.AddToFavorites]: FavoritePayload;
    [EmbedEvent.CopyLink]: CopyLinkPayload;
    [EmbedEvent.ExitPresentMode]: ExitPresentModePayload;

    // --- Personalised views ---
    [EmbedEvent.SavePersonalisedView]: PersonalisedViewPayload;
    [EmbedEvent.UpdatePersonalisedView]: PersonalisedViewPayload;
    [EmbedEvent.SharePersonalizedView]: SharePersonalizedViewPayload;

    // --- Shareable Liveboard links ---
    [EmbedEvent.ShareableLinkCreated]: ShareableLinkCreatedPayload;

    // --- Columns and sources ---
    [EmbedEvent.AddRemoveColumns]: string[];
    [EmbedEvent.DataSourceSelected]: string[] | DataSourceSelectedPayload;

    // --- Dialogs and lifecycle ---
    [EmbedEvent.DialogOpen]: EmptyPayload;
    [EmbedEvent.DialogClose]: EmptyPayload;
    [EmbedEvent.MCPAnswerEditClose]: MCPAnswerEditClosePayload;
    [EmbedEvent.MCPAnswerEditSaved]: MCPAnswerEditSavedPayload;
    [EmbedEvent.LiveboardHeaderLoaded]: LiveboardHeaderLoadedPayload;
    [EmbedEvent.LiveboardTopUsersLoaded]: LiveboardTopUsersLoadedPayload;
    [EmbedEvent.LiveboardRendered]: LiveboardRenderedData;
    [EmbedEvent.DataAppRendered]: DataAppRenderedData;
    [EmbedEvent.DataAppReady]: DataAppReadyData;
    [EmbedEvent.RequestVisibleEmbedCoordinates]: EmptyPayload;
    [EmbedEvent.EmbedIframeCenter]: EmptyPayload;

    // --- Spotter usage ---
    [EmbedEvent.SpotterUsageLimitUpgrade]: SpotterUsageLimitUpgradePayload;

    // --- Apps ---
    [EmbedEvent.DataAppRuntimeFiltersChanged]: DataAppRuntimeFiltersChangedPayload;
    [EmbedEvent.DataAppRuntimeParametersChanged]: DataAppRuntimeParametersChangedPayload;
    [EmbedEvent.DataAppControlsChanged]: DataAppControlsChangedPayload;
    [EmbedEvent.TileClick]: DataAppTilePayload;
    [EmbedEvent.TileLoad]: DataAppTilePayload;
    [EmbedEvent.TileError]: DataAppTileErrorPayload;

    // --- Headless Liveboard ---
    [EmbedEvent.HeadlessVizData]: HeadlessVizDataPayload;
    [EmbedEvent.VizesImpacted]: VizesImpactedPayload;
    [EmbedEvent.HeadlessStateChanged]: HeadlessStateChangedPayload;
}

// ============================================================================
// Resolvers — what `on()` delivers and how to annotate a callback.
// ============================================================================

/**
 * Resolves the typed `data` payload for an embed event; `any` when the
 * event has not been audited/typed yet.
 */
export type EmbedEventData<EmbedEventT extends EmbedEvent> =
    EmbedEventT extends keyof EmbedEventDataExtension
        ? EmbedEventDataExtension[EmbedEventT]
        : any;

/**
 * Full envelope delivered to `embed.on()` callbacks for a given event:
 * the wire fields (`type`, `status`) plus the typed `data`.
 */
export type EmbedEventPayload<EmbedEventT extends EmbedEvent> =
    Omit<MessagePayload, 'data'> & {
        data: EmbedEventData<EmbedEventT>;
    };

/**
 * Payload delivered to `on(EmbedEvent.CustomAction)`. Beyond the wire fields,
 * the SDK attaches an {@link AnswerService} built from the event's session and
 * answer data (see utils/processData.ts `processCustomAction`) — annotate your
 * callback with this type to access it:
 *
 * ```ts
 * embed.on(EmbedEvent.CustomAction, (payload: CustomActionEventPayload) => {
 *   if (payload.data.id === 'my-action') {
 *     payload.answerService?.getUnderlyingDataForPoint([]);
 *   }
 * });
 * ```
 *
 * It is a dedicated type rather than folded into `on()`'s generic callback
 * because the SDK's event registry types callbacks as the plain
 * {@link MessagePayload}, which the enrichment cannot be intersected into
 * without restructuring that registry.
 */
export type CustomActionEventPayload =
    EmbedEventPayload<EmbedEvent.CustomAction> & { answerService?: AnswerService };

/**
 * String-name keyed view for the host side (addresses events by wire value).
 */
export type EmbedEventName = `${EmbedEvent}`;
