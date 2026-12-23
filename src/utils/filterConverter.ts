/**
 * Copyright (c) 2026
 *
 * Utility to convert the payload emitted by `EmbedEvent.FilterChanged`
 * into the payload shape expected by `HostEvent.UpdateFilters`, so that
 * the current filter state of a Liveboard can be captured and re-applied
 * later without having to hand-parse the event payload.
 * @summary Filter payload converter
 */

import isNil from 'lodash/isNil';
import { RuntimeFilter, RuntimeFilterOp } from '../types';
import { Applicability, ApplicabilityLevel } from '../contracts/ui-passthrough-contracts';

export interface FilterChangedFilterContentValue {
    key?: string | number | boolean | null;
}

export interface FilterChangedFilterContent {
    filterType?: string;
    negate?: boolean;
    value?: FilterChangedFilterContentValue[];
}

export interface FilterChangedDateFilterValue {
    type?: string;
    op?: string;
    // The payload is JSON from the embedded app, so absent fields can arrive
    // as `null` rather than being omitted.
    epoch?: string | number | null;
    dateRange?: {
        lowEpoch?: string | number | null;
        highEpoch?: string | number | null;
    };
    monthName?: string;
    quarterName?: string;
    yearName?: string;
    number?: number | null;
    datePeriod?: string;
    includeCurrentPeriod?: boolean | null;
}

export interface FilterChangedDateFilterContent {
    negate?: boolean;
    dateFilter?: FilterChangedDateFilterValue;
}

export interface FilterChangedFilter {
    filterContent?: FilterChangedFilterContent[];
    dateFilterContent?: FilterChangedDateFilterContent[];
}

export interface FilterChangedFilterGroup {
    columnInfo?: {
        name?: string;
        // Column data type, e.g. `INT64`, `DOUBLE`, `CHAR`, `DATE`.
        dataType?: string;
        // `ATTRIBUTE` or `MEASURE`.
        type?: string;
    };
    filters?: FilterChangedFilter[];
    /**
     * Scope of the filter - `LIVEBOARD`, `TAB` or `GROUP`. Present from
     * SDK 1.53.0 / ThoughtSpot 26.10.0.cl. Omitted means Liveboard level.
     */
    applicability?: Applicability;
}

/**
 * Shape of the payload received via `LiveboardEmbed.on(EmbedEvent.FilterChanged, ...)`.
 */
export interface FilterChangedPayload {
    liveboardFilters?: FilterChangedFilterGroup[];
    runtimeFilters?: RuntimeFilter[];
}

export interface UpdateFiltersFilterParam {
    columnName: string;
    operator: string;
    values: (string | number | boolean | bigint)[];
    type?: string;
    datePeriod?: string;
    negate?: boolean;
    includeCurrentPeriod?: boolean;
    applicability?: Applicability;
}

/**
 * Shape expected by `liveboardEmbed.trigger(HostEvent.UpdateFilters, ...)`.
 */
export interface UpdateFiltersPayload {
    filters: UpdateFiltersFilterParam[];
}

type DateFilterValueExtractor = (dateFilter: FilterChangedDateFilterValue) => (string | number)[];

/**
 * Coerces an epoch/count field to a number, returning `null` when the value is
 * absent or not a finite number. The payload arrives as JSON from the iframe,
 * so a missing field can be `null` as well as `undefined`, and `Number(null)`
 * or `Number('')` would otherwise silently become a valid-looking `0`
 * (i.e. the Unix epoch, or a zero-length period).
 * @param value Raw value from the date filter payload.
 */
function toFiniteNumber(value: string | number | undefined | null): number | null {
    if (isNil(value) || value === '') return null;
    const numericValue = Number(value);
    return Number.isFinite(numericValue) ? numericValue : null;
}

const DATE_FILTER_VALUE_EXTRACTORS: Record<string, DateFilterValueExtractor> = {
    EXACT_DATE: (dateFilter) => {
        const epoch = toFiniteNumber(dateFilter.epoch);
        return epoch === null ? [] : [epoch];
    },
    EXACT_DATE_RANGE: (dateFilter) => {
        const { lowEpoch, highEpoch } = dateFilter.dateRange ?? {};
        const low = toFiniteNumber(lowEpoch);
        const high = toFiniteNumber(highEpoch);
        return low === null || high === null ? [] : [low, high];
    },
    MONTH_YEAR: (dateFilter) => (
        dateFilter.monthName && dateFilter.yearName
            ? [dateFilter.monthName, dateFilter.yearName]
            : []
    ),
    QUARTER_YEAR: (dateFilter) => (
        dateFilter.quarterName && dateFilter.yearName
            ? [dateFilter.quarterName, dateFilter.yearName]
            : []
    ),
    YEAR_ONLY: (dateFilter) => (dateFilter.yearName ? [dateFilter.yearName] : []),
    LAST_N_PERIOD: (dateFilter) => {
        const count = toFiniteNumber(dateFilter.number);
        return count === null ? [] : [count];
    },
    NEXT_N_PERIOD: (dateFilter) => {
        const count = toFiniteNumber(dateFilter.number);
        return count === null ? [] : [count];
    },
};

