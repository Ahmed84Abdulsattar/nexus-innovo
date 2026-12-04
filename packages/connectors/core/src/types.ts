/**
 * Source-neutral shapes every connector produces (docs/03 section 5, docs/07 section 4 item 7).
 *
 * Rules for all of them:
 * - Identity is `sourceSystem` + `externalId` (BIM-ready, CLAUDE.md rule 8).
 * - A field the source does not give is ABSENT (undefined). A connector never fills in a default,
 *   and a consumer never turns "absent" into 0, "" or a guessed status.
 * - Values and keys pass through unchanged from the source.
 */

/** `physical` = a sensored item; `site_metric` = values for a whole site as the source reports them (ADR 0009). */
export type AssetKind = 'physical' | 'site_metric';

export interface SourceSite {
  externalId: string;
  name?: string;
  latitude?: number;
  longitude?: number;
  state?: string;
  district?: string;
}

/**
 * The typed nameplate columns of `core.asset` (`make`, `model`, `serial_no`, `rated_kva`, `capacity`), each exactly
 * as the source reports it or null. The connector decides which source key fills which column (DATOMS:
 * `NAMEPLATE_COLUMN_KEYS` in mapping.ts); numbers are decimal text, never a guessed 0.
 */
export interface NameplateColumns {
  make: string | null;
  model: string | null;
  serialNo: string | null;
  /** Decimal text; `core.asset.rated_kva` is numeric. */
  ratedKva: string | null;
  capacity: string | null;
}

/** The asset's own site as the source reports it (Q67): each part null when the source sends none. */
export interface ReportedSiteFields {
  externalId: string | null;
  name: string | null;
}

/** One catalogue entry (names and nameplate). */
export interface SourceAsset {
  externalId: string;
  name?: string;
  createdAt?: Date;
  /** The source's own type (DATOMS: category name). Matched to `core.asset_type.source_names`. */
  sourceTypeName?: string;
  sourceTypeId?: string;
  /**
   * The source's lifecycle label (DATOMS: lifecycle_status), exactly as reported. Stored in
   * core.asset.source_lifecycle_status and shown as reported; never used for status, counts, poll scope or
   * retirement. The source lists its deactivated assets too (DATOMS `lifecycle_status=all`, Q80, D21-07), so a
   * deactivated asset stays in every walk and is never retired for being deactivated.
   */
  lifecycleStatus?: string;
  /** Nameplate as the source sends it (nulls included). */
  nameplate?: Record<string, unknown>;
  /** The asset-to-site link as the source gives it (DATOMS: `site_id` of the asset list); absent when none. */
  siteExternalId?: string;
  /** The source's own site for this asset, or null. Nexus does not create projects from it (ADR 0012). */
  sourceSite?: { externalId: string; name: string | null } | null;
  /**
   * The site fields stored on the asset for display (`core.asset.source_site_id` / `source_site_name`, Q67). Absent
   * means the connector does not supply them (stored values kept); present with nulls means the source sent none,
   * and the stored values are cleared.
   */
  reportedSite?: ReportedSiteFields;
  /** The typed nameplate columns. Absent when the source sent no nameplate (stored values kept, like `nameplate`). */
  nameplateColumns?: NameplateColumns;
  /** Position from the asset list, or null when missing, invalid or withheld. Stored by the asset-state job (S3-03), not by the catalogue sync. */
  location?: SourceLocation | null;
  /** The source's status label exactly as reported (never translated), or null. */
  sourceStatus?: string | null;
  /** Absent means "not stated"; the database default (`physical`) applies only on insert. */
  kind?: AssetKind;
}

export interface SourceStatus {
  /** The label exactly as the source sends it. */
  label: string;
}

/**
 * The ONE location type: WGS84 degrees. A connector gives `null` (never 0,0, never a guess) when the
 * source has no usable position, and for categories whose position Nexus does not store (vehicles,
 * Q55).
 */
export interface SourceLocation {
  lat: number;
  lon: number;
}

export interface SourceAlert {
  externalId?: string;
  ts: Date;
  severity?: string;
  message?: string;
  /** The source's alert, unchanged. */
  raw?: unknown;
}

/** One latest reading of one asset. */
export interface SourceReading {
  externalAssetId: string;
  /** The source's packet time (`data.time`): the change-detection key. */
  ts: Date;
  /**
   * Parameters unchanged, with the source's null-valued keys DROPPED (null means "no data"; docs/07 section 4 item 7).
   * The consumer REPLACES the stored latest values with this object, never merges.
   */
  values: Record<string, unknown>;
  /** EVERY parameter key in the row, null-valued ones included, so new keys are recorded in the dictionary. */
  seenKeys: string[];
  status?: SourceStatus;
  location?: SourceLocation;
  siteExternalId?: string;
  assetTypeName?: string;
  kind?: AssetKind;
  alerts?: SourceAlert[];
}

/** What one read call (or one page of a fleet read) returns. */
export interface SourceReadingBatch {
  readings: SourceReading[];
  /** Ids the source answered for but without a usable packet. */
  noData: string[];
  /** Ids whose row had no usable time or values. */
  invalid: string[];
  /** Rows with no usable id or success flag (count only). */
  rejectedRows?: number;
}

/** The result of one complete catalogue walk. */
export interface SourceCatalogue {
  assets: SourceAsset[];
  /** The total the source reported (DATOMS: pagination.total). */
  total: number | undefined;
  /**
   * True only when the walk reached the last page AND the number of assets seen equals `total`.
   * Safe retire (docs/07 section 6) depends on this and on nothing else.
   */
  complete: boolean;
  /** Rows that failed validation and were dropped (count only). */
  invalidRows?: number;
  /** True when a row, page or total cap was hit. */
  capped?: boolean;
}

/**
 * `fleet` = every asset in scope; `ids` = exactly these (DATOMS: id mode, max 500 per call). `expectedCount` is how many the caller expects, so the first page's
 * credit estimate is that count (capped by the page size), not the whole page: a small fleet must fit a
 * small budget share.
 */
export type ReadScope =
  { mode: 'fleet'; expectedCount?: number } | { mode: 'ids'; externalIds: readonly string[] };
