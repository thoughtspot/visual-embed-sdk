import type {
    ComponentOverridesConfig,
    CustomisationsInterface,
    DefaultAppInitData,
    EmbedConfig,
} from '../types';

export function buildComponentOverridesAppInitData<T extends DefaultAppInitData>(
    initData: T,
    embedConfig: EmbedConfig,
    viewConfig: { customizations?: CustomisationsInterface },
): T & { embedParams?: { componentOverrides?: ComponentOverridesConfig } } {
    const fromEmbedConfig = embedConfig.customizations
        || ((embedConfig as any).customisations as CustomisationsInterface);
    const componentOverrides = viewConfig.customizations?.componentOverrides
        || fromEmbedConfig?.componentOverrides;
    if (!componentOverrides) return initData;
    return {
        ...initData,
        embedParams: {
            ...((initData as T & { embedParams?: Record<string, unknown> }).embedParams || {}),
            componentOverrides,
        },
    };
}
