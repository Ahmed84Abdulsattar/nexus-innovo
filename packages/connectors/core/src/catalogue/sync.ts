import {
  DEFAULT_LINKING_SETTINGS,
  type CatalogueSyncDetails,
  type CatalogueWarning,
} from '@nexus/shared';
import type { SourceConnector } from '../connector.js';
import { sanitizeErrorText } from '../safe-error.js';
import type { NameplateColumns, ReportedSiteFields, SourceAsset } from '../types.js';
import { emptySiteLinkCounts, type AssetPlacement, type ReportedSite } from './linking.js';
import type {
  AssetPatch,
  AssetTypeRef,
  CatalogueRepository,
  CatalogueSettings,
  LinkTodoRow,
  NewAssetRow,
  StoredAsset,
} from './types.js';

/** The code of the fallback asset type (seeded; docs/07 section 6). */
export const GENERIC_ASSET_TYPE_CODE = 'generic';

/** What a new asset stores when the source states no site (Q67). */
export const NO_REPORTED_SITE: Readonly<ReportedSiteFields> = Object.freeze({
  externalId: null,
  name: null,
});
/** What a new asset stores when the source states no typed nameplate (Q67). Never 0 or "". */
export const NO_NAMEPLATE_COLUMNS: Readonly<NameplateColumns> = Object.freeze({
  make: null,
  model: null,
  serialNo: null,
  ratedKva: null,
  capacity: null,
});

export interface CatalogueSyncDeps {
  connector: Pick<SourceConnector, 'sourceSystem' | 'listAssets'>;
  repo: CatalogueRepository;
  settings: CatalogueSettings;
  /**
   * Called once per warning (incomplete walk, retire blocked). The worker logs it as
   * `nexus.sync.warning` and counts it in the metric of that name. The warning is also stored in
   * `sync_run.details.warnings`; it is never an event or a link_todo.
   */
  onWarning?: (warning: CatalogueWarning) => void;
  now?: () => Date;
  /** Aborts the sync between steps and pages (leader lock lost, shutdown). Nothing half-written is committed beyond a finished batch. */
  signal?: AbortSignal;
  /** Recorded in `sync_run.details.mode`. */
  mode?: 'live' | 'fixtures';
}

export interface CatalogueSyncResult {
  /** What is stored in `integration.sync_run.details`. */
  details: CatalogueSyncDetails;
}

/**
 * One catalogue sync (docs/07 sections 5 and 6). Pure orchestration: no database, no source
 * details, no DATOMS field names. Idempotent: running it twice on the same walk changes nothing
 * the second time (apart from timestamps).
 *
 * Rules:
 * - New asset: insert. Type from `asset_type.source_names`; unknown or absent type is `generic`
 *   plus a link_todo. Its site is resolved first (ADR 0012 section 4.1, `repo.resolveSites`): an asset whose
 *   site resolves to a project is placed on it (`repo.placeAssets`, which also opens the asset's project
 *   period); otherwise it stays without a project plus a link_todo. An asset that already has a project is
 *   never moved by the source (ADR 0012 section 4.2).
 * - Existing asset: update only fields the source states and that differ. An absent field never
 *   overwrites a stored value. `source_lifecycle_status` is stored as reported (and flips back when the source
 *   reactivates the asset); it never decides retirement. The source lists its deactivated assets too (DATOMS:
 *   `lifecycle_status=all`, Q80), so a deactivated asset is seen in every walk and is never "missing".
 * - The asset's own site (`reportedSite`) and the typed nameplate columns (`nameplateColumns`, Q67) are stored as
 *   the connector maps them. A connector that states them with nulls clears the stored values (the source
 *   stopped sending them); one that leaves them absent keeps them. The project still comes only from the
 *   site link (ADR 0012), never from `reportedSite`.
 * - Every asset in the walk gets `last_seen_at` = this sync's time.
 * - Retire: only after a COMPLETE walk, only for assets missing from `retireAfterMisses` consecutive
 *   complete walks, and never more than `retireMaxFraction` of the active assets in one sync.
 *   "Missing from N complete walks" needs no per-asset counter: the asset is absent now and its
 *   `last_seen_at` is before the start of the oldest of the last N-1 earlier complete runs (recorded
 *   in `sync_run.details.complete`). An incomplete walk is not a complete run, so it neither counts a
 *   miss nor resets one (an asset it did contain has a newer `last_seen_at` and starts from zero).
 */
