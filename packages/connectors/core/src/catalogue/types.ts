import type { CatalogueSyncDetails, LinkingSettings, SiteCatalogueSettings } from '@nexus/shared';
import type { AssetKind, NameplateColumns, ReportedSiteFields, SourceSite } from '../types.js';
import type {
  AssetPlacement,
  ProjectWriteResult,
  ReportedSite,
  SiteResolution,
} from './linking.js';

/** Settings (from `core.setting`), passed in as config, never constants. */
export interface CatalogueSettings {
  /** `catalogue.retire_after_misses`: consecutive COMPLETE walks without the asset. */
  retireAfterMisses: number;
  /** `catalogue.retire_max_fraction`: more than this share of active assets retires nothing. */
  retireMaxFraction: number;
  /** `linking.*` (ADR 0012). Absent means the safe defaults: `name_match = suggest`, no project creation. */
  linking?: LinkingSettings;
  /**
   * `catalogue.sites_enabled` and `catalogue.retire_max_sites_per_run` (D21-06, `parseSiteCatalogueSettings`). Absent
   * means the fail-closed defaults: no site list call (`DEFAULT_SITE_CATALOGUE_SETTINGS`).
   */
  sites?: SiteCatalogueSettings;
}

/** A `core.source_site` row, reduced to what the site retire rule and the linking need (D21-06e, D21-06f). */
export interface StoredSiteRecord {
  externalId: string;
  /** The name the site list last gave. */
  name: string | null;
  retiredAt: Date | null;
  /** When a site walk last listed it. The site retire rule compares this with run start times. */
  lastSeenAt: Date;
  /**
   * When a site walk first listed it. Only sites seen together with the due sites before they went missing (first
   * seen no later than the earliest last sighting of a due site) show that a walk still lists the known sites
   * (`no_overlap`, D21-06e security review L1).
   */
  firstSeenAt: Date;
}

/** What `upsertSites` did with one walk (counts only). `inserted + updated + unchanged` = the sites given. */
export interface SiteUpsertResult {
  inserted: number;
  /** Stored records whose reported fields differed (written); the rest are `unchanged`. */
  updated: number;
  unchanged: number;
  /** Retired records the walk listed again (`retired_at` cleared). */
  reappeared: number;
}

/** A `core.asset_type` row, reduced to what the sync needs. */
export interface AssetTypeRef {
  id: string;
  code: string;
  /** `source_names`: source type names exactly as the source spells them. */
  sourceNames: readonly string[];
}

/** A `core.asset` row of this source system, reduced to what the sync needs. */
export interface StoredAsset {
  id: string;
  externalId: string;
  name: string;
  sourceTypeName: string | null;
  assetTypeId: string | null;
  projectId: string | null;
  /** `core.asset.asset_info`. */
  nameplate: Record<string, unknown>;
  sourceCreatedAt: Date | null;
  kind: AssetKind;
  /** `core.asset.source_lifecycle_status`: as reported (the catalogue_sync_details migration); never decides retirement. */
  sourceLifecycleStatus: string | null;
  /** `core.asset.source_site_id` / `source_site_name` (Q67). */
  reportedSite: ReportedSiteFields;
  /** `core.asset.make`, `model`, `serial_no`, `rated_kva` (as text), `capacity`. */
  nameplateColumns: NameplateColumns;
  retiredAt: Date | null;
  /** When a catalogue walk last contained it. The safe-retire rule compares this with run start times. */
  lastSeenAt: Date;
}

export interface NewAssetRow {
  externalId: string;
  name: string;
  sourceTypeName: string | null;
  assetTypeId: string | null;
  /** Always null on insert: `placeAssets` sets the project and opens the period (S3-02). */
  projectId: null;
  nameplate: Record<string, unknown>;
  sourceCreatedAt: Date | null;
  /** Only set when the source states it; otherwise the database default applies. */
  kind: AssetKind | null;
  /** The source's lifecycle label as reported; shown as is, never a reason to retire (Q80). */
  sourceLifecycleStatus: string | null;
  /** All null when the source does not state them. */
  reportedSite: ReportedSiteFields;
  nameplateColumns: NameplateColumns;
  seenAt: Date;
}

