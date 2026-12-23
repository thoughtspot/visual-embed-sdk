import { ContextType, HostEvent, RuntimeFilter } from '../../types';
import { mergeRuntimeFilters } from '../../utils';
import { processTrigger as processTriggerService } from '../../utils/processTrigger';
import { getEmbedConfig } from '../embedConfig';
import {
    isValidUpdateFiltersPayload,
    resolveUpdateFiltersAliases,
    isValidUpdateParametersPayload,
    isValidDrillDownPayload,
    throwUpdateFiltersValidationError,
    throwUpdateParametersValidationError,
    throwDrillDownValidationError,
} from './utils';
import {
    UIPassthroughArrayResponse,
    UIPassthroughEvent,
    UIPassthroughRequest,
    UIPassthroughResponse,
} from '../../contracts/ui-passthrough-contracts';
// Contract resolution from the shared contracts module — see
// src/contracts/host-event-contracts.ts (single source of truth).
import {
    HostEventRequest,
    HostEventResponse,
    TriggerPayload,
    TriggerResponse,
} from '../../contracts/host-event-contracts';

/**
 * Maps HostEvent to its corresponding UIPassthroughEvent.
 * Includes both custom-handler events (Pin, SaveAnswer, UpdateFilters, DrillDown)
 * and getter events (GetAnswerSession, GetFilters, etc.) that use
 * getDataWithPassthroughFallback.
 */
const PASSTHROUGH_MAP: Partial<Record<HostEvent, UIPassthroughEvent>> = {
    // Custom handlers (setters with special logic)
    [HostEvent.Pin]: UIPassthroughEvent.PinAnswerToLiveboard,
    [HostEvent.SaveAnswer]: UIPassthroughEvent.SaveAnswer,
    [HostEvent.UpdateFilters]: UIPassthroughEvent.UpdateFilters,
    [HostEvent.DrillDown]: UIPassthroughEvent.Drilldown,
    // Getters (use getDataWithPassthroughFallback)
    [HostEvent.GetAnswerSession]: UIPassthroughEvent.GetAnswerSession,
    [HostEvent.GetFilters]: UIPassthroughEvent.GetFilters,
    [HostEvent.GetIframeUrl]: UIPassthroughEvent.GetIframeUrl,
    [HostEvent.GetParameters]: UIPassthroughEvent.GetParameters,
    [HostEvent.GetTML]: UIPassthroughEvent.GetTML,
    [HostEvent.GetTabs]: UIPassthroughEvent.GetTabs,
    [HostEvent.GetGroups]: UIPassthroughEvent.GetGroups,
    [HostEvent.getExportRequestForCurrentPinboard]: UIPassthroughEvent.GetExportRequestForCurrentPinboard,
};

/**
 * Legacy message to send when a host event cannot go through UI passthrough.
 * The app has no legacy SaveAnswer handler; Save opens the same dialog.
 */
const LEGACY_FALLBACK: Partial<Record<HostEvent, HostEvent>> = {
    [HostEvent.SaveAnswer]: HostEvent.Save,
};

const legacyEventFor = (hostEvent: HostEvent): HostEvent => LEGACY_FALLBACK[hostEvent] ?? hostEvent;

export class HostEventClient {
  iFrame: HTMLIFrameElement;

  /**
   * UI passthrough keys the embedded app last reported, or [] when it answered
   * without a list (no passthrough support). The app registers handlers as its
   * pages load, so a list can be partial: see getAvailableUIPassthroughKeys.
   */
  private availablePassthroughKeysCache: string[] | null = null;

  /**
   * Updates sent with HostEvent.UpdateRuntimeFilters, in the order sent. An
   * update ThoughtSpot refuses is removed; APP_INIT sends the rest again when
   * the iframe reloads.
   */
  private runtimeFilterUpdates: { filters: RuntimeFilter[] }[] = [];

