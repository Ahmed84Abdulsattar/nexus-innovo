import { randomUUID } from 'node:crypto';
import type {
  RequestBudgetSnapshot,
  SourceModelHubNotRead,
  SourceModelItem,
  SourceModelItemPage,
  SourceModelProject,
  SourceModelProjectPage,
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
  SYNC_NOT_SHOWN_KINDS,
  SYNC_NOT_SHOWN_MAX,
  SYNC_NOT_SHOWN_NAME_MAX,
  SYNC_NOT_SHOWN_REASONS,
  type BimSourceSyncDetails,
  type BimSourceSyncWarning,
  type SyncNotShownItem,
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
  HUBS_NOT_READ_MAX,
  type BimSourceCursor,
  type BimSourceHubNotRead,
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
 *   - once a day, from `bim.source_walk_hour_local` (Asia/Dubai): the project list;
 *   - the folder walk of every live project that FEEDS A NEXUS PROJECT (Q701: a project that is not linked is never
 *     walked, its link needs only the project list), every `bim.source_linked_walk_hours` (Q524, Q702) and at least
 *     once a day. A walk is also due at once when `walk_requested_at` is set, and for a project never walked;
 *   - every run: the version list of every tracked file.
 * Between them run the steps of other tasks (`bim-source-steps.ts`).
 *
 * THE WALKS GET A SLICE OF THE RUN (Q700): no walk read starts once `WALK_RUN_SHARE` of the run's time is used. A
 * walk stopped there keeps its progress and goes on at the next run, as a cut walk does, and the run goes on with
 * `markTracked`, the version lists and the steps in the time left. So at 500 linked projects, when the folder
 * budget cannot walk them all in one run, the version polls and the model sync still run at every run.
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
 *   - The connector WAITS for room in its request budget, up to about a minute and never longer than the run has
 *     left (`setBudgetWait`). Only when room is further away does it refuse (`RequestBudgetExceededError`): that
 *     PART stops (the walks, or the version lists). The other parts still run, and the part goes on at the next run.
 *   - A WALK THAT IS CUT GOES ON, it does not start again (H1). The run keeps which items the walk listed and
 *     which folders it read to the end (`saveWalkProgress`); the next run reads only the folders that are left. The
 *     walk is complete when every folder it listed was read over all its runs, and only then are misses counted. A
 *     cut project goes behind the other due projects, so one large project never keeps the others from being
 *     walked. A walk that FAILS on a passing fault (`isTransientSourceError`) keeps its progress too, for up to
 *     `WALK_MAX_FAILED_RUNS` failed runs in a row; a permanent error gives it up.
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

/** How long a request may wait for room in the budget: about a minute, and never more than the run has left. */
const BUDGET_WAIT_MS = 60_000;
/** Kept back from the run's time for the last writes of a run. */
const RUN_RESERVE_MS = 5_000;
/**
 * The part of the run's time the folder walks may use (Q700). No walk read starts after it; the rest of the run is
 * for `markTracked`, the version lists and the steps. A read that started before it ends normally, so the walks can
 * overrun it by one read (`CALL_TIMEOUT_MS`); its wait for budget room never reaches past it.
 */
export const WALK_RUN_SHARE = 0.5;

/**
 * The least age, in hours, of a linked project's last walk for it to be behind (Q702): the run adds `walks_behind`
 * and is `partial`. The limit of a run is `walksBehindHours`.
 */
export const WALKS_BEHIND_HOURS = 24;

/**
 * How old a linked project's last walk must be for the walks to be behind (Q702; P2-50c follow-up F1): twice
 * `bim.source_linked_walk_hours` (1 to 168), and never less than a day. Twice the interval on purpose: it shows the
 * folder budget falling behind, not one late walk; a fixed day would make every run partial at a 48 hour interval.
 */
export const walksBehindHours = (linkedWalkHours: number): number =>
  Math.max(WALKS_BEHIND_HOURS, 2 * linkedWalkHours);
/** One read of the source without the wait for budget room (a page with its retries). */
const CALL_TIMEOUT_MS = 30_000;

type Part = 'projects' | 'walks' | 'versions' | 'steps';
/** `walk_share`: the walks used their part of the run (Q700). The walks stop; nothing else does, and it is no warning. */
type Stop = 'budget' | 'time_limit' | 'cancelled' | 'walk_share';

/** Thrown inside a walk when the walks' part of the run is used (Q700). Never leaves the job. */
class WalkShareUsedError extends Error {
  override readonly name = 'WalkShareUsedError';
}

/** The limits of the catalogue columns (migration 0032): a row beyond them is dropped and counted, never cut. */
const MAX_ID = 500;
const MAX_NAME = 500;
const MAX_PATH = 4000;
const MAX_FILE_TYPE = 32;
const MAX_REGION = 100;
const MAX_JOB_NUMBER = 100;
const MAX_AUTHORING = 100;
const MAX_INT4 = 2_147_483_647;

const textWithin = (value: unknown, max: number): value is string =>
  typeof value === 'string' && value.length >= 1 && value.length <= max;
const optionalText = (value: string | undefined, max: number): string | null =>
  textWithin(value, max) ? value : null;
const versionNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= MAX_INT4;

/** A walk that failed on a passing fault keeps its progress for this many runs in a row; the next one gives it up. */
export const WALK_MAX_FAILED_RUNS = 3;

/**
 * Whether a failed read is a PASSING fault: a call that did not answer in time, a 5xx, a rate limit, or the network.
 * Read from what a connector's fixed errors carry (a `code`, an HTTP `status`), the runner's call timeout and
 * Node's network codes; the job knows no vendor. Anything else (a 403, a 404, an answer that cannot be read, a bug)
 * is permanent: trying the same read again would fail the same way.
 */
export function isTransientSourceError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error.name === 'JobCallTimeoutError' || error.name === 'TimeoutError') return true;
  const { code, status } = error as { code?: unknown; status?: unknown };
  if (typeof status === 'number') return status >= 500 || status === 429 || status === 408;
  if (typeof code !== 'string') return false;
  return (
    ['timeout', 'unreachable', 'server', 'rate_limited'].includes(code) ||
    /^(ECONN|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EPIPE|EHOSTUNREACH|ENETUNREACH|UND_ERR_)/.test(code)
  );
}