/** Only the fields that changed are present. */
export interface AssetPatch {
  id: string;
  externalId: string;
  name?: string;
  sourceTypeName?: string | null;
  assetTypeId?: string | null;
  nameplate?: Record<string, unknown>;
  sourceCreatedAt?: Date;
  kind?: AssetKind;
  sourceLifecycleStatus?: string;
  /** Both columns are written together (a null clears one). */
  reportedSite?: ReportedSiteFields;
  /** All five columns are written together (a null clears one). */
  nameplateColumns?: NameplateColumns;
}

export type LinkTodoReason = 'unknown_asset_type' | 'no_type' | 'no_site' | 'site_not_linked';

export interface LinkTodoRow {
  entityType: 'asset' | 'asset_type' | 'site';
  externalId: string;
  reason: LinkTodoReason;
  payload: Record<string, unknown>;
}

export interface SyncRunRecord {
  job: 'catalogue_sync';
  startedAt: Date;
  finishedAt: Date;
  status: 'ok' | 'partial' | 'failed';
  itemsRead: number;
  itemsWritten: number;
  /**
   * Absent only when the run failed. A run that failed after the site step keeps the site step's counts here (asset
   * counts 0, `complete` false).
   */
  details?: CatalogueSyncDetails;
  error?: { message: string };
}

/**
 * Storage for the catalogue sync. The Kysely implementation (phase 2) lives in the worker; the
 * in-memory one is used by the tests. Batching of large arrays is the implementation's job.
 *
 * There is no per-asset miss counter. Misses are derived from `last_seen_at` and the start times of the
 * last complete runs (`loadRetireBaseline`), so a sync writes nothing extra per asset (docs/07 section 6).
 */
export interface CatalogueRepository {
  loadAssetTypes(): Promise<AssetTypeRef[]>;
  /** Every row of the source system, retired ones included. */
  loadAssets(sourceSystem: string): Promise<StoredAsset[]>;
  insertAssets(sourceSystem: string, rows: NewAssetRow[]): Promise<void>;
  updateAssets(patches: AssetPatch[], at: Date): Promise<void>;
  /**
   * The start time of the OLDEST of the last `count` complete runs of this job (status ok or partial,
   * `details.complete = true`), or undefined when fewer than `count` exist. An asset whose `last_seen_at`
   * is before that time was missing from every one of those walks.
   */
  loadRetireBaseline(sourceSystem: string, count: number): Promise<Date | undefined>;
  /** Sets last_seen_at and clears `retired_at` (a retired asset came back). */
  markSeen(sourceSystem: string, externalIds: string[], at: Date): Promise<void>;
  /** Sets `retired_at`. Never deletes. */
  retire(sourceSystem: string, externalIds: string[], at: Date): Promise<void>;
  /**
   * Resolves the sites the walk named (ADR 0012 section 4.1): identity, exact name, optional creation, else a
   * `site` link_todo. Runs under the shared advisory lock, one short transaction per site that is not yet
   * linked. Returns the project of every site that is linked after it. `into` (and the steps below that take one) is
   * filled as the work is committed and is what is returned, so the caller still knows what was done if a later batch
   * throws.
   */
  resolveSites(
    sourceSystem: string,
    sites: readonly ReportedSite[],
    settings: LinkingSettings,
    at: Date,
    into?: SiteResolution,
  ): Promise<SiteResolution>;
  /**
   * Puts assets that have no project on the given project and opens their `core.asset_project_period`.
   * Never moves an asset that already has a project (a source never overwrites an admin's assignment,
   * ADR 0012 section 4.2). Resolves the `no_site` / `site_not_linked` asset to-dos. Returns how many were placed.
   */
  placeAssets(
    sourceSystem: string,
    placements: readonly AssetPlacement[],
    at: Date,
  ): Promise<number>;
  // ---- Site records (D21-06e: the source's site list, `core.source_site`) ----

