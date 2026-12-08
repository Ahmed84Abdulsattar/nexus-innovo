import {
  containsCoordinates,
  isLocationKey,
  isLocationShown,
  LOCATION_PARAMETER_KEYS,
  redactEventPositions,
  type CategoryIdList,
} from '@nexus/shared';
import { z } from 'zod';

/**
 * THE ONLY FILE WITH DATOMS FIELD NAMES (docs/07 section 4 item 7).
 *
 * Built against the v4 PDF and the real responses recorded on 2026-10-12 (fixtures/).
 * When the DATOMS sample (Q21) and field list (Q22) arrive, only this file, its tests and
 * fixtures/ change.
 *
 * Rules:
 * - Keys and values in `parameters` pass through unchanged.
 * - A missing field maps to "absent" (undefined), never to a default value.
 * - Status, location, site, asset type (for readings), alerts and kind are ABSENT on purpose:
 *   the bulk rows seen so far carry none of them (docs/07 section 3.2, Q22). Alerts are DATOMS Customer Events,
 *   read from their own list endpoint (ADR 0015; "Customer Events" below). In particular
 *   `lat`, `long`, `mc_st` and `under_maintenance` stay ordinary parameter values and are
 *   NOT mapped to location or status.
 */

// ---------------------------------------------------------------------------------------------
// Raw DATOMS shapes (what the API sends)
// ---------------------------------------------------------------------------------------------

export interface RawPagination {
  total: number;
  page: number;
  limit: number;
  total_pages: number;
}

export interface RawAsset {
  id: string | number;
  name?: string | null;
  created_at?: string;
  lifecycle_status?: string;
  category_id?: number | string | null;
  category_name?: string | null;
  asset_info?: Record<string, unknown> | null;
  /** Seen as a string ("1270") on 2026-10-22; null when the asset has no site. */
  site_id?: string | number | null;
  site_name?: string | null;
  latitude?: number | null;
  longitude?: number | null;
  /** DATOMS's own label ("connected", "running", ...); null when none. Passed through as is. */
  status?: string | null;
  [key: string]: unknown;
}

/** Limits for one catalogue row (M5): a hostile or broken response cannot fill the database. */
export const MAX_TEXT_CHARS = 512;
export const MAX_ASSET_INFO_BYTES = 64 * 1024;

// ---------------------------------------------------------------------------------------------
// One sanitiser for every DATOMS string Nexus writes (L7). PostgreSQL rejects U+0000 in text and
// jsonb, so one bad row would fail a whole batch; control characters, invisible characters and the bidi
// controls can also hide or reorder text on screen. They are STRIPPED from free text and REJECT ids and keys.
// ---------------------------------------------------------------------------------------------

/**
 * Characters removed from free text and refused in ids and keys (security review L2 of Q67):
 * - C0 controls U+0000-U+001F, DEL U+007F and the C1 controls U+0080-U+009F;
 * - U+061C (Arabic letter mark), U+200B-U+200F (zero-width space, joiners, LRM, RLM);
 * - U+00AD (soft hyphen) and U+180E (Mongolian vowel separator);
 * - U+2028 / U+2029 (line and paragraph separators);
 * - the bidi embeddings and overrides U+202A-U+202E;
 * - the whole block U+2060-U+206F (word joiner, invisible operators, the bidi isolates U+2066-U+2069, the
 *   deprecated format characters; second review round, L-e);
 * - U+FEFF (zero-width no-break space / byte order mark) and U+FFF0-U+FFFB (unassigned specials and the
 *   interlinear annotation characters);
 * - the whole block U+E0000-U+E0FFF: tags, variation selectors U+E0100-U+E01EF and the rest of the plane-14 block
 *   (in UTF-16 \uDB40-\uDB43 followed by a low surrogate; L-e);
 * - more invisible or blank-looking characters (Q71 security review L4): U+034F (combining grapheme joiner),
 *   the Hangul fillers U+115F, U+1160, U+3164, U+FFA0, the Khmer vowels U+17B4, U+17B5, the Mongolian free
 *   variation selectors U+180B-U+180D and U+180F, the variation selectors U+FE00-U+FE0F, and the musical format
 *   characters U+1D173-U+1D17A (\uD834 + \uDD73-\uDD7A);
 * - the shorthand format controls U+1BCA0-U+1BCA3 (\uD82F + \uDCA0-\uDCA3) and the Egyptian hieroglyph format
 *   controls U+13430-U+1343F (\uD80D + \uDC30-\uDC3F) (L-e).
 */
const UNSAFE_CLASS =
  '[\u0000-\u001F\u007F-\u009F\u00AD\u034F\u061C\u115F\u1160\u17B4\u17B5\u180B-\u180F\u200B-\u200F\u2028\u2029\u202A-\u202E\u2060-\u206F\u3164\uFE00-\uFE0F\uFEFF\uFFA0\uFFF0-\uFFFB]|[\uDB40-\uDB43][\uDC00-\uDFFF]|\uD834[\uDD73-\uDD7A]|\uD82F[\uDCA0-\uDCA3]|\uD80D[\uDC30-\uDC3F]';
// A lone UTF-16 surrogate: PostgreSQL's jsonb parser rejects it and would fail a whole page (M2).
const LONE_SURROGATE = '[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]';
// The class lists combining marks (U+034F, the variation selectors U+FE00-U+FE0F) on purpose, one code unit at a
// time: they are what it removes, so the "misleading character class" warning does not apply.
// eslint-disable-next-line no-misleading-character-class
const UNSAFE_CHARS_G = new RegExp(UNSAFE_CLASS, 'g');
const LONE_SURROGATE_G = new RegExp(LONE_SURROGATE, 'g');
// eslint-disable-next-line no-misleading-character-class
const UNSAFE_CHARS = new RegExp(`${UNSAFE_CLASS}|${LONE_SURROGATE}`);

/**
 * Turns a lone surrogate into U+FFFD, THEN strips unsafe characters (Q71 security review L3). In the other order,
 * removing a character between two lone halves (`\uDB40` + U+200B + `\uDC41`, or a tag pair between them) would
 * join the halves into a new character, such as a tag character, after the check. Once every surrogate is paired,
 * stripping removes whole pairs or BMP characters only, so it cannot create a new pair.
 */
function cleanString(v: string): string {
  return v.replace(LONE_SURROGATE_G, '\uFFFD').replace(UNSAFE_CHARS_G, '');
}