// Date filter types with no `values` (e.g. TODAY needs no operand).
const PERIOD_ONLY_DATE_FILTER_TYPES = new Set([
    'THIS_PERIOD', 'PERIOD_TO_DATE', 'TODAY', 'YESTERDAY', 'TOMORROW',
]);

function convertDateFilterToParam(
    columnName: string,
    dateFilterContent: FilterChangedDateFilterContent,
): UpdateFiltersFilterParam | null {
    const dateFilter = dateFilterContent?.dateFilter;
    if (!dateFilter?.type) return null;

    let values: (string | number)[];
    const getValues = DATE_FILTER_VALUE_EXTRACTORS[dateFilter.type];
    if (getValues) {
        values = getValues(dateFilter);
        // Required fields (e.g. epoch, yearName) are missing - the source data
        // can't be reconstructed faithfully, so skip rather than emit a filter
        // that would clear/corrupt this column when re-applied.
        if (values.length === 0) return null;
    } else if (PERIOD_ONLY_DATE_FILTER_TYPES.has(dateFilter.type)) {
        values = [];
    } else {
        // Unrecognized date filter type - skip rather than guess.
        return null;
    }

    const param: UpdateFiltersFilterParam = {
        columnName,
        operator: dateFilter.op ?? RuntimeFilterOp.EQ,
        values,
        type: dateFilter.type,
    };
    if (dateFilter.datePeriod) {
        param.datePeriod = dateFilter.datePeriod;
    }
    if (!isNil(dateFilter.includeCurrentPeriod)) {
        param.includeCurrentPeriod = dateFilter.includeCurrentPeriod;
    }
    if (dateFilterContent.negate) {
        param.negate = true;
    }

    return param;
}

type FilterChangedColumnInfo = FilterChangedFilterGroup['columnInfo'];

const NUMERIC_DATA_TYPES = new Set(['INT32', 'INT64', 'DOUBLE', 'FLOAT']);

// FilterChanged sends numeric keys as strings. UpdateFilters sends measure
// values as numbers, but attribute values as text, so attributes keep theirs.
function needsNumericValues(columnInfo: FilterChangedColumnInfo): boolean {
    return columnInfo?.type !== 'ATTRIBUTE' && NUMERIC_DATA_TYPES.has(columnInfo?.dataType);
}

function toNumericIfPossible(value: string | number | boolean): string | number | boolean {
    if (typeof value !== 'string') return value;
    const numericValue = toFiniteNumber(value.trim());
    return numericValue === null ? value : numericValue;
}

function convertFilterContentToParam(
    columnName: string,
    filterContent: FilterChangedFilterContent,
    columnInfo?: FilterChangedColumnInfo,
): UpdateFiltersFilterParam | null {
    if (!filterContent?.filterType) return null;

    const isNumeric = needsNumericValues(columnInfo);
    const values = (filterContent.value ?? [])
        .map((value) => value?.key)
        .filter((value): value is string | number | boolean => !isNil(value))
        .map((value) => (isNumeric ? toNumericIfPossible(value) : value));

    const param: UpdateFiltersFilterParam = {
        columnName,
        operator: filterContent.filterType,
        values,
    };
    if (filterContent.negate) {
        param.negate = true;
    }

    return param;
}

function convertFilterToParams(
    columnName: string,
    filter: FilterChangedFilter,
    columnInfo?: FilterChangedColumnInfo,
): UpdateFiltersFilterParam[] {
    // Date filters also carry an untyped filterContent copy (BW_INC_MIN)
    // that UpdateFilters rejects, so the typed dateFilterContent wins.
    const params = filter?.dateFilterContent?.length
        ? filter.dateFilterContent
            .map((dateFilterContent) => convertDateFilterToParam(columnName, dateFilterContent))
        : (filter?.filterContent ?? [])
            .map((filterContent) => convertFilterContentToParam(columnName, filterContent, columnInfo));

    return params.filter((param): param is UpdateFiltersFilterParam => param !== null);
}

