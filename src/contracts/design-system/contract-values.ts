/**
 * Runtime values of the design-system contract
 * (`@thoughtspot/visual-embed-sdk/design-system`).
 *
 * Published as dependency-free JS, so this file imports nothing. Each list is
 * checked against ThoughtSpot's own types, so a member cannot be added or
 * dropped silently.
 */

/**
 * The contract major. A customer bundle declares it as `contractVersion` and
 * the host loads the bundle only on an exact match. Bump it for a breaking
 * change to any contract type; additive changes keep it.
 */
export const DESIGN_SYSTEM_CONTRACT_VERSION = 1 as const;

/** Button variations ThoughtSpot renders today. */
export const BUTTON_VARIATIONS = [
    'primary',
    'secondary',
    'tertiary',
] as const;

/** Button sizes ThoughtSpot renders today. */
export const BUTTON_SIZES = ['xs', 's', 'm'] as const;

/**
 * CSS custom properties a customer may set to theme ThoughtSpot's own
 * components without an override ('css' mode). Unset vars keep ThoughtSpot's
 * value. Other slots have no theme vars yet; use a component override for them.
 */
export const THEME_VARS = [
    '--ts-var-button-border-radius',
    '--ts-var-button-font-size',
    '--ts-var-button--primary-background',
    '--ts-var-button--primary--hover-background',
    '--ts-var-button--primary--active-background',
    '--ts-var-button--primary-color',
    '--ts-var-button--primary-border-color',
    '--ts-var-button--primary-font-weight',
    '--ts-var-button--secondary-background',
    '--ts-var-button--secondary--hover-background',
    '--ts-var-button--secondary--active-background',
    '--ts-var-button--secondary-color',
    '--ts-var-button--secondary-border-color',
    '--ts-var-button--tertiary--hover-background',
    '--ts-var-button--tertiary--active-background',
    '--ts-var-button--tertiary-color',
] as const;

/**
 * Any string, without collapsing a literal union into `string`: keeps
 * autocomplete for the known values while values added later still type-check.
 */
// eslint-disable-next-line @typescript-eslint/ban-types
export type OpenString = string & {};

/** A Button variation: a known value or one added later. */
export type ButtonVariation = (typeof BUTTON_VARIATIONS)[number] | OpenString;

/** A Button size: a known value or one added later. */
export type ButtonSizeName = (typeof BUTTON_SIZES)[number] | OpenString;

/** A themeable CSS custom property. */
export type ThemeVar = (typeof THEME_VARS)[number];