/** Sets an OWN property, also for the key `__proto__` (a plain assignment would change the prototype; L5). */
function setOwn(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

/** Longest site name we store (the API returns text up to 500 characters). A longer one is absent, never cut. */
export const SITE_NAME_MAX_CHARS = 500;
/** Longest status label we store. A longer one is treated as absent, never cut (it is shown as reported). */
export const STATUS_MAX_CHARS = 64;
/** A site id: letters, digits, `_`, `-`; after trimming. Anything else is absent. */
export const SITE_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
/** Longest parameter key, string value and whole row of parameters we accept. */
export const MAX_KEY_CHARS = 128;
export const MAX_VALUE_CHARS = 4096;
export const MAX_PARAMETER_KEYS = 1000;
/** Largest `parameters` object of one row, in UTF-8 bytes (the DG Set with 103 keys is about 3 KB). */
export const MAX_ROW_BYTES = 32 * 1024;

/**
 * Free text from DATOMS: control and bidi-override characters removed, trimmed. Null when it is
 * not a string, is empty after cleaning, or is longer than `max` (never silently cut).
 */
export function sanitizeText(v: unknown, max: number = MAX_TEXT_CHARS): string | null {
  if (typeof v !== 'string') return null;
  const cleaned = cleanString(v).trim();
  return cleaned !== '' && cleaned.length <= max ? cleaned : null;
}

/** True when the text has a control or bidi-override character. */
export function hasUnsafeChars(v: string): boolean {
  return UNSAFE_CHARS.test(v);
}

/**
 * A JSON value with unsafe characters stripped from every string (and from nested keys). Numbers,
 * booleans and nulls pass through unchanged. Depth is limited (deeper values become null).
 */
export function sanitizeJson(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') return cleanString(value);
  if (value === null || typeof value !== 'object') return value;
  if (depth >= 6) return null;
  if (Array.isArray(value)) return value.map((v) => sanitizeJson(v, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    const key = cleanString(k);
    // A key longer than a parameter key may be is dropped with its value (Q71 final review Low-1): no real key is
    // that long, and the position matcher never has to look at an attacker-sized key.
    if (key.length > MAX_KEY_CHARS) continue;
    setOwn(out, key, sanitizeJson(v, depth + 1));
  }
  return out;
}

/** An id: no control or bidi characters (a row with one is rejected as invalid). */
const safeId = (s: z.ZodString) => s.refine((v) => !UNSAFE_CHARS.test(v));

const text = z.string().max(MAX_TEXT_CHARS);
// The site, location and status fields never fail a row: a value of the wrong type or size
// becomes "absent" (catch), the rest of the row is kept. Range checks are in `mapAsset`.
const optionalText = text.nullish().catch(undefined);
/**
 * One row of GET /assets. A row that fails is counted and dropped, never stored as a guess.
 * Fields the code does not read are allowed (DATOMS may add some).
 */
export const rawAssetRowSchema = z.looseObject({
  id: z.union([safeId(z.string().min(1).max(128)), z.number().int()]),
  name: text.nullish(),
  created_at: z.string().max(64).nullish(),
  lifecycle_status: text.nullish(),
  category_id: z.union([z.number(), text]).nullish(),
  category_name: text.nullish(),
  asset_info: z
    .record(z.string(), z.unknown())
    .nullish()
    .refine((v) => v == null || JSON.stringify(v).length <= MAX_ASSET_INFO_BYTES, {
      message: 'asset_info too large',
    }),
  site_id: z
    .union([z.string().min(1).max(128), z.number().int()])
    .nullish()
    .catch(undefined),
  site_name: optionalText,
  latitude: z.number().nullish().catch(undefined),
  longitude: z.number().nullish().catch(undefined),
  status: optionalText,
});

export interface RawAssetList {
  success?: boolean;
  data: RawAsset[];
  pagination: RawPagination;
}

/** The id of a bulk row. A row without a usable id is rejected (counted), never guessed. */
export const rawBulkRowIdSchema = z.looseObject({
  asset_id: z.union([safeId(z.string().min(1).max(128)), z.number().int()]),
  success: z.boolean(),
});

export interface RawBulkRow {
  asset_id: string;
  success: boolean;
  data?: { time: string; parameters: Record<string, unknown> };
}

export interface RawBulkResponse {
  success?: boolean;
  data: RawBulkRow[];
  /** Present in fleet mode only. */
  pagination?: RawPagination;
}

// ---------------------------------------------------------------------------------------------
// Request bodies and paths
// ---------------------------------------------------------------------------------------------

export const ASSET_LIST_PATH = '/assets';
export const BULK_LATEST_PATH = '/assets/telemetry/latest/query';

/**
 * The Asset List returns only `active` assets unless asked otherwise; `all` adds the deactivated ones (21 Oct 2026
 * reference). Nexus always walks `all` (Q80, answered by Ahmed 2026-12-04: keep deactivated assets, marked
 * deactivated): a deactivated asset stays in the walk, so the safe-retire rule never retires it for being
 * deactivated; only an asset missing from the `all` walk (deleted in DATOMS: never listed) can be retired.
 */
export const ASSET_LIST_LIFECYCLE = 'all';
/** The `lifecycle_status` value of a deactivated asset (21 Oct 2026: `active` or `inactive`). */
export const LIFECYCLE_INACTIVE = 'inactive';

/** The Asset List query parameter that selects active, deactivated or all assets. */
export const LIFECYCLE_QUERY_PARAM = 'lifecycle_status';

export function assetListQuery(page: number, limit: number): string {
  return `${ASSET_LIST_PATH}?page=${page}&limit=${limit}&${LIFECYCLE_QUERY_PARAM}=${ASSET_LIST_LIFECYCLE}`;
}

/**
 * Is this `lifecycle_status` the label of a deactivated asset? Only the exact label counts. Used by the fixture
 * server (fleet mode serves active assets only); the product shows the label as reported and decides nothing on it.
 */
export function isDeactivatedLifecycle(label: string | null | undefined): boolean {
  return label === LIFECYCLE_INACTIVE;
}

/** Fleet mode body. Never mixed with id mode (that gives 400). */
export function bulkFleetRequest(page: number, limit: number): unknown {
  return { page, limit };
}

/** Id mode body: 1-500 unique ids. */
export function bulkIdRequest(ids: readonly string[]): unknown {
  return { asset_ids: ids };
}

/**
 * Error code of a 422 that asks for a smaller page (docs/07 section 2.3). Logged only: every bulk 422 halves the
 * page, whatever the body says (the 21 Oct 2026 reference documents no error body, Q83).
 */
export const CODE_PAGE_RESPONSE_TOO_LARGE = 'PAGE_RESPONSE_TOO_LARGE';

// ---------------------------------------------------------------------------------------------
// Mapped (Nexus-side) shapes. They are structurally assignable to the connector types
// (SourceAsset, SourceReading in packages/connectors/core); the DATOMS connector checks this at
// compile time, so a drift between the two fails the build.
// ---------------------------------------------------------------------------------------------

export interface Pagination {
  total: number;
  page: number;
  limit: number;
  totalPages: number;
}

export function mapPagination(raw: RawPagination | undefined): Pagination | undefined {
  if (!raw) return undefined;
  return { total: raw.total, page: raw.page, limit: raw.limit, totalPages: raw.total_pages };
}

export interface MappedAsset {
  externalId: string;
  name: string | undefined;
  createdAt: Date | undefined;
  /** DATOMS category name; matched against `core.asset_type.source_names`. */
  sourceTypeName: string | undefined;
  sourceTypeId: string | undefined;
  lifecycleStatus: string | undefined;
  /** `asset_info`, unchanged (make, model, kva, capacity, ... and nulls as sent). */
  nameplate: Record<string, unknown> | undefined;
  /** `site_id` as a string; absent when the asset has no site. */
  siteExternalId: string | undefined;
  /** The source's site (`site_id`, `site_name`) or null. Nexus creates no project from it (ADR 0012). */
  sourceSite: { externalId: string; name: string | null } | null;
  /**
   * `site_id` and `site_name` as reported, each on its own, for `core.asset.source_site_id` / `source_site_name`
   * (Q67). ALWAYS present: null when DATOMS sends none (or an unusable value), so a site DATOMS stops sending is
   * cleared, never kept or guessed.
   */
  reportedSite: { externalId: string | null; name: string | null };
  /**
   * The typed nameplate columns read from `asset_info` (Q67, `NAMEPLATE_COLUMN_KEYS`). Absent when the row has
   * no `asset_info` (then the stored nameplate and these columns are left alone, like `nameplate`).
   */
  nameplateColumns: NameplateColumns | undefined;
  /**
   * `latitude` / `longitude`, or null when missing, out of range or exactly 0,0. Whether a category's
   * position may be stored is decided by the settings `privacy.location_reviewed_category_ids` and
   * `privacy.location_withheld_category_ids` (the worker applies them with `sourceTypeId`; Q55, Q71), not here.
   */
  location: { lat: number; lon: number } | null;
  /** DATOMS's `status` string exactly as sent (never translated or defaulted), or null. */
  sourceStatus: string | null;
  kind?: never;
}

/**
 * A coordinate pair is usable only when both are finite numbers in range and the pair is not
 * exactly 0,0. DATOMS sends 0,0 (or nothing) for a device that never reported a position, and
 * "null island" is not a construction site, so 0,0 is treated as missing. Never defaulted.
 */
export function mapLocation(lat: unknown, lon: unknown): { lat: number; lon: number } | null {
  if (typeof lat !== 'number' || typeof lon !== 'number') return null;
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  if (lat < -90 || lat > 90 || lon < -180 || lon > 180) return null;
  if (lat === 0 && lon === 0) return null;
  return { lat, lon };
}

/**
 * The DATOMS category id: an integer, or a string of letters, digits, `_` and `-` (1-64). Anything else
 * is ABSENT, never cleaned: the id decides what is withheld (Q55), and an unknown id fails closed. It
 * also goes into a jsonb payload, where a NUL or a lone surrogate would fail the whole transaction (N1).
 */
export function mapCategoryId(v: unknown): string | undefined {
  if (typeof v === 'number') return Number.isInteger(v) && v >= 0 ? String(v) : undefined;
  return typeof v === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(v) ? v : undefined;
}

/**
 * A site id: a trimmed string matching SITE_ID_PATTERN, or a non-negative SAFE integer whose digits match it;
 * otherwise absent. An unsafe integer (above 2^53, or `1e21`, which prints as "1e+21") is absent: its digits are not
 * the id DATOMS meant (D21-06 security review L2; the asset `site_id` and List Sites `id` rule).
 */
export function mapSiteId(v: unknown): string | undefined {
  const t =
    typeof v === 'number'
      ? Number.isSafeInteger(v) && v >= 0
        ? String(v)
        : undefined
      : typeof v === 'string'
        ? v.trim()
        : undefined;
  return t !== undefined && SITE_ID_PATTERN.test(t) ? t : undefined;
}

/**
 * The typed nameplate columns of `core.asset`, each exactly as reported or null (Q67). Same shape as
 * `NameplateColumns` in packages/connectors/core (the connector checks that at compile time).
 */
export interface NameplateColumns {
  make: string | null;
  model: string | null;
  serialNo: string | null;
  /** Decimal text (the column is `numeric`): only from a finite number or a strictly numeric string. */
  ratedKva: string | null;
  /** Decimal text (the column is `text`), same rule as `ratedKva`. The unit is not stated by DATOMS. */
  capacity: string | null;
}

/**
 * Which `asset_info` key fills which typed column. One key, one meaning, in every DATOMS category: the column is
 * filled only where the asset's own `asset_info` carries the key (the fixtures show `make`, `model` and `sl_no`
 * in every category, `kva` in DG Set, Tower Crane, Construction Equipment, Bus and Truck, `capacity` in all of
 * those plus Fuel Tank and Solar Inverter; docs/07 section 2.1). No category or asset name is matched in code
 * (CLAUDE.md rule 3), and no other key is borrowed: Solar Inverter's `system_capacity_kwp` is NOT `capacity`.
 * Every other key stays in `asset_info` only (shown as `nameplate.info`).
 */
export const NAMEPLATE_COLUMN_KEYS = {
  make: 'make',
  model: 'model',
  serialNo: 'sl_no',
  ratedKva: 'kva',
  capacity: 'capacity',
} as const satisfies Record<keyof NameplateColumns, string>;

/**
 * Longest `make`, `model` and `sl_no` text stored in the typed columns: 500, the API's text limit, like
 * `SITE_NAME_MAX_CHARS`, so a stored value is never cut on the way out (QA L-1). A longer one is null (the
 * whole value stays in `asset_info`).
 */
export const NAMEPLATE_TEXT_MAX_CHARS = SITE_NAME_MAX_CHARS;

/** Longest numeric text accepted for `kva` / `capacity` (a longer one is absent, never cut). */
export const MAX_NUMERIC_CHARS = 64;
/** Strictly numeric: optional minus, digits, optional fraction. No spaces, units, exponent, hex or commas. */
const STRICT_NUMERIC = /^-?\d+(?:\.\d+)?$/;

/**
 * A nameplate number as decimal text: a finite JSON number, or a string that is strictly numeric. Anything else
 * (null, "", "650 kVA", "n/a", true, an object) is null, never 0.
 *
 * A number goes through the same strict check as a string (security review L3): JavaScript prints values from
 * 1e21 up and below 1e-6 with an exponent ("1e+21", "1e-7"), which the `numeric` column would read back as a
 * different text and so rewrite the row on every sync; such a value is null (it stays in `asset_info`). `-0` is
 * "0".
 */
export function mapNameplateNumber(v: unknown): string | null {
  const text = typeof v === 'number' ? (Number.isFinite(v) ? String(v) : null) : v;
  if (typeof text !== 'string' || text.length > MAX_NUMERIC_CHARS) return null;
  return STRICT_NUMERIC.test(text) ? text : null;
}

/** The typed columns from `asset_info` (already sanitised). Absent key, wrong type or over 500 characters: null. */
export function mapNameplateColumns(info: Record<string, unknown>): NameplateColumns {
  const own = (key: string): unknown =>
    Object.prototype.hasOwnProperty.call(info, key) ? info[key] : undefined;
  return {
    make: sanitizeText(own(NAMEPLATE_COLUMN_KEYS.make), NAMEPLATE_TEXT_MAX_CHARS),
    model: sanitizeText(own(NAMEPLATE_COLUMN_KEYS.model), NAMEPLATE_TEXT_MAX_CHARS),
    serialNo: sanitizeText(own(NAMEPLATE_COLUMN_KEYS.serialNo), NAMEPLATE_TEXT_MAX_CHARS),
    ratedKva: mapNameplateNumber(own(NAMEPLATE_COLUMN_KEYS.ratedKva)),
    capacity: mapNameplateNumber(own(NAMEPLATE_COLUMN_KEYS.capacity)),
  };
}

export function mapAsset(raw: RawAsset): MappedAsset {
  const created = raw.created_at ? new Date(raw.created_at) : undefined;
  const siteId = mapSiteId(raw.site_id);
  // At most 500 characters, the API's text limit, so a stored name is never cut on the way out (I1).
  const siteName = sanitizeText(raw.site_name, SITE_NAME_MAX_CHARS);
  const category = sanitizeText(raw.category_name);
  const nameplate = raw.asset_info
    ? (sanitizeJson(raw.asset_info) as Record<string, unknown>)
    : undefined;
  return {
    externalId: String(raw.id),
    name: sanitizeText(raw.name) ?? undefined,
    createdAt: created && !Number.isNaN(created.getTime()) ? created : undefined,
    sourceTypeName: category ?? undefined,
    sourceTypeId: mapCategoryId(raw.category_id),
    lifecycleStatus: sanitizeText(raw.lifecycle_status) ?? undefined,
    nameplate,
    nameplateColumns: nameplate ? mapNameplateColumns(nameplate) : undefined,
    siteExternalId: siteId,
    sourceSite: siteId === undefined ? null : { externalId: siteId, name: siteName },
    reportedSite: { externalId: siteId ?? null, name: siteName },
    location: mapLocation(raw.latitude, raw.longitude),
    sourceStatus: sanitizeText(raw.status, STATUS_MAX_CHARS),
  };
}

export interface AssetListPage {
  assets: MappedAsset[];
  pagination: Pagination | undefined;
}

/** `invalidRows` counts rows that failed validation (count only; nothing of them is kept). */
export interface ValidatedAssetListPage extends AssetListPage {
  invalidRows: number;
  /** Rows beyond `maxRows` that were ignored. */
  droppedRows: number;
}

export function mapAssetListPage(body: RawAssetList, maxRows?: number): ValidatedAssetListPage {
  const rows: unknown[] = Array.isArray(body.data) ? body.data : [];
  const kept = maxRows === undefined ? rows : rows.slice(0, maxRows);
  const assets: MappedAsset[] = [];
  let invalidRows = 0;
  for (const row of kept) {
    const parsed = rawAssetRowSchema.safeParse(row);
    if (parsed.success) assets.push(mapAsset(parsed.data as RawAsset));
    else invalidRows++;
  }
  return {
    assets,
    pagination: mapPagination(body.pagination),
    invalidRows,
    droppedRows: rows.length - kept.length,
  };
}

/**
 * One telemetry reading.
 *
 * DECISION (Ahmed, 2026-10-14): a parameter that DATOMS sends as `null` means "no data". Keys
 * with a `null` value are DROPPED from `values`; all other values (including `0`, `false` and
 * `""`) pass through unchanged. `seenKeys` lists EVERY key in the row, null or not, in the
 * order sent, so the worker can still record each key in `telemetry.parameter` per source type
 * (the UI then shows a never-reported key as "no data yet").
 *
 * The worker must REPLACE `latest_packet.values` with `values` on every new packet, never merge
 * it with the stored object: a value that went null must not keep showing its old value.
 */
export interface MappedReading {
  externalAssetId: string;
  ts: Date;
  /** `parameters` without the null-valued keys. */
  values: Record<string, unknown>;
  /** Every parameter key in the row, including those whose value was null. */
  seenKeys: string[];
  // Absent until DATOMS gives the field list (Q21, Q22). Never defaulted, never guessed.
  status?: never;
  location?: never;
  siteExternalId?: never;
  assetTypeName?: never;
  kind?: never;
  alerts?: never;
}

export interface MappedBulkPage {
  readings: MappedReading[];
  /** Ids whose row had `success: false` (no usable packet, or not in the fleet). */
  noData: string[];
  /** Ids whose row was `success: true` but had no usable `data.time` or `data.parameters`. */
  invalid: string[];
  /** Rows with no usable asset id or success flag (count only; nothing of them is kept). */
  rejectedRows: number;
  pagination: Pagination | undefined;
}

const MIN_PACKET_YEAR = 2000;

/** Parameters of one row: unsafe keys and oversize values are dropped; strings are sanitised. */
function cleanParameters(
  params: Record<string, unknown>,
): { values: Record<string, unknown>; seenKeys: string[] } | undefined {
  const entries = Object.entries(params);
  if (entries.length > MAX_PARAMETER_KEYS) return undefined;
  const values: Record<string, unknown> = {};
  const seenKeys: string[] = [];
  for (const [k, v] of entries) {
    if (k === '' || k.length > MAX_KEY_CHARS || hasUnsafeChars(k)) continue;
    if (typeof v === 'string' && v.length > MAX_VALUE_CHARS) continue;
    seenKeys.push(k);
    if (v !== null) setOwn(values, k, sanitizeJson(v));
  }
  return { values, seenKeys };
}

export function mapBulkRows(rows: readonly unknown[]): Omit<MappedBulkPage, 'pagination'> {
  const readings: MappedReading[] = [];
  const noData: string[] = [];
  const invalid: string[] = [];
  let rejectedRows = 0;
  for (const rawRow of rows) {
    const head = rawBulkRowIdSchema.safeParse(rawRow);
    if (!head.success) {
      rejectedRows++;
      continue;
    }
    const row = head.data as unknown as RawBulkRow;
    const id = String(row.asset_id);
    if (!row.success) {
      noData.push(id);
      continue;
    }
    const data = row.data as { time?: unknown; parameters?: unknown } | null | undefined;
    const ts =
      typeof data?.time === 'string' && data.time.length <= 64 ? new Date(data.time) : undefined;
    const params = data?.parameters;
    if (
      !ts ||
      Number.isNaN(ts.getTime()) ||
      ts.getUTCFullYear() < MIN_PACKET_YEAR ||
      !params ||
      typeof params !== 'object' ||
      Array.isArray(params) ||
      Buffer.byteLength(JSON.stringify(params), 'utf8') > MAX_ROW_BYTES
    ) {
      invalid.push(id);
      continue;
    }
    const cleaned = cleanParameters(params as Record<string, unknown>);
    if (!cleaned) {
      invalid.push(id);
      continue;
    }
    readings.push({ externalAssetId: id, ts, values: cleaned.values, seenKeys: cleaned.seenKeys });
  }
  return { readings, noData, invalid, rejectedRows };
}

/** Rows in a bulk response; each in-fleet row costs one credit (docs/07 section 2.3). */
export function bulkRowCount(body: RawBulkResponse | undefined): number {
  return Array.isArray(body?.data) ? body.data.length : 0;
}

export function mapBulkPage(body: RawBulkResponse): MappedBulkPage {
  return {
    ...mapBulkRows(Array.isArray(body.data) ? body.data : []),
    pagination: mapPagination(body.pagination),
  };
}

// ---------------------------------------------------------------------------------------------
// Customer Events (21 Oct 2026 reference section 5; ADR 0015; docs/07 section 2.5)
//
// The product reads ONLY the organisation-wide list `GET /events`. The per-asset, per-site and single-event paths
// are CLI only (scripts/guards.ts; the HTTP layer refuses them for the product, test/boundaries.test.ts).
// An event never changes after DATOMS records it; a condition that starts and clears gives two events. Nexus adds
// no severity, state or pairing: every value passes through as reported (sanitised), unknown categories, trigger
// types and entity types included.
// ---------------------------------------------------------------------------------------------

export const EVENTS_LIST_PATH = '/events';
/** The query parameter names Nexus sends. `category` is never sent: the worker reads every category. */
export const EVENTS_QUERY_PARAMS = {
  from: 'from',
  to: 'to',
  page: 'page',
  limit: 'limit',
} as const;
/** Events per page: DATOMS accepts 1 to 1,000. Nexus always asks for 1,000. */
export const EVENTS_PAGE_LIMIT = 1000;
/** One call covers at most 31 days (`from` no more than 31 days before `to`). */
export const EVENTS_MAX_WINDOW_DAYS = 31;
/** `from` may be at most 365 days ago (DATOMS keeps events 365 days). */
export const EVENTS_MAX_AGE_DAYS = 365;
/** `pagination.total` stops counting here; `total_capped` is then true. */
export const EVENTS_TOTAL_CAP = 100_000;

/** Limits of one event (D21-03b): text longer than its limit is absent, never cut. */
export const EVENT_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
export const EVENT_CATEGORY_MAX_CHARS = 64;
export const EVENT_TRIGGER_MAX_CHARS = 64;
export const EVENT_ENTITY_TYPE_MAX_CHARS = 32;
export const EVENT_RULE_NAME_MAX_CHARS = 512;
export const EVENT_MESSAGE_MAX_CHARS = 4096;
export const EVENT_MAX_RULE_PARAMS = 100;
export const EVENT_PARAM_TEXT_MAX_CHARS = 256;
export const EVENT_OPERATOR_MAX_CHARS = 16;
export const EVENT_UNIT_MAX_CHARS = 32;
/** A whole event over this many UTF-8 bytes (as received) is invalid. */
export const EVENT_MAX_BYTES = 16 * 1024;
/** An event time later than now plus this is invalid (`generated_at`) or absent (`recorded_at`). */
export const EVENT_MAX_FUTURE_MS = 10 * 60_000;

const DAY_MS_EVENTS = 24 * 60 * 60 * 1000;

/** The time window of one events list call. Both ends are inclusive at DATOMS, on `generated_at`. */
export interface EventsWindow {
  from: Date;
  to: Date;
}

/**
 * A window DATOMS would refuse (or Nexus never sends): thrown before any network call. Not a DatomsApiError: no
 * request was made, nothing is retried, nothing is charged.
 */
export class DatomsEventsWindowError extends RangeError {
  override name = 'DatomsEventsWindowError';
}

/**
 * Checks a window the way DATOMS does (21 Oct 2026): real dates, `from <= to`, at most 31 days long, and `from` not
 * more than 365 days before `nowMs`. Throws `DatomsEventsWindowError` (the message names no value).
 */
export function assertEventsWindow(window: EventsWindow, nowMs: number): void {
  const from = window.from instanceof Date ? window.from.getTime() : NaN;
  const to = window.to instanceof Date ? window.to.getTime() : NaN;
  if (!Number.isFinite(from) || !Number.isFinite(to)) {
    throw new DatomsEventsWindowError('events window: from and to must be valid dates');
  }
  if (from > to) throw new DatomsEventsWindowError('events window: from is after to');
  if (to - from > EVENTS_MAX_WINDOW_DAYS * DAY_MS_EVENTS) {
    throw new DatomsEventsWindowError(`events window: longer than ${EVENTS_MAX_WINDOW_DAYS} days`);
  }
  if (from < nowMs - EVENTS_MAX_AGE_DAYS * DAY_MS_EVENTS) {
    throw new DatomsEventsWindowError(
      `events window: starts more than ${EVENTS_MAX_AGE_DAYS} days ago`,
    );
  }
}

/**
 * The path and query of one events list page: `from` and `to` always in UTC with `Z` (never the DATOMS default
 * window, "start of today in your organisation's timezone"), then `page` and `limit`. Each parameter once (a repeat
 * is a 400 at DATOMS); never `category`. Validates the window first (`assertEventsWindow`).
 */
export function eventsListQuery(
  window: EventsWindow,
  page: number,
  nowMs: number,
  limit: number = EVENTS_PAGE_LIMIT,
): string {
  assertEventsWindow(window, nowMs);
  if (!Number.isInteger(page) || page < 1) {
    throw new DatomsEventsWindowError('events page must be an integer >= 1');
  }
  if (!Number.isInteger(limit) || limit < 1 || limit > EVENTS_PAGE_LIMIT) {
    throw new DatomsEventsWindowError(`events limit must be 1 to ${EVENTS_PAGE_LIMIT}`);
  }
  const q = new URLSearchParams();
  q.set(EVENTS_QUERY_PARAMS.from, window.from.toISOString());
  q.set(EVENTS_QUERY_PARAMS.to, window.to.toISOString());
  q.set(EVENTS_QUERY_PARAMS.page, String(page));
  q.set(EVENTS_QUERY_PARAMS.limit, String(limit));
  return `${EVENTS_LIST_PATH}?${q.toString()}`;
}

/** The page number of an events list request (fixture mode); 1 when absent or not a positive integer. */
export function eventsPageOf(params: URLSearchParams): number {
  const n = Number(params.get(EVENTS_QUERY_PARAMS.page) ?? '1');
  return Number.isInteger(n) && n >= 1 ? n : 1;
}

/** Raw shapes as DATOMS sends them. Every key is always present; null means "does not apply". */
export interface RawEventRuleParam {
  param: string;
  value: number | string | boolean | null;
  operator: string | null;
  threshold: number | string | boolean | null;
  unit: string | null;
}

export interface RawEvent {
  id: string;
  category: string;
  trigger_type: string;
  entity_type: string;
  entity_id: string;
  generated_at: string;
  recorded_at: string;
  rule_template_name: string | null;
  message: string;
  rule_params: RawEventRuleParam[];
}

export interface RawEventsPagination extends RawPagination {
  total_capped: boolean;
}

export interface RawEventsList {
  success?: boolean;
  data: RawEvent[];
  pagination?: RawEventsPagination;
  window?: { from: string; to: string };
}

/** One `rule_params` element in Nexus names. Same shape as `SourceEventParam` (packages/connectors/core). */
export interface MappedEventParam {
  param: string;
  value: number | string | boolean | null;
  operator: string | null;
  threshold: number | string | boolean | null;
  unit: string | null;
}

/**
 * One DATOMS event in Nexus names. Same shape as `SourceEvent` (packages/connectors/core; the DATOMS connector
 * checks that at compile time). A field DATOMS did not give, or gave in an unusable form, is absent (undefined), or
 * null for `ruleName` and `message`; never a default.
 */
export interface MappedEvent {
  /** `id`, the identity. */
  externalId: string;
  /** `generated_at`: when it happened (the lists filter and sort on it). */
  occurredAt: Date;
  /** `recorded_at`: when DATOMS recorded it (can be later than `occurredAt`). */
  recordedAt?: Date;
  /** `category` as reported (`activity`, `fault`, `maintenance`, `violation`, or any new value). */
  category?: string;
  /** `trigger_type` as reported (`violation` when the condition started, `revocation` when it cleared, or new). */
  triggerType?: string;
  /** `entity_type` as reported (`asset`, `site`, or any new value). */
  entityType?: string;
  /** `entity_id`: the asset id (as in the Asset List) or the site id. */
  entityExternalId?: string;
  /** `rule_template_name`, or null (no template, or unusable). */
  ruleName: string | null;
  /** `message`: `""` when DATOMS recorded none; null when it was unusable (too long, not text). */
  message: string | null;
  ruleParams: MappedEventParam[];
}

export interface MappedEventsPage {
  events: MappedEvent[];
  /** `pagination.total_capped`: more than 100,000 events match; the caller narrows the window. */
  totalCapped: boolean;
  /** Events rejected whole (no usable id or `generated_at`, over 16 KB, not an object). Count only. */
  invalid: number;
  /** `rule_params` elements dropped (invalid, or beyond 100 in one event). Count only. */
  paramsDropped: number;
  pagination: (Pagination & { totalCapped: boolean }) | undefined;
  /** The window DATOMS says it used, when it sent a readable one. */
  window: { from: Date; to: Date } | undefined;
  /**
   * True when the body has a `window` key whose value is not a whole, readable echo (not an object, `from` or `to`
   * missing, or not a strict ISO instant). The caller treats that as `window_mismatch`, never as "no echo" (D21-03b
   * QA F1): only a body with no `window` key at all is the older shape accepted until Q77.
   */
  windowUnreadable: boolean;
}

const EVENT_TIME_MAX_CHARS = 64;
/**
 * Strict ISO 8601 date-time with `Z` or a `+hh:mm` / `-hh:mm` offset (security review L3): `new Date` alone also reads
 * forms such as `Oct 18 2026` or a date with no zone (local time), which would move an event by hours.
 */
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

/** A strict ISO 8601 instant as a Date, or undefined. */
export function parseIsoInstant(v: unknown): Date | undefined {
  if (typeof v !== 'string' || v.length > EVENT_TIME_MAX_CHARS || !ISO_INSTANT.test(v)) {
    return undefined;
  }
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) return undefined;
  // `new Date` rolls an impossible date over (2026-02-30 becomes 2 March): for a UTC time the date must survive.
  if (v.endsWith('Z') && d.toISOString().slice(0, 10) !== v.slice(0, 10)) return undefined;
  return d;
}

/** A DATOMS event time: a strict ISO instant, year 2000 or later, not more than 10 minutes ahead. */
function eventTime(v: unknown, nowMs: number): Date | undefined {
  const d = parseIsoInstant(v);
  if (!d) return undefined;
  const t = d.getTime();
  if (Number.isNaN(t) || d.getUTCFullYear() < MIN_PACKET_YEAR) return undefined;
  if (t > nowMs + EVENT_MAX_FUTURE_MS) return undefined;
  return d;
}

/** The event id: 1 to 64 of `[A-Za-z0-9_-]` (a non-negative integer is read as its digits). */
function eventId(v: unknown): string | undefined {
  const s = typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? String(v) : v;
  return typeof s === 'string' && EVENT_ID_PATTERN.test(s) ? s : undefined;
}

/** The entity id: the asset-id rule of bulk rows (docs/07 section 4 item 14): up to 128 characters, no unsafe ones. */
function entityId(v: unknown): string | undefined {
  if (typeof v === 'number') return Number.isSafeInteger(v) && v >= 0 ? String(v) : undefined;
  if (typeof v !== 'string' || v === '' || v.length > MAX_KEY_CHARS || hasUnsafeChars(v)) {
    return undefined;
  }
  return v;
}

/** The parameter key rule of bulk rows: 1 to 128 characters, no unsafe ones. */
function paramKey(v: unknown): string | undefined {
  return typeof v === 'string' && v !== '' && v.length <= MAX_KEY_CHARS && !hasUnsafeChars(v)
    ? v
    : undefined;
}

const INVALID = Symbol('invalid');

/** A value or threshold: a finite number, a boolean, null, or text up to 256 characters (cleaned). */
function paramScalar(v: unknown): number | string | boolean | null | typeof INVALID {
  if (v === null || v === undefined) return null;
  if (typeof v === 'boolean') return v;
  if (typeof v === 'number') return Number.isFinite(v) ? v : INVALID;
  if (typeof v === 'string') {
    const cleaned = cleanString(v);
    return cleaned.length <= EVENT_PARAM_TEXT_MAX_CHARS ? cleaned : INVALID;
  }
  return INVALID;
}

/** Optional short text (operator, unit): null when null or missing; INVALID when not text or too long. */
function paramText(v: unknown, max: number): string | null | typeof INVALID {
  if (v === null || v === undefined) return null;
  if (typeof v !== 'string') return INVALID;
  const cleaned = cleanString(v).trim();
  if (cleaned.length > max) return INVALID;
  return cleaned === '' ? null : cleaned;
}

/** One `rule_params` element, or undefined when any field breaks its rule (the element is dropped and counted). */
function mapEventParam(raw: unknown): MappedEventParam | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  const param = paramKey(r['param']);
  const value = paramScalar(r['value']);
  const threshold = paramScalar(r['threshold']);
  const operator = paramText(r['operator'], EVENT_OPERATOR_MAX_CHARS);
  const unit = paramText(r['unit'], EVENT_UNIT_MAX_CHARS);
  if (
    param === undefined ||
    value === INVALID ||
    threshold === INVALID ||
    operator === INVALID ||
    unit === INVALID
  ) {
    return undefined;
  }
  return { param, value, operator, threshold, unit };
}

