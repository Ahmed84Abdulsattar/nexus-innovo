import type { SourceEvent } from '@nexus/connectors-core';
import type { Database, DB } from '@nexus/db';
import { sql, type Transaction } from 'kysely';
import { entityLookup, eventKey, buildEventRow, type EventPrivacyLists } from './events-rules.js';
import { linkOf, resolveEntities } from './event-resolver.js';

/**
 * Writes DATOMS Customer Events into `events.event` (ADR 0015 section 3; D21-03e). Insert-only: an event is stored
 * once; a later read may only FILL an empty link (asset or site project), never change a set one, and never touch any
 * other column (the worker's column grant and the fill-once trigger of migration 0015 enforce it too).
 *
 * Nothing here logs. Errors leave as `EventsStoreError` with the SQLSTATE and counts only: a PostgreSQL error's
 * `detail`, `where` and parameters can carry row values (event text), so they never reach a log or `sync_run`.
 */

/** One `events.event` partition: `[fromMs, toMs)`. */
export interface EventPartition {
  fromMs: number;
  toMs: number;
}

/** What one page did. Counts only. */
export interface PageWriteResult {
  /** Events on the page (valid, after de-duplication inside the page). */
  received: number;
  inserted: number;
  /** Read again and already stored: nothing written. */
  alreadyStored: number;
  /** Stored earlier with no link; the link was filled now. */
  linked: number;
  /**
   * New rows stored with no link: an unknown asset or site, or another entity type. Counted when first stored only,
   * so an event that stays unresolved is not counted again by every re-read.
   */
  unresolved: number;
  /** Of `unresolved`, the asset or site ids Nexus does not know yet (an early catalogue sync may find them). */
  unknownEntities: number;
  /** `rule_params` elements removed as positions before storing. */
  positionRedacted: number;
  /** Events outside every existing partition: not stored. */
  historySkipped: number;
  /** New rows whose id was already stored with another occurrence time (ADR 0015 section 3.2). */
  timeChanged: number;
}

export function emptyPageResult(): PageWriteResult {
  return {
    received: 0,
    inserted: 0,
    alreadyStored: 0,
    linked: 0,
    unresolved: 0,
    unknownEntities: 0,
    positionRedacted: 0,
    historySkipped: 0,
    timeChanged: 0,
  };
}

/**
 * A database error while storing an events page. The message has the SQLSTATE and the page size only (D21-03b
 * security review, carried forward: never `detail`, `where` or parameters).
 */
export class EventsStoreError extends Error {
  override name = 'EventsStoreError';
  constructor(
    readonly sqlState: string | undefined,
    readonly events: number,
    /** `too_slow`: the transaction ran past `EVENTS_STORE_MAX_TRANSACTION_MS` and was rolled back (nothing stored). */
    readonly reason?: 'too_slow',
  ) {
    super(
      reason === 'too_slow'
        ? `events write rolled back: transaction over the time limit (${events} events)`
        : `events page write failed (SQLSTATE ${sqlState ?? 'unknown'}, ${events} events)`,
    );
  }
}

/**
 * The longest an events write transaction may run before it is rolled back instead of committed (D21-04h security
 * re-check Low-1). The API reads events "as of the read transaction's start minus 120 s"
 * (`EVENTS_AS_OF_MARGIN_SECONDS` = 120, D21-04h) and "Mark all read" covers `received_at <= asOf`; `received_at` is
 * the start of the inserting transaction. A transaction that commits more than 120 s after it started could add rows
 * that a mark already covers although the user never saw them. 90 s keeps a 30 s margin under the 120 s. Keep the
 * two in step: lowering the API margin needs this lowered first (ADR 0015 section 5).
 */
export const EVENTS_STORE_MAX_TRANSACTION_MS = 90_000;

/** Thrown inside the transaction to roll it back when it ran too long (mapped to `EventsStoreError('too_slow')`). */
class TransactionTooSlowError extends Error {
  override name = 'TransactionTooSlowError';
}

function sqlStateOf(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code) ? code : undefined;
}

/** Most rows one resolve pass links (ADR 0015 section 4; D21-03e step 5). */
export const RESOLVE_MAX_ROWS = 10_000;

const MONTH_MS_MAX = 31 * 86_400_000;

function monthStartUtc(ms: number, addMonths: number): Date {
  const d = new Date(ms);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + addMonths, 1));
}

