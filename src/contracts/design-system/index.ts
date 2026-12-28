/**
 * Entry of the design-system contract
 * (`@thoughtspot/visual-embed-sdk/design-system`). Values come only from
 * `contract-values`; everything else is `export type`, so the published JS
 * has no dependencies.
 */
export type {
    ButtonSlot,
    ButtonSlotRenderProps,
    ButtonVisualState,
} from './components/contract-button';
export type {
    ContractSlotName,
    DesignSystemBundle,
    HostContext,
    RegisterComponentSlot,
    SlotRenderProps,
} from './contract-host';
export * from './contract-values';
