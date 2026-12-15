import {
  DEFAULT_LINKING_SETTINGS,
  DEFAULT_SITE_CATALOGUE_SETTINGS,
  type SITE_RETIRE_BLOCKED_REASONS,
  type CatalogueLinkingDetails,
  type CatalogueSitesDetails,
  type CatalogueSyncDetails,
  type CatalogueWarning,
  type SiteCatalogueSettings,
} from '@nexus/shared';
import type { SourceConnector } from '../connector.js';
import { sanitizeErrorText } from '../safe-error.js';
import type { NameplateColumns, ReportedSiteFields, SourceAsset, SourceSite } from '../types.js';
import {
  emptyProjectWrites,
  emptySiteResolution,
  type AssetPlacement,
  type ListedSiteFields,
  type ProjectWriteResult,
  type ReportedSite,
  type SiteResolution,
} from './linking.js';
import type {
  AssetPatch,
  AssetTypeRef,
  CatalogueRepository,
  CatalogueSettings,
  LinkTodoRow,
  NewAssetRow,
  StoredAsset,
  StoredSiteRecord,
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
  /** `listSites` is optional: a source without a site list has no site step (and no `details.sites`). */
  connector: Pick<SourceConnector, 'sourceSystem' | 'listAssets' | 'listSites'>;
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
 * - Sites first (D21-06e, `runSitesStep`): when the connector has a site list and `catalogue.sites_enabled` is on,
 *   the site list is read once, stored in the site records and retired safely BEFORE the asset walk. It is a step of
 *   its own: a 403 from it (the key lacks the permission), a budget skip or any other error is recorded in
 *   `details.sites` and the asset walk goes on. Only a shared auth failure (a 401) and an abort end the run.
 * - Site linking (D21-06f): every site this run listed and every site an asset names goes through
 *   `repo.resolveSites` (`sitesToResolve`). Then the source-owned project fields are fed (`repo.feedProjectFields`),
 *   and projects are retired (`repo.retireProjects`, ADR 0012 section 5). Links and projects retire only in a run whose
 *   site walk was complete, listed at least one site and was not blocked by a stop of the site retire rule: hiding a
 *   project is the harmful direction. What was linked, fed and retired stays on record if the run fails later.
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

  // Kept outside the try: if the asset walk fails after the site step wrote (or retired) site records, the failed
  // run still records what the site step did (QA of D21-06e).
  let siteStep: CatalogueSitesDetails | undefined;
  // The same for what the linking steps did: filled as the store commits it (D21-06f security review L2).
  const trail: LinkingTrail = {
    started: false,
    sites: 0,
    resolution: emptySiteResolution(),
    fed: emptyProjectWrites(),
    retired: emptyProjectWrites(),
    linksRetired: 0,
    assetsPlaced: 0,
    assetsKept: 0,
  };
  let projectsWarned = false;
  const warnProjects = (): void => {
    if (projectsWarned) return;
    projectsWarned = true;
    const refused = trail.fed.refused + trail.retired.refused;
    const busy = trail.fed.busy + trail.retired.busy;
    if (refused > 0) warn({ code: 'project_write_refused', count: refused });
    if (busy > 0) warn({ code: 'project_write_busy', count: busy });
    if (trail.retired.ids.length > 0)
      warn({ code: 'projects_retired', count: trail.retired.ids.length });
  };
  try {
    const signal = deps.signal;
    // ---- The source's site list (D21-06e): its own step, before the asset walk ----
    const siteSettings = settings.sites ?? DEFAULT_SITE_CATALOGUE_SETTINGS;
    const walk: SiteWalkResult = { listed: new Map(), blocked: false };
    siteStep = await runSitesStep({
      connector,
      repo,
      settings: siteSettings,
      walk,
      retireAfterMisses: settings.retireAfterMisses,
      startedAt,
      now,
      warn,
      ...(signal ? { signal } : {}),
    });
    signal?.throwIfAborted();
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
    // Links and projects retire only when the site retire rule itself could act: a complete walk that listed sites and
    // was not blocked (an empty answer, `no_overlap`, `over_cap`, `last_site`; D21-06f security review L4).
    const mayRetire = siteStep?.complete === true && siteStep.listed > 0 && !walk.blocked;
    trail.started = true;
    // A link of an already retired record (Q102). Before the sites are resolved, so this run sees it as retired.
    if (mayRetire) trail.linksRetired = await repo.retireLinksOfRetiredSites(sys, at);
    const records = connector.listSites ? await repo.loadSiteRecords(sys) : [];
    const sites = sitesToResolve(incoming.values(), walk.listed, records, siteStep?.state);
    trail.sites = sites.size;
    signal?.throwIfAborted();
    const { resolution } = trail;
    if (sites.size)
      await repo.resolveSites(
        sys,
        [...sites.values()],
        settings.linking ?? DEFAULT_LINKING_SETTINGS,
        at,
        resolution,
      );
    if (resolution.creationsCapped)
      warn({ code: 'creation_capped', count: resolution.creationsCapped });
    signal?.throwIfAborted();
    await repo.feedProjectFields(sys, trail.fed);
    const placements: AssetPlacement[] = [];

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
        else if (row.projectId !== placement.projectId) trail.assetsKept++;
      }
      const patch = diff(row, a, typeIndex, addTodo);
      if (patch) patches.push(patch);
      else unchanged++;
    }

    signal?.throwIfAborted();
    if (inserts.length) await repo.insertAssets(sys, inserts);
    signal?.throwIfAborted();
    if (placements.length) trail.assetsPlaced = await repo.placeAssets(sys, placements, at);
    signal?.throwIfAborted();
    if (patches.length) await repo.updateAssets(patches, at);
    signal?.throwIfAborted();
    if (seenIds.length) await repo.markSeen(sys, seenIds, at);
    // After the assets: equipment this run placed, moved to another site or saw again keeps its project (Q130).
    signal?.throwIfAborted();
    if (mayRetire)
      await repo.retireProjects(
        sys,
        at,
        {
          max: siteSettings.retireMaxSitesPerRun,
          afterHours: siteSettings.retireProjectAfterHours,
        },
        trail.retired,
      );
    warnProjects();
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
      linking: linkingDetailsOf(trail),
      ...(siteStep ? { sites: siteStep } : {}),
      ...(deps.mode ? { mode: deps.mode } : {}),
    };
    await repo.writeSyncRun(sys, {
      job: 'catalogue_sync',
      startedAt,
      finishedAt: now(),
      status: warnings.length === 0 ? 'ok' : 'partial',
      itemsRead: details.seen,
      itemsWritten:
        inserts.length +
        patches.length +
        retired +
        linkingWritesOf(trail) +
        (siteStep ? siteStep.inserted + siteStep.updated + siteStep.retired : 0),
      details,
    });
    return { details };
  } catch (err) {
    const message = sanitizeErrorText(err);
    warnProjects();
    // A failure after the site step or the linking: what they did (retirements included) stays on record. The asset
    // counts are 0 and `complete` is false, and failed runs never count towards a retire baseline (both read
    // ok/partial runs only).
    const failedDetails: CatalogueSyncDetails | undefined =
      siteStep || trail.started
        ? {
            job: 'catalogue_sync',
            seen: 0,
            total: null,
            complete: false,
            inserted: 0,
            updated: 0,
            unchanged: 0,
            reappeared: 0,
            missed: 0,
            retired: 0,
            linkTodos: 0,
            warnings,
            ...(trail.started ? { linking: linkingDetailsOf(trail) } : {}),
            ...(siteStep ? { sites: siteStep } : {}),
            ...(deps.mode ? { mode: deps.mode } : {}),
          }
        : undefined;
    try {
      await repo.writeSyncRun(sys, {
        job: 'catalogue_sync',
        startedAt,
        finishedAt: now(),
        status: 'failed',
        itemsRead: 0,
        itemsWritten:
          linkingWritesOf(trail) +
          (siteStep ? siteStep.inserted + siteStep.updated + siteStep.retired : 0),
        ...(failedDetails ? { details: failedDetails } : {}),
        error: { message },
      });
    } catch {
      // The original error is the one that matters.
    }
    throw err;
  }
}