/** The message: `""` stays `""` (none recorded); cleaned text up to 4,096 characters; otherwise null (never cut). */
function eventMessage(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const cleaned = cleanString(v).trim();
  return cleaned.length <= EVENT_MESSAGE_MAX_CHARS ? cleaned : null;
}

/**
 * One raw event, or `undefined` when it is invalid as a whole (counted by the caller). `paramsDropped` counts the
 * `rule_params` elements that were dropped.
 */
export function mapEvent(
  raw: unknown,
  nowMs: number,
): { event: MappedEvent; paramsDropped: number } | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  let bytes: number;
  try {
    bytes = Buffer.byteLength(JSON.stringify(raw), 'utf8');
  } catch {
    return undefined;
  }
  if (bytes > EVENT_MAX_BYTES) return undefined;
  const r = raw as Record<string, unknown>;
  const externalId = eventId(r['id']);
  const occurredAt = eventTime(r['generated_at'], nowMs);
  if (externalId === undefined || occurredAt === undefined) return undefined;

  const rawParams = Array.isArray(r['rule_params']) ? (r['rule_params'] as unknown[]) : [];
  const ruleParams: MappedEventParam[] = [];
  let paramsDropped = Math.max(0, rawParams.length - EVENT_MAX_RULE_PARAMS);
  for (const p of rawParams.slice(0, EVENT_MAX_RULE_PARAMS)) {
    const mapped = mapEventParam(p);
    if (mapped) ruleParams.push(mapped);
    else paramsDropped++;
  }

  const event: MappedEvent = {
    externalId,
    occurredAt,
    ruleName: sanitizeText(r['rule_template_name'], EVENT_RULE_NAME_MAX_CHARS),
    message: eventMessage(r['message']),
    ruleParams,
  };
  const recordedAt = eventTime(r['recorded_at'], nowMs);
  if (recordedAt) event.recordedAt = recordedAt;
  const category = sanitizeText(r['category'], EVENT_CATEGORY_MAX_CHARS);
  if (category !== null) event.category = category;
  const triggerType = sanitizeText(r['trigger_type'], EVENT_TRIGGER_MAX_CHARS);
  if (triggerType !== null) event.triggerType = triggerType;
  const entityType = sanitizeText(r['entity_type'], EVENT_ENTITY_TYPE_MAX_CHARS);
  if (entityType !== null) event.entityType = entityType;
  const entity = entityId(r['entity_id']);
  if (entity !== undefined) event.entityExternalId = entity;
  return { event, paramsDropped };
}