/**
 * The hubs of the last page of a project list (P2-50c): each one once, its id and name cut to what the cursor keeps,
 * at most `HUBS_NOT_READ_MAX`. Only the fixed reason `region_unknown` exists today.
 */
export function hubsNotReadOf(
  hubs: readonly SourceModelHubNotRead[] | undefined,
): BimSourceHubNotRead[] {
  const out: BimSourceHubNotRead[] = [];
  const seen = new Set<string>();
  for (const hub of hubs ?? []) {
    if (out.length >= HUBS_NOT_READ_MAX) break;
    if (!textWithin(hub.externalId, MAX_ID) || seen.has(hub.externalId)) continue;
    seen.add(hub.externalId);
    out.push({ id: hub.externalId, name: optionalText(hub.name, MAX_NAME) });
  }
  return out;
}

/**
 * The `notShown[]` line of each hub not read: kind `source_hub`, reason `hub_region_unknown`, the hub's own name, or
 * its id when it reports none, so the line always says which hub. No Nexus project: the hub's projects are not known.
 * At most `SOURCE_HUB_LINES_MAX` named lines, then one counted line for the rest (review M2).
 */
export function hubNotShownLines(hubs: readonly BimSourceHubNotRead[]): SyncNotShownItem[] {
  return capSourceHubLines(
    hubs.map((hub) => ({
      kind: 'source_hub',
      projectId: null,
      name: hub.name ?? hub.id,
      reason: 'hub_region_unknown',
    })),
  );
}

/**
 * At most this many named `source_hub` lines in a list (P2-50c review M2): the rest of the hubs not read are one
 * counted `source_hub` line, so the hub lines, always kept, never push out a project's line.
 */
export const SOURCE_HUB_LINES_MAX = 20;

/** A line of a hub the connector did not read (P2-50c, Q692): kept first, ahead of every other line. */
export const isSourceHubLine = (item: SyncNotShownItem): boolean => item.kind === 'source_hub';

