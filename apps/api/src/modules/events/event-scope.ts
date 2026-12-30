import type { Database } from '@nexus/db';
import { type RawBuilder, type SqlBool, sql } from 'kysely';
import type { AccessContext } from '../../common/auth/access-context.js';
import { withProjectScope } from '../../common/auth/project-scope.js';

/**
 * Which DATOMS events a caller may see (ADR 0015 section 5, docs/08 section 4). The ONE place of the rule: the two
 * lists, the unread count and the mark-read check all read events through `visibleEventsSql`.
 *
 * The caller's visible pairs (event, project) are a UNION ALL of three branches:
 *   (a) asset events: `events.event e JOIN core.asset_project_period pp` on the asset and on the time range
 *       (half-open: occurred_at >= valid_from AND (valid_to IS NULL OR occurred_at < valid_to)), never on the asset's
 *       current project; `withProjectScope` on the period's project; a retired project counts only for an
 *       all-projects admin (the `/assets/{id}/trend` rule). The project returned is the period's.
 *   (b) site events: `e.asset_id IS NULL` and `e.project_id` (the site's active link when the event was stored) in
 *       scope, with the same retired rule. The project returned is the link's.
 *   (c) all-projects admin only (`admin.projects.manage` with all projects, Q66): asset events that fall in no period
 *       (time the asset had no project), returned with no project. Leadership (all projects, no
 *       `admin.projects.manage`) never gets this branch.
 * Unresolved events (both links NULL) are in none of the branches, so nobody sees them. Every branch filters
 * `occurred_at` to the window first, so only the monthly partitions in range are read. Periods of one asset never
 * overlap (trigger `asset_project_period_no_overlap`), so an event appears at most once.
 * The pool's statement_timeout (5 s, common/db/database.module.ts) bounds every statement.
 *
 * The retired rule is a filter, not a join (P1-PERF-20K): see `inLiveProject`.
 */

/** An all-projects admin sees retired projects and unassigned time; everybody else does not (Q66, docs/08 section 4). */
export function isEventsAdmin(access: AccessContext): boolean {
  return access.allProjects && access.permissions.has('admin.projects.manage');
}

/**
 * "The project is not retired", for everybody but an all-projects admin: the same rows as
 * `JOIN core.project pr ON pr.id = <column> WHERE pr.retired_at IS NULL` (`id` is the primary key, so the join
 * never repeats a row, and a NULL column matches neither form).
 *
 * Why not the join: PostgreSQL was free to run it last. When it expected one unread event, it scanned
 * `core.project` once for every unread event that was really there, also for the events of a retired project,
 * which this user never sees and can never read (docs/06 section 6, "the bell at the design target").
 * `(... IN (SELECT ...)) IS TRUE` is not turned into a join: the live project ids are read once into a hash
 * ("hashed SubPlan" in EXPLAIN) and the test runs where the period or the event is read, before any join.
 * Without `IS TRUE` the planner makes it a join again, with the same plans as before.
 */
function inLiveProject(column: 'pp.project_id' | 'e.project_id'): RawBuilder<SqlBool> {
  return sql<SqlBool>`(${sql.ref(column)} IN (SELECT lp.id FROM core.project lp WHERE lp.retired_at IS NULL)) IS TRUE`;
}

export interface EventScopeFilters {
  /** Inclusive lower bound of `occurred_at` (ISO, UTC). */
  from: string;
  /** Exclusive upper bound of `occurred_at` (ISO); none when undefined. */
  to?: string | undefined;
  /** Only this project (already checked to be visible by the caller). */
  projectId?: string | undefined;
  /** Only this asset (already checked to be visible by the caller). */
  assetId?: string | undefined;
  /** Only these categories, matched exactly as stored. */
  categories?: readonly string[] | undefined;
  /** Only these events: (id, occurred_at as text with microseconds). */
  pairs?: readonly { id: string; occurredAt: string }[] | undefined;
  /**
   * Only events this user has not read: STORED by Nexus (`received_at`) after the global marker (`globalReadBefore`,
   * folded in here) and after the marker of the event's project, and with no `event_read` row (docs/06 section 3,
   * item 11; Q89: a marker covers what Nexus had received, so an event DATOMS records late stays unread).
   */
  unreadFor?:
    | {
        userId: string;
        globalReadBefore: string | null;
        /**
         * The oldest project marker when EVERY in-scope project has one (else null): every unread event of branches
         * (a) and (b) was received after it, so it is added as a plain `received_at` bound the planner can use with
         * `event_received_idx` (no change of result).
         */
        projectFloor?: string | null;
      }
    | undefined;
  /** Keyset: only events older than this `(occurred_at, id)` (newest first). */
  before?: { at: string; id: string } | undefined;
  /** Each branch is sorted newest first and cut to this many rows (the page size plus one). */
  limit?: number | undefined;
}

