import { Inject, Injectable } from '@nestjs/common';
import type { Database } from '@nexus/db';
import { UNREAD_COUNT_CAP } from '@nexus/shared';
import { sql } from 'kysely';
import type { AccessContext } from '../../common/auth/access-context.js';
import { DB } from '../../common/db/database.module.js';
import { visibleEventsSql } from './event-scope.js';
import { utcText, withoutParallelQuery } from './events.repository.js';

/**
 * Per-user read state of events (D21-04b, R-41; docs/06 section 3, item 11). "Mark all read" moves one
 * `events.read_marker` row (global, or for one in-scope project); `events.event_read` holds only events read one by
 * one after the marker. Unread = visible, `occurred_at` within `events.unread_window_days`, `received_at` (when Nexus
 * stored it) later than the newer of the global marker and the marker of the event's in-scope project, and no
 * `event_read` row. A marker covers what Nexus HAD when the user's view was loaded, so an event DATOMS records late
 * (occurred before the marker, stored after it) is still unread (Q89, Ahmed 2026-12-07). `user_id` always comes from
 * the token, never from a body. The API role may write only these two tables (db/roles.sql); no audit row (user read
 * state, not an admin change).
 */
@Injectable()
export class ReadStateRepository {
  constructor(@Inject(DB) private readonly db: Database) {}

  /**
   * The caller's unread visible events since `from` in `categories`, counted up to UNREAD_COUNT_CAP: the count is
   * `SELECT count(*) FROM (... LIMIT 100)`, so many unread events stop the scan early.
   */
  async unreadCount(
    access: AccessContext,
    userId: string,
    options: {
      from: string;
      projectId?: string | undefined;
      categories: readonly string[];
      globalReadBefore: string | null;
      projectFloor?: string | null;
    },
  ): Promise<number> {
    const query = this.unreadCountQuery(access, userId, options);
    const rows = await withoutParallelQuery(
      this.db,
      async (trx) => (await query.execute(trx)).rows,
    );
    return rows[0]?.n ?? 0;
  }

  /** The statement of `unreadCount` (also compiled by the benchmark). */
  unreadCountQuery(
    access: AccessContext,
    userId: string,
    options: {
      from: string;
      projectId?: string | undefined;
      categories: readonly string[];
      globalReadBefore: string | null;
      projectFloor?: string | null;
    },
  ) {
    const visible = visibleEventsSql(this.db, access, {
      from: options.from,
      projectId: options.projectId,
      categories: options.categories,
      unreadFor: {
        userId,
        globalReadBefore: options.globalReadBefore,
        projectFloor: options.projectFloor ?? null,
      },
    });
    return sql<{ n: number }>`
      SELECT count(*)::int AS n FROM (SELECT 1 FROM (${visible}) u LIMIT ${UNREAD_COUNT_CAP}) x`;
  }