const nonNegativeInt = z.number().int().min(0);
const rawEventsPaginationSchema = z.looseObject({
  page: nonNegativeInt,
  limit: nonNegativeInt,
  total: nonNegativeInt,
  total_pages: nonNegativeInt,
  total_capped: z.boolean().optional(),
});

/**
 * One events list page. Events are mapped one by one (an invalid one is counted, the rest kept). Rows beyond
 * `maxRows` (more than the page size asked for) are not trusted and counted as invalid. `totalCapped` is true when
 * DATOMS says so, and also when it sends no flag but the total is at the 100,000 cap (fail safe: the caller splits).
 */
export function mapEventsPage(
  body: RawEventsList | undefined,
  nowMs: number,
  maxRows: number = EVENTS_PAGE_LIMIT,
): MappedEventsPage {
  const rows: unknown[] = Array.isArray(body?.data) ? body.data : [];
  const events: MappedEvent[] = [];
  let invalid = Math.max(0, rows.length - maxRows);
  let paramsDropped = 0;
  for (const row of rows.slice(0, maxRows)) {
    const mapped = mapEvent(row, nowMs);
    if (!mapped) {
      invalid++;
      continue;
    }
    events.push(mapped.event);
    paramsDropped += mapped.paramsDropped;
  }
  const p = rawEventsPaginationSchema.safeParse(body?.pagination);
  const totalCapped = p.success
    ? p.data.total_capped === true || p.data.total >= EVENTS_TOTAL_CAP
    : false;
  const pagination = p.success
    ? {
        total: p.data.total,
        page: p.data.page,
        limit: p.data.limit,
        totalPages: p.data.total_pages,
        totalCapped,
      }
    : undefined;
  const w = body?.window;
  const wFrom = parseIsoInstant(w?.from);
  const wTo = parseIsoInstant(w?.to);
  const window = wFrom && wTo ? { from: wFrom, to: wTo } : undefined;
  // F1: a `window` key that is there but not whole and readable is a mismatch, not "no echo".
  const windowPresent =
    body !== undefined &&
    body !== null &&
    typeof body === 'object' &&
    Object.hasOwn(body, 'window');
  const windowUnreadable = windowPresent && window === undefined;
  return { events, totalCapped, invalid, paramsDropped, pagination, window, windowUnreadable };
}