  /** Host events with custom handlers 
   * (setters or special logic) - 
   * bound to instance for protected method access */
  private readonly customHandlers: Partial<
    Record<HostEvent, (payload: any, context?: ContextType) => Promise<any>>
  >;

  constructor(iFrame?: HTMLIFrameElement) {
      this.iFrame = iFrame;
      this.customHandlers = {
          [HostEvent.Pin]: (p, c) => this.handlePinEvent(p, c),
          [HostEvent.SaveAnswer]: (p, c) => this.handleSaveAnswerEvent(p, c),
          [HostEvent.UpdateFilters]: (p, c) => this.handleUpdateFiltersEvent(p, c),
          [HostEvent.UpdateParameters]: (p, c) => this.handleUpdateParametersEvent(p, c),
          [HostEvent.UpdateRuntimeFilters]: (p, c) => this.handleUpdateRuntimeFiltersEvent(p, c),
          [HostEvent.DrillDown]: (p, c) => this.handleDrillDownEvent(p, c),
      };
  }

  /**
   * A wrapper over process trigger to
   * @param {HostEvent} message Host event to send
   * @param {any} data Data to send with the host event
   * @returns {Promise<any>} - the response from the process trigger
   */
  protected async processTrigger(message: HostEvent, data: any, context?: ContextType): Promise<any> {
      if (!this.iFrame) {
          throw new Error('Iframe element is not set');
      }

      const thoughtspotHost = getEmbedConfig().thoughtSpotHost;
      return processTriggerService(
          this.iFrame,
          message,
          thoughtspotHost,
          data,
          context,
      );
  }

  public async handleHostEventWithParam<UIPassthroughEventT extends UIPassthroughEvent>(
      apiName: UIPassthroughEventT,
      parameters: UIPassthroughRequest<UIPassthroughEventT>,
      context?: ContextType,
  ): Promise<UIPassthroughResponse<UIPassthroughEventT>> {
      const response = (await this.triggerUIPassthroughApi(apiName, parameters, context))
          ?.find?.((r) => r.error || r.value);

      if (!response) {
          const error = `No answer found${parameters.vizId ? ` for vizId: ${parameters.vizId}` : ''}.`;
          throw { error };
      }

      const errors = response.error
        || (response.value as any)?.errors
        || (response.value as any)?.error;

      if (errors) {
          const message = typeof errors === 'string' ? errors : JSON.stringify(errors);
          throw { error: message };
      }

      return { ...response.value };
  }

  public async hostEventFallback(
      hostEvent: HostEvent,
      data: any,
      context?: ContextType,
  ): Promise<any> {
      return this.processTrigger(hostEvent, data, context);
  }

  /**
   * For getter events that return data. Tries UI passthrough first;
   * if the app doesn't support it (no response data), falls back to
   * the legacy host event channel. Real errors are thrown as-is.
   */
  private async getDataWithPassthroughFallback<UIPassthroughEventT extends UIPassthroughEvent>(
      passthroughEvent: UIPassthroughEventT,
      hostEvent: HostEvent,
      payload: any,
      context?: ContextType,
  ): Promise<UIPassthroughResponse<UIPassthroughEventT>> {
      const response = await this.triggerUIPassthroughApi(
          passthroughEvent, payload || {}, context,
      );
      const matched = response?.find?.((r) => r.error || r.value);
      if (!matched) {
          return this.hostEventFallback(hostEvent, payload, context);
      }

      const errors = matched.error
          || (matched.value as any)?.errors
          || (matched.value as any)?.error;
      if (errors) {
          const message = typeof errors === 'string' ? errors : JSON.stringify(errors);
          throw new Error(message);
      }

      return { ...matched.value };
  }

  /**
   * Setter for the iframe element used for host events
   * @param {HTMLIFrameElement} iFrame - the iframe element to set
   */
  public setIframeElement(iFrame: HTMLIFrameElement): void {
      this.iFrame = iFrame;
  }