export class EventsStore {
  constructor(
    private readonly db: Database,
    private readonly sourceSystem: string,
    /** Tests pass a smaller limit; production uses the 90 s of `EVENTS_STORE_MAX_TRANSACTION_MS`. */
    private readonly maxTransactionMs: number = EVENTS_STORE_MAX_TRANSACTION_MS,
  ) {}

  /**
   * One short write transaction: `lock_timeout` 5 s, `statement_timeout` 30 s; the term signal is checked first.
   *
   * Keep it short and self-contained (D21-04h): `received_at` defaults to the start of the inserting transaction, and
   * the API's "mark all read" covers `received_at <= asOf`. A transaction open across a DATOMS call, several pages or
   * the resolve pass would commit rows whose `received_at` is older than a list read that could not see them. So:
   * one transaction per page (`writePage`) and one for the resolve pass, database work only, never a call to DATOMS
   * inside (the runner reads the next page only after `writePage` has returned). Pinned by the DB test
   * "one short transaction per page" in `d21-03e-events-store-db.test.ts`.
   *
   * The time limit (D21-04h security re-check Low-1): no network await other than the database inside;
   * `idle_in_transaction_session_timeout` 10 s; and just before COMMIT, a transaction that has run longer than
   * `maxTransactionMs` (90 s) is rolled back instead (`EventsStoreError` with `reason: 'too_slow'`; the runner warns
   * `store_too_slow` and reads the page again next tick).
   */
  private tx<T>(
    signal: AbortSignal | undefined,
    fn: (trx: Transaction<DB>) => Promise<T>,
  ): Promise<T> {
    signal?.throwIfAborted();
    return this.db.transaction().execute(async (trx) => {
      await sql`SET LOCAL lock_timeout = '5s'`.execute(trx);
      await sql`SET LOCAL statement_timeout = '30s'`.execute(trx);
      await sql`SET LOCAL idle_in_transaction_session_timeout = '10s'`.execute(trx);
      const out = await fn(trx);
      const limitSeconds = this.maxTransactionMs / 1000;
      const age = await sql<{ slow: boolean }>`
        SELECT (clock_timestamp() - now()) > make_interval(secs => ${limitSeconds}::double precision) AS slow`.execute(
        trx,
      );
      if (age.rows[0]?.slow !== false) throw new TransactionTooSlowError();
      return out;
    });
  }

  /**
   * The partitions of `events.event` (read once per run from the catalog, as the live poll does for packets). An event
   * OLDER than the oldest one is skipped and counted (`historySkipped`): its month is past retention and will never
   * get a partition. Anything else (newer than the newest partition, or in a gap) goes to the INSERT and fails the
   * page (`EventsStoreError`), so the window stays unread and is read again after maintenance (security review L1).
   */
  async loadPartitions(): Promise<EventPartition[]> {
    const res = await sql<{ lo: string | null; hi: string | null }>`
      SELECT extract(epoch FROM ((regexp_match(b, 'FROM \\(''([^'']+)''\\)'))[1])::timestamptz) AS lo,
             extract(epoch FROM ((regexp_match(b, 'TO \\(''([^'']+)''\\)'))[1])::timestamptz) AS hi
      FROM (
        SELECT pg_get_expr(c.relpartbound, c.oid) AS b
        FROM pg_partition_tree('events.event'::regclass) t
        JOIN pg_class c ON c.oid = t.relid
        WHERE t.isleaf AND t.relid <> 'events.event'::regclass
      ) x`.execute(this.db);
    return res.rows
      .filter((r) => r.lo !== null && r.hi !== null)
      .map((r) => ({ fromMs: Number(r.lo) * 1000, toMs: Number(r.hi) * 1000 }))
      .sort((a, b) => a.fromMs - b.fromMs);
  }

