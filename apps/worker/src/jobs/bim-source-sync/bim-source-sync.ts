import { randomUUID } from 'node:crypto';
import type {
  RequestBudgetSnapshot,
  SourceModelItem,
  SourceModelItemPage,
  SourceModelProject,
  SourceModelProjectRef,
  SourceModelVersion,
  SourceModelVersionList,
} from '@nexus/connectors-core';
import type {
  BimSourceItemWorkerInsert,
  BimSourceItemWorkerUpdate,
  BimSourceProjectWorkerInsert,
  BimSourceProjectWorkerUpdate,
  BimSourceVersionWorkerInsert,
  BimSourceVersionWorkerUpdate,
  Database,
} from '@nexus/db';
import {
  BIM_SOURCE_SYNC_JOB,
  type BimSourceSyncDetails,
  type BimSourceSyncWarning,
} from '@nexus/shared';
import type { JobRunContext } from '../../common/job-runner.js';
import { latestWalkSlot, loadBimSourceSettings } from './bim-source-settings.js';
import type {
  BimSourceStepContext,
  BimSourceSyncStep,
  BimSourceSyncSteps,
  ModelSource,
} from './bim-source-steps.js';
import {
  BimSourceStore,
  type BimSourceCursor,
  type DueSourceProject,
  type StoredSourceItem,
  type StoredSourceProject,
  type StoredSourceVersion,
  type TrackedSourceFile,
  type UpdateOf,
} from './bim-source-store.js';

/**
 * One run of `bim-source-sync` (P2-28; docs/proposals/phase2/05-architecture.md sections 7.2, 8.6a and 9.8a): the
 * worker copies what the model source lists into the catalogue. Source-neutral: it sees only the
 * `ModelSourceConnector` interface.
 *
 * TWO RHYTHMS in one job. The job runs every `bim.source_poll_minutes`; each run does what is due:
 *   - once a day, from `bim.source_walk_hour_local` (Asia/Dubai): the project list, then the folder walk of every
 *     live project. A walk is also due at once when `walk_requested_at` is set, and for a project never walked;
 *   - every run: the version list of every tracked file.
 * Between them run the steps of other tasks (`bim-source-steps.ts`).
 *
 * WHAT IS KEPT AND WHAT IS RETIRED
 *   - Every page is written as it arrives, so a run that is cut keeps what it read.
 *   - A row is counted as missed only after a COMPLETE read that should have listed it: the whole project list,
 *     the whole folder walk of its project, the whole version list of its file. A read that was cut, failed, hit
 *     the depth limit or dropped a row counts nothing: A PARTIAL WALK RETIRES NOTHING.
 *   - A complete read that comes back EMPTY counts nothing either (the rule of sites, Q131): a lost permission
 *     looks like that, and it must not empty the catalogue.
 *   - A row is retired when it was missed `catalogue.retire_after_misses` times in a row. Listed again, it is live
 *     again. Nothing is deleted (hard rule 8).
 *   - A row that did not change is not written: the same run twice changes nothing.
 *
 * WHEN A RUN STOPS EARLY
 *   - The connector's request budget refused a call (`RequestBudgetExceededError`): that PART stops (the walks, or
 *     the version lists). The other parts still run, and the part goes on at the next run: a walk that was cut is
 *     not recorded as done, and the version poll remembers where it stopped.
 *   - The maximum run time was reached: every part stops, the run is recorded as `partial`.
 *   - The leader lock was lost or the worker shuts down: the run stops at once and writes nothing more.
 *   - One project's walk or one file's version list failed: it is counted, and the run goes on with the next one.
 *     A failed walk is recorded as walked (not complete), so it is tried again at the next daily slot, not at
 *     every run.
 *
 * The number of calls depends on the source's projects and tracked files only, never on users (hard rule 4).
 * No name or email of a person is read or stored: the connector drops them.
 */

export interface BimSourceSyncMemory {
  /** True once the budget snapshot of the process before this one was given back (once per process). */
  budgetRestored: boolean;
}

