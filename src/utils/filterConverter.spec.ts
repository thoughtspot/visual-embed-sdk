import { RuntimeFilterOp } from '../types';
import { isValidUpdateFiltersPayload } from '../embed/hostEventClient/utils';
import { convertFilterChangedToUpdateFiltersPayload, FilterChangedPayload } from './filterConverter';

describe('convertFilterChangedToUpdateFiltersPayload', () => {
    test('returns an empty filters array for an empty payload', () => {
        expect(convertFilterChangedToUpdateFiltersPayload({})).toEqual({ filters: [] });
    });

    test('returns an empty filters array for null/undefined input', () => {
        expect(convertFilterChangedToUpdateFiltersPayload(null as any)).toEqual({ filters: [] });
        expect(convertFilterChangedToUpdateFiltersPayload(undefined as any)).toEqual({ filters: [] });
    });

    test('converts runtime filters as-is', () => {
        const payload: FilterChangedPayload = {
            runtimeFilters: [
                { columnName: 'state', operator: RuntimeFilterOp.EQ, values: ['california'] },
            ],
        };

        expect(convertFilterChangedToUpdateFiltersPayload(payload)).toEqual({
            filters: [
                { columnName: 'state', operator: RuntimeFilterOp.EQ, values: ['california'] },
            ],
        });
    });

    test('converts a simple attribute filter (filterContent)', () => {
        const payload: FilterChangedPayload = {
            liveboardFilters: [
                {
                    columnInfo: { name: 'item type' },
                    filters: [
                        {
                            filterContent: [
                                {
                                    filterType: 'IN',
                                    value: [{ key: 'bags' }, { key: 'shirts' }],
                                },
                            ],
                        },
                    ],
                },
            ],
        };

        expect(convertFilterChangedToUpdateFiltersPayload(payload)).toEqual({
            filters: [
                { columnName: 'item type', operator: 'IN', values: ['bags', 'shirts'] },
            ],
        });
    });

    test('includes negate when set on a filterContent filter', () => {
        const payload: FilterChangedPayload = {
            liveboardFilters: [
                {
                    columnInfo: { name: 'region' },
                    filters: [
                        {
                            filterContent: [
                                {
                                    filterType: 'EQ',
                                    negate: true,
                                    value: [{ key: 'west' }],
                                },
                            ],
                        },
                    ],
                },
            ],
        };

        expect(convertFilterChangedToUpdateFiltersPayload(payload)).toEqual({
            filters: [
                { columnName: 'region', operator: 'EQ', values: ['west'], negate: true },
            ],
        });
    });

    test('skips a filter group with no columnInfo.name', () => {
        const payload: FilterChangedPayload = {
            liveboardFilters: [
                {
                    filters: [
                        { filterContent: [{ filterType: 'EQ', value: [{ key: 'x' }] }] },
                    ],
                },
            ],
        };

        expect(convertFilterChangedToUpdateFiltersPayload(payload)).toEqual({ filters: [] });
    });

    test('skips a filter with neither filterContent nor dateFilterContent', () => {
        const payload: FilterChangedPayload = {
            liveboardFilters: [
                {
                    columnInfo: { name: 'region' },
                    filters: [{}],
                },
            ],
        };

        expect(convertFilterChangedToUpdateFiltersPayload(payload)).toEqual({ filters: [] });
    });

    test('converts an EXACT_DATE filter using epoch', () => {
        const payload: FilterChangedPayload = {
            liveboardFilters: [
                {
                    columnInfo: { name: 'date' },
                    filters: [
                        {
                            dateFilterContent: [
                                {
                                    dateFilter: { type: 'EXACT_DATE', op: 'EQ', epoch: '1690847400' },
                                },
                            ],
                        },
                    ],
                },
            ],
        };

        expect(convertFilterChangedToUpdateFiltersPayload(payload)).toEqual({
            filters: [
                {
                    columnName: 'date', operator: 'EQ', values: [1690847400], type: 'EXACT_DATE',
                },
            ],
        });
    });

    test('converts an EXACT_DATE_RANGE filter using dateRange epochs', () => {
        const payload: FilterChangedPayload = {
            liveboardFilters: [
                {
                    columnInfo: { name: 'date' },
                    filters: [
                        {
                            dateFilterContent: [
                                {
                                    dateFilter: {
                                        type: 'EXACT_DATE_RANGE',
                                        op: 'BW_INC',
                                        dateRange: { lowEpoch: '100', highEpoch: '200' },
                                    },
                                },
                            ],
                        },
                    ],
                },
            ],
        };

        expect(convertFilterChangedToUpdateFiltersPayload(payload)).toEqual({
            filters: [
                {
                    columnName: 'date', operator: 'BW_INC', values: [100, 200], type: 'EXACT_DATE_RANGE',
                },
            ],
        });
    });

    test('converts a MONTH_YEAR filter', () => {
        const payload: FilterChangedPayload = {
            liveboardFilters: [
                {
                    columnInfo: { name: 'date' },
                    filters: [
                        {
                            dateFilterContent: [
                                {
                                    dateFilter: {
                                        type: 'MONTH_YEAR', op: 'EQ', monthName: 'JULY', yearName: '2023',
                                    },
                                },
                            ],
                        },
                    ],
                },
            ],
        };

        expect(convertFilterChangedToUpdateFiltersPayload(payload)).toEqual({
            filters: [
                {
                    columnName: 'date', operator: 'EQ', values: ['JULY', '2023'], type: 'MONTH_YEAR',
                },
            ],
        });
    });

    test('converts a QUARTER_YEAR filter', () => {
        const payload: FilterChangedPayload = {
            liveboardFilters: [
                {
                    columnInfo: { name: 'date' },
                    filters: [
                        {
                            dateFilterContent: [
                                {
                                    dateFilter: {
                                        type: 'QUARTER_YEAR', op: 'EQ', quarterName: 'Q1', yearName: '2023',
                                    },
                                },
                            ],
                        },
                    ],
                },
            ],
        };

        expect(convertFilterChangedToUpdateFiltersPayload(payload)).toEqual({
            filters: [
                {
                    columnName: 'date', operator: 'EQ', values: ['Q1', '2023'], type: 'QUARTER_YEAR',
                },
            ],
        });
    });

    test('converts a YEAR_ONLY filter', () => {
        const payload: FilterChangedPayload = {
            liveboardFilters: [
                {
                    columnInfo: { name: 'date' },
                    filters: [
                        {
                            dateFilterContent: [
                                { dateFilter: { type: 'YEAR_ONLY', op: 'EQ', yearName: '2023' } },
                            ],
                        },
                    ],
                },
            ],
        };

        expect(convertFilterChangedToUpdateFiltersPayload(payload)).toEqual({
            filters: [
                { columnName: 'date', operator: 'EQ', values: ['2023'], type: 'YEAR_ONLY' },
            ],
        });
    });

    test('converts a LAST_N_PERIOD filter with datePeriod and includeCurrentPeriod', () => {
        const payload: FilterChangedPayload = {
            liveboardFilters: [
                {
                    columnInfo: { name: 'date' },
                    filters: [
                        {
                            dateFilterContent: [
                                {
                                    negate: true,
                                    dateFilter: {
                                        type: 'LAST_N_PERIOD',
                                        op: 'EQ',
                                        number: 3,
                                        datePeriod: 'MONTH',
                                        includeCurrentPeriod: true,
                                    },
                                },
                            ],
                        },
                    ],
                },
            ],
        };

        expect(convertFilterChangedToUpdateFiltersPayload(payload)).toEqual({
            filters: [
                {
                    columnName: 'date',
                    operator: 'EQ',
                    values: [3],
                    type: 'LAST_N_PERIOD',
                    datePeriod: 'MONTH',
                    includeCurrentPeriod: true,
                    negate: true,
                },
            ],
        });
    });

    test('converts a period-only date filter (e.g. TODAY) with empty values', () => {
        const payload: FilterChangedPayload = {
            liveboardFilters: [
                {
                    columnInfo: { name: 'date' },
                    filters: [
                        {
                            dateFilterContent: [
                                { dateFilter: { type: 'TODAY', op: 'EQ' } },
                            ],
                        },
                    ],
                },
            ],
        };

        expect(convertFilterChangedToUpdateFiltersPayload(payload)).toEqual({
            filters: [
                { columnName: 'date', operator: 'EQ', values: [], type: 'TODAY' },
            ],
        });
    });

    test('skips a dateFilterContent entry with no type', () => {
        const payload: FilterChangedPayload = {
            liveboardFilters: [
                {
                    columnInfo: { name: 'date' },
                    filters: [
                        { dateFilterContent: [{ dateFilter: {} }] },
                    ],
                },
            ],
        };

        expect(convertFilterChangedToUpdateFiltersPayload(payload)).toEqual({ filters: [] });
    });

    test('defaults operator to EQ when dateFilter.op is missing', () => {
        const payload: FilterChangedPayload = {
            liveboardFilters: [
                {
                    columnInfo: { name: 'date' },
                    filters: [
                        { dateFilterContent: [{ dateFilter: { type: 'TODAY' } }] },
                    ],
                },
            ],
        };

        expect(convertFilterChangedToUpdateFiltersPayload(payload)).toEqual({
            filters: [
                { columnName: 'date', operator: RuntimeFilterOp.EQ, values: [], type: 'TODAY' },
            ],
        });
    });

    test('converts every filterContent entry on a filter, not just the first', () => {
        const payload: FilterChangedPayload = {
            liveboardFilters: [
                {
                    columnInfo: { name: 'quantity' },
                    filters: [
                        {
                            filterContent: [
                                { filterType: 'GE', value: [{ key: 5 }] },
                                { filterType: 'LE', value: [{ key: 10 }] },
                            ],
                        },
                    ],
                },
            ],
        };

        expect(convertFilterChangedToUpdateFiltersPayload(payload)).toEqual({
            filters: [
                { columnName: 'quantity', operator: 'GE', values: [5] },
                { columnName: 'quantity', operator: 'LE', values: [10] },
            ],
        });
    });

    test('converts every Filter entry in a filter group, not just the first', () => {
        const payload: FilterChangedPayload = {
            liveboardFilters: [
                {
                    columnInfo: { name: 'region' },
                    filters: [
                        { filterContent: [{ filterType: 'EQ', value: [{ key: 'west' }] }] },
                        { filterContent: [{ filterType: 'EQ', value: [{ key: 'east' }] }] },
                    ],
                },
            ],
        };

        expect(convertFilterChangedToUpdateFiltersPayload(payload)).toEqual({
            filters: [
                { columnName: 'region', operator: 'EQ', values: ['west'] },
                { columnName: 'region', operator: 'EQ', values: ['east'] },
            ],
        });
    });

    test('keeps falsy-but-defined filter values such as 0 and false', () => {
        const payload: FilterChangedPayload = {
            liveboardFilters: [
                {
                    columnInfo: { name: 'flag' },
                    filters: [
                        {
                            filterContent: [
                                { filterType: 'IN', value: [{ key: 0 }, { key: false }] },
                            ],
                        },
                    ],
                },
            ],
        };

        expect(convertFilterChangedToUpdateFiltersPayload(payload)).toEqual({
            filters: [
                { columnName: 'flag', operator: 'IN', values: [0, false] },
            ],
        });
    });

    test('skips an EXACT_DATE filter missing its epoch instead of emitting empty values', () => {
        const payload: FilterChangedPayload = {
            liveboardFilters: [
                {
                    columnInfo: { name: 'date' },
                    filters: [
                        { dateFilterContent: [{ dateFilter: { type: 'EXACT_DATE', op: 'EQ' } }] },
                    ],
                },
            ],
        };

        expect(convertFilterChangedToUpdateFiltersPayload(payload)).toEqual({ filters: [] });
    });

    test('skips a MONTH_YEAR filter missing yearName instead of emitting empty values', () => {
        const payload: FilterChangedPayload = {
            liveboardFilters: [
                {
                    columnInfo: { name: 'date' },
                    filters: [
                        {
                            dateFilterContent: [
                                { dateFilter: { type: 'MONTH_YEAR', op: 'EQ', monthName: 'JULY' } },
                            ],
                        },
                    ],
                },
            ],
        };

        expect(convertFilterChangedToUpdateFiltersPayload(payload)).toEqual({ filters: [] });
    });

    test('skips an unrecognized date filter type rather than guessing', () => {
        const payload: FilterChangedPayload = {
            liveboardFilters: [
                {
                    columnInfo: { name: 'date' },
                    filters: [
                        { dateFilterContent: [{ dateFilter: { type: 'SOME_FUTURE_TYPE', op: 'EQ' } }] },
                    ],
                },
            ],
        };

        expect(convertFilterChangedToUpdateFiltersPayload(payload)).toEqual({ filters: [] });
    });

    test('output satisfies isValidUpdateFiltersPayload', () => {
        const payload: FilterChangedPayload = {
            liveboardFilters: [
                {
                    columnInfo: { name: 'item type' },
                    filters: [
                        { filterContent: [{ filterType: 'IN', value: [{ key: 'bags' }] }] },
                    ],
                },
            ],
            runtimeFilters: [
                { columnName: 'region', operator: RuntimeFilterOp.EQ, values: ['west'] },
            ],
        };

        const converted = convertFilterChangedToUpdateFiltersPayload(payload);
        expect(isValidUpdateFiltersPayload(converted as any)).toBe(true);
    });

    test('combines multiple liveboard filters and runtime filters', () => {
        const payload: FilterChangedPayload = {
            liveboardFilters: [
                {
                    columnInfo: { name: 'item type' },
                    filters: [
                        { filterContent: [{ filterType: 'IN', value: [{ key: 'bags' }] }] },
                    ],
                },
            ],
            runtimeFilters: [
                { columnName: 'region', operator: RuntimeFilterOp.EQ, values: ['west'] },
            ],
        };

        expect(convertFilterChangedToUpdateFiltersPayload(payload)).toEqual({
            filters: [
                { columnName: 'item type', operator: 'IN', values: ['bags'] },
                { columnName: 'region', operator: RuntimeFilterOp.EQ, values: ['west'] },
            ],
        });
    });
    // The payload arrives as JSON from the embedded app, so an absent field can
    // be `null` rather than omitted. `Number(null)` is 0, so a naive coercion
    // would turn a missing epoch into 1970 and a missing period count into 0.
    describe('null and non-numeric values in the payload', () => {
        const dateFilterPayload = (dateFilter: Record<string, unknown>): FilterChangedPayload => ({
            liveboardFilters: [
                {
                    columnInfo: { name: 'date' },
                    filters: [{ dateFilterContent: [{ dateFilter: dateFilter as any }] }],
                },
            ],
        });

        test.each([null, '', 'not-a-date'])(
            'skips an EXACT_DATE filter whose epoch is %p instead of emitting epoch 0',
            (epoch) => {
                const payload = dateFilterPayload({ type: 'EXACT_DATE', op: 'EQ', epoch });
                expect(convertFilterChangedToUpdateFiltersPayload(payload)).toEqual({ filters: [] });
            },
        );

        test('skips an EXACT_DATE_RANGE filter when either bound is null', () => {
            const missingHigh = dateFilterPayload({
                type: 'EXACT_DATE_RANGE', op: 'BW', dateRange: { lowEpoch: 1000, highEpoch: null },
            });
            const missingLow = dateFilterPayload({
                type: 'EXACT_DATE_RANGE', op: 'BW', dateRange: { lowEpoch: null, highEpoch: 2000 },
            });

            expect(convertFilterChangedToUpdateFiltersPayload(missingHigh)).toEqual({ filters: [] });
            expect(convertFilterChangedToUpdateFiltersPayload(missingLow)).toEqual({ filters: [] });
        });

        test.each(['LAST_N_PERIOD', 'NEXT_N_PERIOD'])(
            'skips a %s filter whose number is null instead of emitting a 0-length period',
            (type) => {
                const payload = dateFilterPayload({ type, op: 'EQ', number: null, datePeriod: 'MONTH' });
                expect(convertFilterChangedToUpdateFiltersPayload(payload)).toEqual({ filters: [] });
            },
        );

        test('accepts an epoch of 0 as a real value', () => {
            const payload = dateFilterPayload({ type: 'EXACT_DATE', op: 'EQ', epoch: 0 });
            expect(convertFilterChangedToUpdateFiltersPayload(payload)).toEqual({
                filters: [{
                    columnName: 'date', operator: 'EQ', values: [0], type: 'EXACT_DATE',
                }],
            });
        });

        test('accepts a numeric epoch sent as a string', () => {
            const payload = dateFilterPayload({ type: 'EXACT_DATE', op: 'EQ', epoch: '1700000000' });
            expect(convertFilterChangedToUpdateFiltersPayload(payload)).toEqual({
                filters: [{
                    columnName: 'date', operator: 'EQ', values: [1700000000], type: 'EXACT_DATE',
                }],
            });
        });

        test('omits includeCurrentPeriod when it is null', () => {
            const payload = dateFilterPayload({
                type: 'LAST_N_PERIOD', op: 'EQ', number: 3, datePeriod: 'MONTH', includeCurrentPeriod: null,
            });
            const [filter] = convertFilterChangedToUpdateFiltersPayload(payload).filters;

            expect(filter).not.toHaveProperty('includeCurrentPeriod');
        });

        test('keeps includeCurrentPeriod when it is explicitly false', () => {
            const payload = dateFilterPayload({
                type: 'LAST_N_PERIOD', op: 'EQ', number: 3, datePeriod: 'MONTH', includeCurrentPeriod: false,
            });
            const [filter] = convertFilterChangedToUpdateFiltersPayload(payload).filters;

            expect(filter.includeCurrentPeriod).toBe(false);
        });

        test('drops null keys from an attribute filter but keeps the rest', () => {
            const payload: FilterChangedPayload = {
                liveboardFilters: [
                    {
                        columnInfo: { name: 'item type' },
                        filters: [
                            {
                                filterContent: [
                                    {
                                        filterType: 'IN',
                                        value: [{ key: 'bags' }, { key: null }, { key: 'shirts' }],
                                    },
                                ],
                            },
                        ],
                    },
                ],
            };

            expect(convertFilterChangedToUpdateFiltersPayload(payload)).toEqual({
                filters: [{ columnName: 'item type', operator: 'IN', values: ['bags', 'shirts'] }],
            });
        });

        test('keeps a falsy-but-real key such as 0 or false', () => {
            const payload: FilterChangedPayload = {
                liveboardFilters: [
                    {
                        columnInfo: { name: 'quantity' },
                        filters: [
                            { filterContent: [{ filterType: 'IN', value: [{ key: 0 }, { key: false }] }] },
                        ],
                    },
                ],
            };

            expect(convertFilterChangedToUpdateFiltersPayload(payload)).toEqual({
                filters: [{ columnName: 'quantity', operator: 'IN', values: [0, false] }],
            });
        });
    });
    describe('values UpdateFilters accepts back', () => {
        const numericFilterPayload = (
            dataType: string | undefined,
            keys: (string | number)[],
            type?: string,
        ): FilterChangedPayload => ({
            liveboardFilters: [
                {
                    columnInfo: { name: 'revenue', dataType, type },
                    filters: [
                        { filterContent: [{ filterType: 'GE', value: keys.map((key) => ({ key })) }] },
                    ],
                },
            ],
        });

        test.each([
            ['INT64', ['3', ' 42 ', 7], [3, 42, 7]],
            ['INT32', ['-1'], [-1]],
            ['DOUBLE', ['2.5'], [2.5]],
            ['FLOAT', ['1e3'], [1000]],
        ])('sends %s values as numbers', (dataType, keys, expected) => {
            expect(convertFilterChangedToUpdateFiltersPayload(numericFilterPayload(dataType, keys))).toEqual({
                filters: [{ columnName: 'revenue', operator: 'GE', values: expected }],
            });
        });

        test('keeps a non-numeric key such as {null} on a numeric column as-is', () => {
            const payload = numericFilterPayload('INT64', ['{null}', '5']);
            expect(convertFilterChangedToUpdateFiltersPayload(payload).filters[0].values).toEqual(['{null}', 5]);
        });

        test('keeps ATTRIBUTE values as-is, since UpdateFilters sends them as text', () => {
            const bigId = numericFilterPayload('INT64', ['9007199254740993'], 'ATTRIBUTE');
            expect(convertFilterChangedToUpdateFiltersPayload(bigId).filters[0].values)
                .toEqual(['9007199254740993']);

            const decimal = numericFilterPayload('DOUBLE', ['1.50'], 'ATTRIBUTE');
            expect(convertFilterChangedToUpdateFiltersPayload(decimal).filters[0].values).toEqual(['1.50']);
        });

        test('converts MEASURE values even beyond the safe range, as a string would fail', () => {
            const payload = numericFilterPayload('INT64', ['9007199254740993', '3'], 'MEASURE');
            expect(convertFilterChangedToUpdateFiltersPayload(payload).filters[0].values)
                .toEqual([9007199254740992, 3]);
        });

        test.each([['CHAR'], [undefined]])(
            'keeps numeric-looking strings as strings when dataType is %p',
            (dataType) => {
                const payload = numericFilterPayload(dataType, ['00501', '3']);
                expect(convertFilterChangedToUpdateFiltersPayload(payload).filters[0].values)
                    .toEqual(['00501', '3']);
            },
        );

        test('emits a date filter once, from dateFilterContent, ignoring its untyped filterContent copy', () => {
            const payload: FilterChangedPayload = {
                liveboardFilters: [
                    {
                        columnInfo: { name: 'commit date', dataType: 'DATE' },
                        filters: [
                            {
                                dateFilterContent: [
                                    {
                                        negate: false,
                                        dateFilter: {
                                            type: 'EXACT_DATE_RANGE',
                                            op: 'BW_INC',
                                            datePeriod: 'DAY',
                                            dateRange: { lowEpoch: '757411200', highEpoch: '883555200' },
                                            includeCurrentPeriod: false,
                                        },
                                    },
                                ],
                                filterContent: [
                                    {
                                        filterType: 'BW_INC_MIN',
                                        negate: false,
                                        value: [{ key: '757411200' }, { key: '883641600' }],
                                    },
                                ],
                            },
                        ],
                    },
                ],
            };

            const result = convertFilterChangedToUpdateFiltersPayload(payload);

            expect(result).toEqual({
                filters: [{
                    columnName: 'commit date',
                    operator: 'BW_INC',
                    values: [757411200, 883555200],
                    type: 'EXACT_DATE_RANGE',
                    datePeriod: 'DAY',
                    includeCurrentPeriod: false,
                }],
            });
            expect(isValidUpdateFiltersPayload(result)).toBe(true);
        });
    });

    // A runtime filter needs no reshaping, but it still arrives as JSON. One
    // malformed entry fails isValidUpdateFiltersPayload for the WHOLE filters
    // array, which would take every other converted filter down with it.
    describe('malformed runtime filters', () => {
        const malformed: Record<string, unknown>[] = [
            { columnName: null, operator: RuntimeFilterOp.EQ, values: ['west'] },
            { columnName: '', operator: RuntimeFilterOp.EQ, values: ['west'] },
            { operator: RuntimeFilterOp.EQ, values: ['west'] },
            { columnName: 'region', operator: null, values: ['west'] },
            { columnName: 'region', values: ['west'] },
            { columnName: 'region', operator: RuntimeFilterOp.EQ, values: null },
            { columnName: 'region', operator: RuntimeFilterOp.EQ },
        ];

        test.each(malformed)('skips the malformed runtime filter %p', (runtimeFilter) => {
            const payload = { runtimeFilters: [runtimeFilter] } as any as FilterChangedPayload;
            expect(convertFilterChangedToUpdateFiltersPayload(payload)).toEqual({ filters: [] });
        });

        test('a bad runtime filter does not discard the good filters alongside it', () => {
            const payload = {
                liveboardFilters: [
                    {
                        columnInfo: { name: 'item type' },
                        filters: [{ filterContent: [{ filterType: 'IN', value: [{ key: 'bags' }] }] }],
                    },
                ],
                runtimeFilters: [
                    { columnName: null, operator: RuntimeFilterOp.EQ, values: ['west'] },
                    { columnName: 'region', operator: RuntimeFilterOp.EQ, values: ['west'] },
                ],
            } as any as FilterChangedPayload;

            const converted = convertFilterChangedToUpdateFiltersPayload(payload);

            expect(converted).toEqual({
                filters: [
                    { columnName: 'item type', operator: 'IN', values: ['bags'] },
                    { columnName: 'region', operator: RuntimeFilterOp.EQ, values: ['west'] },
                ],
            });
            // The whole point: the surviving payload is still triggerable.
            expect(isValidUpdateFiltersPayload(converted as any)).toBe(true);
        });

        test('keeps a runtime filter with an empty values array', () => {
            const payload: FilterChangedPayload = {
                runtimeFilters: [{ columnName: 'region', operator: RuntimeFilterOp.EQ, values: [] }],
            };

            expect(convertFilterChangedToUpdateFiltersPayload(payload)).toEqual({
                filters: [{ columnName: 'region', operator: RuntimeFilterOp.EQ, values: [] }],
            });
        });
    });

    // liveboardFilters entries carry an optional `applicability`
    // ({level, targetId}) from SDK 1.53.0 / 26.10.0.cl, and UpdateFilters
    // accepts it per filter. Dropping it would replay a tab-scoped filter
    // across the whole Liveboard.
    describe('applicability (filter scope)', () => {
        const TAB_ID = 'e0836cad-4fdf-42d4-bd97-567a6b2a6058';

        const groupWith = (applicability?: unknown) => ({
            liveboardFilters: [
                {
                    columnInfo: { name: 'item type' },
                    applicability,
                    filters: [{ filterContent: [{ filterType: 'IN', value: [{ key: 'bags' }] }] }],
                },
            ],
        } as any as FilterChangedPayload);

        test('carries TAB scope through to the converted filter', () => {
            const converted = convertFilterChangedToUpdateFiltersPayload(
                groupWith({ level: 'TAB', targetId: TAB_ID }),
            );

            expect(converted).toEqual({
                filters: [{
                    columnName: 'item type',
                    operator: 'IN',
                    values: ['bags'],
                    applicability: { level: 'TAB', targetId: TAB_ID },
                }],
            });
            expect(isValidUpdateFiltersPayload(converted as any)).toBe(true);
        });

        test('carries GROUP scope through to the converted filter', () => {
            const converted = convertFilterChangedToUpdateFiltersPayload(
                groupWith({ level: 'GROUP', targetId: TAB_ID }),
            );

            expect(converted.filters[0].applicability).toEqual({ level: 'GROUP', targetId: TAB_ID });
            expect(isValidUpdateFiltersPayload(converted as any)).toBe(true);
        });

        test('carries LIVEBOARD scope, which needs no targetId', () => {
            const converted = convertFilterChangedToUpdateFiltersPayload(
                groupWith({ level: 'LIVEBOARD' }),
            );

            expect(converted.filters[0].applicability).toEqual({ level: 'LIVEBOARD' });
            expect(isValidUpdateFiltersPayload(converted as any)).toBe(true);
        });

        test('omits applicability entirely when the payload has none', () => {
            const converted = convertFilterChangedToUpdateFiltersPayload(groupWith(undefined));

            expect(converted.filters[0]).not.toHaveProperty('applicability');
            expect(isValidUpdateFiltersPayload(converted as any)).toBe(true);
        });

        test('applies the group scope to every filter the group produces', () => {
            const payload = {
                liveboardFilters: [
                    {
                        columnInfo: { name: 'quantity' },
                        applicability: { level: 'TAB', targetId: TAB_ID },
                        filters: [
                            {
                                filterContent: [
                                    { filterType: 'GE', value: [{ key: 5 }] },
                                    { filterType: 'LE', value: [{ key: 10 }] },
                                ],
                            },
                        ],
                    },
                ],
            } as any as FilterChangedPayload;

            const converted = convertFilterChangedToUpdateFiltersPayload(payload);

            expect(converted.filters).toHaveLength(2);
            converted.filters.forEach((filter) => {
                expect(filter.applicability).toEqual({ level: 'TAB', targetId: TAB_ID });
            });
        });

        test.each([
            [{ level: 'TAB' }, 'TAB with no targetId'],
            [{ level: 'GROUP', targetId: '   ' }, 'GROUP with a blank targetId'],
            [{ level: 'SOMETHING_ELSE', targetId: TAB_ID }, 'an unknown level'],
            [{ targetId: TAB_ID }, 'no level at all'],
        ])('skips a filter scoped with %p (%s) rather than widening it', (applicability, _label) => {
            expect(convertFilterChangedToUpdateFiltersPayload(groupWith(applicability)))
                .toEqual({ filters: [] });
        });

        test('a malformed scope on one column does not invalidate the others', () => {
            const payload = {
                liveboardFilters: [
                    {
                        columnInfo: { name: 'item type' },
                        applicability: { level: 'TAB' },
                        filters: [{ filterContent: [{ filterType: 'IN', value: [{ key: 'bags' }] }] }],
                    },
                    {
                        columnInfo: { name: 'region' },
                        applicability: { level: 'TAB', targetId: TAB_ID },
                        filters: [{ filterContent: [{ filterType: 'IN', value: [{ key: 'west' }] }] }],
                    },
                ],
            } as any as FilterChangedPayload;

            const converted = convertFilterChangedToUpdateFiltersPayload(payload);

            expect(converted).toEqual({
                filters: [{
                    columnName: 'region',
                    operator: 'IN',
                    values: ['west'],
                    applicability: { level: 'TAB', targetId: TAB_ID },
                }],
            });
            expect(isValidUpdateFiltersPayload(converted as any)).toBe(true);
        });
    });
});