  /**
   * Stores one page in ONE short transaction of its own (at most 1,000 events; see `tx` for why it must stay
   * short). Steps:
   * 1. de-duplicate inside the page by (id, time); skip events outside every partition (`historySkipped`);
   * 2. resolve the assets and sites (two queries), then redact and build each row (pure, `buildEventRow`);
   * 3. integrity check: ids already stored with another occurrence time in the neighbouring monthly partitions
   *    (`timeChanged`; the new row is still stored, both are DATOMS facts);
   * 4. one INSERT ... SELECT FROM unnest(...) ON CONFLICT DO UPDATE of the empty links only. RETURNING tells inserted
   *    rows from linked ones by `received_at = now()` (the transaction start: only a row inserted by this transaction
   *    has it). `xmax = 0`, the usual test, is refused on a partitioned table (0A000: no system columns there).
   */
  async writePage(
    events: readonly SourceEvent[],
    privacy: EventPrivacyLists,
    partitions: readonly EventPartition[],
    signal?: AbortSignal,
  ): Promise<PageWriteResult> {
    const result = emptyPageResult();
    const unique = new Map<string, SourceEvent>();
    for (const e of events) {
      const key = eventKey(e.externalId, e.occurredAt);
      if (!unique.has(key)) unique.set(key, e);
    }
    result.received = unique.size;
    if (unique.size === 0) return result;
    // No partition at all (a fresh database before maintenance, or maintenance failing): never skip everything as
    // history and let the read mark move on; fail the page so the window is read again (security re-check N4).
    if (partitions.length === 0) throw new EventsStoreError(undefined, unique.size);
    const storable: SourceEvent[] = [];
    const oldest = partitions.reduce((m, p) => Math.min(m, p.fromMs), Number.POSITIVE_INFINITY);
    for (const e of unique.values()) {
      if (e.occurredAt.getTime() < oldest) result.historySkipped++;
      else storable.push(e);
    }
    if (storable.length === 0) return result;

    try {
      return await this.tx(signal, async (trx) => {
        const resolved = await resolveEntities(trx, this.sourceSystem, storable);
        // Per row, in page order: unresolved, and looked up (an asset or site id) but not found.
        const unlinked = new Map<string, boolean>();
        const rows = storable.map((e) => {
          const built = buildEventRow(e, linkOf(e, resolved), privacy);
          result.positionRedacted += built.positionParamsRemoved;
          if (built.unresolved) {
            unlinked.set(eventKey(e.externalId, e.occurredAt), entityLookup(e) !== undefined);
          }
          return built.row;
        });

        // Integrity check (ADR 0015 section 3.2): the same id stored with another time.
        const times = rows.map((r) => r.occurredAt.getTime());
        const lo = monthStartUtc(Math.min(...times), -1);
        const hi = monthStartUtc(Math.max(...times), 2);
        const storedTimes = new Map<string, Set<number>>();
        if (hi.getTime() - lo.getTime() <= 4 * MONTH_MS_MAX) {
          const ids = [...new Set(rows.map((r) => r.externalId))];
          const found = await sql<{ external_id: string; occurred_at: Date }>`
            SELECT external_id, occurred_at FROM events.event
            WHERE source_system = ${this.sourceSystem}
              AND external_id = ANY(${ids}::text[])
              AND occurred_at >= ${lo} AND occurred_at < ${hi}`.execute(trx);
          for (const f of found.rows) {
            let set = storedTimes.get(f.external_id);
            if (!set) storedTimes.set(f.external_id, (set = new Set<number>()));
            set.add(f.occurred_at.getTime());
          }
        }
        for (const r of rows) {
          const set = storedTimes.get(r.externalId);
          if (set && !set.has(r.occurredAt.getTime())) result.timeChanged++;
        }

        const returned = await sql<{ inserted: boolean; external_id: string; occurred_at: Date }>`
          INSERT INTO events.event
            (source_system, external_id, occurred_at, category, source_state, message, title, payload,
             asset_id, project_id)
          SELECT ${this.sourceSystem}, x.external_id, x.occurred_at, x.category, x.source_state, x.message,
                 x.title, x.payload, x.asset_id, x.project_id
          FROM unnest(
            ${rows.map((r) => r.externalId)}::text[],
            ${rows.map((r) => r.occurredAt.toISOString())}::timestamptz[],
            ${rows.map((r) => r.category)}::text[],
            ${rows.map((r) => r.sourceState)}::text[],
            ${rows.map((r) => r.message)}::text[],
            ${rows.map((r) => r.title)}::text[],
            ${rows.map((r) => JSON.stringify(r.payload))}::jsonb[],
            ${rows.map((r) => r.assetId)}::uuid[],
            ${rows.map((r) => r.projectId)}::uuid[]
          ) AS x(external_id, occurred_at, category, source_state, message, title, payload, asset_id, project_id)
          ON CONFLICT (source_system, external_id, occurred_at) DO UPDATE
            SET asset_id = EXCLUDED.asset_id, project_id = EXCLUDED.project_id
            WHERE events.event.asset_id IS NULL AND events.event.project_id IS NULL
              AND (EXCLUDED.asset_id IS NOT NULL OR EXCLUDED.project_id IS NOT NULL)
          RETURNING (events.event.received_at = now()) AS inserted, events.event.external_id,
                    events.event.occurred_at`.execute(trx);
        for (const r of returned.rows) {
          if (!r.inserted) {
            result.linked++;
            continue;
          }
          result.inserted++;
          const lookedUp = unlinked.get(eventKey(r.external_id, r.occurred_at));
          if (lookedUp !== undefined) {
            result.unresolved++;
            if (lookedUp) result.unknownEntities++;
          }
        }
        result.alreadyStored = rows.length - returned.rows.length;
        return result;
      });
    } catch (error) {
      if (signal?.aborted) throw error;
      throw new EventsStoreError(
        sqlStateOf(error),
        storable.length,
        error instanceof TransactionTooSlowError ? 'too_slow' : undefined,
      );
    }
  }