export interface BimSourceSyncDeps {
  db: Database;
  source: ModelSource;
  steps?: BimSourceSyncSteps;
  /** Kept by the caller for the life of the process. */
  memory: BimSourceSyncMemory;
  /** The clock. For tests. */
  now?: () => Date;
  /** An error the run went on from (a walk, a version list, a step). `where` is a fixed word. */
  onError?: (where: string, error: unknown) => void;
}

export interface BimSourceSyncOutcome {
  status: 'ok' | 'partial';
  details: BimSourceSyncDetails;
}

type Part = 'projects' | 'walks' | 'versions' | 'steps';
type Stop = 'budget' | 'time_limit' | 'cancelled';

/** The limits of the catalogue columns (migration 0031): a row beyond them is dropped and counted, never cut. */
const MAX_ID = 500;
const MAX_NAME = 500;
const MAX_PATH = 4000;
const MAX_FILE_TYPE = 32;
const MAX_REGION = 100;
const MAX_AUTHORING = 100;
const MAX_INT4 = 2_147_483_647;

const textWithin = (value: unknown, max: number): value is string =>
  typeof value === 'string' && value.length >= 1 && value.length <= max;
const optionalText = (value: string | undefined, max: number): string | null =>
  textWithin(value, max) ? value : null;
const versionNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= MAX_INT4;

/** Why a run must stop what it is doing, or undefined for an error it can go on from. */
function stopOf(error: unknown, ctx: JobRunContext): Stop | undefined {
  if (ctx.signal.aborted) return ctx.timedOut ? 'time_limit' : 'cancelled';
  if (error instanceof Error && error.name === 'RequestBudgetExceededError') return 'budget';
  return undefined;
}

/**
 * Reads a walk page by page, each `next()` as one call with the job's timeout. Stops after the page that says it
 * is the last. The connector is told the walk is over, without waiting for it: one that hangs must not hang the job.
 */
async function readPages<T extends { last: boolean }>(
  pages: AsyncIterable<T>,
  ctx: JobRunContext,
  onPage: (page: T) => Promise<void>,
): Promise<void> {
  const iterator = pages[Symbol.asyncIterator]();
  try {
    for (;;) {
      const next = await ctx.call(() => iterator.next());
      if (next.done) return;
      await onPage(next.value);
      if (next.value.last) return;
    }
  } finally {
    void Promise.resolve()
      .then(() => iterator.return?.())
      .catch(() => {});
  }
}

const written = (): {
  seen: number;
  inserted: number;
  updated: number;
  retired: number;
  revived: number;
} => ({
  seen: 0,
  inserted: 0,
  updated: 0,
  retired: 0,
  revived: 0,
});