export async function runCatalogueSync(deps: CatalogueSyncDeps): Promise<CatalogueSyncResult> {
  const { connector, repo, settings } = deps;
  const now = deps.now ?? (() => new Date());
  const sys = connector.sourceSystem;
  const startedAt = now();
  const warnings: CatalogueWarning[] = [];
  const warn = (w: CatalogueWarning): void => {
    warnings.push(w);
    deps.onWarning?.(w);
  };

  try {
    const signal = deps.signal;
    const catalogue = await connector.listAssets(signal ? { signal } : undefined);
    signal?.throwIfAborted();
    // The same id twice in one walk would insert twice; the last one wins.
    const incoming = new Map<string, SourceAsset>();
    for (const a of catalogue.assets) incoming.set(a.externalId, a);
    // "Seen equals total": compared on the raw count, so a duplicate-ridden walk is not complete.
    // Complete also needs the UNIQUE ids to equal the total (a duplicate must not stand in for a
    // missing asset), no dropped invalid row and no cap.
    const duplicates = catalogue.assets.length - incoming.size;
    const invalidRows = catalogue.invalidRows ?? 0;
    const complete =
      catalogue.complete &&
      catalogue.total !== undefined &&
      catalogue.assets.length === catalogue.total &&
      incoming.size === catalogue.total &&
      invalidRows === 0 &&
      catalogue.capped !== true;
    if (duplicates > 0) warn({ code: 'duplicate_ids', count: duplicates });
    if (invalidRows > 0) warn({ code: 'invalid_rows', count: invalidRows });
    if (catalogue.capped === true) warn({ code: 'capped' });

    const [types, stored] = await Promise.all([repo.loadAssetTypes(), repo.loadAssets(sys)]);
    const typeIndex = indexTypes(types);
    const storedBy = new Map(stored.map((s) => [s.externalId, s]));
    const at = now();

    // ---- Sites first: an asset's project is the project its site resolves to (ADR 0012 section 4.1) ----
    const sites = new Map<string, ReportedSite>();
    for (const a of incoming.values()) {
      const site = siteOf(a);
      if (!site) continue;
      const known = sites.get(site.externalId);
      if (!known) sites.set(site.externalId, site);
      else if (known.name === null && site.name !== null) known.name = site.name;
    }
    signal?.throwIfAborted();
    const resolution = sites.size
      ? await repo.resolveSites(
          sys,
          [...sites.values()],
          settings.linking ?? DEFAULT_LINKING_SETTINGS,
          at,
        )
      : { projectIdBySite: new Map<string, string>(), counts: emptySiteLinkCounts() };
    if (resolution.creationsCapped)
      warn({ code: 'creation_capped', count: resolution.creationsCapped });
    const placements: AssetPlacement[] = [];
    let assetsKept = 0;

    const inserts: NewAssetRow[] = [];
    const patches: AssetPatch[] = [];
    const todos = new Map<string, LinkTodoRow>();
    const addTodo = (t: LinkTodoRow): void => {
      todos.set(`${t.entityType}\u0000${t.externalId}`, t);
    };
    const seenIds: string[] = [];
    let unchanged = 0;
    let reappeared = 0;

    for (const a of incoming.values()) {
      const row = storedBy.get(a.externalId);
      if (!row) {
        const type = resolveType(a.sourceTypeName, typeIndex);
        inserts.push({
          externalId: a.externalId,
          // core.asset.name is NOT NULL. When the source gives no name the id is shown;
          // it is a label, not a value, and a later real name replaces it.
          name: a.name ?? a.externalId,
          sourceTypeName: a.sourceTypeName ?? null,
          assetTypeId: type.id,
          projectId: null,
          nameplate: a.nameplate ?? {},
          sourceCreatedAt: a.createdAt ?? null,
          kind: a.kind ?? null,
          sourceLifecycleStatus: a.lifecycleStatus ?? null,
          reportedSite: { ...(a.reportedSite ?? NO_REPORTED_SITE) },
          nameplateColumns: { ...(a.nameplateColumns ?? NO_NAMEPLATE_COLUMNS) },
          seenAt: at,
        });
        typeTodo(a, type.known, addTodo);
        const placement = placementOf(a, resolution.projectIdBySite);
        if (placement) placements.push(placement);
        else siteTodo(a, addTodo);
        continue;
      }
      seenIds.push(a.externalId);
      if (row.retiredAt) reappeared++;
      const placement = placementOf(a, resolution.projectIdBySite);
      if (placement && !row.retiredAt) {
        if (row.projectId === null) placements.push(placement);
        else if (row.projectId !== placement.projectId) assetsKept++;
      }
      const patch = diff(row, a, typeIndex, addTodo);
      if (patch) patches.push(patch);
      else unchanged++;
    }

    signal?.throwIfAborted();
    if (inserts.length) await repo.insertAssets(sys, inserts);
    signal?.throwIfAborted();
    const assetsPlaced = placements.length ? await repo.placeAssets(sys, placements, at) : 0;
    signal?.throwIfAborted();
    if (patches.length) await repo.updateAssets(patches, at);
    signal?.throwIfAborted();
    if (seenIds.length) await repo.markSeen(sys, seenIds, at);
    signal?.throwIfAborted();

    // ---- Misses and safe retire (only on a complete walk) ----
    let missed = 0;
    let retired = 0;
    if (!complete) {
      warn({
        code: 'incomplete_walk',
        seen: catalogue.assets.length,
        total: catalogue.total ?? null,
      });
    } else {
      const active = stored.filter((s) => !s.retiredAt);
      const missing = active.filter((s) => !incoming.has(s.externalId));
      missed = missing.length;
      // This walk is miss number 1. The other N-1 come from earlier complete runs; with fewer
      // than N-1 on record nothing is due yet.
      const needed = Math.max(1, settings.retireAfterMisses);
      const baseline = needed === 1 ? startedAt : await repo.loadRetireBaseline(sys, needed - 1);
      const due = baseline ? missing.filter((s) => s.lastSeenAt < baseline) : [];
      const limit = settings.retireMaxFraction * active.length;
      if (due.length > 0 && due.length > limit) {
        warn({
          code: 'retire_blocked',
          wouldRetire: due.length,
          active: active.length,
          fraction: due.length / active.length,
          maxFraction: settings.retireMaxFraction,
        });
      } else if (due.length > 0) {
        await repo.retire(
          sys,
          due.map((s) => s.externalId),
          at,
        );
        retired = due.length;
      }
    }

    const todoRows = [...todos.values()];
    if (todoRows.length) await repo.addLinkTodos(sys, todoRows);

    const details: CatalogueSyncDetails = {
      job: 'catalogue_sync',
      seen: catalogue.assets.length,
      total: catalogue.total ?? null,
      complete,
      inserted: inserts.length,
      updated: patches.length,
      unchanged,
      reappeared,
      missed,
      retired,
      linkTodos: todoRows.length,
      warnings,
      linking: {
        sites: sites.size,
        ...resolution.counts,
        assetsPlaced,
        assetsKept,
        links: (resolution.links ?? []).slice(0, 100),
      },
      ...(deps.mode ? { mode: deps.mode } : {}),
    };
    await repo.writeSyncRun(sys, {
      job: 'catalogue_sync',
      startedAt,
      finishedAt: now(),
      status: warnings.length === 0 ? 'ok' : 'partial',
      itemsRead: details.seen,
      itemsWritten: inserts.length + patches.length + retired + assetsPlaced,
      details,
    });
    return { details };
  } catch (err) {
    const message = sanitizeErrorText(err);
    try {
      await repo.writeSyncRun(sys, {
        job: 'catalogue_sync',
        startedAt,
        finishedAt: now(),
        status: 'failed',
        itemsRead: 0,
        itemsWritten: 0,
        error: { message },
      });
    } catch {
      // The original error is the one that matters.
    }
    throw err;
  }
}