/** Differences below this are rounding of the echo, not another window. */
const WINDOW_ECHO_TOLERANCE_MS = 1_000;

/**
 * Does the `window` DATOMS says it used match the window asked for (security review L4, re-check N1)? `from` must
 * match. `to` must match too, except that DATOMS reads a `to` later than its own now as now: only a requested `to` at
 * or after now (less `EVENT_MAX_FUTURE_MS`, 10 minutes of clock skew) may come back shorter, and then no earlier than
 * 10 minutes before the earlier of the requested `to` and Nexus's now. A past window must come back whole.
 * TODO(Q77): no echo (an older response shape) is accepted for now; make it a mismatch once a real `events_read`
 * sample confirms DATOMS always sends `window`.
 */
export function eventsWindowEchoMatches(
  echo: { from: Date; to: Date } | undefined,
  requested: EventsWindow,
  nowMs: number,
): boolean {
  if (!echo) return true;
  const near = (a: number, b: number): boolean => Math.abs(a - b) < WINDOW_ECHO_TOLERANCE_MS;
  const from = requested.from.getTime();
  const to = requested.to.getTime();
  const echoTo = echo.to.getTime();
  if (!near(echo.from.getTime(), from)) return false;
  if (near(echoTo, to)) return true;
  if (to < nowMs - EVENT_MAX_FUTURE_MS) return false;
  return echoTo < to && echoTo >= from && echoTo >= Math.min(to, nowMs) - EVENT_MAX_FUTURE_MS;
}

/**
 * Is every event's `generated_at` inside the window asked for, give or take `WINDOW_ECHO_TOLERANCE_MS` (security
 * re-check L-d)? An event outside it means DATOMS read another window, whatever its echo says.
 */
export function eventsWithinWindow(
  events: readonly { occurredAt: Date }[],
  requested: EventsWindow,
): boolean {
  const lo = requested.from.getTime() - WINDOW_ECHO_TOLERANCE_MS;
  const hi = requested.to.getTime() + WINDOW_ECHO_TOLERANCE_MS;
  return events.every((e) => {
    const t = e.occurredAt.getTime();
    return t >= lo && t <= hi;
  });
}

/**
 * Fixture mode: the recorded events body as DATOMS would answer this request. The `window` echo is the requested
 * window; a page past the recorded ones has no rows and names the requested page.
 */
export function eventsBodyForRequest(
  body: RawEventsList,
  params: URLSearchParams,
  beyondRecorded: boolean,
): RawEventsList {
  const from = params.get(EVENTS_QUERY_PARAMS.from);
  const to = params.get(EVENTS_QUERY_PARAMS.to);
  const out: RawEventsList = { ...body };
  if (from !== null && to !== null && body.window) out.window = { from, to };
  if (beyondRecorded) {
    out.data = [];
    if (body.pagination) out.pagination = { ...body.pagination, page: eventsPageOf(params) };
  }
  return out;
}

/**
 * Fixture mode: the answer to one events list request over the recorded pages (`bodies`, in page order). When every
 * recorded event is inside the requested window (on `generated_at`), the recorded page is served as recorded
 * (`eventsBodyForRequest`). Otherwise the window is applied like DATOMS would: the events inside it, from every
 * recorded page, come back on page 1 (`total_pages` 1, or 0 when none), and later pages are empty. So a fixture walk
 * is complete for any window, and its events are always inside the window (security re-check L-d).
 */
export function eventsFixtureAnswer(
  bodies: readonly RawEventsList[],
  params: URLSearchParams,
): RawEventsList {
  const page = eventsPageOf(params);
  const base = bodies[Math.min(page, bodies.length) - 1]!;
  const from = parseIsoInstant(params.get(EVENTS_QUERY_PARAMS.from))?.getTime();
  const to = parseIsoInstant(params.get(EVENTS_QUERY_PARAMS.to))?.getTime();
  const all = bodies.flatMap((b) => eventRows(b) as RawEvent[]);
  const inside = (r: RawEvent): boolean => {
    const t = parseIsoInstant((r as { generated_at?: unknown } | null)?.generated_at)?.getTime();
    // An unreadable time is kept: the mapper counts that event as invalid.
    return t === undefined || from === undefined || to === undefined || (t >= from && t <= to);
  };
  if (all.every(inside)) return eventsBodyForRequest(base, params, page > bodies.length);
  const rows = all.filter(inside);
  const first = bodies[0]!;
  const out: RawEventsList = { ...first, data: page === 1 ? rows : [] };
  if (first.pagination) {
    out.pagination = {
      ...first.pagination,
      page,
      total: rows.length,
      total_pages: rows.length > 0 ? 1 : 0,
    };
  }
  const f = params.get(EVENTS_QUERY_PARAMS.from);
  const t = params.get(EVENTS_QUERY_PARAMS.to);
  if (f !== null && t !== null && first.window) out.window = { from: f, to: t };
  return out;
}

/** Rows in an events list body (for the fixture server and the CLI summary). */
export function eventRows(body: unknown): unknown[] {
  const data = (body as { data?: unknown } | null)?.data;
  return Array.isArray(data) ? data : [];
}

// ---------------------------------------------------------------------------------------------
// List Sites (21 Oct 2026 reference section 4; D21-06; docs/07 section 2.4)
//
// `GET /sites`, organisation-wide, newest first, deleted sites never listed. Read by the catalogue sync only, once per
// run (`DatomsApi.listSites`). A site's `id` equals `site_id` on the Asset List. Every value passes through as
// reported (sanitised); a field that is missing or unusable is absent, never a default. The site type
// (`category_id`, `category_name`) is a SITE type: it is never compared with the asset category lists (Q55).
// ---------------------------------------------------------------------------------------------

