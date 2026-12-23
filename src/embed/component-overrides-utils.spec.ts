import { getComponentOverridesInitData } from './component-overrides-utils';
import type { ComponentOverridesConfig, EmbedConfig } from '../types';

describe('getComponentOverridesInitData', () => {
    const fromInit: ComponentOverridesConfig = {
        bundleUrl: 'https://cdn.example.com/init-bundle.js',
        globalName: 'InitBundle',
        contractVersion: 1,
    };
    const fromView: ComponentOverridesConfig = {
        bundleUrl: 'https://cdn.example.com/view-bundle.js',
        globalName: 'ViewBundle',
        contractVersion: 1,
        integrity: 'sha384-abc',
    };
    const embedConfigWith = (componentOverrides?: ComponentOverridesConfig) => ({
        customizations: { componentOverrides },
    } as EmbedConfig);

    it('returns an empty object when neither config sets componentOverrides', () => {
        expect(getComponentOverridesInitData(embedConfigWith(), {})).toEqual({});
    });

    it('uses the init config value when the view config has none', () => {
        expect(getComponentOverridesInitData(embedConfigWith(fromInit), {}))
            .toEqual({ embedParams: { componentOverrides: fromInit } });
    });

    it('prefers the view config value over the init config value', () => {
        expect(getComponentOverridesInitData(embedConfigWith(fromInit), {
            customizations: { componentOverrides: fromView },
        })).toEqual({ embedParams: { componentOverrides: fromView } });
    });

    it('reads the legacy customisations spelling on the init config', () => {
        expect(getComponentOverridesInitData(
            { customisations: { componentOverrides: fromInit } } as any,
            {},
        )).toEqual({ embedParams: { componentOverrides: fromInit } });
    });
});