/** What the linking steps of one run did so far (`details.linking`), also when a later step fails. */
interface LinkingTrail {
  /** The linking began (the asset walk succeeded). */
  started: boolean;
  sites: number;
  resolution: SiteResolution;
  fed: ProjectWriteResult;
  retired: ProjectWriteResult;
  linksRetired: number;
  assetsPlaced: number;
  assetsKept: number;
}

/** Links and retired project ids are listed up to this many (the bounds of `catalogueLinkingDetailsSchema`). */
const MAX_LISTED = 100;

function linkingDetailsOf(t: LinkingTrail): CatalogueLinkingDetails {
  return {
    sites: t.sites,
    ...t.resolution.counts,
    assetsPlaced: t.assetsPlaced,
    assetsKept: t.assetsKept,
    fieldsFed: t.fed.ids.length,
    linksRetired: t.linksRetired,
    projectsRetired: t.retired.ids.length,
    retiredProjectIds: t.retired.ids.slice(0, MAX_LISTED),
    links: (t.resolution.links ?? []).slice(0, MAX_LISTED),
  };
}

const linkingWritesOf = (t: LinkingTrail): number =>
  t.assetsPlaced + t.fed.ids.length + t.linksRetired + t.retired.ids.length;

// -----------------------------------------------------------------------------------------------
// The site step (D21-06e; ADR 0012 as amended by D21-06; docs/07 section 6 "Retire safely")
// -----------------------------------------------------------------------------------------------