export const SITES_LIST_PATH = '/sites';
/** The query parameter names Nexus sends (each once). */
export const SITES_QUERY_PARAMS = { page: 'page', limit: 'limit' } as const;
/** Sites per page: DATOMS accepts 1 to 1,000 (default 20). Nexus always asks for 1,000. */
export const SITES_PAGE_LIMIT = 1000;
/** Longest site type name stored (after the sanitiser); longer is absent, never cut. */
export const SITE_TYPE_NAME_MAX_CHARS = 512;
/** A site type id given as text: letters, digits, `_` and `-`, 1 to 64 (the asset category id rule). */
export const SITE_TYPE_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
/** A whole site row over this many UTF-8 bytes (as received) is invalid. */
export const SITE_MAX_BYTES = 16 * 1024;

/** The path and query of one List Sites page: `page`, then `limit` (1,000). Each parameter once. */
export function sitesListQuery(page: number, limit: number = SITES_PAGE_LIMIT): string {
  if (!Number.isInteger(page) || page < 1) {
    throw new RangeError('sites page must be an integer >= 1');
  }
  if (!Number.isInteger(limit) || limit < 1 || limit > SITES_PAGE_LIMIT) {
    throw new RangeError(`sites limit must be 1 to ${SITES_PAGE_LIMIT}`);
  }
  const q = new URLSearchParams();
  q.set(SITES_QUERY_PARAMS.page, String(page));
  q.set(SITES_QUERY_PARAMS.limit, String(limit));
  return `${SITES_LIST_PATH}?${q.toString()}`;
}

/** The page number of a List Sites request (fixture mode); 1 when absent or not a positive integer. */
export function sitesPageOf(params: URLSearchParams): number {
  const n = Number(params.get(SITES_QUERY_PARAMS.page) ?? '1');
  return Number.isInteger(n) && n >= 1 ? n : 1;
}

/** One List Sites row as DATOMS documents it. */
export interface RawSite {
  id: string | number;
  name?: string | null;
  category_id?: number | string | null;
  category_name?: string | null;
  latitude?: number | null;
  longitude?: number | null;
  [key: string]: unknown;
}

export interface RawSitesList {
  success?: boolean;
  data: unknown[];
  pagination?: RawPagination;
}

/**
 * One site as Nexus reads it. Same shape as `SourceSite` in packages/connectors/core (the DATOMS connector checks it
 * at compile time). Every field but the id is absent when DATOMS sends none or an unusable value.
 */
export interface MappedSite {
  externalId: string;
  name?: string;
  siteTypeId?: string;
  siteTypeName?: string;
  /** Set together with `longitude` or not at all (the asset position rule, `mapLocation`). */
  latitude?: number;
  longitude?: number;
}

/**
 * A site type id: a non-negative SAFE integer as its digits, or text; either way it must match SITE_TYPE_ID_PATTERN.
 * Otherwise absent (an unsafe integer such as `1e21` or one above 2^53 too; security review L2).
 */
export function mapSiteTypeId(v: unknown): string | undefined {
  const t =
    typeof v === 'number'
      ? Number.isSafeInteger(v) && v >= 0
        ? String(v)
        : undefined
      : typeof v === 'string'
        ? v
        : undefined;
  return t !== undefined && SITE_TYPE_ID_PATTERN.test(t) ? t : undefined;
}

/**
 * One List Sites row, or `undefined` when it is invalid as a whole (counted by the caller, and the walk is then not
 * complete): not an object, over 16 KB, or no usable `id` (trimmed `^[A-Za-z0-9_-]{1,128}$`, or a non-negative
 * integer read as its digits). Unknown fields are ignored.
 * - `name`: sanitised text up to 500 characters (the API text limit); longer, empty or not text = absent.
 * - `category_id` / `category_name`: the site type id (`mapSiteTypeId`) and name (text up to 512).
 * - `latitude` / `longitude`: both finite, in range and not both 0, else both absent; one without the other = both
 *   absent (`mapLocation`).
 */
export function mapSite(raw: unknown): MappedSite | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  let bytes: number;
  try {
    bytes = Buffer.byteLength(JSON.stringify(raw), 'utf8');
  } catch {
    return undefined;
  }
  if (bytes > SITE_MAX_BYTES) return undefined;
  const r = raw as Record<string, unknown>;
  const own = (key: string): unknown =>
    Object.prototype.hasOwnProperty.call(r, key) ? r[key] : undefined;
  const externalId = mapSiteId(own('id'));
  if (externalId === undefined) return undefined;
  const site: MappedSite = { externalId };
  const name = sanitizeText(own('name'), SITE_NAME_MAX_CHARS);
  if (name !== null) site.name = name;
  const typeId = mapSiteTypeId(own('category_id'));
  if (typeId !== undefined) site.siteTypeId = typeId;
  const typeName = sanitizeText(own('category_name'), SITE_TYPE_NAME_MAX_CHARS);
  if (typeName !== null) site.siteTypeName = typeName;
  const position = mapLocation(own('latitude'), own('longitude'));
  if (position) {
    site.latitude = position.lat;
    site.longitude = position.lon;
  }
  return site;
}

const rawSitesPaginationSchema = z.looseObject({
  page: z.number().int().min(0),
  limit: z.number().int().min(0),
  total: z.number().int().min(0),
  total_pages: z.number().int().min(0),
});

/** One mapped List Sites page. `invalidRows` counts rows that were dropped (count only; nothing of them is kept). */
export interface MappedSitesPage {
  sites: MappedSite[];
  invalidRows: number;
  /** Absent when the body has no usable pagination (the walk is then not complete). */
  pagination: Pagination | undefined;
  /** Rows in the body, valid or not. */
  rows: number;
}

/** One List Sites page. Rows beyond `maxRows` (more than the page size asked for) are not trusted: counted invalid. */
export function mapSitesPage(
  body: RawSitesList | undefined,
  maxRows: number = SITES_PAGE_LIMIT,
): MappedSitesPage {
  const rows: unknown[] = Array.isArray(body?.data) ? body.data : [];
  const sites: MappedSite[] = [];
  let invalidRows = Math.max(0, rows.length - maxRows);
  for (const row of rows.slice(0, maxRows)) {
    const site = mapSite(row);
    if (site) sites.push(site);
    else invalidRows++;
  }
  const p = rawSitesPaginationSchema.safeParse(body?.pagination);
  const pagination = p.success
    ? {
        total: p.data.total,
        page: p.data.page,
        limit: p.data.limit,
        totalPages: p.data.total_pages,
      }
    : undefined;
  return { sites, invalidRows, pagination, rows: rows.length };
}

/**
 * Fixture mode: the List Sites answer for `page` over the recorded pages (`bodies`, in page order). A recorded page is
 * served as recorded; a page past the recorded ones has no rows and names the requested page.
 */
export function sitesFixtureAnswer(
  bodies: readonly RawSitesList[],
  params: URLSearchParams,
): RawSitesList {
  const page = sitesPageOf(params);
  const base = bodies[Math.min(page, bodies.length) - 1]!;
  if (page <= bodies.length) return base;
  const out: RawSitesList = { ...base, data: [] };
  if (base.pagination) out.pagination = { ...base.pagination, page };
  return out;
}

/** Rows in a List Sites body (for the CLI summary). */
export function siteRows(body: unknown): unknown[] {
  const data = (body as { data?: unknown } | null)?.data;
  return Array.isArray(data) ? data : [];
}

// ---------------------------------------------------------------------------------------------
// Fixture-mode helpers (src/fixtures.ts). They live here because they touch raw field names.
// ---------------------------------------------------------------------------------------------

export type ParsedBulkRequest = { mode: 'ids'; ids: string[] } | { mode: 'fleet'; page: number };

/** Reads a bulk request body the way `bulkIdRequest` / `bulkFleetRequest` build it. */
export function parseBulkRequest(body: unknown): ParsedBulkRequest {
  const b = (body ?? {}) as { asset_ids?: unknown; page?: unknown };
  if (Array.isArray(b.asset_ids)) return { mode: 'ids', ids: b.asset_ids.map(String) };
  return { mode: 'fleet', page: typeof b.page === 'number' ? b.page : 1 };
}

export function bulkRowId(row: RawBulkRow): string {
  return String(row.asset_id);
}

/** What id mode answers for an id that is not in the fleet: `success: false`, no data. */
export function noDataRow(id: string): RawBulkRow {
  return { asset_id: id, success: false };
}

/** The same response with no rows (a page past the end). */
export function withoutRows<T extends { data: unknown[] }>(body: T): T {
  return { ...body, data: [] };
}

/**
 * The Asset List as DATOMS answers a `lifecycle_status` query (21 Oct 2026): `active` (the default, also for a
 * missing value), `inactive` or `all`. A row with no `lifecycle_status` counts as active. The pagination total
 * follows the rows kept.
 */
export function assetListForLifecycle(body: RawAssetList, lifecycle: string | null): RawAssetList {
  const want = lifecycle ?? 'active';
  if (want === 'all') return body;
  const rows = (Array.isArray(body.data) ? body.data : []).filter(
    (r) => (r.lifecycle_status === LIFECYCLE_INACTIVE ? 'inactive' : 'active') === want,
  );
  return {
    ...body,
    data: rows,
    pagination: { ...body.pagination, total: rows.length, total_pages: rows.length > 0 ? 1 : 0 },
  };
}

/** The ids of an Asset List body that DATOMS reports as deactivated. */
export function deactivatedAssetIds(body: RawAssetList): Set<string> {
  const rows = Array.isArray(body.data) ? body.data : [];
  return new Set(
    rows.filter((r) => isDeactivatedLifecycle(r.lifecycle_status)).map((r) => String(r.id)),
  );
}

// ---------------------------------------------------------------------------------------------
// Fixture redaction (L6). Recordings go into git, so positions are made coarse before they are saved.
// Used by scripts/record.ts for every future recording and by scripts/redact-fixtures.ts.
// ---------------------------------------------------------------------------------------------

