/**
 * Design-system contract: what a customer Button override receives.
 *
 * Self-contained: imports only React types and other contract files. Within a
 * contract major, new fields are optional.
 */
import type React from 'react';
import type { ButtonSizeName, ButtonVariation, OpenString } from '../contract-values';

/**
 * Visual data only. Behaviour (clicks, keys, disabled, ARIA, tracking) is
 * added by ThoughtSpot's wrapper, so there is nothing to spread.
 */
export interface ButtonVisualState {
    /** Label text. */
    text?: string;
    /** Custom label content; render it in place of `text` when set. */
    content?: React.ReactNode;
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
    box: React.CSSProperties;
    /** Minimum footprint the host wrapper reserves. Informational. */
    footprint: React.CSSProperties;
    /**
     * ThoughtSpot's own `<Icon>` for `icon`, sized and coloured as the
     * original button; `null` when there is no icon.
     */
    renderDefaultIcon: () => React.ReactNode;
    /**
     * Put on the real button if `data-ts-root` doesn't reach it. One of the
     * two is required so the host wrapper can find it.
     */
    rootRef: React.RefCallback<HTMLElement>;
}

/** Render props of the Button slot. */
export interface ButtonSlotRenderProps {
    /** Visual data. */
    state: ButtonVisualState;
}

/** A Button override component. */
export type ButtonSlot = React.ComponentType<ButtonSlotRenderProps>;