export async function runBimSourceSync(
  deps: BimSourceSyncDeps,
  ctx: JobRunContext,
): Promise<BimSourceSyncOutcome> {
  const { connector, budget } = deps.source;
  const now = deps.now ?? ((): Date => new Date());
  const startedAt = now();
  /** Bound to the run's signal: no write starts after the leader lock is lost or the time is up. */
  const store = new BimSourceStore(deps.db, connector.sourceSystem, ctx.signal);
  /** For the last bookkeeping of a run whose time is up (its signal has aborted). */
  const closing = new BimSourceStore(deps.db, connector.sourceSystem);

  const settings = await loadBimSourceSettings(deps.db);
  const retireAfter = settings.retireAfterMisses;
  if (budget) {
    if (!deps.memory.budgetRestored) {
      const snapshot = await store.loadBudgetSnapshot();
      if (snapshot !== undefined) budget.restore(snapshot as RequestBudgetSnapshot);
      deps.memory.budgetRestored = true;
    }
    budget.setShare(settings.budgetShare);
  }
  const cursorBefore = await store.loadCursor();
  const cursor: BimSourceCursor = { ...cursorBefore };

  const details: BimSourceSyncDetails = {
    job: BIM_SOURCE_SYNC_JOB,
    projects: { ...written(), listed: false, complete: false },
    walks: { ...written(), due: 0, done: 0, complete: 0, left: 0 },
    versions: { ...written(), files: 0, read: 0, left: 0 },
    steps: [],
    calls: 0,
    warnings: [],
  };
  const warnings: BimSourceSyncWarning[] = [];
  const counts = { invalidRows: 0, walksIncomplete: 0, versionsFailed: 0 };
  const emptyReads: Record<Part, number> = { projects: 0, walks: 0, versions: 0, steps: 0 };
  /** Set when the run's time is up: no later part starts. */
  let timeUp = false;

  /** Records why a part stopped. A cancelled run throws: it writes nothing more. */
  const stopped = (stop: Stop, part: Part, error: unknown): void => {
    if (stop === 'cancelled') throw error;
    if (stop === 'time_limit') timeUp = true;
    warnings.push({ code: stop, part });
  };
  /** True when the run must not start another unit of work. Records the reason once. */
  const mustStop = (part: Part): boolean => {
    if (timeUp) return true;
    if (!ctx.signal.aborted) return false;
    stopped(ctx.timedOut ? 'time_limit' : 'cancelled', part, ctx.signal.reason);
    return true;
  };

  if (settings.invalid.length > 0) {
    const keys = settings.invalid.filter((k) => k !== 'catalogue.retire_after_misses');
    if (keys.length > 0) warnings.push({ code: 'settings_invalid', keys });
    if (retireAfter === null) warnings.push({ code: 'retire_disabled' });
  }

  // ---- 1. the project list (daily) -------------------------------------------------------------------------

  const slot = new Date(latestWalkSlot(startedAt.getTime(), settings.walkHourLocal));
  const listDue =
    cursor.projectsListedAt === undefined || Date.parse(cursor.projectsListedAt) < slot.getTime();

  const listProjects = async (): Promise<void> => {
    const stored = new Map<string, StoredSourceProject>(
      (await store.loadProjects()).map((p) => [p.external_id, p]),
    );
    const liveBefore = [...stored.values()].filter((p) => p.retired_at === null).length;
    const seen = new Set<string>();
    let reachedLast = false;
    let complete = false;
    let invalid = 0;
    await readPages(connector.listProjects({ signal: ctx.signal }), ctx, async (page) => {
      details.calls += page.attempts;
      invalid += page.invalidRows;
      const inserts: BimSourceProjectWorkerInsert[] = [];
      const updates: UpdateOf<BimSourceProjectWorkerUpdate>[] = [];
      for (const project of page.projects) {
        if (!validProject(project)) {
          invalid += 1;
          continue;
        }
        const want = {
          hub_external_id: project.hubExternalId,
          hub_name: optionalText(project.hubName, MAX_NAME),
          name: project.name,
          region: optionalText(project.region, MAX_REGION),
        };
        const known = stored.get(project.externalId);
        if (!known) {
          const id = randomUUID();
          inserts.push({
            id,
            source_system: connector.sourceSystem,
            external_id: project.externalId,
            ...want,
          });
          stored.set(project.externalId, {
            id,
            external_id: project.externalId,
            ...want,
            missed_reads: 0,
            retired_at: null,
          });
          seen.add(id);
          details.projects.seen += 1;
          details.projects.inserted += 1;
          continue;
        }
        if (!seen.has(known.id)) details.projects.seen += 1;
        seen.add(known.id);
        const set: BimSourceProjectWorkerUpdate = {};
        if (known.hub_external_id !== want.hub_external_id)
          set.hub_external_id = want.hub_external_id;
        if (known.hub_name !== want.hub_name) set.hub_name = want.hub_name;
        if (known.name !== want.name) set.name = want.name;
        if (known.region !== want.region) set.region = want.region;
        const revived = known.retired_at !== null;
        if (revived) set.retired_at = null;
        if (known.missed_reads !== 0) set.missed_reads = 0;
        if (Object.keys(set).length === 0) continue;
        updates.push({ id: known.id, set });
        Object.assign(known, want, { missed_reads: 0, retired_at: null });
        if (revived) details.projects.revived += 1;
        else details.projects.updated += 1;
      }
      await store.writeProjects(inserts, updates);
      if (page.last) {
        reachedLast = true;
        complete = page.complete;
      }
    });
    counts.invalidRows += invalid;
    if (!reachedLast) {
      warnings.push({ code: 'projects_incomplete' });
      return;
    }
    cursor.projectsListedAt = startedAt.toISOString();
    details.projects.listed = true;
    details.projects.complete = complete && invalid === 0;
    if (!details.projects.complete) {
      warnings.push({ code: 'projects_incomplete' });
    } else if (seen.size === 0) {
      if (liveBefore > 0) emptyReads.projects += 1;
    } else if (retireAfter !== null) {
      details.projects.retired = await store.missProjects([...seen], retireAfter, startedAt);
    }
  };

  if (listDue && !mustStop('projects')) {
    try {
      await listProjects();
    } catch (error) {
      const stop = stopOf(error, ctx);
      if (stop) stopped(stop, 'projects', error);
      else {
        // The list failed part way: what was read is kept, nothing is counted as missed, and it is due again.
        deps.onError?.('projects', error);
        warnings.push({ code: 'projects_incomplete' });
      }
    }
  }

  // ---- 2. the folder walks (daily, or when asked) ----------------------------------------------------------

  const walkProject = async (
    project: DueSourceProject,
  ): Promise<'complete' | 'incomplete' | 'failed'> => {
    const walkStartedAt = now();
    const stored = new Map<string, StoredSourceItem>(
      (await store.loadItems(project.id)).map((i) => [i.external_id, i]),
    );
    const liveBefore = [...stored.values()].filter((i) => i.retired_at === null).length;
    const seen = new Set<string>();
    let last: SourceModelItemPage | undefined;
    let invalid = 0;
    const ref: SourceModelProjectRef = {
      externalId: project.external_id,
      hubExternalId: project.hub_external_id,
      ...(project.region !== null ? { region: project.region } : {}),
    };
    try {
      await readPages(
        connector.walkFolders(ref, undefined, {
          signal: ctx.signal,
          maxDepth: settings.maxDepth,
          fileTypes: settings.fileTypes,
        }),
        ctx,
        async (page) => {
          details.calls += page.attempts;
          invalid += page.invalidRows;
          const inserts: BimSourceItemWorkerInsert[] = [];
          const updates: UpdateOf<BimSourceItemWorkerUpdate>[] = [];
          for (const item of page.items) {
            // A parent comes before its children, so it is known by now. A top folder has none.
            const parent =
              item.parentExternalId === undefined ? null : stored.get(item.parentExternalId);
            const known = stored.get(item.externalId);
            if (
              !validItem(item) ||
              parent === undefined ||
              (parent !== null && parent.kind !== 'folder') ||
              (known !== undefined && known.kind !== item.kind)
            ) {
              invalid += 1;
              continue;
            }
            const isFile = item.kind === 'file';
            const latest =
              isFile && versionNumber(item.latestVersionNo) ? item.latestVersionNo : undefined;
            const want = {
              parent_id: parent?.id ?? null,
              name: item.name,
              path: item.path,
              file_type: isFile ? optionalText(item.fileType, MAX_FILE_TYPE) : null,
            };
            if (!known) {
              const id = randomUUID();
              inserts.push({
                id,
                source_project_id: project.id,
                external_id: item.externalId,
                kind: item.kind,
                ...want,
                latest_version_no: latest ?? null,
              });
              stored.set(item.externalId, {
                id,
                external_id: item.externalId,
                kind: item.kind,
                ...want,
                latest_version_no: latest ?? null,
                missed_reads: 0,
                retired_at: null,
              });
              seen.add(id);
              details.walks.seen += 1;
              details.walks.inserted += 1;
              continue;
            }
            if (!seen.has(known.id)) details.walks.seen += 1;
            seen.add(known.id);
            const set: BimSourceItemWorkerUpdate = {};
            // A moved file keeps its id: only the folder above and the path change.
            if (known.parent_id !== want.parent_id) set.parent_id = want.parent_id;
            if (known.name !== want.name) set.name = want.name;
            if (known.path !== want.path) set.path = want.path;
            if (known.file_type !== want.file_type) set.file_type = want.file_type;
            // The newest version is moved on only by a listing that carries it.
            if (latest !== undefined && known.latest_version_no !== latest)
              set.latest_version_no = latest;
            const revived = known.retired_at !== null;
            if (revived) set.retired_at = null;
            if (known.missed_reads !== 0) set.missed_reads = 0;
            if (Object.keys(set).length === 0) continue;
            updates.push({ id: known.id, set });
            Object.assign(known, want, { missed_reads: 0, retired_at: null });
            if (latest !== undefined) known.latest_version_no = latest;
            if (revived) details.walks.revived += 1;
            else details.walks.updated += 1;
          }
          await store.writeItems(inserts, updates);
          if (page.last) last = page;
        },
      );
    } catch (error) {
      counts.invalidRows += invalid;
      if (stopOf(error, ctx)) throw error;
      deps.onError?.('walk', error);
      await store.finishWalk(project.id, walkStartedAt, false);
      return 'failed';
    }
    counts.invalidRows += invalid;
    const complete = last?.complete === true && invalid === 0;
    if (complete) {
      if (seen.size === 0) {
        if (liveBefore > 0) emptyReads.walks += 1;
      } else if (retireAfter !== null) {
        details.walks.retired += await store.missItems(
          project.id,
          [...seen],
          settings.fileTypes,
          retireAfter,
          startedAt,
        );
      }
    }
    await store.finishWalk(project.id, walkStartedAt, complete);
    return complete ? 'complete' : 'incomplete';
  };

  if (!mustStop('walks')) {
    const due = await store.dueProjects(slot);
    details.walks.due = due.length;
    let ended = 0;
    for (const project of due) {
      if (mustStop('walks')) break;
      try {
        const result = await walkProject(project);
        ended += 1;
        if (result !== 'failed') details.walks.done += 1;
        if (result === 'complete') details.walks.complete += 1;
        else counts.walksIncomplete += 1;
      } catch (error) {
        const stop = stopOf(error, ctx);
        if (!stop) throw error;
        // Cut: the walk is not recorded, so this project is first in line at the next run.
        stopped(stop, 'walks', error);
        break;
      }
    }
    details.walks.left = due.length - ended;
  }

  // ---- 3 and 5. the steps of other tasks -------------------------------------------------------------------

  const stepContext: BimSourceStepContext = {
    db: deps.db,
    connector,
    sourceSystem: connector.sourceSystem,
    run: ctx,
    settings,
    startedAt,
  };
  const runStep = async (step: BimSourceSyncStep): Promise<void> => {
    if (mustStop('steps')) {
      details.steps.push({ name: step.name, status: 'skipped', read: 0, written: 0 });
      return;
    }
    try {
      const result = await step.run(stepContext);
      details.calls += result.calls ?? 0;
      details.steps.push({
        name: step.name,
        status: result.cut ? 'cut' : 'ok',
        read: result.read,
        written: result.written,
      });
    } catch (error) {
      const stop = stopOf(error, ctx);
      if (stop) {
        stopped(stop, 'steps', error);
        details.steps.push({ name: step.name, status: 'cut', read: 0, written: 0 });
        return;
      }
      deps.onError?.('step', error);
      warnings.push({ code: 'step_failed', step: step.name });
      details.steps.push({ name: step.name, status: 'failed', read: 0, written: 0 });
    }
  };

  if (deps.steps?.markTracked) await runStep(deps.steps.markTracked);

  // ---- 4. the version lists of the tracked files (every run) -----------------------------------------------

  const applyVersions = async (
    file: TrackedSourceFile,
    list: SourceModelVersionList,
  ): Promise<void> => {
    const stored = new Map<string, StoredSourceVersion>(
      (await store.loadVersions(file.id)).map((v) => [v.external_id, v]),
    );
    const liveBefore = [...stored.values()].filter((v) => v.retired_at === null).length;
    const seen = new Set<string>();
    let invalid = list.skippedInvalid;
    let newest = 0;
    const inserts: BimSourceVersionWorkerInsert[] = [];
    const updates: UpdateOf<BimSourceVersionWorkerUpdate>[] = [];
    for (const version of list.versions) {
      if (!textWithin(version.externalId, MAX_ID) || !versionNumber(version.versionNo)) {
        invalid += 1;
        continue;
      }
      newest = Math.max(newest, version.versionNo);
      const reported = reportedVersion(version);
      const known = stored.get(version.externalId);
      if (!known) {
        const id = randomUUID();
        inserts.push({
          id,
          source_item_id: file.id,
          external_id: version.externalId,
          version_no: version.versionNo,
          source_created_at: reported.source_created_at ?? null,
          size_bytes: reported.size_bytes ?? null,
          authoring_version: reported.authoring_version ?? null,
          has_derivative: reported.has_derivative ?? null,
        });
        stored.set(version.externalId, {
          id,
          external_id: version.externalId,
          version_no: version.versionNo,
          source_created_at: reported.source_created_at ?? null,
          size_bytes: reported.size_bytes ?? null,
          authoring_version: reported.authoring_version ?? null,
          has_derivative: reported.has_derivative ?? null,
          missed_reads: 0,
          retired_at: null,
        });
        seen.add(id);
        details.versions.seen += 1;
        details.versions.inserted += 1;
        continue;
      }
      if (!seen.has(known.id)) details.versions.seen += 1;
      seen.add(known.id);
      // A value the listing does not carry is left as stored: an absent field is not "none".
      const set: BimSourceVersionWorkerUpdate = {};
      if (known.version_no !== version.versionNo) set.version_no = version.versionNo;
      if (
        reported.source_created_at !== undefined &&
        known.source_created_at?.getTime() !== reported.source_created_at.getTime()
      )
        set.source_created_at = reported.source_created_at;
      if (reported.size_bytes !== undefined && known.size_bytes !== reported.size_bytes)
        set.size_bytes = reported.size_bytes;
      if (
        reported.authoring_version !== undefined &&
        known.authoring_version !== reported.authoring_version
      )
        set.authoring_version = reported.authoring_version;
      if (reported.has_derivative !== undefined && known.has_derivative !== reported.has_derivative)
        set.has_derivative = reported.has_derivative;
      const revived = known.retired_at !== null;
      if (revived) set.retired_at = null;
      if (known.missed_reads !== 0) set.missed_reads = 0;
      if (Object.keys(set).length === 0) continue;
      updates.push({ id: known.id, set });
      if (revived) details.versions.revived += 1;
      else details.versions.updated += 1;
    }
    counts.invalidRows += invalid;
    // Only a clean list (no row dropped) that holds something says which versions exist.
    const clean = invalid === 0 && seen.size > 0;
    if (invalid === 0 && seen.size === 0 && liveBefore > 0) emptyReads.versions += 1;
    details.versions.retired += await store.writeVersions(
      file.id,
      inserts,
      updates,
      clean && retireAfter !== null
        ? { seenIds: [...seen], retireAfter, at: startedAt }
        : undefined,
      clean && newest !== file.latest_version_no ? newest : undefined,
    );
  };

  if (!mustStop('versions')) {
    const files = await store.trackedFiles();
    details.versions.files = files.length;
    // Go on after the file the last cut run finished, and wrap round: no file waits for ever.
    const after = cursor.versionsAfter;
    const from =
      after === undefined
        ? 0
        : Math.max(
            0,
            files.findIndex((f) => f.id > after),
          );
    const order = [...files.slice(from), ...files.slice(0, from)];
    let ended = 0;
    let lastDone: string | undefined;
    let cut = false;
    for (const file of order) {
      if (mustStop('versions')) {
        cut = true;
        break;
      }
      let list: SourceModelVersionList;
      try {
        list = await ctx.call((signal) =>
          connector.listVersions(
            {
              externalId: file.external_id,
              project: {
                externalId: file.project_external_id,
                hubExternalId: file.hub_external_id,
                ...(file.region !== null ? { region: file.region } : {}),
              },
            },
            { signal },
          ),
        );
      } catch (error) {
        const stop = stopOf(error, ctx);
        if (stop) {
          stopped(stop, 'versions', error);
          cut = true;
          break;
        }
        deps.onError?.('versions', error);
        counts.versionsFailed += 1;
        ended += 1;
        lastDone = file.id;
        continue;
      }
      details.calls += 1;
      await applyVersions(file, list);
      details.versions.read += 1;
      ended += 1;
      lastDone = file.id;
    }
    details.versions.left = files.length - ended;
    if (!cut) delete cursor.versionsAfter;
    else if (lastDone !== undefined) cursor.versionsAfter = lastDone;
  }

  for (const step of deps.steps?.afterVersions ?? []) await runStep(step);

  // ---- the run's own record --------------------------------------------------------------------------------

  // A cancelled run (leader lock lost, shutdown) writes nothing more. A run whose time is up still records itself.
  if (ctx.signal.aborted && !ctx.timedOut) throw ctx.signal.reason;

  for (const part of ['projects', 'walks', 'versions'] as const) {
    if (emptyReads[part] > 0) warnings.push({ code: 'empty_read', part, count: emptyReads[part] });
  }
  if (counts.walksIncomplete > 0)
    warnings.push({ code: 'walks_incomplete', count: counts.walksIncomplete });
  if (counts.invalidRows > 0) warnings.push({ code: 'invalid_rows', count: counts.invalidRows });
  if (counts.versionsFailed > 0)
    warnings.push({ code: 'versions_failed', count: counts.versionsFailed });
  details.warnings = dedupe(warnings).slice(0, 30);
  const status = details.warnings.length > 0 ? 'partial' : 'ok';

  const finishedAt = now();
  if (JSON.stringify(cursor) !== JSON.stringify(cursorBefore)) {
    await closing.saveCursor(cursor, finishedAt);
  }
  if (budget && details.calls > 0) await closing.saveBudgetSnapshot(budget.snapshot(), finishedAt);
  const part = (p: {
    seen: number;
    inserted: number;
    updated: number;
    retired: number;
    revived: number;
  }) => p.inserted + p.updated + p.retired + p.revived;
  await closing.writeSyncRun({
    startedAt,
    finishedAt,
    status,
    itemsRead:
      details.projects.seen +
      details.walks.seen +
      details.versions.seen +
      details.steps.reduce((sum, s) => sum + s.read, 0),
    itemsWritten:
      part(details.projects) +
      part(details.walks) +
      part(details.versions) +
      details.steps.reduce((sum, s) => sum + s.written, 0),
    apiCalls: details.calls,
    details,
  });
  return { status, details };
}

