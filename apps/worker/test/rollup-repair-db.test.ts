import { testDatabaseAdminUrl } from '@nexus/db/testing';
import { sql, type RawBuilder } from 'kysely';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { REPAIR_MAX_BUCKETS, REPAIR_SLICE_MS } from '../src/rollup/rollup-state.js';
import { runRollupTick, type RollupDeps } from '../src/rollup/rollup-runner.js';
import { RollupStore } from '../src/rollup/rollup-store.js';
import { DAY_MS, dayStartMs, FIVE_MIN_MS, floorTo, HOUR_MS } from '../src/rollup/rollup-time.js';
import {
  batch,
  fakeConnector,
  makeDbRig,
  makePoller,
  reading,
  scalar,
  seedFixtureCatalogue,
  setSetting,
  type DbRig,
} from './poll-rig.js';

const MIN = 60_000;
const DG = '43512'; // a DG Set in the legacy 22-asset fixture
const OTHER = '42426'; // an AC Sub-Meter

/**
 * The hourly repair of the rollups (Q57): packets the poll wrote into closed buckets without listing them (it lists at
 * most 100 per poll) still reach `rollup_5m`, the hours and the Dubai days. Real poll and real rollup ticks, as
 * nexus_worker. The clock starts at the real time, because `received_at` and `refreshed_at` are the database's `now()`.
 */