  /**
   * Returns the UI passthrough keys the embedded app supports.
   *
   * The cached list is reused when it has `requiredKey`, or is empty. A list
   * without the key may have been taken before the app registered that
   * handler, so the app is asked again rather than trusting it. An answer
   * without a list never replaces a list the app did report: a late timeout
   * of an earlier probe must not wipe a newer answer. Returns [] on failure.
   */
  private async getAvailableUIPassthroughKeys(
      requiredKey: UIPassthroughEvent,
      context?: ContextType,
  ): Promise<string[]> {
      const cached = this.availablePassthroughKeysCache;
      if (cached !== null && (cached.length === 0 || cached.includes(requiredKey))) {
          return cached;
      }
      try {
          const response = await this.triggerUIPassthroughApi(
              UIPassthroughEvent.GetAvailableUIPassthroughs, {}, context,
          );
          const matched = response?.find?.((r) => r.value && !r.error);
          const keys = matched?.value?.keys;
          if (Array.isArray(keys) && keys.length > 0) {
              this.availablePassthroughKeysCache = keys;
          } else if (this.availablePassthroughKeysCache === null) {
              this.availablePassthroughKeysCache = [];
          }
          return this.availablePassthroughKeysCache;
      } catch {
          return this.availablePassthroughKeysCache ?? [];
      }
  }

  public async triggerUIPassthroughApi<UIPassthroughEventT extends UIPassthroughEvent>(
      apiName: UIPassthroughEventT,
      parameters: UIPassthroughRequest<UIPassthroughEventT>,
      context?: ContextType,
  ): Promise<UIPassthroughArrayResponse<UIPassthroughEventT>> {
      const res = await this.processTrigger(HostEvent.UIPassthrough, {
          type: apiName,
          parameters,
      }, context);

      return res;
  }

  protected async handlePinEvent(
      payload: HostEventRequest<HostEvent.Pin>,
      context?: ContextType,
  ): Promise<HostEventResponse<HostEvent.Pin, ContextType>> {
      if (!payload || !('newVizName' in payload)) {
          return this.hostEventFallback(HostEvent.Pin, payload, context);
      }

      const formattedPayload = {
          ...payload,
          pinboardId: payload.liveboardId ?? (payload as any).pinboardId,
          newPinboardName: payload.newLiveboardName ?? (payload as any).newPinboardName,
      };

      const data = await this.handleHostEventWithParam(
          UIPassthroughEvent.PinAnswerToLiveboard, formattedPayload,
          context as ContextType,
      );

      return {
          ...data,
          liveboardId: (data as any).pinboardId,
      };
  }

  protected async handleSaveAnswerEvent(
      payload: HostEventRequest<HostEvent.SaveAnswer>,
      context?: ContextType,
  ): Promise<any> {
      if (!payload || !('name' in payload) || !('description' in payload)) {
          return this.hostEventFallback(legacyEventFor(HostEvent.SaveAnswer), payload, context);
      }

      const data = await this.handleHostEventWithParam(
          UIPassthroughEvent.SaveAnswer, payload,
          context as ContextType,
      );
      return {
          ...data,
          answerId: data?.saveResponse?.data?.Answer__save?.answer?.id,
      };
  }

  protected handleUpdateFiltersEvent(
    payload: HostEventRequest<HostEvent.UpdateFilters>,
    context?: ContextType,
  ): Promise<any> {
    if (!isValidUpdateFiltersPayload(payload)) {
      throwUpdateFiltersValidationError();
    }

    // The shared contract accepts both current (columnName/operator) and
    // legacy (column/oper) filter field names, but only the legacy pair is
    // understood downstream, so the payload is rewritten before it is
    // forwarded — otherwise a columnName/operator filter passes validation
    // here and is then silently ignored by the app. The cast bridges the
    // UIPassthrough FilterUpdate type, which still declares only the legacy
    // names.
    const resolvedPayload = resolveUpdateFiltersAliases(payload);

    return this.handleHostEventWithParam(
        UIPassthroughEvent.UpdateFilters,
        resolvedPayload as UIPassthroughRequest<UIPassthroughEvent.UpdateFilters>,
        context as ContextType,
    );
  }

