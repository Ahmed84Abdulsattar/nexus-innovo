import type { EnergyValues, LiveValue } from '@nexus/shared';
import { NO_STATUS_LABEL, UNMAPPED_TYPE_LABEL } from '../format';

/**
 * The energy equipment table (S5-07) as pure functions: rows, the parameter columns of each asset
 * type, filtering, sorting, grouping and paging. Everything works on what the API returned; no
 * parameter, type or status is named here (hard rule 3). Nothing is summed (ADR 0014).
 */

/** Rows per page. A large project pages through the whole sorted list. */
export const ENERGY_PAGE_SIZE = 50;

/** URL value of "no status yet" and of "unmapped type" in the filters (a DATOMS label is never this). */
export const NONE_PARAM = '~none';

/** One energy asset with what the table shows about it. */
export interface EnergyRow {
  asset: EnergyValues;
  /** `assetType` or '' when the catalogue has not mapped one. */
  typeKey: string;
  typeName: string;
  /** "Status since" from GET .../assets; null = none stored, undefined = not loaded (yet). */
  statusSince: string | null | undefined;
  /** The reported values by key. */
  values: ReadonlyMap<string, LiveValue>;
}

/** One parameter column of a type: the key and the display name and unit the API sent with it. */
export interface ParamColumn {
  key: string;
  label: string;
}

export type BaseSort = 'name' | 'status' | 'statusSince' | 'lastData';
/** A base column, or `v:<key>` for a parameter column. */
export type SortKey = BaseSort | `v:${string}`;

export interface TableParams {
  /** An asset type code, NONE_PARAM for unmapped, '' for all types. */
  type: string;
  /** A DATOMS status label exactly as reported, NONE_PARAM for "no status yet", '' for all. */
  status: string;
  q: string;
  sort: SortKey;
  desc: boolean;
  /** 1-based. */
  page: number;
}

export const DEFAULT_PARAMS: TableParams = {
  type: '',
  status: '',
  q: '',
  sort: 'name',
  desc: false,
  page: 1,
};

const BASE_SORTS: readonly BaseSort[] = ['name', 'status', 'statusSince', 'lastData'];
const MAX_TEXT = 100;

/** Reads the table state from the query string. A malformed value is ignored (the default is used). */
export function readParams(search: URLSearchParams): TableParams {
  const text = (name: string) => (search.get(name) ?? '').slice(0, MAX_TEXT);
  const rawSort = text('sort');
  const desc = rawSort.startsWith('-');
  const key = desc ? rawSort.slice(1) : rawSort;
  const validSort =
    (BASE_SORTS as readonly string[]).includes(key) || (key.startsWith('v:') && key.length > 2);
  const page = Number(search.get('page'));
  return {
    type: text('type'),
    status: text('status'),
    q: text('q'),
    sort: validSort ? (key as SortKey) : 'name',
    desc: validSort && desc,
    page: Number.isInteger(page) && page >= 1 ? page : 1,
  };
}

/**
 * The state with every value that matches nothing loaded replaced by its default: a type or status
 * that is not among the options (the select then shows "All ..." and so must the rows), and a
 * `v:<key>` sort for a parameter no row reports (sorted by name instead).
 */
export function withKnownValues(
  params: TableParams,
  known: {
    types: ReadonlySet<string>;
    statuses: ReadonlySet<string>;
    parameters: ReadonlySet<string>;
  },
): TableParams {
  const unknownSort = params.sort.startsWith('v:') && !known.parameters.has(params.sort.slice(2));
  return {
    ...params,
    type: params.type !== '' && !known.types.has(params.type) ? '' : params.type,
    status: params.status !== '' && !known.statuses.has(params.status) ? '' : params.status,
    ...(unknownSort ? { sort: 'name' as const, desc: false } : {}),
  };
}

/** Writes the table state back, leaving out defaults so a plain link stays plain. */
export function writeParams(previous: URLSearchParams, next: TableParams): URLSearchParams {
  const out = new URLSearchParams(previous);
  const set = (name: string, value: string, fallback: string) => {
    if (value === fallback) out.delete(name);
    else out.set(name, value);
  };
  set('type', next.type, '');
  set('status', next.status, '');
  set('q', next.q, '');
  set('sort', `${next.desc ? '-' : ''}${next.sort}`, 'name');
  set('page', String(next.page), '1');
  return out;
}

/** The label of a parameter as the API names it: the display name, or the raw key when there is none. */
export const paramLabel = (value: Pick<LiveValue, 'key' | 'displayName'>) =>
  value.displayName ?? value.key;

export function buildRows(
  assets: readonly EnergyValues[],
  typeNames: ReadonlyMap<string, string>,
  statusSince: ReadonlyMap<
    string,
    { statusSourceValue: string | null; statusSince: string | null }
  >,
  statusSinceLoaded: boolean,
): EnergyRow[] {
  return assets.map((asset) => {
    const typeKey = asset.assetType ?? '';
    const listed = statusSince.get(asset.assetId);
    return {
      asset,
      typeKey,
      typeName:
        asset.assetType === null
          ? UNMAPPED_TYPE_LABEL
          : (typeNames.get(asset.assetType) ?? asset.assetType),
      // "Since" belongs to one status: when the two lists disagree (one refreshed first), show none.
      statusSince: !statusSinceLoaded
        ? undefined
        : listed && listed.statusSourceValue === asset.statusSourceValue
          ? listed.statusSince
          : null,
      values: new Map(asset.values.map((value) => [value.key, value])),
    };
  });
}

