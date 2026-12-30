import type { default as React_2 } from 'react';

/** Button sizes ThoughtSpot renders today. */
export declare const BUTTON_SIZES: readonly ["xs", "s", "m"];

/** Button variations ThoughtSpot renders today. */
export declare const BUTTON_VARIATIONS: readonly ["primary", "secondary", "tertiary"];

/** A Button size: a known value or one added later. */
export declare type ButtonSizeName = (typeof BUTTON_SIZES)[number] | OpenString;

/** A Button override component. */
export declare type ButtonSlot = React_2.ComponentType<ButtonSlotRenderProps>;

/** Render props of the Button slot. */
export declare interface ButtonSlotRenderProps {
    /** Visual data. */
    state: ButtonVisualState;
}

/** A Button variation: a known value or one added later. */
export declare type ButtonVariation = (typeof BUTTON_VARIATIONS)[number] | OpenString;

/**
 * Visual data only. Behaviour (clicks, keys, disabled, ARIA, tracking) is
 * added by ThoughtSpot's wrapper, so there is nothing to spread.
 */
export declare interface ButtonVisualState {
    /** Label text. */
    text?: string;
    /** Custom label content; render it in place of `text` when set. */
    content?: React_2.ReactNode;
    /**
     * Opaque ThoughtSpot icon id (a sprite key). Map it to your own icon set
     * and fall back to `renderDefaultIcon()` for anything unmapped.
     */
    icon?: string;
    /** ThoughtSpot icon colour name for `icon`. */
    iconColor: string;
    /** Side of the label the icon sits on. */
    iconPlacement: 'left' | 'right' | OpenString;
    /** Size: `xs`, `s` or `m`. Always fall back for an unknown size. */
    size: ButtonSizeName;
    /**
     * Visual variation: `primary`, `secondary` or `tertiary`. Always fall back
     * for an unknown one: `map[variation] ?? map.primary`.
     */
    variation: ButtonVariation;
    /** Background treatment: `light` or `colored`. */
    backgroundType: 'light' | 'colored' | OpenString;
    /** `true` when the button must look disabled. */
    disabled: boolean;
    /** `true` while the action runs; show a busy state. */
    isSaving: boolean;
    /**
     * `true` when the button is selected or pressed (an active toolbar
     * toggle). Reflect it with styling.
     */
    isSelected: boolean;
    /** `true` when the button fills its container width. */
    isFullWidth: boolean;
    /** `true` for an icon with no label: a compact square, not a text pill. */
    isIconOnly: boolean;
    /** Badge count, capped at 99; no count when undefined. */
    badgeValue?: number;
    /** `true` for a dot badge; only when there is no `badgeValue`. */
    showBadge: boolean;
    /**
     * ThoughtSpot's box for this button, as CSS variables. Apply it so the
     * button keeps the footprint it replaced.
     */
    box: React_2.CSSProperties;
    /** Minimum footprint the host wrapper reserves. Informational. */
    footprint: React_2.CSSProperties;
    /**
     * ThoughtSpot's own `<Icon>` for `icon`, sized and coloured as the
     * original button; `null` when there is no icon.
     */
    renderDefaultIcon: () => React_2.ReactNode;
    /**
     * Put on the real button if `data-ts-root` doesn't reach it. One of the
     * two is required so the host wrapper can find it.
     */
    rootRef: React_2.RefCallback<HTMLElement>;
}

/** Names of the slots this contract exposes. */
export declare type ContractSlotName = keyof SlotRenderProps;

/**
 * The contract major. A customer bundle declares it as `contractVersion` and
 * the host loads the bundle only on an exact match. Bump it for a breaking
 * change to any contract type; additive changes keep it.
 */
export declare const DESIGN_SYSTEM_CONTRACT_VERSION: 1;

/** The shape a customer bundle's global must expose. */
export declare interface DesignSystemBundle {
    /** Must equal the host's `DESIGN_SYSTEM_CONTRACT_VERSION`. */
    contractVersion: number;
    /** Registers the bundle's overrides; the host awaits a returned promise. */
    register: (registerComponentSlot: RegisterComponentSlot, context?: HostContext) => void | Promise<unknown>;
}

/** Context the host passes to `register`. Older hosts pass nothing. */
export declare interface HostContext {
    /** Current org id (`0` = primary org). */
    orgId: number;
}

/**
 * Any string, without collapsing a literal union into `string`: keeps
 * autocomplete for the known values while values added later still type-check.
 */
export declare type OpenString = string & {};

/** Registers an override; the host hands it to `register`. */
export declare type RegisterComponentSlot = <Name extends ContractSlotName>(name: Name, component: React_2.ComponentType<SlotRenderProps[Name]>) => void;

/** Render props per slot that this contract exposes. */
export declare interface SlotRenderProps {
    /** Button slot. */
    Button: ButtonSlotRenderProps;
}

/**
 * CSS custom properties a customer may set to theme ThoughtSpot's own
 * components without an override ('css' mode). Unset vars keep ThoughtSpot's
 * value. Other slots have no theme vars yet; use a component override for them.
 */
export declare const THEME_VARS: readonly ["--ts-var-button-border-radius", "--ts-var-button-font-size", "--ts-var-button--primary-background", "--ts-var-button--primary--hover-background", "--ts-var-button--primary--active-background", "--ts-var-button--primary-color", "--ts-var-button--primary-border-color", "--ts-var-button--primary-font-weight", "--ts-var-button--secondary-background", "--ts-var-button--secondary--hover-background", "--ts-var-button--secondary--active-background", "--ts-var-button--secondary-color", "--ts-var-button--secondary-border-color", "--ts-var-button--tertiary--hover-background", "--ts-var-button--tertiary--active-background", "--ts-var-button--tertiary-color"];

/** A themeable CSS custom property. */
export declare type ThemeVar = (typeof THEME_VARS)[number];

export { }
// sync test