/** What the linking steps need to know of the site step. */
interface SiteWalkResult {
  /** The sites of the walk, once their records are stored (empty when nothing was read or stored). */
  listed: Map<string, SourceSite>;
  /** The site retire rule was stopped (`site_retire_blocked`): this run retires no link and no project either. */
  blocked: boolean;
}

interface SitesStepDeps {
  connector: Pick<SourceConnector, 'sourceSystem' | 'listSites'>;
  repo: CatalogueRepository;
  settings: SiteCatalogueSettings;
  retireAfterMisses: number;
  /** Filled for the linking steps that follow. */
  walk: SiteWalkResult;
  /** The run's start: the baseline of a one-miss retire rule, like the asset rule. */
  startedAt: Date;
  now: () => Date;
  warn: (w: CatalogueWarning) => void;
  signal?: AbortSignal;
}

function emptySitesDetails(state: CatalogueSitesDetails['state']): CatalogueSitesDetails {
  return {
    state,
    listed: 0,
    total: null,
    complete: false,
    inserted: 0,
    updated: 0,
    unchanged: 0,
    reappeared: 0,
    retired: 0,
    invalid: 0,
  };
}

/** The fields the step reads from an error. Errors are recognised by their fields, never by a client import. */
interface ErrorFields {
  name?: unknown;
  kind?: unknown;
  authScope?: unknown;
  status?: unknown;
  endpoint?: unknown;
}

function fieldsOf(error: unknown): ErrorFields {
  return error instanceof Error ? (error as ErrorFields) : {};
}

/** The connector's name of the site list endpoint, when an error names one (DATOMS: `sites.list`). */
export const SITES_ENDPOINT = 'sites.list';

/**
 * A refusal that only the site list gets (the key lacks the site list permission: DATOMS 403 on List Sites). An
 * endpoint-scoped refusal of ANOTHER endpoint (for example the asset walk a non-prod scoped connector runs inside
 * `listSites`) is not one: it is a failed step (D21-06e security review I1).
 */
export function isEndpointForbidden(error: unknown): boolean {
  const e = fieldsOf(error);
  return (
    e.kind === 'auth' &&
    e.authScope === 'endpoint' &&
    (e.endpoint === undefined || e.endpoint === SITES_ENDPOINT)
  );
}

/** Any other auth failure (a 401): the shared pause of every DATOMS job, so the run ends and the job trips the gate. */
function isSharedAuth(error: unknown): boolean {
  const e = fieldsOf(error);
  return e.kind === 'auth' && e.authScope !== 'endpoint';
}

const ERROR_NAME = /^[A-Za-z][A-Za-z0-9_]{0,47}$/;

/**
 * The code stored for a failed site step (`details.sites.errorCode`): the error's name, plus its HTTP status when it
 * has one (`DatomsApiError:429`, `BudgetSkippedError`). Never a message or anything from a response body.
 */
export function siteStepErrorCode(error: unknown): string {
  const e = fieldsOf(error);
  const name = typeof e.name === 'string' && ERROR_NAME.test(e.name) ? e.name : 'Error';
  const status = e.status;
  return typeof status === 'number' && Number.isInteger(status) && status >= 100 && status <= 599
    ? `${name}:${status}`
    : name;
}