  /** Every site record of the source system, retired ones included. */
  loadSiteRecords(sourceSystem: string): Promise<StoredSiteRecord[]>;
  /**
   * Stores one site walk, in batches (at most 1,000 sites per statement):
   * - a new site is inserted with `first_seen_at = last_seen_at = at`;
   * - a stored record's FIELDS are written only when a reported field differs (`IS DISTINCT FROM`, so a re-run with
   *   the same answer changes no field). `last_seen_at` still moves every run (below), and with it `updated_at` (the
   *   touch trigger); a re-run at the same `at` writes nothing. An absent name never overwrites a stored one. The type (id and name) and the position
   *   (latitude and longitude) are each written as a pair exactly as reported: a null pair clears the record, because
   *   it is the record of what the source says now ("null when not recorded"). A project is never cleared by this;
   * - `last_seen_at = at` on every listed site (one batched UPDATE);
   * - `retired_at` is cleared on a listed retired record (counted `reappeared`).
   */
  upsertSites(
    sourceSystem: string,
    sites: readonly SourceSite[],
    at: Date,
  ): Promise<SiteUpsertResult>;
  /**
   * The start time of the OLDEST of the last `count` runs of this job whose SITE walk was complete
   * (`details.sites.complete = true`) and listed at least one site, or undefined when fewer than `count` exist. Same
   * rule as `loadRetireBaseline`. A run with an empty site list is skipped: it is no miss and resets nothing (Q131).
   */
  loadSiteRetireBaseline(sourceSystem: string, count: number): Promise<Date | undefined>;
  /**
   * Sets `retired_at` on these site records and on the ACTIVE `core.project_source` link of each (not unlinked, not
   * retired), in one transaction. Never deletes; never touches a project (`retireProjects` does). Returns
   * how many records it retired.
   *
   * The miss rule is checked again on each row (D21-06e security review L2): only records whose `last_seen_at` is
   * before `lastSeenBefore` (the retire baseline) and that are not retired are retired, and only their links.
   *
   * `retired_at` is stamped with the store's own clock (the database's `now()`), not with `at`: `retireProjects` and
   * `retireLinksOfRetiredSites` compare it with that clock.
   */
  retireSites(
    sourceSystem: string,
    externalIds: readonly string[],
    at: Date,
    lastSeenBefore: Date,
  ): Promise<number>;

  /**
   * Sets `retired_at` on every active, non-retired link whose site record is ALREADY retired and that was made before
   * the record was retired (Q102: a link an earlier version reopened must not stay active for good). A link an admin
   * made after that is an explicit decision and stays. Called only in a run whose complete site walk may retire.
   * Returns how many links it retired.
   */
  retireLinksOfRetiredSites(sourceSystem: string, at: Date): Promise<number>;
  /**
   * Feeds the position and the type of each active site record to the project its active, non-retired
   * `feeds_fields` link names (ADR 0012 section 4.4): only a field the source owns (`location_origin` /
   * `type_origin` = `source`), only when the record has a value and it differs. A null never clears. Retired projects
   * are left alone.
   */
  feedProjectFields(sourceSystem: string, into?: ProjectWriteResult): Promise<ProjectWriteResult>;
  /**
   * Project retirement (ADR 0012 section 5), under the shared advisory lock: a project whose `created` link (made with
   * it, not unlinked) is retired behind a site record that has been retired for at least `afterHours` (the store's own
   * clock), and that nothing else keeps, gets `retired_at`. Kept by another site: a link of any source in force, or one
   * whose site is alive or retired for less than `afterHours`. Kept by equipment (Q130): a non-retired physical asset
   * whose own reported site is alive, unknown, or retired for less than `afterHours`. At most `max` per call, the
   * longest retired record first; the rest follow in later runs. Never un-retires. Called only in a run whose complete
   * site walk may retire, after this run's assets are written.
   *
   * Also keeps the `project_has_equipment` to-do of the gone site of each project that only equipment keeps (not when
   * `max` is 0): raised once, never again once dismissed, done when the project retires or another site keeps it.
   */
  retireProjects(
    sourceSystem: string,
    at: Date,
    rule: { max: number; afterHours: number },
    into?: ProjectWriteResult,
  ): Promise<ProjectWriteResult>;

  /** Insert-if-absent on (source_system, entity_type, external_id); never reopens a resolved row. */
  addLinkTodos(sourceSystem: string, rows: LinkTodoRow[]): Promise<void>;
  writeSyncRun(sourceSystem: string, run: SyncRunRecord): Promise<void>;
}