describe.skipIf(testDatabaseAdminUrl === undefined)(
  'rollup repair on PostgreSQL (Q57)',
  { timeout: 180_000 },
  () => {
    let rig: DbRig;
    let dg: string;
    let other: string;
    const base = Date.now();
    const clock = { t: base };
    const iso = (t: number): string => new Date(t).toISOString();

    const tick = (over: Partial<RollupDeps> = {}) =>
      runRollupTick({ db: rig.db, now: () => clock.t, ...over }, new AbortController().signal);
    /** Runs ticks until one does nothing; returns what they did. */
    const drain = async (over: Partial<RollupDeps> = {}) => {
      const total = { lateBuckets: 0, repairBuckets: 0, hours: 0, days: 0 };
      const warnings: string[] = [];
      for (let i = 0; i < 300; i++) {
        const { details, idle } = await tick(over);
        total.lateBuckets += details.lateBuckets;
        total.repairBuckets += details.repairBuckets ?? 0;
        total.hours += details.hours;
        total.days += details.days;
        warnings.push(...details.warnings.map((w) => w.code));
        if (idle) return { ...total, warnings };
      }
      throw new Error('the rollup job never became idle');
    };
    const packet = (asset: string, t: number, values: unknown, receivedAt?: number) =>
      rig.admin.query(
        `INSERT INTO telemetry.packet (asset_id, ts, values, received_at)
         VALUES ($1, $2, $3::jsonb, coalesce($4::timestamptz, now()))`,
        [asset, iso(t), JSON.stringify(values), receivedAt === undefined ? null : iso(receivedAt)],
      );
    const count = async (table: string, asset: string): Promise<number> =>
      Number(
        await scalar(rig.admin, `SELECT count(*) FROM telemetry.${table} WHERE asset_id = $1`, [
          asset,
        ]),
      );
    /** Number of readings of key `x` in the row of one bucket, or null when there is no row. */
    const readings = async (table: string, asset: string, bucket: number) =>
      (
        await rig.admin.query<{ n: number | null }>(
          `SELECT (stats->'x'->>'n')::int AS n FROM telemetry.${table} WHERE asset_id = $1 AND bucket = $2`,
          [asset, iso(bucket)],
        )
      ).rows[0]?.n ?? null;

    beforeAll(async () => {
      rig = await makeDbRig();
      await seedFixtureCatalogue(rig.db);
      for (const [table, unit, days, n] of [
        ['telemetry.packet', 'day', 12, 15],
        ['telemetry.rollup_5m', 'month', 45, 4],
        ['telemetry.rollup_1h', 'month', 45, 4],
      ]) {
        await rig.admin.query(
          `SELECT core.create_range_partitions('${table}', '${unit}', current_date - ${days}, ${n})`,
        );
      }
      const id = (external: string) =>
        scalar(rig.admin, `SELECT id FROM core.asset WHERE external_id = $1`, [external]);
      dg = await id(DG);
      other = await id(OTHER);
    });
    afterAll(async () => {
      await rig?.close();
    });
    beforeEach(async () => {
      clock.t = base;
      await rig.admin.query(
        `TRUNCATE telemetry.packet, telemetry.latest_packet, telemetry.rollup_5m, telemetry.rollup_1h,
                  telemetry.rollup_1d, integration.cursor, integration.sync_run`,
      );
      await setSetting(rig.admin, 'poll.subset_external_ids', null);
    });

    it('130 late buckets in one poll: the 30 the poll could not list are repaired over two hourly runs', async () => {
      const start = floorTo(base - 12 * HOUR_MS, HOUR_MS);
      await packet(other, start, { x: 1 }, start + 30_000);
      await drain(); // everything up to now is done once
      const pages = Array.from({ length: 130 }, (_, i) =>
        batch([reading(DG, new Date(start + i * FIVE_MIN_MS + MIN), { x: i })]),
      );
      const { poller } = makePoller(
        rig.db,
        fakeConnector(() => pages),
        {},
        { t: base },
      );
      const polled = await poller.run(new AbortController().signal);
      expect(polled.details.lateBuckets).toHaveLength(100);
      expect(polled.details.warnings).toContainEqual({ code: 'late_truncated', count: 30 });
      expect(await drain()).toMatchObject({ lateBuckets: 100, repairBuckets: 0 });
      expect(await count('rollup_5m', dg)).toBe(100); // what the charts missed

      clock.t += HOUR_MS;
      expect(await drain()).toMatchObject({
        lateBuckets: REPAIR_MAX_BUCKETS,
        repairBuckets: REPAIR_MAX_BUCKETS,
        warnings: [],
      });
      expect(await count('rollup_5m', dg)).toBe(100 + REPAIR_MAX_BUCKETS);
      clock.t += HOUR_MS;
      expect(await drain()).toMatchObject({ lateBuckets: 6, repairBuckets: 6 });
      expect(await count('rollup_5m', dg)).toBe(130);
      // The hours hold every reading too.
      expect(
        Number(
          await scalar(
            rig.admin,
            `SELECT sum((stats->'x'->>'n')::int) FROM telemetry.rollup_1h WHERE asset_id = $1`,
            [dg],
          ),
        ),
      ).toBe(130);
      // Nothing is left, and nothing is done twice.
      clock.t += HOUR_MS;
      expect(await drain()).toMatchObject({ lateBuckets: 0, repairBuckets: 0 });
    });

    it('a late packet changes the bucket row, its hour and its Dubai day', async () => {
      const day = dayStartMs(base) - 2 * DAY_MS; // closed, whatever the time of day
      const bucket = day + 10 * HOUR_MS;
      for (const m of [0, 1, 2])
        await packet(dg, bucket + m * MIN, { x: 5 }, bucket + (m + 1) * MIN);
      await drain();
      expect(await readings('rollup_1d', dg, day)).toBe(3);
      await packet(dg, bucket + 3 * MIN, { x: 500 }); // stored now, and no poll lists it
      expect(await drain()).toMatchObject({ lateBuckets: 0 }); // the repair ran less than an hour ago
      clock.t += HOUR_MS;
      expect(await drain()).toMatchObject({ repairBuckets: 1, lateBuckets: 1 });
      for (const [table, at] of [
        ['rollup_5m', bucket],
        ['rollup_1h', bucket],
        ['rollup_1d', day],
      ] as const) {
        expect(await readings(table, dg, at), table).toBe(4);
      }
      expect(
        Number(
          await scalar(
            rig.admin,
            `SELECT stats->'x'->>'max' FROM telemetry.rollup_1d WHERE asset_id = $1`,
            [dg],
          ),
        ),
      ).toBe(500);
    });

    it('packets that arrived in time but have no row get one; text-only packets never queue their bucket', async () => {
      const bucket = floorTo(base - HOUR_MS, FIVE_MIN_MS);
      await packet(dg, bucket + MIN, { x: 1 }, bucket + 2 * MIN);
      await packet(other, bucket + MIN, { s: 'on' }, bucket + 2 * MIN);
      await drain();
      await rig.admin.query(`DELETE FROM telemetry.rollup_5m WHERE asset_id = $1`, [dg]);
      await packet(other, bucket + 2 * MIN, { s: 'off' }); // late, still no number
      clock.t += HOUR_MS;
      expect(await drain()).toMatchObject({ repairBuckets: 1 });
      expect(await readings('rollup_5m', dg, bucket)).toBe(1);
      expect(await count('rollup_5m', other)).toBe(0);
      clock.t += HOUR_MS;
      expect(await drain()).toMatchObject({ repairBuckets: 0 });
    });

    it('never touches a bucket older than the 5-minute retention, nor the hour built on it', async () => {
      await setSetting(rig.admin, 'retention.rollup_5m_days', 7);
      try {
        const old = floorTo(base - 8 * DAY_MS, HOUR_MS);
        const kept = floorTo(base - 2 * DAY_MS, HOUR_MS);
        await rig.admin.query(
          `INSERT INTO telemetry.rollup_1h (asset_id, bucket, stats, packets) VALUES ($1, $2, '{"x": {"n": 60}}', 60)`,
          [dg, iso(old)],
        );
        await packet(other, kept, { x: 1 }, kept + MIN);
        await drain();
        await packet(dg, old + MIN, { x: 1 });
        await packet(dg, kept + MIN, { x: 1 });
        clock.t += HOUR_MS;
        expect(await drain()).toMatchObject({ repairBuckets: 1, lateBuckets: 1, warnings: [] });
        expect(await readings('rollup_5m', dg, kept)).toBe(1);
        expect(await readings('rollup_5m', dg, old)).toBeNull();
        expect(await readings('rollup_1h', dg, old)).toBe(60);
      } finally {
        await setSetting(rig.admin, 'retention.rollup_5m_days', 60);
      }
    });

    it('searches the arrivals in slices: a run the budget stops goes on in the next tick, a failed slice is kept', async () => {
      const bucket = floorTo(base - 5 * HOUR_MS, HOUR_MS);
      await packet(other, bucket, { x: 1 }, bucket + MIN);
      await drain();
      await rig.admin.query(`UPDATE telemetry.rollup_5m SET refreshed_at = $1`, [iso(bucket)]);
      // Four bursts, 20 minutes apart, in four buckets. The last complete search was before all of them.
      const arrived = [0, 1, 2, 3].map((i) => base - 90 * MIN + i * 20 * MIN);
      for (const [i, t] of arrived.entries())
        await packet(dg, bucket + i * FIVE_MIN_MS + MIN, { x: i }, t);
      const store = new RollupStore(rig.db);
      const load = async () => {
        const st = await store.loadState();
        if (st === null || st === 'invalid') throw new Error('no state');
        return st;
      };
      const st = await load();
      await store.saveState(
        { ...st, repair: { ...st.repair!, since: iso(arrived[0]!) } },
        undefined,
      );
      const slices: [number, number][] = [];
      let failAt = -1;
      class Watched extends RollupStore {
        override lateBuckets(q: Parameters<RollupStore['lateBuckets']>[0]): Promise<number[]> {
          slices.push([q.since, q.until - q.since]);
          if (slices.length === failAt)
            return Promise.reject(Object.assign(new Error('x'), { code: '57014' }));
          return super.lateBuckets(q);
        }
      }
      const watched = new Watched(rig.db);
      clock.t += HOUR_MS;
      // No budget: one slice in this tick, and the job says it is not finished.
      const step = () => tick({ store: watched, budgetMs: 0 });
      let first = await step();
      while (slices.length === 0) first = await step(); // the hour that closed meanwhile comes first
      expect(first.details).toMatchObject({ repairBuckets: 1, budgetReached: true });
      expect(slices).toEqual([[arrived[0], REPAIR_SLICE_MS]]);
      expect((await load()).repair).toMatchObject({
        more: true,
        since: iso(arrived[0]! + REPAIR_SLICE_MS),
      });
      // The next ticks go on (not an hour later); the time with no arrivals is skipped; the third slice fails.
      failAt = 3;
      const failed = await drain({ store: watched });
      expect(slices.slice(1)).toEqual([
        [arrived[1], REPAIR_SLICE_MS],
        [arrived[2], REPAIR_SLICE_MS],
      ]);
      expect(failed).toMatchObject({ repairBuckets: 1, warnings: ['step_failed'] });
      expect((await load()).repair).toMatchObject({
        more: false,
        since: iso(arrived[1]! + REPAIR_SLICE_MS),
      });
      // An hour later it starts at the slice that failed, not at the beginning.
      clock.t += HOUR_MS;
      slices.length = 0;
      failAt = -1;
      expect(await drain({ store: watched })).toMatchObject({ repairBuckets: 2, warnings: [] });
      expect(slices.map(([t]) => t)).toEqual(arrived.slice(2));
      expect(await count('rollup_5m', dg)).toBe(4);
    });

    it('a failed search is a warning and does not stop the normal work', async () => {
      const broken57014 = () => Promise.reject(Object.assign(new Error('x'), { code: '57014' }));
      class Broken extends RollupStore {
        override missingBuckets = broken57014;
        override firstLateArrival = broken57014;
      }
      const bucket = floorTo(base - HOUR_MS, FIVE_MIN_MS);
      await packet(dg, bucket, { x: 1 }, bucket + MIN);
      const broken = await drain({ store: new Broken(rig.db) });
      expect(broken.warnings).toEqual(['step_failed', 'step_failed']); // the two searches
      expect(await readings('rollup_5m', dg, bucket)).toBe(1);
      // The next run looks at everything the failed one did not.
      await packet(dg, bucket + MIN, { x: 1 });
      clock.t += HOUR_MS;
      expect(await drain()).toMatchObject({ repairBuckets: 1 });
      expect(await readings('rollup_5m', dg, bucket)).toBe(2);
    });

    it('the searches read late packets through packet_late_idx and only the partitions it needs', async () => {
      // Two days of packets that arrived in time and one that did not: the planner's own choice, nothing switched off.
      await rig.admin.query(
        `INSERT INTO telemetry.packet (asset_id, ts, values, received_at)
         SELECT $1, t, '{"x": 1}', t + interval '30 seconds'
           FROM generate_series($2::timestamptz, $3::timestamptz, interval '10 seconds') t`,
        [other, iso(base - 2 * DAY_MS), iso(base)],
      );
      await packet(dg, base - DAY_MS, { x: 1 });
      await rig.admin.query('ANALYZE telemetry.packet');
      const store = new RollupStore(rig.db);
      const range = { since: base - HOUR_MS, floor: base - 2 * DAY_MS, done: base, skip: [] };
      const planOf = async (query: RawBuilder<unknown>) => {
        const { rows } = await sql<{ 'QUERY PLAN': string }>`EXPLAIN ${query}`.execute(rig.db);
        return rows.map((r) => r['QUERY PLAN']).join('\n');
      };
      const limit = REPAIR_MAX_BUCKETS;
      const plan = await planOf(store.lateQuery({ ...range, until: base + HOUR_MS, limit }));
      // A partial index is usable only when the query repeats its condition.
      expect(plan).toMatch(/packet_p\d{8}_received_at_idx/);
      expect(new Set(plan.match(/packet_p\d{8}/g)).size, plan).toBeLessThanOrEqual(3);
      const missing = await planOf(store.missingQuery({ ...range, limit }));
      expect(new Set(missing.match(/packet_p\d{8}/g)).size, missing).toBeLessThanOrEqual(2);
      expect(await store.firstLateArrival({ ...range, since: base - 2 * DAY_MS })).toBeGreaterThan(
        base - MIN,
      );
    });
  },
);