/**
 * One read of the source's site list, stored and retired safely. Returns undefined when the connector has no site
 * list (nothing is recorded). It never throws for the site list itself, except for a shared auth failure and an abort:
 *
 * - `catalogue.sites_enabled = false`: `disabled`, no call.
 * - A 403 that only this endpoint gets: `forbidden` plus the `sites_forbidden` warning; nothing written or retired.
 * - Any other error (a budget skip, a 429, a 5xx, a network or database error): `failed` with the error's code and
 *   the `sites_failed` warning (the run is `partial`); nothing is retired.
 * - A walk: the records are written on change only (`repo.upsertSites`); then, ONLY for a complete walk, the safe
 *   retire rule (`retireSites`). An incomplete walk adds `sites_incomplete`.
 */
async function runSitesStep(deps: SitesStepDeps): Promise<CatalogueSitesDetails | undefined> {
  const { connector, repo, settings, signal } = deps;
  if (!connector.listSites) return undefined;
  if (!settings.sitesEnabled) return emptySitesDetails('disabled');
  const sys = connector.sourceSystem;
  const out = emptySitesDetails('read');
  try {
    const walk = await connector.listSites(signal ? { signal } : undefined);
    signal?.throwIfAborted();
    // Unique by id (the connector promises it; a repeat is never written twice).
    const listed = new Map<string, SourceSite>();
    for (const site of walk.sites) {
      if (!listed.has(site.externalId)) listed.set(site.externalId, site);
    }
    const invalid = walk.invalidRows ?? 0;
    const complete =
      walk.complete &&
      walk.capped !== true &&
      invalid === 0 &&
      walk.total !== undefined &&
      walk.sites.length === walk.total &&
      listed.size === walk.total;
    out.listed = listed.size;
    out.total = walk.total ?? null;
    out.invalid = invalid;

    // Read before the write: which records were active before this walk, and when each was last listed.
    const stored = await repo.loadSiteRecords(sys);
    signal?.throwIfAborted();
    const at = deps.now();
    const written = await repo.upsertSites(sys, [...listed.values()], at);
    out.inserted = written.inserted;
    out.updated = written.updated;
    out.unchanged = written.unchanged;
    out.reappeared = written.reappeared;
    for (const [id, site] of listed) deps.walk.listed.set(id, site);
    signal?.throwIfAborted();

    if (!complete) {
      deps.warn({ code: 'sites_incomplete', listed: listed.size, total: walk.total ?? null });
      return out;
    }
    out.complete = true;
    out.retired = await retireSites(deps, stored, listed, at);
    return out;
  } catch (error) {
    if (signal?.aborted || fieldsOf(error).name === 'AbortError') throw error;
    if (isSharedAuth(error)) throw error;
    if (isEndpointForbidden(error)) {
      deps.warn({ code: 'sites_forbidden' });
      return emptySitesDetails('forbidden');
    }
    // The counts are those known when the step failed: the walk's `listed` and `total`, and the write counts only if
    // `upsertSites` returned (a database error part-way leaves them at 0, although batches before it may have
    // committed; they are counted as unchanged by the next run). Nothing was retired; the walk counts as incomplete.
    const errorCode = siteStepErrorCode(error);
    deps.warn({ code: 'sites_failed', errorCode });
    return { ...out, state: 'failed', complete: false, retired: 0, errorCode };
  }
}

/**
 * The site retire rule (ADR 0012 amendment D21-06; docs/07 section 6), after a COMPLETE site walk only:
 * - due = active records absent from this walk whose `last_seen_at` is before the start of the oldest of the last
 *   `retire_after_misses - 1` earlier runs with a complete site walk (with fewer on record nothing is due);
 * - a walk that lists 0 sites while active records exist retires nothing (`site_retire_blocked`, `empty_walk`;
 *   security review M1), whether or not any site is due yet;
 * - more due than `catalogue.retire_max_sites_per_run`: none (`over_cap`);
 * - a walk that lists none of the active sites seen together with the due sites before they went missing (first seen
 *   no later than the earliest last sighting of a due site) retires nothing (`no_overlap`, review L1);
 * - never the last known active site of the source (`last_site`, M1);
 * - otherwise the records and their active links get `retired_at` (`repo.retireSites`). Projects follow after the
 *   links are resolved (`repo.retireProjects`).
 */
