import type {
    ComponentOverridesConfig,
    CustomisationsInterface,
    DefaultAppInitData,
    EmbedConfig,
} from '../types';
import { getEmbedConfigCustomizations } from '../utils';

export function buildComponentOverridesAppInitData<T extends DefaultAppInitData>(
    initData: T,
    embedConfig: EmbedConfig,
    viewConfig: { customizations?: CustomisationsInterface },
): T & { embedParams?: { componentOverrides?: ComponentOverridesConfig } } {
    const componentOverrides = viewConfig.customizations?.componentOverrides
        || getEmbedConfigCustomizations(embedConfig)?.componentOverrides;
    if (!componentOverrides) return initData;
    return {
        ...initData,
        embedParams: {
            ...((initData as T & { embedParams?: Record<string, unknown> }).embedParams || {}),
            componentOverrides,
        },
    };
}