  /**
   * Marks these events read for the caller, one by one. Each `(eventId, occurredAt)` pair must name an event the
   * caller can see with exactly that time; other pairs are ignored silently (nothing tells whether they exist).
   * Events already covered by a marker get no row (they are read). Rows go only into an existing `event_read`
   * partition, so an event older than the read-state partitions is ignored instead of failing. Returns how many of
   * the pairs are now read. Idempotent (ON CONFLICT DO NOTHING).
   */
  async markItems(
    access: AccessContext,
    userId: string,
    items: readonly { eventId: string; occurredAt: string }[],
    globalReadBefore: string | null,
  ): Promise<number> {
    if (items.length === 0) return 0;
    return this.db.transaction().execute(async (trx) => {
      // The exact stored times (microseconds) of the pairs, deduplicated, as the database reads them.
      const { rows: pairs } = await sql<{ id: string; at: string }>`
        SELECT DISTINCT v.id::text AS id, ${utcText('v.at')} AS at
          FROM unnest(${items.map((i) => i.eventId)}::uuid[], ${items.map((i) => i.occurredAt)}::timestamptz[]) AS v(id, at)`.execute(
        trx,
      );
      if (pairs.length === 0) return 0;
      const times = pairs.map((p) => p.at).sort();
      const visible = visibleEventsSql(trx, access, {
        from: times[0] as string,
        // Exclusive bound: one millisecond after the newest pair is enough (times are whole microseconds).
        to: new Date(Date.parse(times[times.length - 1] as string) + 1).toISOString(),
        pairs: pairs.map((p) => ({ id: p.id, occurredAt: p.at })),
      });
      const { rows } = await sql<{ marked: number }>`
        WITH v AS (SELECT u.id, u.occurred_at, u.received_at, u.scope_project_id FROM (${visible}) u),
        -- Read already: the global marker or the marker of the event's in-scope project covers it (by received_at, Q89).
        covered AS (
          SELECT v.id FROM v
           WHERE v.received_at <= COALESCE(${globalReadBefore}::timestamptz, '-infinity'::timestamptz)
              OR EXISTS (SELECT 1 FROM events.read_marker m
                          WHERE m.user_id = ${userId}::uuid AND m.project_id = v.scope_project_id
                            AND m.read_before >= v.received_at)),
        -- The monthly partitions of events.event_read (bounds as written by core.create_range_partitions).
        parts AS (
          SELECT (substring(pg_get_expr(c.relpartbound, c.oid) FROM $re$FROM [(]'([^']+)'[)]$re$))::timestamptz AS lo,
                 (substring(pg_get_expr(c.relpartbound, c.oid) FROM $re$TO [(]'([^']+)'[)]$re$))::timestamptz AS hi
            FROM pg_catalog.pg_inherits i JOIN pg_catalog.pg_class c ON c.oid = i.inhrelid
           WHERE i.inhparent = 'events.event_read'::regclass),
        todo AS (
          SELECT v.id, v.occurred_at FROM v
           WHERE v.id NOT IN (SELECT id FROM covered)
             AND EXISTS (SELECT 1 FROM parts WHERE v.occurred_at >= parts.lo AND v.occurred_at < parts.hi)),
        ins AS (
          INSERT INTO events.event_read (user_id, event_id, occurred_at)
          SELECT ${userId}::uuid, todo.id, todo.occurred_at FROM todo
          ON CONFLICT DO NOTHING
          RETURNING 1)
        SELECT ((SELECT count(*) FROM covered) + (SELECT count(*) FROM todo))::int AS marked`.execute(
        trx,
      );
      return rows[0]?.marked ?? 0;
    });
  }

  /**
   * Moves the caller's marker (global when `projectId` is null) to `min(before ?? now, now)`, never backwards
   * (GREATEST with the stored value). Returns the marker after the move (UTC text with microseconds). `before` is the
   * `asOf` of the list the user saw (Q89): events Nexus stored after that stay unread.
   */
  async markAll(userId: string, projectId: string | null, before: string | null): Promise<string> {
    const target = sql`LEAST(COALESCE(${before}::timestamptz, now()), now())`;
    const { rows } =
      projectId === null
        ? await sql<{ read_before: string }>`
            INSERT INTO events.read_marker AS m (user_id, project_id, read_before)
            VALUES (${userId}::uuid, NULL, ${target})
            ON CONFLICT (user_id) WHERE project_id IS NULL
            DO UPDATE SET read_before = GREATEST(m.read_before, EXCLUDED.read_before), updated_at = now()
            RETURNING ${utcText('m.read_before')} AS read_before`.execute(this.db)
        : await sql<{ read_before: string }>`
            INSERT INTO events.read_marker AS m (user_id, project_id, read_before)
            VALUES (${userId}::uuid, ${projectId}::uuid, ${target})
            ON CONFLICT (user_id, project_id) WHERE project_id IS NOT NULL
            DO UPDATE SET read_before = GREATEST(m.read_before, EXCLUDED.read_before), updated_at = now()
            RETURNING ${utcText('m.read_before')} AS read_before`.execute(this.db);
    return (rows[0] as { read_before: string }).read_before;
  }
}