/**
 * The parameter columns of each type: every key that any asset of that type reported among its
 * approved energy values, in the order the API lists them. The label is the first display name seen
 * for the key within the type (the metadata is per source type, ADR 0011; never borrowed across types).
 */
export function columnsByType(rows: readonly EnergyRow[]): Map<string, ParamColumn[]> {
  const out = new Map<string, Map<string, ParamColumn>>();
  for (const row of rows) {
    const columns = out.get(row.typeKey) ?? new Map<string, ParamColumn>();
    out.set(row.typeKey, columns);
    for (const value of row.asset.values) {
      if (!columns.has(value.key))
        columns.set(value.key, { key: value.key, label: paramLabel(value) });
    }
  }
  return new Map([...out].map(([type, columns]) => [type, [...columns.values()]]));
}

export const statusLabel = (asset: EnergyValues) =>
  asset.statusSourceValue && asset.statusSourceValue.trim() !== ''
    ? asset.statusSourceValue
    : NO_STATUS_LABEL;

export function filterRows(rows: readonly EnergyRow[], params: TableParams): EnergyRow[] {
  const needle = params.q.trim().toLowerCase();
  return rows.filter((row) => {
    if (params.type !== '' && row.typeKey !== (params.type === NONE_PARAM ? '' : params.type)) {
      return false;
    }
    if (params.status !== '') {
      const label = row.asset.statusSourceValue;
      const none = label === null || label.trim() === '';
      if (params.status === NONE_PARAM ? !none : label !== params.status) return false;
    }
    return (
      needle === '' ||
      row.asset.name.toLowerCase().includes(needle) ||
      row.asset.externalId.toLowerCase().includes(needle)
    );
  });
}

type Comparable = string | number | null;

function sortValue(row: EnergyRow, sort: SortKey): Comparable {
  switch (sort) {
    case 'name':
      return row.asset.name;
    case 'status':
      return row.asset.statusSourceValue?.trim() ? row.asset.statusSourceValue : null;
    case 'statusSince':
      return row.statusSince ? Date.parse(row.statusSince) : null;
    case 'lastData':
      return row.asset.ts ? Date.parse(row.asset.ts) : null;
    default: {
      const value = row.values.get(sort.slice(2))?.value;
      if (value === undefined) return null;
      return typeof value === 'number' ? value : String(value);
    }
  }
}

const collator = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });

function compareValues(a: Comparable, b: Comparable): number {
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  if (typeof a === 'number') return -1; // numbers before text
  if (typeof b === 'number') return 1;
  return collator.compare(String(a), String(b));
}

/**
 * Groups by type (named types A to Z, unmapped last), then sorts inside each group. Assets without a
 * value for the sort column come last in both directions; ties fall back to the name and the id.
 */
export function sortRows(rows: readonly EnergyRow[], sort: SortKey, desc: boolean): EnergyRow[] {
  const groupKey = (row: EnergyRow) => (row.typeKey === '' ? 1 : 0);
  return [...rows].sort((a, b) => {
    const group = groupKey(a) - groupKey(b) || collator.compare(a.typeName, b.typeName);
    if (group !== 0) return group;
    const va = sortValue(a, sort);
    const vb = sortValue(b, sort);
    if (va === null && vb !== null) return 1;
    if (vb === null && va !== null) return -1;
    if (va !== null && vb !== null) {
      const order = compareValues(va, vb);
      if (order !== 0) return desc ? -order : order;
    }
    return (
      collator.compare(a.asset.name, b.asset.name) || a.asset.assetId.localeCompare(b.asset.assetId)
    );
  });
}

export interface PageSlice {
  rows: EnergyRow[];
  page: number;
  pages: number;
  /** 1-based index of the first row on the page (0 when empty). */
  first: number;
  last: number;
  total: number;
}

export function pageRows(
  rows: readonly EnergyRow[],
  page: number,
  size = ENERGY_PAGE_SIZE,
): PageSlice {
  const pages = Math.max(1, Math.ceil(rows.length / size));
  const current = Math.min(Math.max(1, page), pages);
  const start = (current - 1) * size;
  const slice = rows.slice(start, start + size);
  return {
    rows: slice,
    page: current,
    pages,
    first: slice.length === 0 ? 0 : start + 1,
    last: start + slice.length,
    total: rows.length,
  };
}

/** Consecutive rows of one type, in order: the sections of the table. */
export function groupRows(
  rows: readonly EnergyRow[],
): { typeKey: string; typeName: string; rows: EnergyRow[] }[] {
  const groups: { typeKey: string; typeName: string; rows: EnergyRow[] }[] = [];
  for (const row of rows) {
    const current = groups.at(-1);
    if (current && current.typeKey === row.typeKey) current.rows.push(row);
    else groups.push({ typeKey: row.typeKey, typeName: row.typeName, rows: [row] });
  }
  return groups;
}
