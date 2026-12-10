import {
    describeRuntimeFilters,
    describeRuntimeParameters,
    summarizeCustomizationsForTelemetry,
    summarizeRuntimeDataForTelemetry,
} from './runtimeTelemetry';
import {
    AuthType,
    EmbedConfig,
    RuntimeFilter,
    RuntimeFilterOp,
    RuntimeParameter,
} from '../types';
import { CustomCssVariables } from '../css-variables';
import { ApplicabilityLevel } from '../contracts/ui-passthrough-contracts';

const customerFilters: RuntimeFilter[] = [
    {
        columnName: 'Patient SSN',
        operator: RuntimeFilterOp.EQ,
        values: ['123-45-6789'],
    },
    {
        columnName: 'Revenue',
        operator: RuntimeFilterOp.BW,
        values: [1000, 5000],
    },
];

const customerParameters: RuntimeParameter[] = [
    {
        name: 'Sales Region',
        value: 'EMEA',
        applicability: { level: ApplicabilityLevel.Tab, targetId: 'tab-guid' },
    },
];

describe('describeRuntimeFilters', () => {
    test('reports the count and the operators used', () => {
        expect(describeRuntimeFilters(customerFilters)).toEqual({
            count: 2,
            operators: ['EQ', 'BW'],
        });
    });

    test('de-duplicates repeated operators', () => {
        const filters = [
            { columnName: 'a', operator: RuntimeFilterOp.EQ, values: ['x'] },
            { columnName: 'b', operator: RuntimeFilterOp.EQ, values: ['y'] },
        ];
        expect(describeRuntimeFilters(filters).operators).toEqual(['EQ']);
    });

    test('drops an operator that is not a RuntimeFilterOp member', () => {
        const filters = [
            { columnName: 'a', operator: 'a-customer-value' as any, values: ['x'] },
        ];
        expect(describeRuntimeFilters(filters)).toEqual({ count: 1, operators: [] });
    });

    test('tolerates a filter with no operator', () => {
        expect(describeRuntimeFilters([undefined as any, {} as any])).toEqual({
            count: 2,
            operators: [],
        });
    });

    test('reports an empty list', () => {
        expect(describeRuntimeFilters([])).toEqual({ count: 0, operators: [] });
    });
});

describe('describeRuntimeParameters', () => {
    test('reports the count and the applicability levels used', () => {
        expect(describeRuntimeParameters(customerParameters)).toEqual({
            count: 1,
            applicabilityLevels: ['TAB'],
        });
    });

    test('reports no level when the parameter has no applicability', () => {
        expect(describeRuntimeParameters([{ name: 'Region', value: 'EMEA' }])).toEqual({
            count: 1,
            applicabilityLevels: [],
        });
    });

    test('drops a level that is not an ApplicabilityLevel member', () => {
        const parameters = [
            { name: 'Region', value: 'EMEA', applicability: { level: 'EVERYWHERE' as any } },
        ];
        expect(describeRuntimeParameters(parameters).applicabilityLevels).toEqual([]);
    });
});

describe('summarizeRuntimeDataForTelemetry', () => {
    test('never returns a column name, a parameter name or an operand', () => {
        const props = summarizeRuntimeDataForTelemetry({
            liveboardId: 'lb-guid',
            runtimeFilters: customerFilters,
            runtimeParameters: customerParameters,
        });

        const serialised = JSON.stringify(props);
        ['Patient SSN', '123-45-6789', 'Revenue', '1000', '5000', 'Sales Region', 'EMEA', 'tab-guid'].forEach(
            (customerValue) => {
                expect(serialised).not.toContain(customerValue);
            },
        );
    });

    test('replaces both arrays with their summaries', () => {
        expect(
            summarizeRuntimeDataForTelemetry({
                runtimeFilters: customerFilters,
                runtimeParameters: customerParameters,
            }),
        ).toEqual({
            runtimeFilters: { count: 2, operators: ['EQ', 'BW'] },
            runtimeParameters: { count: 1, applicabilityLevels: ['TAB'] },
        });
    });

    test('leaves every other view config property untouched', () => {
        expect(
            summarizeRuntimeDataForTelemetry({
                liveboardId: 'lb-guid',
                fullHeight: true,
                hiddenActions: ['download'],
            }),
        ).toEqual({
            liveboardId: 'lb-guid',
            fullHeight: true,
            hiddenActions: ['download'],
        });
    });

    test('omits the keys entirely when they are absent', () => {
        const props = summarizeRuntimeDataForTelemetry({ liveboardId: 'lb-guid' });
        expect(props).not.toHaveProperty('runtimeFilters');
        expect(props).not.toHaveProperty('runtimeParameters');
    });

    test('drops a non-array value rather than passing it through', () => {
        const props = summarizeRuntimeDataForTelemetry({
            runtimeFilters: { columnName: 'Patient SSN' } as any,
            runtimeParameters: 'Sales Region' as any,
        });
        expect(props).not.toHaveProperty('runtimeFilters');
        expect(props).not.toHaveProperty('runtimeParameters');
    });

    test('tolerates an undefined view config', () => {
        expect(summarizeRuntimeDataForTelemetry(undefined as any)).toEqual({});
    });
});