// -----------------------------------------------------------------------------------------------

interface TypeIndex {
  byName: Map<string, AssetTypeRef>;
  generic: AssetTypeRef | undefined;
  genericId: string | null;
}

function indexTypes(types: readonly AssetTypeRef[]): TypeIndex {
  const byName = new Map<string, AssetTypeRef>();
  for (const t of types) for (const n of t.sourceNames) if (!byName.has(n)) byName.set(n, t);
  const generic = types.find((t) => t.code === GENERIC_ASSET_TYPE_CODE);
  return { byName, generic, genericId: generic?.id ?? null };
}

/** `known` is false when the name is unknown or absent (the asset falls back to generic). */
function resolveType(
  name: string | undefined,
  idx: TypeIndex,
): { id: string | null; known: boolean } {
  const t = name === undefined ? undefined : idx.byName.get(name);
  return t ? { id: t.id, known: true } : { id: idx.genericId, known: false };
}

function typeTodo(a: SourceAsset, known: boolean, add: (t: LinkTodoRow) => void): void {
  if (known) return;
  if (a.sourceTypeName === undefined) {
    add({
      entityType: 'asset',
      externalId: a.externalId,
      reason: 'no_type',
      payload: { reason: 'no_type', name: a.name ?? null },
    });
    return;
  }
  add({
    entityType: 'asset_type',
    externalId: a.sourceTypeName,
    reason: 'unknown_asset_type',
    payload: {
      reason: 'unknown_asset_type',
      sourceTypeName: a.sourceTypeName,
      sourceTypeId: a.sourceTypeId ?? null,
      exampleAssetExternalId: a.externalId,
    },
  });
}