/** Coordinates are rounded to this many decimals (3 = about 110 m). */
export const FIXTURE_COORDINATE_DECIMALS = 3;
/** A coordinate this far (degrees, about 55 km) from the median of the file's points is off-site: set to null. */
export const FIXTURE_OUTLIER_DEGREES = 0.5;
/**
 * DATOMS category ids whose position is never committed (Car 67, Bus 132, Truck 98 in the 2026-10-22
 * recording). Mirrors the seed of `privacy.location_withheld_category_ids`; Q55.
 */
export const FIXTURE_WITHHELD_CATEGORY_IDS: ReadonlySet<string> = new Set(['67', '132', '98']);
/** Fewer points than this and no median is meaningful, so no point is called an outlier. */
const MIN_POINTS_FOR_OUTLIERS = 5;

interface CoordinateRef {
  holder: Record<string, unknown>;
  latKey: string;
  lonKey: string;
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/**
 * A copy of a recorded response body with positions made safe to commit:
 * - the position of a vehicle category (Car, Bus, Truck) is always removed (set to null);
 * - every other position is rounded to 3 decimals;
 * - a position far from the others in the same file (an asset away from the site) is set to null.
 * Covers the Asset List (`latitude`/`longitude`) and the `lat`/`long` parameters of bulk rows and
 * single-asset latest bodies. Everything else is returned unchanged.
 */
export function redactFixtureCoordinates<T>(
  body: T,
  withheldIds: ReadonlySet<string> = FIXTURE_WITHHELD_CATEGORY_IDS,
  /** Assets whose position parameters are removed (the withheld assets of the recorded asset list). */
  withheldAssetIds: ReadonlySet<string> = new Set(),
): T {
  const copy = JSON.parse(JSON.stringify(body)) as T;
  const refs: CoordinateRef[] = [];
  const root = (copy as { data?: unknown } | null)?.data;
  const rows: unknown[] = Array.isArray(root) ? root : root ? [root] : [];
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const r = row as Record<string, unknown>;
    if ('latitude' in r || 'longitude' in r) {
      if (withheldIds.has(String(r['category_id'] ?? ''))) {
        if ('latitude' in r) r['latitude'] = null;
        if ('longitude' in r) r['longitude'] = null;
      } else refs.push({ holder: r, latKey: 'latitude', lonKey: 'longitude' });
      continue;
    }
    const inner =
      r['data'] && typeof r['data'] === 'object' ? (r['data'] as Record<string, unknown>) : r;
    const params = inner['parameters'];
    if (params && typeof params === 'object') {
      if (withheldAssetIds.has(String(r['asset_id'] ?? ''))) {
        for (const k of Object.keys(params)) {
          if (isLocationParameterKey(k)) (params as Record<string, unknown>)[k] = null;
        }
        continue;
      }
      refs.push({ holder: params as Record<string, unknown>, latKey: 'lat', lonKey: 'long' });
    }
  }
  const factor = 10 ** FIXTURE_COORDINATE_DECIMALS;
  const round = (v: number): number => Math.round(v * factor) / factor;
  const points: { ref: CoordinateRef; lat: number; lon: number }[] = [];
  for (const ref of refs) {
    const lat = ref.holder[ref.latKey];
    const lon = ref.holder[ref.lonKey];
    if (typeof lat === 'number') ref.holder[ref.latKey] = round(lat);
    if (typeof lon === 'number') ref.holder[ref.lonKey] = round(lon);
    if (typeof lat === 'number' && typeof lon === 'number' && !(lat === 0 && lon === 0)) {
      points.push({ ref, lat: round(lat), lon: round(lon) });
    }
  }
  if (points.length >= MIN_POINTS_FOR_OUTLIERS) {
    const mLat = median(points.map((p) => p.lat));
    const mLon = median(points.map((p) => p.lon));
    for (const p of points) {
      if (
        Math.abs(p.lat - mLat) > FIXTURE_OUTLIER_DEGREES ||
        Math.abs(p.lon - mLon) > FIXTURE_OUTLIER_DEGREES
      ) {
        p.ref.holder[p.ref.latKey] = null;
        p.ref.holder[p.ref.lonKey] = null;
      }
    }
  }
  return copy;
}

// ---------------------------------------------------------------------------------------------
// Location privacy for readings (M3, Q55, Q71)
// ---------------------------------------------------------------------------------------------

/** Re-exported: the list lives in @nexus/shared so the API read path uses the same one. */
export { LOCATION_PARAMETER_KEYS };

/**
 * Which bulk parameters carry a position (docs/07 section 3.6). Only a name kept for the callers here: the rule is
 * `isLocationKey` in @nexus/shared (see its docstring), which the API uses too.
 */
export function isLocationParameterKey(key: string): boolean {
  return isLocationKey(key);
}

/**
 * Drops the position keys from `values` and `seenKeys` of a reading unless the asset's position may be stored:
 * `isLocationShown` (@nexus/shared, Q55 and Q71 "hide until reviewed") wants the category id in
 * `reviewedCategoryIds` (the setting `privacy.location_reviewed_category_ids`) and not in `withheldCategoryIds`
 * (`privacy.location_withheld_category_ids`). An unknown or unreviewed category id, or a list that is missing or
 * invalid (`null`), drops them too: fail closed. The reading is returned unchanged when the position may be stored.
 */
export function redactReading<T extends { values: Record<string, unknown>; seenKeys: string[] }>(
  reviewedCategoryIds: CategoryIdList,
  withheldCategoryIds: CategoryIdList,
  sourceCategoryId: string | null | undefined,
  reading: T,
): T {
  if (isLocationShown(reviewedCategoryIds, withheldCategoryIds, sourceCategoryId)) return reading;
  const values: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(reading.values)) {
    if (!isLocationParameterKey(k)) setOwn(values, k, v);
  }
  return {
    ...reading,
    values,
    seenKeys: reading.seenKeys.filter((k) => !isLocationParameterKey(k)),
  };
}

/**
 * Is the position of an asset of this category withheld (the asset-list position)? Exactly the opposite of
 * `isLocationShown` (@nexus/shared): true unless the category id is reviewed and not withheld.
 */
export function isLocationWithheld(
  reviewedCategoryIds: CategoryIdList,
  withheldCategoryIds: CategoryIdList,
  sourceCategoryId: string | null | undefined,
): boolean {
  return !isLocationShown(reviewedCategoryIds, withheldCategoryIds, sourceCategoryId);
}

/** Asset ids that an Asset List body puts in a withheld category (for redacting bulk and single-asset bodies). */
export function withheldAssetIdsOf(
  body: unknown,
  withheldIds: ReadonlySet<string> = FIXTURE_WITHHELD_CATEGORY_IDS,
): string[] {
  const rows = (body as { data?: unknown } | null)?.data;
  if (!Array.isArray(rows)) return [];
  return rows
    .filter((r): r is { id: unknown; category_id: unknown } => !!r && typeof r === 'object')
    .filter((r) => withheldIds.has(String(r.category_id ?? '')))
    .map((r) => String(r.id));
}

/**
 * DATOMS category ids whose positions an admin has reviewed: the seed of `privacy.location_reviewed_category_ids`
 * (migration 0013: DG Set, Fuel Tank, AC Sub-Meter, Solar Inverter, Construction Equipment, Tower Crane). A recorded
 * event keeps (rounded) positions only for an asset of one of these and not of `FIXTURE_WITHHELD_CATEGORY_IDS`
 * (security review M3: an allow-list, like `isLocationShown`).
 */
export const FIXTURE_REVIEWED_CATEGORY_IDS: ReadonlySet<string> = new Set([
  '18',
  '71',
  '79',
  '93',
  '133',
  '135',
]);

/** Asset id to category id of an Asset List body (to decide, per recorded event, whether its position is shown). */
export function assetCategoryIdsOf(body: unknown): Map<string, string | null> {
  const out = new Map<string, string | null>();
  const rows = (body as { data?: unknown } | null)?.data;
  if (!Array.isArray(rows)) return out;
  for (const r of rows) {
    if (!r || typeof r !== 'object' || !('id' in r)) continue;
    const row = r as { id: unknown; category_id?: unknown };
    out.set(String(row.id), mapCategoryId(row.category_id) ?? null);
  }
  return out;
}

/** The `entity_type` of an asset event (21 Oct 2026). Only the fixture redaction reads it: every other type is not shown. */
const EVENT_ENTITY_ASSET = 'asset';
/** The ten documented keys of an event, and the five of a `rule_params` element: nothing else is ever saved. */
const EVENT_KEYS = [
  'id',
  'category',
  'trigger_type',
  'entity_type',
  'entity_id',
  'generated_at',
  'recorded_at',
  'rule_template_name',
  'message',
  'rule_params',
] as const;
const EVENT_PARAM_KEYS = ['param', 'value', 'operator', 'threshold', 'unit'] as const;

export interface FixtureEventRedactionOptions {
  /**
   * REQUIRED: asset id to category id of every asset in the recorded asset lists (`assetCategoryIdsOf`). An asset
   * event whose id is missing has an unknown category and is redacted like a withheld one (fail closed).
   */
  assetCategoryIds: ReadonlyMap<string, string | null>;
  /** Default `FIXTURE_REVIEWED_CATEGORY_IDS`. */
  reviewedCategoryIds?: ReadonlySet<string>;
  /** Default `FIXTURE_WITHHELD_CATEGORY_IDS`. */
  withheldCategoryIds?: ReadonlySet<string>;
}

type Scalar = string | number | boolean | null;
const scalarOrNull = (v: unknown): Scalar =>
  v === null ||
  typeof v === 'string' ||
  typeof v === 'boolean' ||
  (typeof v === 'number' && Number.isFinite(v))
    ? (v as Scalar)
    : null;

/** An element rebuilt from its five documented keys; non-scalars become null. Not an object: dropped. */
function rebuildParam(raw: unknown): Record<string, Scalar> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  const out: Record<string, Scalar> = {};
  for (const k of EVENT_PARAM_KEYS) out[k] = scalarOrNull(r[k]);
  return out;
}

/** An event rebuilt from its ten documented keys; non-scalars become null, `rule_params` is rebuilt element by element. */
function rebuildEvent(raw: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of EVENT_KEYS) {
    if (k === 'rule_params') {
      const params = Array.isArray(raw[k]) ? (raw[k] as unknown[]) : [];
      out[k] = params.map(rebuildParam).filter((p): p is Record<string, Scalar> => p !== undefined);
    } else {
      out[k] = scalarOrNull(raw[k]);
    }
  }
  return out;
}