/**
 * The hub lines as a list keeps them: the first `SOURCE_HUB_LINES_MAX` named ones, then one counted line (no
 * name, no project) for the rest, named or already counted. Nothing else is touched.
 */
export function capSourceHubLines(lines: readonly SyncNotShownItem[]): SyncNotShownItem[] {
  const named = lines.filter((i) => i.count === undefined);
  const rest =
    Math.max(0, named.length - SOURCE_HUB_LINES_MAX) +
    lines.reduce((sum, i) => sum + (i.count ?? 0), 0);
  return [
    ...named.slice(0, SOURCE_HUB_LINES_MAX),
    ...(rest > 0
      ? [
          {
            kind: 'source_hub' as const,
            projectId: null,
            name: null,
            reason: 'hub_region_unknown' as const,
            count: rest,
          },
        ]
      : []),
  ];
}

/**
 * A counted line with no Nexus project (Q703): it stands for many things no admin can act on one by one (the source
 * projects that match no Nexus project). It goes last, and it is always kept when the list is cut. A counted
 * `source_hub` line is one too, but goes first with the other hub lines (`isSourceHubLine`; P2-50c review M2).
 */
export const isNotShownSummary = (item: SyncNotShownItem): boolean =>
  item.projectId === null && item.count !== undefined;

/**
 * The fixed order of `notShown[]` (Q703): first the lines of the hubs not read (Q692: every project of the hub is
 * missing, so they say the most; P2-50c review M2), then the lines of linked projects (what an admin of a project
 * can act on), then the other named lines, then the counted lines with no project; in each, by kind and reason (the order of
 * the shared lists), then project, then name. The same state gives the same list at every run, and a name longer
 * than the contract allows is cut to it.
 */
export function sortNotShown(items: readonly SyncNotShownItem[]): SyncNotShownItem[] {
  const group = (i: SyncNotShownItem): number =>
    isSourceHubLine(i)
      ? i.count === undefined
        ? 0
        : 1
      : i.projectId !== null
        ? 2
        : isNotShownSummary(i)
          ? 4
          : 3;
  const kind = (i: SyncNotShownItem): number => SYNC_NOT_SHOWN_KINDS.indexOf(i.kind);
  const reason = (i: SyncNotShownItem): number => SYNC_NOT_SHOWN_REASONS.indexOf(i.reason);
  const text = (a: string | null, b: string | null): number =>
    (a ?? '') < (b ?? '') ? -1 : (a ?? '') > (b ?? '') ? 1 : 0;
  return items
    .map((i) => ({ ...i, name: i.name === null ? null : i.name.slice(0, SYNC_NOT_SHOWN_NAME_MAX) }))
    .sort(
      (a, b) =>
        group(a) - group(b) ||
        kind(a) - kind(b) ||
        reason(a) - reason(b) ||
        text(a.projectId, b.projectId) ||
        text(a.name, b.name) ||
        (a.count ?? 0) - (b.count ?? 0),
    );
}

/**
 * The list a run stores: the sorted list cut to `SYNC_NOT_SHOWN_MAX` lines. Always kept: the hub lines first (at
 * most `SOURCE_HUB_LINES_MAX` named, then one counted line for the rest; P2-50c review M2) and the counted lines with
 * no project last (Q703). They are few (at most 21, and one per reason), so they never push every project's line out.
 */
export function cutNotShown(sorted: readonly SyncNotShownItem[]): SyncNotShownItem[] {
  const hubs = capSourceHubLines(sorted.filter(isSourceHubLine));
  const summaries = sorted.filter((i) => !isSourceHubLine(i) && isNotShownSummary(i));
  const lines = sorted.filter((i) => !isSourceHubLine(i) && !isNotShownSummary(i));
  const room = Math.max(0, SYNC_NOT_SHOWN_MAX - hubs.length - summaries.length);
  return [...hubs, ...lines.slice(0, room), ...summaries].slice(0, SYNC_NOT_SHOWN_MAX);
}