  protected handleUpdateParametersEvent(
    payload: HostEventRequest<HostEvent.UpdateParameters>,
    context?: ContextType,
  ): Promise<any> {
    if (!isValidUpdateParametersPayload(payload)) {
      throwUpdateParametersValidationError();
    }

    // UpdateParameters has no UI passthrough contract; dispatch over the
    // legacy channel
    return this.hostEventFallback(HostEvent.UpdateParameters, payload, context);
  }

  protected handleUpdateRuntimeFiltersEvent(
    payload: HostEventRequest<HostEvent.UpdateRuntimeFilters>,
    context?: ContextType,
  ): Promise<any> {
    const update = { filters: payload };
    // Kept when sent, not on reply: older clusters never reply.
    this.runtimeFilterUpdates.push(update);
    const response = this.hostEventFallback(HostEvent.UpdateRuntimeFilters, payload, context);
    response.catch(() => {
      this.runtimeFilterUpdates = this.runtimeFilterUpdates.filter((kept) => kept !== update);
    });
    return response;
  }

  /**
   * Returns the runtime filters sent with HostEvent.UpdateRuntimeFilters and
   * not refused, merged by column in the order sent.
   * @returns The filters, or undefined when none were sent.
   */
  public getRuntimeFilters(): RuntimeFilter[] | undefined {
    return this.runtimeFilterUpdates.reduce<RuntimeFilter[] | undefined>(
      (filters, update) => mergeRuntimeFilters(filters, update.filters),
      undefined,
    );
  }

  protected handleDrillDownEvent(
    payload: HostEventRequest<HostEvent.DrillDown>,
    context?: ContextType,
  ): Promise<any> {
    if (!isValidDrillDownPayload(payload)) {
      throwDrillDownValidationError();
    }

    return this.handleHostEventWithParam(UIPassthroughEvent.Drilldown, payload, context as ContextType);
  }

  /**
   * Dispatches a host event using the appropriate channel:
   * 1. If the embedded app supports UI passthrough for this event, use it (custom
   * handler or getter). 2. Otherwise fall back to the legacy host event channel.
   *
   * @param hostEvent - The host event to trigger
   * @param payload - Optional payload for the event
   * @param context - Optional context (e.g. vizId) for scoped operations
   */
  public async triggerHostEvent<
    HostEventT extends HostEvent,
    PayloadT = HostEventRequest<HostEventT>,
    ContextT extends ContextType = ContextType,
  >(
      hostEvent: HostEventT,
      payload?: TriggerPayload<PayloadT, HostEventT>,
      context?: ContextT,
  ): Promise<TriggerResponse<PayloadT, HostEventT, ContextT>> {
      const customHandler = this.customHandlers[hostEvent];
      const passthroughEvent = PASSTHROUGH_MAP[hostEvent];

      // If embedded app supports passthrough but not this event, use legacy
      // channel
      const keys = passthroughEvent
          ? await this.getAvailableUIPassthroughKeys(passthroughEvent, context as ContextType)
          : [];
      if (passthroughEvent && keys.length > 0 && !keys.includes(passthroughEvent)) {
          return this.hostEventFallback(legacyEventFor(hostEvent), payload, context) as any;
      }

      // Custom handler (setters) > getter passthrough > legacy fallback
      return (customHandler
          ? customHandler(payload, context as ContextType)
          : passthroughEvent
              ? this.getDataWithPassthroughFallback(passthroughEvent, hostEvent, payload, context as ContextType)
              : this.hostEventFallback(hostEvent, payload, context)
      ) as any;
  }
}