/** The columns every branch returns, in this order (a UNION ALL needs the same shape). */
function columns(scopeProject: RawBuilder<string | null>) {
  return [
    sql<string>`e.id`.as('id'),
    sql<Date>`e.occurred_at`.as('occurred_at'),
    sql<string>`e.source_system`.as('source_system'),
    sql<string>`e.external_id`.as('external_id'),
    sql<string | null>`e.asset_id`.as('asset_id'),
    sql<string | null>`e.category`.as('category'),
    sql<string | null>`e.source_state`.as('source_state'),
    sql<string | null>`e.message`.as('message'),
    sql<unknown>`e.payload`.as('payload'),
    sql<Date>`e.received_at`.as('received_at'),
    scopeProject.as('scope_project_id'),
  ] as const;
}

/**
 * The filters every branch shares. `markerProject`: the column of the branch's project, whose marker of the caller
 * applies when only unread events are wanted (branches (a) and (b)); null for branch (c), which has no project, so
 * only the global marker applies.
 */
function conditions(
  f: EventScopeFilters,
  markerProject: 'pp.project_id' | 'e.project_id' | null,
): RawBuilder<SqlBool>[] {
  const out: RawBuilder<SqlBool>[] = [sql<SqlBool>`e.occurred_at >= ${f.from}::timestamptz`];
  if (f.to !== undefined) out.push(sql<SqlBool>`e.occurred_at < ${f.to}::timestamptz`);
  if (f.categories !== undefined) {
    out.push(sql<SqlBool>`e.category = ANY(${[...f.categories]}::text[])`);
  }
  if (f.pairs !== undefined) {
    out.push(
      sql<SqlBool>`(e.id, e.occurred_at) IN (SELECT * FROM unnest(${f.pairs.map((p) => p.id)}::uuid[], ${f.pairs.map((p) => p.occurredAt)}::timestamptz[]))`,
    );
  }
  if (f.unreadFor !== undefined) {
    const { userId, globalReadBefore } = f.unreadFor;
    // Markers are compared with `received_at` (when Nexus stored the event), never `occurred_at` (Q89).
    if (globalReadBefore !== null) {
      out.push(sql<SqlBool>`e.received_at > ${globalReadBefore}::timestamptz`);
    }
    if (markerProject !== null) {
      // Not covered by the caller's marker of the event's project (at most one: read_marker_user_project_uq). A
      // NOT EXISTS, not a LEFT JOIN with `received_at > COALESCE(rm.read_before, '-infinity')`: the same rows, but
      // the planner guessed that the filter kept a third of the events, so it expected far too few unread
      // candidates and probed event_read once per event (docs/06 section 6, "the bell at the design target").
      out.push(sql<SqlBool>`NOT EXISTS (SELECT 1 FROM events.read_marker rm
        WHERE rm.user_id = ${userId}::uuid AND rm.project_id = ${sql.ref(markerProject)}
          AND rm.read_before >= e.received_at)`);
      const floor = f.unreadFor.projectFloor;
      if (floor !== undefined && floor !== null) {
        out.push(sql<SqlBool>`e.received_at > ${floor}::timestamptz`);
      }
    }
    // The window's bounds again on `r.occurred_at` (equal to `e.occurred_at`, so no change of result): the planner
    // then reads only the event_read partitions of the window when it hashes the caller's read rows.
    const readTo = f.to === undefined ? sql`` : sql` AND r.occurred_at < ${f.to}::timestamptz`;
    out.push(sql<SqlBool>`NOT EXISTS (SELECT 1 FROM events.event_read r
      WHERE r.user_id = ${userId}::uuid AND r.event_id = e.id AND r.occurred_at = e.occurred_at
        AND r.occurred_at >= ${f.from}::timestamptz${readTo})`);
  }
  if (f.before !== undefined) {
    out.push(
      sql<SqlBool>`(e.occurred_at, e.id) < (${f.before.at}::timestamptz, ${f.before.id}::uuid)`,
    );
  }
  return out;
}

