import type {
    ComponentOverridesConfig,
    CustomisationsInterface,
    EmbedConfig,
} from '../types';
import { getEmbedConfigCustomizations } from '../utils';

export const getComponentOverridesInitData = (
    embedConfig: EmbedConfig,
    viewConfig: { customizations?: CustomisationsInterface },
): { embedParams?: { componentOverrides: ComponentOverridesConfig } } => {
    const componentOverrides = viewConfig.customizations?.componentOverrides
        || getEmbedConfigCustomizations(embedConfig)?.componentOverrides;
    return componentOverrides ? { embedParams: { componentOverrides } } : {};
};
