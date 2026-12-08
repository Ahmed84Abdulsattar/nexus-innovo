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

/**
 * One site as the source's site list reports it (DATOMS: List Sites, D21-06). Every field but the id is absent when the
 * source sends none or an unusable value; a consumer never fills one in. The source supplies no state, district or
 * client (Q2, Q62): those stay with admins.
 */
export interface SourceSite {
  externalId: string;
  name?: string;
  /** The source's site type id (DATOMS: `category_id`). A site type, never an asset category. */
  siteTypeId?: string;
  /** The source's site type name, as reported. */
  siteTypeName?: string;
  /** WGS84 degrees; both set or both absent (never 0,0, never a guess). */
  latitude?: number;
  longitude?: number;
}

/** The result of one site list walk (`SourceConnector.listSites`). */
export interface SourceSiteCatalogue {
  /** Unique by `externalId`. */
  sites: SourceSite[];
  /** The total the source reported; absent when it reported none. */
  total?: number;
  /**
   * True only when the whole list was read, no row was invalid, nothing was capped and the sites seen equal `total`.
   * Retiring a site depends on this (ADR 0012 amendment D21-06); an incomplete walk retires nothing.
   */
  complete: boolean;
  /** Rows dropped as invalid (count only). */
  invalidRows: number;
  /** True when the source reported more sites than the connector accepts, or a page cap was hit. */
  capped: boolean;
  /**
   * Why the walk stopped early, as a short code (for example `page_mismatch`); absent when no page was untrusted.
   * Counts and codes only: for logs and `sync_run.details`, never a decision input beyond `complete`.
   */
  incompleteReason?: string;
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

// ---------------------------------------------------------------------------------------------
// Source events (ADR 0015): the events a source raises for its assets and sites (DATOMS: Customer Events).
// Stored once each, exactly as reported; Nexus adds no severity, state or pairing (hard rule 1).
// ---------------------------------------------------------------------------------------------

/**
 * The `entityType` values the worker links: an event about an asset (linked by `core.asset`) or about a site (linked
 * through the site's active `core.project_source`). Any other value is kept as reported and the event is stored
 * unresolved. A connector whose source uses other words maps them to these two.
 */
export const SOURCE_EVENT_ENTITY_ASSET = 'asset';
export const SOURCE_EVENT_ENTITY_SITE = 'site';

/** A rule parameter value or threshold as the source reports it: a scalar, or null (not recorded). */
export type SourceEventScalar = number | string | boolean | null;

/** One parameter the source's rule watched, exactly as reported (DATOMS: an element of `rule_params`). */
export interface SourceEventParam {
  /** The parameter key, unchanged. Its display name comes from `telemetry.parameter` for the asset's source type. */
  param: string;
  /** The value when the rule fired; null if not recorded. */
  value: SourceEventScalar;
  /** How the value compares with the threshold, as reported (any text, for example `gt`); null when not known. */
  operator: string | null;
  /** The source rule's own limit (never a Nexus threshold); null if the rule stores none. */
  threshold: SourceEventScalar;
  /** The unit of value and threshold, as reported; null if none. */
  unit: string | null;
}

/**
 * One source event. It never changes once the source recorded it; a condition that starts and clears is two events.
 * A field the source did not give, or gave in an unusable form, is absent (undefined), or null for `ruleName` and
 * `message`; never a default.
 */
export interface SourceEvent {
  /** The source's event id: the identity (with the source system). */
  externalId: string;
  /** When it happened (DATOMS `generated_at`). Stored as `events.event.occurred_at`. */
  occurredAt: Date;
  /** When the source recorded it; can be later than `occurredAt`. */
  recordedAt?: Date;
  /** As reported; any value, including ones Nexus has never seen. */
  category?: string;
  /** As reported (DATOMS: `violation` when the condition started, `revocation` when it cleared, or a new value). */
  triggerType?: string;
  /** As reported: `SOURCE_EVENT_ENTITY_ASSET`, `SOURCE_EVENT_ENTITY_SITE`, or another value (stored unresolved). */
  entityType?: string;
  /** The asset's or site's external id in the source. */
  entityExternalId?: string;
  /** The name of the source rule that raised it, or null. */
  ruleName: string | null;
  /** The source's text: `""` when the source recorded none; null when it was unusable. */
  message: string | null;
  ruleParams: SourceEventParam[];
}

/** A time window of events, both ends inclusive, on `occurredAt`. The connector sends it in UTC. */
export interface SourceEventWindow {
  from: Date;
  to: Date;
}

/** One page of a window read. */
export interface SourceEventPage {
  events: SourceEvent[];
  /**
   * The source matched more events than it can page through for this window (DATOMS: more than 100,000). The caller
   * splits the window and reads the halves; it may stop iterating this one at once.
   */
  totalCapped: boolean;
  /** Events dropped whole on this page (no usable id or time, too large). Count only. */
  invalid: number;
  /** Rule parameter elements dropped on this page (invalid, or beyond the per-event limit). Count only. */
  paramsDropped: number;
  /**
   * HTTP requests this page took, retries included (security review M1). Count these, not pages, against a per-tick
   * call budget. An error thrown by a read carries the same count as `attempts` on the error.
   */
  attempts: number;
  /**
   * How far the source says it has read so far in this walk (security re-check N1): the earliest `to` the source
   * echoed on any page up to this one, or the requested `to` when it echoed none. A source may clamp a `to` later
   * than its own now, so after a complete walk the caller moves its read mark to the SMALLEST `readTo` of the walk,
   * never to the requested `to`.
   */
  readTo: Date;
  /**
   * True on the last page of the walk (the source's page count is reached, or the page is capped): the walk ends
   * without another request. A caller counting calls per tick may then let the walk finish even when this page used
   * its last call (D21-03e/03f security review L2).
   */
  last: boolean;
}