/** The asset's site as the source gives it; the name may be absent (only the id is known). */
function siteOf(a: SourceAsset): ReportedSite | undefined {
  if (a.sourceSite) return { externalId: a.sourceSite.externalId, name: a.sourceSite.name };
  if (a.siteExternalId !== undefined) return { externalId: a.siteExternalId, name: null };
  return undefined;
}

function placementOf(
  a: SourceAsset,
  byId: ReadonlyMap<string, string>,
): AssetPlacement | undefined {
  const site = siteOf(a);
  const projectId = site ? byId.get(site.externalId) : undefined;
  return site && projectId
    ? { externalId: a.externalId, projectId, siteExternalId: site.externalId }
    : undefined;
}

/** No project is ever invented (docs/07 section 6): a new asset whose site is not linked starts unlinked. */
function siteTodo(a: SourceAsset, add: (t: LinkTodoRow) => void): void {
  const reason = siteOf(a) === undefined ? 'no_site' : 'site_not_linked';
  add({
    entityType: 'asset',
    externalId: a.externalId,
    reason,
    payload: {
      reason,
      name: a.name ?? null,
      sourceTypeName: a.sourceTypeName ?? null,
      siteExternalId: siteOf(a)?.externalId ?? null,
      siteName: siteOf(a)?.name ?? null,
    },
  });
}

