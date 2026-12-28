"use strict";
/**
 * Runtime values of the design-system contract
 * (`@thoughtspot/visual-embed-sdk/design-system`).
 *
 * Published as dependency-free JS, so this file imports nothing. Each list is
 * checked against ThoughtSpot's own types, so a member cannot be added or
 * dropped silently.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.THEME_VARS = exports.BUTTON_SIZES = exports.BUTTON_VARIATIONS = exports.DESIGN_SYSTEM_CONTRACT_VERSION = void 0;
/**
 * The contract major. A customer bundle declares it as `contractVersion` and
 * the host loads the bundle only on an exact match. Bump it for a breaking
 * change to any contract type; additive changes keep it.
 */
exports.DESIGN_SYSTEM_CONTRACT_VERSION = 1;
/** Button variations ThoughtSpot renders today. */
exports.BUTTON_VARIATIONS = [
    'primary',
    'secondary',
    'tertiary',
];
/** Button sizes ThoughtSpot renders today. */
exports.BUTTON_SIZES = ['xs', 's', 'm'];
/**
 * CSS custom properties a customer may set to theme ThoughtSpot's own
 * components without an override ('css' mode). Unset vars keep ThoughtSpot's
 * value. Other slots have no theme vars yet; use a component override for them.
 */
exports.THEME_VARS = [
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
];