/** Why a run must stop what it is doing, or undefined for an error it can go on from. */
function stopOf(error: unknown, ctx: JobRunContext): Stop | undefined {
  if (ctx.signal.aborted) return ctx.timedOut ? 'time_limit' : 'cancelled';
  if (error instanceof WalkShareUsedError) return 'walk_share';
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
  callOptions: () => { timeoutMs: number },
): Promise<void> {
  const iterator = pages[Symbol.asyncIterator]();
  try {
    for (;;) {
      const next = await ctx.call(() => iterator.next(), callOptions());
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
  /**
   * The walks stop when the run has this much time left (Q700): `WALK_RUN_SHARE` of the run's time is theirs. Read
   * from the run's own clock (`remainingMs`), as every other limit of the run.
   */
  const walkReserveMs = ctx.remainingMs() * (1 - WALK_RUN_SHARE);
  const walkTimeLeft = (): number => ctx.remainingMs() - walkReserveMs;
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
  /**
   * Before every read of the source: the connector may wait for budget room for about a minute, bounded by what
   * the run has left; the call's own timeout is that wait plus one read.
   */
  const callOptionsWithin = (
    baseTimeoutMs: number,
    leftMs: number,
  ): { timeoutMs: number; budgetWaitMs: number } => {
    const setWait = deps.source.setBudgetWait;
    if (!setWait) return { timeoutMs: baseTimeoutMs, budgetWaitMs: 0 };
    const wait = Math.max(0, Math.min(BUDGET_WAIT_MS, leftMs));
    setWait(wait);
    return { timeoutMs: baseTimeoutMs + wait, budgetWaitMs: wait };
  };
  const callOptions = (
    baseTimeoutMs: number = CALL_TIMEOUT_MS,
  ): { timeoutMs: number; budgetWaitMs: number } =>
    callOptionsWithin(baseTimeoutMs, ctx.remainingMs() - RUN_RESERVE_MS);
  /** A walk read: its wait for budget room never reaches past the walks' part of the run (Q700). */
  const walkCallOptions = (): { timeoutMs: number; budgetWaitMs: number } =>
    callOptionsWithin(
      CALL_TIMEOUT_MS,
      Math.min(ctx.remainingMs() - RUN_RESERVE_MS, walkTimeLeft()),
    );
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
    // The walks' part of the run is used (Q700): planned, not a fault. `walks.left` says what waits.
    if (stop === 'walk_share') return;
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
  // P2-OSS: a source whose listing is cheap lists (and walks, below) at every run (`ModelSource.readEveryRun`).
  const everyRun = deps.source.readEveryRun === true;
  const listDue =
    everyRun ||
    cursor.projectsListedAt === undefined ||
    Date.parse(cursor.projectsListedAt) < slot.getTime();

  const listProjects = async (): Promise<void> => {
    const stored = new Map<string, StoredSourceProject>(
      (await store.loadProjects()).map((p) => [p.external_id, p]),
    );
    const liveBefore = [...stored.values()].filter((p) => p.retired_at === null).length;
    const seen = new Set<string>();
    /**
     * Projects whose code this list reports differently from the stored one (another valid code, or none): the
     * value it reported. Counted as a miss only when the whole list was complete (review M2).
     */
    const jobNumberMisses = new Map<string, string | null>();
    let reachedLast = false;
    let complete = false;
    let invalid = 0;
    /** The hubs the connector did not read, as its last page names them (P2-50c, Q692). */
    let hubsNotRead: BimSourceHubNotRead[] = [];
    /** The hubs of the valid projects this list gave: each was read (P2-SEC item 11). */
    const listedHubs = new Set<string>();
    const onProjectPage = async (page: SourceModelProjectPage): Promise<void> => {
      details.calls += page.attempts;
      invalid += page.invalidRows;
      const inserts: BimSourceProjectWorkerInsert[] = [];
      const updates: UpdateOf<BimSourceProjectWorkerUpdate>[] = [];
      for (const project of page.projects) {
        if (!validProject(project)) {
          invalid += 1;
          continue;
        }
        listedHubs.add(project.hubExternalId);
        const want = {
          hub_external_id: project.hubExternalId,
          hub_name: optionalText(project.hubName, MAX_NAME),
          name: project.name,
          region: optionalText(project.region, MAX_REGION),
        };
        // The key a project is linked by (P2-50, Q490). Missing, too long or not plain text: UNKNOWN, not "none".
        const jobNumber = validJobNumber(project.jobNumber);
        const known = stored.get(project.externalId);
        if (!known) {
          const id = randomUUID();
          inserts.push({
            id,
            source_system: connector.sourceSystem,
            external_id: project.externalId,
            ...want,
            job_number: jobNumber ?? null,
          });
          stored.set(project.externalId, {
            id,
            external_id: project.externalId,
            ...want,
            job_number: jobNumber ?? null,
            job_number_misses: 0,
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
        // A link is never lost on one read (review M2). A code where none was stored is taken at once; the stored
        // code read again resets the miss count; another code, or none, is a miss, counted after the list (below).
        if (jobNumber !== undefined && known.job_number === null) {
          set.job_number = jobNumber;
          known.job_number = jobNumber;
        } else if (jobNumber === known.job_number) {
          if (known.job_number_misses !== 0) {
            set.job_number_misses = 0;
            known.job_number_misses = 0;
          }
          jobNumberMisses.delete(known.id);
        } else if (known.job_number !== null) {
          jobNumberMisses.set(known.id, jobNumber ?? null);
        }
        const revived = known.retired_at !== null;
        if (revived) {
          // Listed again: live again, and its tree (retired with it) is read at once, which revives what is there.
          set.retired_at = null;
          set.walk_requested_at = startedAt;
        }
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
        hubsNotRead = hubsNotReadOf(page.hubsNotRead);
      }
    };
    await readPages(
      connector.listProjects({ signal: ctx.signal }),
      ctx,
      onProjectPage,
      callOptions,
    );
    counts.invalidRows += invalid;
    if (!reachedLast) {
      warnings.push({ code: 'projects_incomplete' });
      return;
    }
    cursor.projectsListedAt = startedAt.toISOString();
    // The list is read once a day: what it says of the hubs it could not read is kept for the runs in between
    // (P2-50c, Q692). A list that names hubs replaces the stored ones; only a complete list clears them. A list that
    // names none and is not complete (a page failed, a row was invalid) says nothing of the hubs it did not list:
    // they stay. But a hub with a project in this list WAS read (P2-SEC item 11): the contract forbids listing a
    // project of a hub not read, so such a hub is dropped from the stored ones.
    if (hubsNotRead.length > 0) cursor.hubsNotRead = hubsNotRead;
    else if (complete && invalid === 0) delete cursor.hubsNotRead;
    else if (cursor.hubsNotRead) {
      const left = cursor.hubsNotRead.filter((hub) => !listedHubs.has(hub.id));
      if (left.length > 0) cursor.hubsNotRead = left;
      else delete cursor.hubsNotRead;
    }
    details.projects.listed = true;
    // A hub that was not read means its projects were not listed: never a complete list, so nothing is retired
    // (review L2; the connector says the same with `complete: false`).
    details.projects.complete = complete && invalid === 0 && hubsNotRead.length === 0;
    if (!details.projects.complete) {
      warnings.push({ code: 'projects_incomplete' });
    } else if (seen.size === 0) {
      if (liveBefore > 0) emptyReads.projects += 1;
    } else if (retireAfter !== null) {
      details.projects.retired = await store.missProjects([...seen], retireAfter, startedAt);
      // The same rule as for a project that is gone: N complete lists in a row before a code changes.
      details.projects.updated += await store.missJobNumbers(jobNumberMisses, retireAfter);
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

  // ---- the steps of other tasks (2, 4 and 6) ---------------------------------------------------------------

  const stepContext: BimSourceStepContext = {
    db: deps.db,
    connector,
    sourceSystem: connector.sourceSystem,
    run: ctx,
    settings,
    startedAt,
    callOptions,
  };
  /** What the steps could not show (ADR 0026). Undefined: no step of this run made such a list. */
  let notShown: SyncNotShownItem[] | undefined;
  const runStep = async (step: BimSourceSyncStep): Promise<void> => {
    if (mustStop('steps')) {
      details.steps.push({ name: step.name, status: 'skipped', read: 0, written: 0 });
      return;
    }
    try {
      const result = await step.run(stepContext);
      details.calls += result.calls ?? 0;
      if (result.notShown) notShown = [...(notShown ?? []), ...result.notShown];
      if (result.warnings) warnings.push(...result.warnings);
      // A step that is cut makes the run partial (Q705): one that is cut at every run must show on health.
      if (result.cut) {
        warnings.push({
          code: 'step_cut',
          step: step.name,
          reason: result.cutReason ?? (ctx.timedOut ? 'time_limit' : 'budget'),
        });
      }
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

  // ---- 2. the link step: a project linked here is walked in this run (Q701) --------------------------------

  if (deps.steps?.link) await runStep(deps.steps.link);

  // ---- 3. the folder walks (linked projects only; a slice of the run; when asked; a cut walk goes on) -------

  /**
   * One project's walk, or the next part of it. The walk is made of small walks of the connector: first the list of
   * top folders (a walk one level deep), then one walk from each folder that this walk has not read to the end
   * yet. A run that is cut keeps what it finished (`saveWalkProgress`), and the next run starts here again with
   * `project.walk_started_at` set: folders an earlier run read to the end are not asked again, only the folders
   * in them that are still open. Throws when the run must stop (budget, time, cancelled).
   */
  const walkProject = async (
    project: DueSourceProject,
  ): Promise<'complete' | 'incomplete' | 'failed'> => {
    const resumed = project.walk_started_at !== null;
    const walkStartedAt = project.walk_started_at ?? now();
    const items = await store.loadItems(project.id);
    const stored = new Map<string, StoredSourceItem>(items.map((i) => [i.external_id, i]));
    const byId = new Map<string, StoredSourceItem>(items.map((i) => [i.id, i]));
    const liveBefore = items.filter((i) => i.retired_at === null).length;
    /** What earlier runs of THIS walk did: the mark is the walk's start. A mark of another walk means nothing. */
    const marked = (mark: Date | null): boolean =>
      resumed && mark !== null && mark.getTime() === walkStartedAt.getTime();
    const seenBefore = new Set(items.filter((i) => marked(i.walk_seen_at)).map((i) => i.id));
    const listedBefore = new Set(
      items.filter((i) => i.kind === 'folder' && marked(i.walk_listed_at)).map((i) => i.id),
    );
    /** The folders an earlier run listed in a folder it read to the end: where this run goes on. */
    const openBelow = new Map<string, StoredSourceItem[]>();
    for (const item of items) {
      if (item.kind !== 'folder' || item.parent_id === null || !seenBefore.has(item.id)) continue;
      const list = openBelow.get(item.parent_id) ?? [];
      list.push(item);
      openBelow.set(item.parent_id, list);
    }
    /** This run: the items it listed, and the folders it read to the end. */
    const seen = new Set<string>();
    const listed = new Set<string>();
    let invalid = 0;
    let incomplete = false;
    const ref: SourceModelProjectRef = {
      externalId: project.external_id,
      hubExternalId: project.hub_external_id,
      ...(project.region !== null ? { region: project.region } : {}),
    };

    const onPage = async (page: SourceModelItemPage): Promise<void> => {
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
          const row: StoredSourceItem = {
            id,
            external_id: item.externalId,
            kind: item.kind,
            ...want,
            latest_version_no: latest ?? null,
            missed_reads: 0,
            retired_at: null,
            walk_seen_at: null,
            walk_listed_at: null,
          };
          stored.set(item.externalId, row);
          byId.set(id, row);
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
      for (const externalId of page.completedFolders) {
        const folder = stored.get(externalId);
        if (folder?.kind === 'folder') listed.add(folder.id);
      }
    };
    /** One walk of the connector, to its last page. Returns that page. */
    const read = async (
      from: StoredSourceItem | undefined,
      maxDepth: number,
    ): Promise<SourceModelItemPage | undefined> => {
      let last: SourceModelItemPage | undefined;
      await readPages(
        connector.walkFolders(
          ref,
          from ? { folderExternalId: from.external_id, path: from.path } : undefined,
          { signal: ctx.signal, maxDepth, fileTypes: settings.fileTypes },
        ),
        ctx,
        async (page) => {
          await onPage(page);
          if (page.last) last = page;
        },
        walkCallOptions,
      );
      return last;
    };
    /** How deep a folder is: a top folder is 1. */
    const depthOf = (folder: StoredSourceItem): number => {
      let depth = 1;
      let above = folder.parent_id === null ? undefined : byId.get(folder.parent_id);
      while (above !== undefined && depth <= settings.maxDepth) {
        depth += 1;
        above = above.parent_id === null ? undefined : byId.get(above.parent_id);
      }
      return depth;
    };

    try {
      // The list of top folders, one level deep. It is whole when it reached its last page with no row dropped and
      // nothing but the depth limit cut it (the connector says `max_depth` because the folders are not opened).
      const before = seen.size;
      const top = await read(undefined, 1);
      const topWhole =
        top !== undefined &&
        invalid === 0 &&
        (top.complete || top.incompleteReason === 'max_depth');
      if (!topWhole) incomplete = true;
      const queue: StoredSourceItem[] = [];
      if (seen.size > before) {
        for (const id of seen) {
          const item = byId.get(id);
          if (item?.kind === 'folder' && item.parent_id === null) queue.push(item);
        }
      }
      for (let folder = queue.shift(); folder !== undefined; folder = queue.shift()) {
        if (listed.has(folder.id)) continue;
        if (listedBefore.has(folder.id)) {
          // An earlier run read this folder to the end: go on with the folders in it.
          queue.push(...(openBelow.get(folder.id) ?? []));
          continue;
        }
        const depth = depthOf(folder);
        if (depth >= settings.maxDepth) {
          // A folder on the last level is listed and not opened: the walk is not complete.
          incomplete = true;
          continue;
        }
        if (ctx.signal.aborted) throw ctx.signal.reason;
        // The walks' part of the run is used: this walk goes on at the next run, from here (Q700).
        if (walkTimeLeft() <= 0) throw new WalkShareUsedError();
        const last = await read(folder, settings.maxDepth - depth);
        if (last?.complete !== true) incomplete = true;
      }
    } catch (error) {
      counts.invalidRows += invalid;
      const stop = stopOf(error, ctx);
      if (stop) {
        // Cut: what this run finished is kept, and the walk goes on at a later run. A cancelled run writes nothing.
        if (stop !== 'cancelled') {
          await closing.saveWalkProgress(project.id, walkStartedAt, [...seen], [...listed], now());
        }
        throw error;
      }
      deps.onError?.('walk', error);
      // A passing fault (a timeout, a 5xx, the network): the progress is kept and the walk goes on at the next run,
      // up to WALK_MAX_FAILED_RUNS failed runs in a row. A permanent error, or the last of those runs, gives the
      // walk up: it is recorded as not complete and the next walk starts from the top.
      if (isTransientSourceError(error) && project.walk_failed_runs + 1 < WALK_MAX_FAILED_RUNS) {
        await store.saveWalkProgress(
          project.id,
          walkStartedAt,
          [...seen],
          [...listed],
          now(),
          true,
        );
      } else {
        await store.finishWalk(project.id, walkStartedAt, false, now());
      }
      return 'failed';
    }
    counts.invalidRows += invalid;
    // Every folder this walk listed, in this run or an earlier one, must have been read to its end. A folder that
    // was listed and then moved below a folder the walk had already finished is found by no later read: without
    // this check its contents would count as "not listed" and get a miss (N1). Such a walk is not complete; it
    // retires nothing, and the next walk starts from the top.
    const folderOpen = (id: string): boolean =>
      byId.get(id)?.kind === 'folder' && !listed.has(id) && !listedBefore.has(id);
    if ([...seen].some(folderOpen) || [...seenBefore].some(folderOpen)) incomplete = true;
    const complete = !incomplete && invalid === 0;
    if (complete) {
      if (seen.size + seenBefore.size === 0) {
        if (liveBefore > 0) emptyReads.walks += 1;
      } else if (retireAfter !== null) {
        details.walks.retired += await store.missItems(
          project.id,
          [...seen],
          resumed ? walkStartedAt : null,
          retireAfter,
          startedAt,
        );
      }
    }
    await store.finishWalk(project.id, walkStartedAt, complete, now());
    return complete ? 'complete' : 'incomplete';
  };

  if (!mustStop('walks')) {
    const linkedBefore = everyRun
      ? startedAt
      : new Date(startedAt.getTime() - settings.linkedWalkHours * 3_600_000);
    const due = await store.dueProjects(slot, linkedBefore);
    details.walks.due = due.length;
    let ended = 0;
    for (const project of due) {
      if (mustStop('walks')) break;
      // The walks' part of the run is used (Q700): the projects left are walked first at the next run.
      if (walkTimeLeft() <= 0) break;
      try {
        const result = await walkProject(project);
        ended += 1;
        if (result !== 'failed') details.walks.done += 1;
        if (result === 'complete') details.walks.complete += 1;
        else counts.walksIncomplete += 1;
      } catch (error) {
        const stop = stopOf(error, ctx);
        if (!stop) throw error;
        // Cut (the budget, the run's time, or the walks' part of it): the walk's progress is kept, and this
        // project goes behind the others that are due.
        stopped(stop, 'walks', error);
        break;
      }
    }
    details.walks.left = due.length - ended;
  }
  // How far the walks are behind, after this run's walks (Q702): measured from the database, so it holds whatever
  // this run walked. One short read, also when the run's time is up (not when it is cancelled).
  if (!ctx.signal.aborted || ctx.timedOut) {
    const at = now();
    const behindHours = walksBehindHours(settings.linkedWalkHours);
    const lag = await closing.walkLag(new Date(at.getTime() - behindHours * 3_600_000));
    if (lag.behind > 0 && lag.oldest !== null) {
      warnings.push({
        code: 'walks_behind',
        oldestWalkHours: Math.floor((at.getTime() - lag.oldest.getTime()) / 3_600_000),
        projects: lag.behind,
      });
    }
  }

  // ---- 4. markTracked: the files the walks found ------------------------------------------------------------

  if (deps.steps?.markTracked) await runStep(deps.steps.markTracked);

  // ---- 5. the version lists of the tracked files (every run) -----------------------------------------------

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
        list = await ctx.call(
          (signal) =>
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
          callOptions(),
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
      details.calls += list.attempts ?? 1;
      await applyVersions(file, list);
      details.versions.read += 1;
      ended += 1;
      lastDone = file.id;
    }
    details.versions.left = files.length - ended;
    if (!cut) delete cursor.versionsAfter;
    else if (lastDone !== undefined) cursor.versionsAfter = lastDone;
  }

  // ---- 6. the steps after the version lists ----------------------------------------------------------------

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
  // The list is cut at 30. The warnings of one source project each go last, so the count and summary warnings
  // (`versions_failed`, `step_failed`, `model_files_failed`, `source_project_ambiguous_more`, ...) always fit
  // (P2-50 re-check L5).
  const unique = dedupe(warnings);
  details.warnings = [
    ...unique.filter((w) => w.code !== 'source_project_ambiguous'),
    ...unique.filter((w) => w.code === 'source_project_ambiguous'),
  ].slice(0, 30);
  // The hubs the last project list could not read (P2-50c, Q692): part of the full current list, so they are in
  // every run that makes one. A run whose steps made no list (cut, failed) adds none: the list before it holds.
  if (notShown && cursor.hubsNotRead) notShown.push(...hubNotShownLines(cursor.hubsNotRead));
  if (notShown) {
    const sorted = sortNotShown(notShown);
    details.notShown = cutNotShown(sorted);
    details.notShownCount = sorted.length;
    details.notShownTruncated = sorted.length > SYNC_NOT_SHOWN_MAX;
  }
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

/**
 * A project code as the link of Q490 takes it: the reported text without the spaces around it, 1 to 100 characters
 * and no control character. Anything else (missing, empty, too long) is UNKNOWN (`undefined`): it is never stored
 * as "no code", so one bad read does not take a link away (review M2).
 */
export function validJobNumber(value: string | undefined): string | undefined {
  const text = value?.trim();
  if (text === undefined || text.length < 1 || text.length > MAX_JOB_NUMBER) return undefined;
  // eslint-disable-next-line no-control-regex
  return /[\u0000-\u001f\u007f]/.test(text) ? undefined : text;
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