const isPositionParam = (p: Record<string, Scalar>): boolean =>
  typeof p['param'] !== 'string' || isLocationKey(p['param']);
const looksLikePosition = (v: Scalar | undefined): boolean =>
  typeof v === 'string' && containsCoordinates(v);

/**
 * A copy of a recorded Customer Events body (a list, or one event in `data`) that is safe to commit (`07` section 4
 * item 19, ADR 0015 section 7, Q87; security review M3):
 * - the body is rebuilt as `{ success, data, pagination: { page, limit, total, total_pages, total_capped }, window:
 *   { from, to } }` (plus `error: { code, message }` for a refusal), scalars only, each part only when it was there
 *   (security re-check L-a); a `data` row that is not an object is dropped;
 * - every event is rebuilt from its ten documented keys and every `rule_params` element from its five; any other key
 *   is dropped and any non-scalar value becomes null;
 * - **shown** only for an asset event whose category is in the reviewed allow-list and not withheld
 *   (`FIXTURE_REVIEWED_CATEGORY_IDS`, `FIXTURE_WITHHELD_CATEGORY_IDS`): position numbers are rounded to 3 decimals,
 *   and a position more than 0.5 degrees from the median of the file's positions of the same key is set to null;
 * - **not shown** (withheld, unreviewed or unknown asset, site events, unknown entity types; fail closed): through
 *   `redactEventPositions` (@nexus/shared) as a withheld category: position elements removed, and every text value,
 *   `operator`, `unit`, the message and the rule name removed too, so a committed fixture carries no free text for
 *   them (security re-check L-b; stricter than the product rule, which keeps the text of unreviewed categories);
 * - always: if the event had any position element, the message (`""`) and `rule_template_name` (null) are removed; a
 *   message, rule name, text value or threshold, `operator` or `unit` that looks like a position (`containsCoordinates`)
 *   is removed.
 */
export function redactFixtureEvents<T>(body: T, options: FixtureEventRedactionOptions): T {
  const reviewed = options.reviewedCategoryIds ?? FIXTURE_REVIEWED_CATEGORY_IDS;
  const withheld = options.withheldCategoryIds ?? FIXTURE_WITHHELD_CATEGORY_IDS;
  const holder = JSON.parse(JSON.stringify(body ?? null)) as Record<string, unknown> | null;
  const data = holder?.['data'];
  const single = !!data && typeof data === 'object' && !Array.isArray(data);
  const isRow = (r: unknown): r is Record<string, unknown> =>
    !!r && typeof r === 'object' && !Array.isArray(r);
  const rows: Record<string, unknown>[] = (
    Array.isArray(data) ? data : single ? [data] : []
  ).filter(isRow);
  const factor = 10 ** FIXTURE_COORDINATE_DECIMALS;
  const shownPositions: {
    el: Record<string, Scalar>;
    field: 'value' | 'threshold';
    key: string;
  }[] = [];

  const out = rows.map((row) => {
    const e = rebuildEvent(row);
    const params = e['rule_params'] as Record<string, Scalar>[];
    const entityType = e['entity_type'];
    const category =
      entityType === EVENT_ENTITY_ASSET
        ? options.assetCategoryIds.get(String(e['entity_id'] ?? ''))
        : undefined;
    const isAsset = entityType === EVENT_ENTITY_ASSET;
    const shown =
      isAsset && typeof category === 'string' && reviewed.has(category) && !withheld.has(category);
    // Fixtures only (L-b): everything not shown is treated as withheld, so no free text of it is committed.
    const categoryWithheld = !shown;
    const hadPosition = params.some(isPositionParam);

    let kept: Record<string, Scalar>[];
    if (shown) {
      kept = params.filter((p) => typeof p['param'] === 'string');
      for (const el of kept) {
        if (!isLocationKey(el['param'] as string)) continue;
        for (const field of ['value', 'threshold'] as const) {
          const v = el[field];
          if (typeof v === 'number') {
            el[field] = Math.round(v * factor) / factor;
            shownPositions.push({ el, field, key: String(el['param']).toLowerCase() });
          } else if (typeof v === 'string') el[field] = null;
        }
      }
    } else {
      kept = redactEventPositions({ ruleParams: params as never[], message: null }, false, {
        categoryWithheld,
      }).event.ruleParams as unknown as Record<string, Scalar>[];
    }
    for (const el of kept) {
      for (const field of ['value', 'threshold'] as const) {
        if (looksLikePosition(el[field])) el[field] = null;
      }
      for (const field of ['operator', 'unit'] as const) {
        if (categoryWithheld || looksLikePosition(el[field])) el[field] = null;
      }
    }
    e['rule_params'] = kept;
    const hideText = hadPosition || categoryWithheld;
    if (typeof e['message'] !== 'string' || hideText || containsCoordinates(e['message'])) {
      e['message'] = '';
    }
    if (
      typeof e['rule_template_name'] === 'string' &&
      (hideText || containsCoordinates(e['rule_template_name']))
    ) {
      e['rule_template_name'] = null;
    } else if (typeof e['rule_template_name'] !== 'string') {
      e['rule_template_name'] = null;
    }
    return e;
  });

  // Off-site outliers among the shown positions, per key (as `redactFixtureCoordinates` does for asset positions).
  const byKey = new Map<string, typeof shownPositions>();
  for (const sp of shownPositions) byKey.set(sp.key, [...(byKey.get(sp.key) ?? []), sp]);
  for (const list of byKey.values()) {
    if (list.length < MIN_POINTS_FOR_OUTLIERS) continue;
    const m = median(list.map((x) => x.el[x.field] as number));
    for (const x of list) {
      if (Math.abs((x.el[x.field] as number) - m) > FIXTURE_OUTLIER_DEGREES) x.el[x.field] = null;
    }
  }

  return rebuildEventsBody(holder, Array.isArray(data) ? out : single ? out[0] : undefined) as T;
}

/** The six documented keys of a List Sites row: nothing else is ever saved. */
const SITE_KEYS = ['id', 'name', 'category_id', 'category_name', 'latitude', 'longitude'] as const;

/**
 * A copy of a recorded List Sites body that is safe to commit (D21-06; `07` section 4 item 19). Its own path, never
 * `redactFixtureCoordinates` (the asset path), because a site's `category_id` is a SITE type: a site type that
 * happens to equal a withheld asset category id (Car 67, Truck 98) must not null the site's position, and sites are
 * spread across the UAE by design, so there is no off-site median rule either.
 * - The body is rebuilt as `{ success, status, data, pagination: { total, page, limit, total_pages } }` (plus
 *   `error: { code, message }` for a refusal), scalars only, each part only when it was there; a `data` row that is
 *   not an object is dropped.
 * - Every row is rebuilt from its six documented keys only; a value that is not a scalar becomes null.
 * - Positions are rounded to 3 decimals (Q79 (3): site positions are treated like project positions). A position that
 *   is not a finite number (text, for example) becomes null (security review L1).
 * - A `name` or `category_name` that looks like a position (`containsCoordinates`) becomes null.
 */
export function redactFixtureSites<T>(body: T): T {
  const holder = JSON.parse(JSON.stringify(body ?? null)) as Record<string, unknown> | null;
  if (!holder || typeof holder !== 'object' || Array.isArray(holder)) return null as T;
  const factor = 10 ** FIXTURE_COORDINATE_DECIMALS;
  // Security review L1: only a finite number is kept (rounded); a position sent as text, or anything else, is null,
  // so no full-precision position can reach a committed file.
  const round = (v: Scalar | undefined): Scalar =>
    typeof v === 'number' && Number.isFinite(v) ? Math.round(v * factor) / factor : null;
  // A name or type name that looks like a position is not committed either.
  const text = (v: Scalar | undefined): Scalar =>
    typeof v === 'string' && containsCoordinates(v) ? null : (v ?? null);
  const out: Record<string, unknown> = {};
  if ('success' in holder) out['success'] = scalarOrNull(holder['success']);
  if ('status' in holder) out['status'] = scalarOrNull(holder['status']);
  if ('data' in holder) {
    const rows = Array.isArray(holder['data']) ? (holder['data'] as unknown[]) : [];
    out['data'] = rows
      .map((r) => scalarsOf(r, SITE_KEYS))
      .filter((r): r is Record<string, Scalar> => r !== undefined)
      .map((r) => ({
        ...r,
        name: text(r['name']),
        category_name: text(r['category_name']),
        latitude: round(r['latitude']),
        longitude: round(r['longitude']),
      }));
  }
  const pagination = scalarsOf(holder['pagination'], ['total', 'page', 'limit', 'total_pages']);
  if (pagination) out['pagination'] = pagination;
  const error = scalarsOf(holder['error'], ['code', 'message']);
  if (error) out['error'] = error;
  return out as T;
}

/** The scalars of `keys` in `raw` (non-scalars null), or undefined when `raw` is not an object. */
function scalarsOf(raw: unknown, keys: readonly string[]): Record<string, Scalar> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  const o: Record<string, Scalar> = {};
  for (const k of keys) o[k] = scalarOrNull(r[k]);
  return o;
}

/** L-a: the documented body keys only, each part only when it was there. */
function rebuildEventsBody(
  holder: Record<string, unknown> | null,
  data: unknown,
): Record<string, unknown> | null {
  if (!holder || typeof holder !== 'object' || Array.isArray(holder)) return null;
  const out: Record<string, unknown> = {};
  if ('success' in holder) out['success'] = scalarOrNull(holder['success']);
  if (data !== undefined) out['data'] = data;
  else if ('data' in holder) out['data'] = Array.isArray(holder['data']) ? [] : null;
  const pagination = scalarsOf(holder['pagination'], [
    'page',
    'limit',
    'total',
    'total_pages',
    'total_capped',
  ]);
  if (pagination) out['pagination'] = pagination;
  const window = scalarsOf(holder['window'], ['from', 'to']);
  if (window) out['window'] = window;
  const error = scalarsOf(holder['error'], ['code', 'message']);
  if (error) out['error'] = error;
  return out;
}