/**
 * Runtime filters need no reshaping, but they still come off the wire as JSON,
 * so a malformed entry is possible. Skip it rather than pass it through: an
 * entry missing a column, operator or values array fails
 * `isValidUpdateFiltersPayload`, and that rejects the *whole* `filters` array,
 * so one bad runtime filter would drop every other converted filter with it.
 * @param runtimeFilter A runtime filter from the `FilterChanged` payload.
 */
function convertRuntimeFilterToParam(runtimeFilter: RuntimeFilter): UpdateFiltersFilterParam | null {
    const { columnName, operator, values } = runtimeFilter ?? {};
    if (typeof columnName !== 'string' || !columnName) return null;
    if (typeof operator !== 'string' || !operator) return null;
    if (!Array.isArray(values)) return null;

    return { columnName, operator, values };
}

/**
 * Mirrors `isValidApplicability` in `hostEventClient/utils`: a `TAB` or `GROUP`
 * scope is meaningless without a `targetId`, and `UpdateFilters` rejects the
 * whole `filters` array when any entry carries a malformed `applicability`.
 * @param applicability Scope taken from the `FilterChanged` payload.
 */
function isUsableApplicability(applicability: Applicability): boolean {
    const levels: string[] = Object.values(ApplicabilityLevel);
    if (!levels.includes(applicability.level)) return false;
    if (applicability.level === ApplicabilityLevel.Liveboard) return true;
    return typeof applicability.targetId === 'string' && applicability.targetId.trim().length > 0;
}

function convertFilterGroupToParams(filterGroup: FilterChangedFilterGroup): UpdateFiltersFilterParam[] {
    const columnName = filterGroup?.columnInfo?.name;
    if (!columnName) return [];

    const { applicability } = filterGroup;
    // A filter scoped to a tab or group has to keep that scope. Replaying it
    // without `applicability` would silently widen it to the whole Liveboard,
    // changing what every other tab shows. If a scope is present but unusable,
    // skip the filter: widening is worse than dropping, and a malformed
    // applicability would fail validation for every other filter alongside it.
    if (!isNil(applicability) && !isUsableApplicability(applicability)) return [];

    const params = (filterGroup.filters ?? [])
        .flatMap((filter) => convertFilterToParams(columnName, filter, filterGroup.columnInfo));

    return isNil(applicability) ? params : params.map((param) => ({ ...param, applicability }));
}

/**
 * Converts the payload emitted by {@link EmbedEvent.FilterChanged} into the
 * payload shape expected by {@link HostEvent.UpdateFilters}, so the same
 * filter state can be captured and re-applied later, for example on a
 * subsequent page load.
 *
 * Both the Liveboard filters and the runtime filters present in the
 * `FilterChanged` payload are included in the returned `filters` array.
 *
 * Note: a column with multiple date-filter conditions (e.g. an OR of two
 * date ranges) is not guaranteed to round-trip losslessly - `HostEvent.UpdateFilters`
 * treats date filters as replace-not-merge per column, so only the last
 * converted entry for such a column will apply.
 * @param filterChangedPayload The filter state carried by the
 * `EmbedEvent.FilterChanged` callback, which is `payload.data` - the
 * callback argument is the event envelope, and the filters sit under its
 * `data` key.
 * @example
 * ```js
 * let savedFilters;
 * liveboardEmbed.on(EmbedEvent.FilterChanged, (payload) => {
 *     savedFilters = convertFilterChangedToUpdateFiltersPayload(payload.data);
 * });
 *
 * // later, e.g. after a fresh page load
 * liveboardEmbed.trigger(HostEvent.UpdateFilters, savedFilters);
 * ```
 */
export function convertFilterChangedToUpdateFiltersPayload(
    filterChangedPayload: FilterChangedPayload,
): UpdateFiltersPayload {
    const liveboardFilterParams = (filterChangedPayload?.liveboardFilters ?? [])
        .flatMap(convertFilterGroupToParams);

    const runtimeFilterParams = (filterChangedPayload?.runtimeFilters ?? [])
        .map(convertRuntimeFilterToParam)
        .filter((param): param is UpdateFiltersFilterParam => param !== null);

    return { filters: [...liveboardFilterParams, ...runtimeFilterParams] };
}