  /**
   * The hourly resolve pass (ADR 0015 section 4; D21-03e step 5): fills the link of stored events that had none,
   * that occurred at or after `since` (the runner passes now - `events.backfill_days`, a bound parameter so the planner
   * can prune partitions), now that the catalogue or a site link knows the entity. At most `RESOLVE_MAX_ROWS` rows per
   * run. Only the link is written; a row stored redacted stays redacted (the fill-once trigger and the column grant
   * forbid anything else; an unresolved event was stored with all its free text withheld, security review M2). A site
   * event is linked only if it occurred while the site's active link stood (L4). Returns the number of rows linked.
   */
  async resolveUnlinked(since: Date, signal?: AbortSignal): Promise<number> {
    try {
      return await this.tx(signal, async (trx) => {
        const assets = await sql`
          WITH cand AS (
            SELECT e.id, e.occurred_at, a.id AS asset_id
            FROM events.event e
            JOIN core.asset a
              ON a.source_system = e.source_system AND a.external_id = e.payload->>'entityExternalId'
            WHERE e.source_system = ${this.sourceSystem}
              AND e.asset_id IS NULL AND e.project_id IS NULL
              AND e.occurred_at >= ${since}
              AND e.payload->>'entityType' = 'asset'
            LIMIT ${RESOLVE_MAX_ROWS}
          )
          UPDATE events.event e SET asset_id = cand.asset_id
          FROM cand
          WHERE e.id = cand.id AND e.occurred_at = cand.occurred_at
            AND e.asset_id IS NULL AND e.project_id IS NULL`.execute(trx);
        const linkedAssets = Number(assets.numAffectedRows ?? 0n);
        const left = RESOLVE_MAX_ROWS - linkedAssets;
        if (left <= 0) return linkedAssets;
        const sites = await sql`
          WITH cand AS (
            SELECT e.id, e.occurred_at, ps.project_id
            FROM events.event e
            JOIN core.project_source ps
              ON ps.source_system = e.source_system AND ps.external_id = e.payload->>'entityExternalId'
             AND ps.unlinked_at IS NULL
             AND ps.linked_at <= e.occurred_at
             AND (ps.retired_at IS NULL OR e.occurred_at < ps.retired_at)
            WHERE e.source_system = ${this.sourceSystem}
              AND e.asset_id IS NULL AND e.project_id IS NULL
              AND e.occurred_at >= ${since}
              AND e.payload->>'entityType' = 'site'
            LIMIT ${left}
          )
          UPDATE events.event e SET project_id = cand.project_id
          FROM cand
          WHERE e.id = cand.id AND e.occurred_at = cand.occurred_at
            AND e.asset_id IS NULL AND e.project_id IS NULL`.execute(trx);
        return linkedAssets + Number(sites.numAffectedRows ?? 0n);
      });
    } catch (error) {
      if (signal?.aborted) throw error;
      throw new EventsStoreError(
        sqlStateOf(error),
        0,
        error instanceof TransactionTooSlowError ? 'too_slow' : undefined,
      );
    }
  }
}