describe('summarizeCustomizationsForTelemetry', () => {
    const embedConfig: EmbedConfig = {
        thoughtSpotHost: 'tshost',
        authType: AuthType.None,
        customizations: {
            style: {
                customCSSUrl: 'https://cdn.example.com/theme.css?token=secret',
                customCSS: {
                    variables: { '--ts-var-root-background': '#f6f6f6' },
                    rules_UNSTABLE: { '.header': { color: 'red' } },
                },
            },
            content: {
                strings: { Liveboards: 'Dashboards' },
                stringIDs: { 'liveboard.title': 'Report' },
                stringIDsUrl: 'https://cdn.example.com/strings.json#v2',
            },
            iconSpriteUrl: 'https://cdn.example.com/icons.svg',
        },
    };

    test('reports only the keys and the file URLs without their query', () => {
        const props = summarizeCustomizationsForTelemetry(embedConfig, {});

        expect(props).toEqual({
            cssVariableKeys: ['--ts-var-root-background'],
            cssRuleKeys: ['.header'],
            stringKeys: ['Liveboards'],
            stringIDKeys: ['liveboard.title'],
            customCSSUrl: 'https://cdn.example.com/theme.css',
            stringIDsUrl: 'https://cdn.example.com/strings.json',
            iconSpriteUrl: 'https://cdn.example.com/icons.svg',
        });
        const serialized = JSON.stringify(props);
        ['#f6f6f6', 'red', 'Dashboards', 'Report', 'secret'].forEach((value) => {
            expect(serialized).not.toContain(value);
        });
    });

    test('summarizes the customizations merged with the embed view config', () => {
        const props = summarizeCustomizationsForTelemetry(embedConfig, {
            customizations: {
                style: { customCSS: { variables: { '--ts-var-button-border-radius': '8px' } } },
                iconSpriteUrl: 'https://cdn.example.com/embed-icons.svg?v=3',
            },
        });

        expect(props.cssVariableKeys).toEqual(['--ts-var-button-border-radius']);
        expect(props.cssRuleKeys).toEqual(['.header']);
        expect(props.stringKeys).toEqual(['Liveboards']);
        expect(props.customCSSUrl).toBe('https://cdn.example.com/theme.css');
        expect(props.iconSpriteUrl).toBe('https://cdn.example.com/embed-icons.svg');
    });

    test('accepts the menu separator variable under its documented and its deprecated name', () => {
        // Both spellings type-check: the documented one is new (SCAL-355692),
        // the misspelled one stays for hosts that followed the old sample CSS.
        const variables: CustomCssVariables = {
            '--ts-var-menu-separator-background': '#d9d9d9',
            '--ts-var-menu-seperator-background': '#d9d9d9',
        };
        const props = summarizeCustomizationsForTelemetry(embedConfig, {
            customizations: { style: { customCSS: { variables } } },
        });

        expect(props.cssVariableKeys).toEqual([
            '--ts-var-menu-separator-background',
            '--ts-var-menu-seperator-background',
        ]);
    });

    test('reports empty keys and no file URLs when nothing is customized', () => {
        expect(summarizeCustomizationsForTelemetry(undefined as any, {})).toEqual({
            cssVariableKeys: [],
            cssRuleKeys: [],
            stringKeys: [],
            stringIDKeys: [],
            customCSSUrl: undefined,
            stringIDsUrl: undefined,
            iconSpriteUrl: undefined,
        });
    });
});
