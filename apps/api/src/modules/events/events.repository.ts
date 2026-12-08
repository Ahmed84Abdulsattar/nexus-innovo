import { Inject, Injectable } from '@nestjs/common';
import type { Database } from '@nexus/db';
import { EVENTS_AS_OF_MARGIN_SECONDS } from '@nexus/shared';
import { sql } from 'kysely';
import type { AccessContext } from '../../common/auth/access-context.js';
import { withProjectScope } from '../../common/auth/project-scope.js';
import { DB } from '../../common/db/database.module.js';
import { type EventScopeFilters, isEventsAdmin, visibleEventsSql } from './event-scope.js';

/** UTC with microseconds, as stored (`2026-12-04T07:01:00.123000Z`): the exact value `POST /events/read` needs. */
export const utcText = (column: string) =>
  sql<string>`to_char(${sql.ref(column)} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

/**
 * Runs `fn` in a short transaction with parallel query off. These reads sort or count at most a few hundred rows
 * through indexes, while starting parallel workers costs far more (measured on 1 M events: the leadership page took
 * 470 ms with workers and 60 ms without; the equipment list found the same, equipment.repository.ts).
 */
export async function withoutParallelQuery<T>(
  db: Database,
  fn: (trx: Database) => Promise<T>,
): Promise<T> {
  return db.transaction().execute(async (trx) => {
    await sql`SET LOCAL max_parallel_workers_per_gather = 0`.execute(trx);
    return fn(trx);
  });
}

/** One row of a page: the event, what made it visible, and whether the caller has read it. */
export interface EventPageRow {
  id: string;
  occurred_at: string;
  received_at: string;
  source_system: string;
  external_id: string;
  asset_id: string | null;
  category: string | null;
  source_state: string | null;
  message: string | null;
  payload: unknown;
  scope_project_id: string | null;
  project_name: string | null;
  asset_name: string | null;
  asset_external_id: string | null;
  asset_source_system: string | null;
  /** The asset's CURRENT DATOMS category id: the location rule applies with today's category (ADR 0015 section 7). */
  asset_source_type_id: string | null;
  asset_source_type_name: string | null;
  read: boolean;
}

export interface ParameterNameRow {
  source_system: string;
  source_type_name: string | null;
  key: string;
  display_name: string | null;
}

/**
 * Reads of DATOMS events for the event lists (D21-04a). Every read of events goes through `visibleEventsSql`
 * (event-scope.ts), which applies `withProjectScope` to each branch; the visibility checks below use
 * `withProjectScope` too. Read-only: the API never writes `events.event`.
 */
@Injectable()
export class EventsRepository {
  constructor(@Inject(DB) private readonly db: Database) {}

  /**
   * Is the project in the caller's scope (and, for everybody but an all-projects admin, not retired)? The answer for
   * an unknown and an out-of-scope id is the same, so the caller answers both with one 404.
   */
  async projectVisible(access: AccessContext, projectId: string): Promise<boolean> {
    const row = await withProjectScope(
      this.db
        .selectFrom('core.project as p')
        .select('p.id')
        .where('p.id', '=', projectId)
        .$if(!isEventsAdmin(access), (q) => q.where('p.retired_at', 'is', null)),
      access,
      'p.id',
    ).executeTakeFirst();
    return row !== undefined;
  }

  /**
   * Is the asset visible for its events (the `/assets/{id}/trend` rule)? For everybody but an all-projects admin: one
   * of its periods names an in-scope, non-retired project. An all-projects admin sees every asset, also one that
   * never had a project (its events are unassigned time).
   */
  async assetVisible(access: AccessContext, assetId: string): Promise<boolean> {
    if (isEventsAdmin(access)) {
      const row = await withProjectScope(
        this.db.selectFrom('core.asset as a').select('a.id').where('a.id', '=', assetId),
        access,
        'a.project_id',
        { includeUnlinked: true },
      ).executeTakeFirst();
      return row !== undefined;
    }
    const row = await withProjectScope(
      this.db
        .selectFrom('core.asset_project_period as pp')
        .innerJoin('core.project as pr', 'pr.id', 'pp.project_id')
        .select('pp.asset_id')
        .where('pp.asset_id', '=', assetId)
        .where('pr.retired_at', 'is', null)
        .limit(1),
      access,
      'pp.project_id',
    ).executeTakeFirst();
    return row !== undefined;
  }

  /** The user's global "mark all read" marker (UTC text with microseconds), or null. */
  async globalReadBefore(userId: string): Promise<string | null> {
    const row = await this.db
      .selectFrom('events.read_marker as m')
      .select(utcText('m.read_before').as('read_before'))
      .where('m.user_id', '=', userId)
      .where('m.project_id', 'is', null)
      .executeTakeFirst();
    return row?.read_before ?? null;
  }

  /**
   * The oldest of the caller's project markers when every project in scope (non-retired unless all-projects admin;
   * only `projectId` when given) has one; else null. Used only as an extra bound of the unread queries
   * (`EventScopeFilters.unreadFor.projectFloor`): it never changes a result, it lets the planner skip every event
   * Nexus stored before it (`received_at`, index `event_received_idx`, migration 0018).
   */
  async projectMarkerFloor(
    access: AccessContext,
    userId: string,
    projectId?: string,
  ): Promise<string | null> {
    const row = await withProjectScope(
      this.db
        .selectFrom('core.project as p')
        .leftJoin('events.read_marker as m', (j) =>
          j.on('m.user_id', '=', userId).onRef('m.project_id', '=', 'p.id'),
        )
        .select([
          sql<number>`count(*) FILTER (WHERE m.read_before IS NULL)::int`.as('unmarked'),
          sql<
            string | null
          >`to_char(min(m.read_before) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`.as(
            'floor',
          ),
        ])
        .$if(!isEventsAdmin(access), (q) => q.where('p.retired_at', 'is', null))
        .$if(projectId !== undefined, (q) => q.where('p.id', '=', projectId as string)),
      access,
      'p.id',
    ).executeTakeFirst();
    return row !== undefined && row.unmarked === 0 ? row.floor : null;
  }

  /**
   * One page of the caller's visible events, newest first (`occurred_at`, then `id`), at most `limit` rows (none when
   * `limit` is 0), and `asOf`: the start of the read's transaction minus EVENTS_AS_OF_MARGIN_SECONDS (UTC text with
   * microseconds). `received_at` is the start of the worker transaction that stored an event, and that transaction can
   * commit after this page is read, so only events COMMITTED before asOf minus the margin are sure to have been there
   * to be listed (security review L1; the margin is at least the longest worker events transaction). "Mark all read"
   * sends asOf as `before`: events stored later, or inside the margin, stay unread (Q89). `read` uses the same rule as
   * the unread filter: covered by the global marker or the marker of the event's in-scope project (by `received_at`),
   * or read one by one.
   */
  async page(
    access: AccessContext,
    userId: string,
    filters: EventScopeFilters,
    limit: number,
    globalReadBefore: string | null,
  ): Promise<{ rows: EventPageRow[]; asOf: string }> {
    const query = this.pageQuery(access, userId, filters, limit, globalReadBefore);
    return withoutParallelQuery(this.db, async (trx) => {
      // now() is the transaction's start, so it is never later than the snapshot the page is read with.
      const { rows: clock } = await sql<{ as_of: string }>`
        SELECT to_char((now() - make_interval(secs => ${EVENTS_AS_OF_MARGIN_SECONDS})) AT TIME ZONE 'UTC',
                       'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS as_of`.execute(trx);
      const asOf = (clock[0] as { as_of: string }).as_of;
      if (limit <= 0) return { rows: [], asOf };
      return { rows: (await query.execute(trx)).rows, asOf };
    });
  }

  /** The statement of `page` (also compiled by the benchmark, db/bench). */
  pageQuery(
    access: AccessContext,
    userId: string,
    filters: EventScopeFilters,
    limit: number,
    globalReadBefore: string | null,
  ) {
    const visible = visibleEventsSql(this.db, access, { ...filters, limit });
    return sql<EventPageRow>`
      SELECT pg.id,
             ${utcText('pg.occurred_at')} AS occurred_at,
             ${utcText('pg.received_at')} AS received_at,
             pg.source_system, pg.external_id, pg.asset_id, pg.category, pg.source_state, pg.message, pg.payload,
             pg.scope_project_id,
             pr.name AS project_name,
             a.name AS asset_name,
             a.external_id AS asset_external_id,
             a.source_system AS asset_source_system,
             a.source_type_id AS asset_source_type_id,
             a.source_type_name AS asset_source_type_name,
             (pg.received_at <= COALESCE(${globalReadBefore}::timestamptz, '-infinity'::timestamptz)
              OR EXISTS (SELECT 1 FROM events.read_marker m
                          WHERE m.user_id = ${userId}::uuid AND m.project_id = pg.scope_project_id
                            AND m.read_before >= pg.received_at)
              OR EXISTS (SELECT 1 FROM events.event_read r
                          WHERE r.user_id = ${userId}::uuid AND r.event_id = pg.id
                            AND r.occurred_at = pg.occurred_at)) AS read
        FROM (SELECT * FROM (${visible}) u ORDER BY u.occurred_at DESC, u.id DESC LIMIT ${limit}) pg
        LEFT JOIN core.asset a ON a.id = pg.asset_id
        LEFT JOIN core.project pr ON pr.id = pg.scope_project_id
       ORDER BY pg.occurred_at DESC, pg.id DESC`;
  }

  /** Dictionary names of these keys for these source types (ADR 0011: a key is named per source type). */
  async parameterNames(
    sourceSystems: readonly string[],
    keys: readonly string[],
  ): Promise<ParameterNameRow[]> {
    if (sourceSystems.length === 0 || keys.length === 0) return [];
    return this.db
      .selectFrom('telemetry.parameter')
      .select(['source_system', 'source_type_name', 'key', 'display_name'])
      .where('source_system', 'in', [...sourceSystems])
      .where('key', 'in', [...keys])
      .execute();
  }
}