async function retireSites(
  deps: SitesStepDeps,
  stored: readonly StoredSiteRecord[],
  listed: ReadonlyMap<string, SourceSite>,
  at: Date,
): Promise<number> {
  const { repo, settings } = deps;
  const sys = deps.connector.sourceSystem;
  const active = stored.filter((s) => !s.retiredAt);
  const missing = active.filter((s) => !listed.has(s.externalId));
  if (missing.length === 0) return 0;
  const maxPerRun = settings.retireMaxSitesPerRun;
  const block = (wouldRetire: number, reason: (typeof SITE_RETIRE_BLOCKED_REASONS)[number]): 0 => {
    deps.walk.blocked = true;
    deps.warn({ code: 'site_retire_blocked', wouldRetire, maxPerRun, reason });
    return 0;
  };
  if (listed.size === 0) {
    return block(missing.length, 'empty_walk');
  }
  // This walk is miss number 1; the other N-1 come from earlier runs with a complete site walk.
  const needed = Math.max(1, deps.retireAfterMisses);
  const baseline =
    needed === 1 ? deps.startedAt : await repo.loadSiteRetireBaseline(sys, needed - 1);
  if (!baseline) return 0; // fewer earlier complete site walks on record: nothing is due yet
  const due = missing.filter((s) => s.lastSeenAt < baseline);
  if (due.length === 0) return 0;
  if (due.length > maxPerRun) {
    return block(due.length, 'over_cap');
  }
  // A listed site counts as "still there" only if it was seen together with the due sites before they went missing
  // (first seen no later than the earliest last sighting of a due site; `<=` because sites inserted in one run share
  // `at`). Security review L1: walks that list only ids that appeared after the due sites went missing say nothing
  // trustworthy about which known site is gone, so they retire nothing (`no_overlap`) on every run. The anchor is the
  // due sites, never the moving baseline: with the baseline, a new id would count as known one run later.
  let missSince = Number.POSITIVE_INFINITY;
  for (const s of due) missSince = Math.min(missSince, s.lastSeenAt.getTime());
  const knownListed = active.filter(
    (s) => listed.has(s.externalId) && s.firstSeenAt.getTime() <= missSince,
  ).length;
  if (knownListed === 0) {
    return block(due.length, 'no_overlap');
  }
  // Known active sites left after this run: the listed ones plus the missing ones that are not due yet. Belt and
  // braces: after the `no_overlap` stop this is at least 1, but the last-site rule must not depend on that.
  const activeAfter = knownListed + (missing.length - due.length);
  if (activeAfter === 0) {
    return block(due.length, 'last_site');
  }
  deps.signal?.throwIfAborted();
  // The store re-checks the miss rule on each row (`last_seen_at` before the baseline, L2).
  return repo.retireSites(
    sys,
    due.map((s) => s.externalId),
    at,
    baseline,
  );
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

/**
 * The sites of one run to resolve (ADR 0012 amendment D21-06): every site the site list gave, then every site an
 * asset names. One name per id: the site list's, then the one it gave last while its record is active (a walk that
 * failed or was incomplete must not make a name go back and forth), then the asset's. When the site list is refused or
 * switched off the asset list alone names the sites, as before D21-06. A retired record only marks the site (Q102).
 */
function sitesToResolve(
  assets: Iterable<SourceAsset>,
  listed: ReadonlyMap<string, SourceSite>,
  records: readonly StoredSiteRecord[],
  state: CatalogueSitesDetails['state'] | undefined,
): Map<string, ReportedSite> {
  const recordBy = new Map(records.map((r) => [r.externalId, r]));
  const useRecordNames = state === 'read' || state === 'failed';
  const sites = new Map<string, ReportedSite>();
  const start = (externalId: string, name: string | null): ReportedSite => {
    const record = recordBy.get(externalId);
    const stored = useRecordNames && record && !record.retiredAt ? record.name : null;
    return {
      externalId,
      name: name ?? stored,
      ...(record?.retiredAt ? { recordRetired: true } : {}),
    };
  };
  for (const s of listed.values()) {
    sites.set(s.externalId, {
      ...start(s.externalId, s.name ?? null),
      listed: listedFieldsOf(s),
    });
  }
  for (const a of assets) {
    const site = siteOf(a);
    if (!site) continue;
    let known = sites.get(site.externalId);
    if (!known) {
      known = start(site.externalId, null);
      sites.set(site.externalId, known);
    }
    known.name ??= site.name;
  }
  return sites;
}

function listedFieldsOf(s: SourceSite): ListedSiteFields {
  const position = s.latitude !== undefined && s.longitude !== undefined;
  return {
    siteTypeId: s.siteTypeId ?? null,
    siteTypeName: s.siteTypeName ?? null,
    latitude: position ? s.latitude! : null,
    longitude: position ? s.longitude! : null,
  };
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
