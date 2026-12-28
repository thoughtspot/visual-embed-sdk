/**
 * Design-system contract: how a customer bundle and the ThoughtSpot host meet.
 *
 * The host reads the bundle's global as a `DesignSystemBundle`, checks
 * `contractVersion` against its own `DESIGN_SYSTEM_CONTRACT_VERSION`, then calls
 * `register`. These types are inputs to the host: within a contract major,
 * every bundle that satisfied an older version must still satisfy them.
 */
import type React from 'react';
import type { ButtonSlotRenderProps } from './components/contract-button';

/** Render props per slot that this contract exposes. */
export interface SlotRenderProps {
    /** Button slot. */
    Button: ButtonSlotRenderProps;
}

/** Names of the slots this contract exposes. */
export type ContractSlotName = keyof SlotRenderProps;

/** Registers an override; the host hands it to `register`. */
export type RegisterComponentSlot = <Name extends ContractSlotName>(
    name: Name,
    component: React.ComponentType<SlotRenderProps[Name]>,
) => void;

/** Context the host passes to `register`. Older hosts pass nothing. */
export interface HostContext {
    /** Current org id (`0` = primary org). */
    orgId: number;
}

/** The shape a customer bundle's global must expose. */
export interface DesignSystemBundle {
    /** Must equal the host's `DESIGN_SYSTEM_CONTRACT_VERSION`. */
    contractVersion: number;
    /** Registers the bundle's overrides; the host awaits a returned promise. */
    register: (
        registerComponentSlot: RegisterComponentSlot,
        context?: HostContext,
    ) => void | Promise<unknown>;
}