/** The branches of the caller's visible events for these filters, each a scoped Kysely query (branch (a) always). */
export function visibleEventBranches(
  db: Database,
  access: AccessContext,
  f: EventScopeFilters,
): RawBuilder<unknown>[] {
  const admin = isEventsAdmin(access);
  const branches: RawBuilder<unknown>[] = [];

  // (a) asset events, by the period at occurred_at.
  const periodProject = sql<string | null>`pp.project_id`;
  let a = db
    .selectFrom('events.event as e')
    .innerJoin('core.asset_project_period as pp', 'pp.asset_id', 'e.asset_id')
    // The admin sees retired projects too: for them the join only says that the period has a project.
    .$if(admin, (qb) => qb.innerJoin('core.project as pr', 'pr.id', 'pp.project_id'))
    .select(columns(periodProject))
    .where(
      sql<SqlBool>`e.occurred_at >= pp.valid_from AND (pp.valid_to IS NULL OR e.occurred_at < pp.valid_to)`,
    );
  for (const c of conditions(f, 'pp.project_id')) a = a.where(c);
  if (!admin) a = a.where(inLiveProject('pp.project_id'));
  if (f.projectId !== undefined) a = a.where('pp.project_id', '=', f.projectId);
  if (f.assetId !== undefined) a = a.where('e.asset_id', '=', f.assetId);
  a = withProjectScope(a, access, 'pp.project_id');
  if (f.limit !== undefined) {
    a = a.orderBy('e.occurred_at', 'desc').orderBy('e.id', 'desc').limit(f.limit);
  }
  branches.push(sql`${a}`);

  // (b) site events, by the project of the site link they were stored with. An asset filter excludes them.
  if (f.assetId === undefined) {
    const linkProject = sql<string | null>`e.project_id`;
    let b = db
      .selectFrom('events.event as e')
      .$if(admin, (qb) => qb.innerJoin('core.project as pr', 'pr.id', 'e.project_id'))
      .select(columns(linkProject))
      .where('e.asset_id', 'is', null);
    for (const c of conditions(f, 'e.project_id')) b = b.where(c);
    if (!admin) b = b.where(inLiveProject('e.project_id'));
    if (f.projectId !== undefined) b = b.where('e.project_id', '=', f.projectId);
    b = withProjectScope(b, access, 'e.project_id');
    if (f.limit !== undefined) {
      b = b.orderBy('e.occurred_at', 'desc').orderBy('e.id', 'desc').limit(f.limit);
    }
    branches.push(sql`${b}`);
  }

  // (c) all-projects admin only: asset events from a time the asset had no project (no project returned). A project
  // filter excludes them. `includeUnlinked` throws unless the caller holds admin.projects.manage.
  if (admin && f.projectId === undefined) {
    let c = db
      .selectFrom('events.event as e')
      .innerJoin('core.asset as a', 'a.id', 'e.asset_id')
      .select(columns(sql<string | null>`NULL::uuid`))
      .where(
        sql<SqlBool>`NOT EXISTS (SELECT 1 FROM core.asset_project_period pp WHERE pp.asset_id = e.asset_id
          AND e.occurred_at >= pp.valid_from AND (pp.valid_to IS NULL OR e.occurred_at < pp.valid_to))`,
      );
    for (const cond of conditions(f, null)) c = c.where(cond);
    if (f.assetId !== undefined) c = c.where('e.asset_id', '=', f.assetId);
    c = withProjectScope(c, access, 'e.project_id', { includeUnlinked: true });
    if (f.limit !== undefined) {
      c = c.orderBy('e.occurred_at', 'desc').orderBy('e.id', 'desc').limit(f.limit);
    }
    branches.push(sql`${c}`);
  }
  return branches;
}

/** `(branch a) UNION ALL (branch b) ...`: the caller's visible events, one row per event. */
export function visibleEventsSql(
  db: Database,
  access: AccessContext,
  f: EventScopeFilters,
): RawBuilder<unknown> {
  const branches = visibleEventBranches(db, access, f);
  return sql.join(
    branches.map((b) => sql`(${b})`),
    sql` UNION ALL `,
  );
}

/** The column list of `visibleEventsSql` rows. */
export interface VisibleEventRow {
  id: string;
  occurred_at: Date;
  source_system: string;
  external_id: string;
  asset_id: string | null;
  category: string | null;
  source_state: string | null;
  message: string | null;
  payload: unknown;
  received_at: Date;
  scope_project_id: string | null;
}