/** Fields the source states and that differ from the stored row; undefined when nothing differs. */
function diff(
  row: StoredAsset,
  a: SourceAsset,
  idx: TypeIndex,
  addTodo: (t: LinkTodoRow) => void,
): AssetPatch | undefined {
  const p: AssetPatch = { id: row.id, externalId: row.externalId };
  let changed = false;
  if (a.name !== undefined && a.name !== row.name) {
    p.name = a.name;
    changed = true;
  }
  if (a.lifecycleStatus !== undefined && a.lifecycleStatus !== row.sourceLifecycleStatus) {
    p.sourceLifecycleStatus = a.lifecycleStatus;
    changed = true;
  }
  if (a.nameplate !== undefined && !jsonEqual(a.nameplate, row.nameplate)) {
    p.nameplate = a.nameplate;
    changed = true;
  }
  if (a.createdAt !== undefined && a.createdAt.getTime() !== row.sourceCreatedAt?.getTime()) {
    p.sourceCreatedAt = a.createdAt;
    changed = true;
  }
  if (a.kind !== undefined && a.kind !== row.kind) {
    p.kind = a.kind;
    changed = true;
  }
  if (
    a.reportedSite !== undefined &&
    (a.reportedSite.externalId !== row.reportedSite.externalId ||
      a.reportedSite.name !== row.reportedSite.name)
  ) {
    p.reportedSite = { externalId: a.reportedSite.externalId, name: a.reportedSite.name };
    changed = true;
  }
  if (
    a.nameplateColumns !== undefined &&
    !sameNameplateColumns(a.nameplateColumns, row.nameplateColumns)
  ) {
    p.nameplateColumns = { ...a.nameplateColumns };
    changed = true;
  }
  // Re-resolve the type when the source's type name changed, or while the asset is still on
  // generic (an admin may have mapped the name since). A manual type on a settled asset stays.
  const typeNameChanged = a.sourceTypeName !== undefined && a.sourceTypeName !== row.sourceTypeName;
  if (typeNameChanged) {
    p.sourceTypeName = a.sourceTypeName ?? null;
    changed = true;
  }
  const onGeneric = row.assetTypeId === null || row.assetTypeId === idx.genericId;
  if (a.sourceTypeName !== undefined && (typeNameChanged || onGeneric)) {
    const type = resolveType(a.sourceTypeName, idx);
    if (type.id !== row.assetTypeId) {
      p.assetTypeId = type.id;
      changed = true;
    }
    if (typeNameChanged) typeTodo(a, type.known, addTodo);
  }
  return changed ? p : undefined;
}

const PLAIN_DECIMAL = /^(-?)(\d+)(?:\.(\d+))?$/;

/**
 * Plain decimal text in one canonical form, so two texts of the same `numeric` value compare equal: leading zeros
 * of the integer part and trailing zeros of the fraction are dropped, and `-0` is `0` ("007" = "7",
 * "650.00" = "650"). Exact for any number of digits (no conversion to a double, QA L-2). A text that is not a
 * plain decimal is returned unchanged (it then compares as text).
 */
export function canonicalDecimal(v: string): string {
  const m = PLAIN_DECIMAL.exec(v);
  if (!m) return v;
  const int = m[2]!.replace(/^0+(?=\d)/, '');
  const frac = (m[3] ?? '').replace(/0+$/, '');
  const abs = frac ? `${int}.${frac}` : int;
  return m[1] && abs !== '0' ? `-${abs}` : abs;
}

/** `rated_kva` is numeric in the database ("650" and "650.0" are the same value); the rest compare as text. */
export function sameNameplateColumns(a: NameplateColumns, b: NameplateColumns): boolean {
  const sameNumber =
    a.ratedKva === b.ratedKva ||
    (a.ratedKva !== null &&
      b.ratedKva !== null &&
      canonicalDecimal(a.ratedKva) === canonicalDecimal(b.ratedKva));
  return (
    a.make === b.make &&
    a.model === b.model &&
    a.serialNo === b.serialNo &&
    a.capacity === b.capacity &&
    sameNumber
  );
}

function jsonEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  if (ka.length !== kb.length) return false;
  return ka.every(
    (k) =>
      Object.prototype.hasOwnProperty.call(b, k) &&
      jsonEqual((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]),
  );
}
