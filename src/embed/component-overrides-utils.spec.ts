import { buildComponentOverridesAppInitData } from './component-overrides-utils';
import type { ComponentOverridesConfig, EmbedConfig } from '../types';

describe('buildComponentOverridesAppInitData', () => {
    const base = { type: 'APP_INIT' } as any;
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

    it('returns initData unchanged when neither config sets componentOverrides', () => {
        expect(buildComponentOverridesAppInitData(base, embedConfigWith(), {})).toBe(base);
    });

    it('uses the init config value when the view config has none', () => {
        const result = buildComponentOverridesAppInitData(base, embedConfigWith(fromInit), {});
        expect(result.embedParams?.componentOverrides).toEqual(fromInit);
    });

    it('prefers the view config value over the init config value', () => {
        const result = buildComponentOverridesAppInitData(base, embedConfigWith(fromInit), {
            customizations: { componentOverrides: fromView },
        });
        expect(result.embedParams?.componentOverrides).toEqual(fromView);
    });

    it('reads the legacy customisations spelling on the init config', () => {
        const result = buildComponentOverridesAppInitData(
            base,
            { customisations: { componentOverrides: fromInit } } as any,
            {},
        );
        expect(result.embedParams?.componentOverrides).toEqual(fromInit);
    });

    it('preserves existing embedParams keys', () => {
        const spotterVizConfig = { brandName: 'MyBrand' };
        const result = buildComponentOverridesAppInitData(
            { ...base, embedParams: { spotterVizConfig } },
            embedConfigWith(fromInit),
            {},
        );
        expect(result.embedParams).toEqual({ spotterVizConfig, componentOverrides: fromInit });
    });
});
