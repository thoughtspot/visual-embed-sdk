"use strict";
/**
 * Runtime values of the BYODS contract (`@thoughtspot/byods-contract`).
 *
 * Published as dependency-free JS, so this file imports nothing. Each list is
 * checked against radiant's own types in `contract.typetest.ts`, so radiant
 * cannot add or drop a member silently.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.THEME_VARS = exports.BUTTON_SIZES = exports.BUTTON_VARIATIONS = exports.BYODS_CONTRACT_VERSION = void 0;
/**
 * The contract major. A customer bundle declares it as `contractVersion` and
 * the host loads the bundle only on an exact match. Bump it for a breaking
 * change to any contract type; additive changes keep it.
 */
exports.BYODS_CONTRACT_VERSION = 1;
/** Button variations radiant renders today. */
exports.BUTTON_VARIATIONS = [
    'primary',
    'secondary',
    'tertiary',
];
/** Button sizes radiant renders today. */
exports.BUTTON_SIZES = ['xs', 's', 'm'];
/**
 * CSS custom properties a customer may set to theme radiant's own components
 * without an override ('css' mode). Unset vars keep radiant's value. Other
 * slots have no theme vars yet; use a component override for them.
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