function dedupe(warnings: readonly BimSourceSyncWarning[]): BimSourceSyncWarning[] {
  const seen = new Set<string>();
  return warnings.filter((w) => {
    const key = JSON.stringify(w);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function validProject(project: SourceModelProject): boolean {
  return (
    textWithin(project.externalId, MAX_ID) &&
    textWithin(project.hubExternalId, MAX_ID) &&
    textWithin(project.name, MAX_NAME)
  );
}

function validItem(item: SourceModelItem): boolean {
  return (
    (item.kind === 'folder' || item.kind === 'file') &&
    textWithin(item.externalId, MAX_ID) &&
    textWithin(item.name, MAX_NAME) &&
    textWithin(item.path, MAX_PATH)
  );
}

/**
 * What a version listing carries, in the form it is stored. A field that is absent or unusable is left out: it is
 * never replaced by a guess.
 */
function reportedVersion(version: SourceModelVersion): {
  source_created_at?: Date;
  size_bytes?: string;
  authoring_version?: string;
  has_derivative?: boolean;
} {
  const created = version.sourceCreatedAt;
  const size = version.sizeBytes;
  return {
    ...(created instanceof Date && !Number.isNaN(created.getTime())
      ? { source_created_at: created }
      : {}),
    ...(typeof size === 'number' && Number.isSafeInteger(size) && size >= 0
      ? { size_bytes: String(size) }
      : {}),
    ...(textWithin(version.authoringVersion, MAX_AUTHORING)
      ? { authoring_version: version.authoringVersion }
      : {}),
    ...(typeof version.hasDerivative === 'boolean'
      ? { has_derivative: version.hasDerivative }
      : {}),
  };
}
