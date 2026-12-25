import 'reflect-metadata';
import { testDatabaseAdminUrl } from '@nexus/db/testing';
import { SYNC_WARNING_METRIC, syncRunDetailsSchema, type RollupDetails } from '@nexus/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { RollupJob, ROLLUP_JOB_NAME } from '../src/jobs/rollup.job.js';
import type { LivePollJob } from '../src/jobs/live-poll.job.js';
import type { Metrics } from '../src/observability/metrics.js';
import { runRollupTick, type RollupDeps } from '../src/rollup/rollup-runner.js';
import { RollupStore } from '../src/rollup/rollup-store.js';
import { ceilDayMs, dayStartMs, nextDayStartMs } from '../src/rollup/rollup-time.js';
import type { ScheduledJob } from '../src/scheduler/scheduler.js';
import type { SchedulerService } from '../src/scheduler/scheduler.service.js';
import { makeDbRig, type DbRig } from './poll-rig.js';

const MIN = 60_000;
const D10 = Date.parse('2031-03-10T00:00:00Z');
const at = (hhmmss: string, day = '2031-03-10'): string => `${day}T${hhmmss}Z`;

describe('rollup time rules (Dubai days)', () => {
  it('midnight Dubai is 20:00 UTC the day before; days are 24 h and have no daylight saving', () => {
    const noonUtc = Date.parse('2031-03-10T12:00:00Z');
    expect(new Date(dayStartMs(noonUtc)).toISOString()).toBe('2031-03-09T20:00:00.000Z');
    // 19:59 UTC is still 23:59 Dubai on the same local day; 20:00 UTC is the next local day.
    expect(new Date(dayStartMs(Date.parse(at('19:59:59')))).toISOString()).toBe(
      '2031-03-09T20:00:00.000Z',
    );
    expect(new Date(dayStartMs(Date.parse(at('20:00:00')))).toISOString()).toBe(
      '2031-03-10T20:00:00.000Z',
    );
    expect(new Date(nextDayStartMs(Date.parse('2031-03-09T20:00:00Z'))).toISOString()).toBe(
      '2031-03-10T20:00:00.000Z',
    );
    expect(new Date(ceilDayMs(Date.parse('2031-03-10T00:00:00Z'))).toISOString()).toBe(
      '2031-03-10T20:00:00.000Z',
    );
    expect(ceilDayMs(Date.parse('2031-03-09T20:00:00Z'))).toBe(Date.parse('2031-03-09T20:00:00Z'));
  });
});

describe('rollup job registration', () => {
  it('registers once at start and then every poll interval, leader only (the scheduler decides)', async () => {
    let registered: ScheduledJob | undefined;
    const scheduler = {
      register: (j: ScheduledJob) => void (registered = j),
    } as unknown as SchedulerService;
    const metrics: Metrics = { increment: () => undefined };
    const job = new RollupJob({} as never, metrics, scheduler);
    job.onModuleInit();
    expect(registered).toMatchObject({ name: ROLLUP_JOB_NAME, runOnStart: true });
    // No database here: the interval falls back to the default 60 s rather than failing the schedule.
    expect(await registered!.intervalMs()).toBe(60_000);
  });
});

describe.skipIf(testDatabaseAdminUrl === undefined)(
  'rollups on PostgreSQL (S4-01)',
  { timeout: 180_000 },
  () => {
    let rig: DbRig;
    let a: string;
    let b: string;
    let c: string;
    const clock = { t: 0 };
    const tick = (over: Partial<RollupDeps> = {}, signal = new AbortController().signal) =>
      runRollupTick({ db: rig.db, now: () => clock.t, ...over }, signal);

    const q = async <T extends Record<string, unknown>>(text: string, params: unknown[] = []) =>
      (await rig.admin.query<T>(text, params)).rows;
    const insertPackets = async (asset: string, rows: [string, Record<string, unknown>][]) => {
      for (const [ts, values] of rows) {
        await rig.admin.query(
          `INSERT INTO telemetry.packet (asset_id, ts, values) VALUES ($1, $2::timestamptz, $3::jsonb)`,
          [asset, ts, JSON.stringify(values)],
        );
      }
    };
    /** Runs ticks until one does nothing; returns the sum of what they did. */
    const drain = async (over: Partial<RollupDeps> = {}) => {
      const total = { buckets: 0, lateBuckets: 0, hours: 0, days: 0, ticks: 0, rows: 0 };
      let last: Awaited<ReturnType<typeof tick>> | undefined;
      for (let i = 0; i < 200; i++) {
        last = await tick(over);
        total.ticks++;
        total.buckets += last.details.buckets;
        total.lateBuckets += last.details.lateBuckets;
        total.hours += last.details.hours;
        total.days += last.details.days;
        total.rows += last.itemsWritten;
        if (last.idle) break;
      }
      return { ...total, last: last! };
    };
    const stats = (table: string, asset: string) =>
      q<{ bucket: Date; stats: Record<string, Record<string, number>>; packets: number }>(
        `SELECT bucket, stats, packets FROM telemetry.${table} WHERE asset_id = $1 ORDER BY bucket`,
        [asset],
      );
    const iso = (d: Date): string => d.toISOString();
    const iso0 = (t: number): string => new Date(t).toISOString();
    const load = async () => {
      const s = await new RollupStore(rig.db).loadState();
      if (s === null || s === 'invalid') throw new Error('the rollup state is missing or damaged');
      return s;
    };
    const lateRun = (buckets: string[]) =>
      rig.admin.query(
        `INSERT INTO integration.sync_run (source_system, job, status, details)
         VALUES ('datoms', 'live_poll', 'ok', $1::jsonb)`,
        [JSON.stringify({ job: 'live_poll', lateBuckets: buckets })],
      );

    beforeAll(async () => {
      rig = await makeDbRig();
      // Only the partitions these tests use: as after retention dropped everything older.
      for (const t of ['telemetry.rollup_5m', 'telemetry.rollup_1h']) {
        const kids = await q<{ name: string }>(
          `SELECT i.inhrelid::regclass::text AS name FROM pg_inherits i WHERE i.inhparent = $1::regclass`,
          [t],
        );
        for (const k of kids) await rig.admin.query(`DROP TABLE ${k.name}`);
      }
      await rig.admin.query(
        `SELECT core.create_range_partitions('telemetry.packet','day',DATE '2031-02-27',16)`,
      );
      await rig.admin.query(
        `SELECT core.create_range_partitions('telemetry.rollup_5m','month',DATE '2031-03-01',1)`,
      );
      await rig.admin.query(
        `SELECT core.create_range_partitions('telemetry.rollup_1h','month',DATE '2031-02-01',2)`,
      );
      const ids: string[] = [];
      for (const n of ['a', 'b', 'c', 'd', 'e']) {
        ids.push(
          (
            await q<{ id: string }>(
              `INSERT INTO core.asset (name, source_system, external_id) VALUES ($1,'datoms',$2) RETURNING id`,
              [`Rollup ${n}`, `rollup-${n}`],
            )
          )[0]!.id,
        );
      }
      [a, b, c] = ids as [string, string, string];
    });
    afterAll(async () => {
      await rig?.close();
    });
    beforeEach(async () => {
      await rig.admin.query(
        `TRUNCATE telemetry.packet, telemetry.rollup_5m, telemetry.rollup_1h, telemetry.rollup_1d,
                  integration.cursor, integration.sync_run RESTART IDENTITY`,
      );
      clock.t = Date.parse(at('10:12:00'));
    });

    it('5-minute stats are correct: numeric keys only, closed buckets only, absent (not zero) when empty', async () => {
      await insertPackets(a, [
        [at('10:00:10'), { x: 2, s: 'on' }],
        [at('10:01:10'), { x: 4, y: 10 }],
        [at('10:03:00'), { x: 6 }],
        [at('10:06:00'), { s: 'off' }], // only text: no numeric stats, no row
        [at('10:11:00'), { x: 0 }], // the bucket 10:10 is still open at 10:12 (grace 2 x 60 s)
      ]);
      const r1 = await drain();
      expect(r1.buckets).toBe(2); // 10:00 and 10:05 are closed; 10:05 has no numeric value, so no row
      const rows = await stats('rollup_5m', a);
      expect(r1.rows).toBe(1);
      expect(rows).toHaveLength(1);
      expect(iso(rows[0]!.bucket)).toBe('2031-03-10T10:00:00.000Z');
      expect(rows[0]!.packets).toBe(3);
      expect(rows[0]!.stats['x']).toEqual({ min: 2, max: 6, avg: 4, last: 6, n: 3 });
      expect(rows[0]!.stats['y']).toEqual({ min: 10, max: 10, avg: 10, last: 10, n: 1 });
      expect(rows[0]!.stats['s']).toBeUndefined(); // text values are not invented into numbers
      // Later the 10:10 bucket closes: a real reported 0 is a value, not a missing one.
      clock.t = Date.parse(at('10:18:00'));
      await drain();
      const after = await stats('rollup_5m', a);
      expect(after.map((x) => iso(x.bucket))).toEqual([
        '2031-03-10T10:00:00.000Z',
        '2031-03-10T10:10:00.000Z',
      ]);
      expect(after[1]!.stats['x']).toEqual({ min: 0, max: 0, avg: 0, last: 0, n: 1 });
    });

    it('does not touch a bucket before its grace has passed, and waits for a poll that is still running', async () => {
      await insertPackets(a, [[at('10:01:00'), { x: 1 }]]);
      clock.t = Date.parse(at('10:06:30')); // bucket ended 10:05; grace 2 min -> closes 10:07
      expect((await tick()).idle).toBe(true);
      expect(await q(`SELECT 1 FROM telemetry.rollup_5m`)).toHaveLength(0);
      clock.t = Date.parse(at('10:07:00'));
      // A poll that started before the bucket closed is still writing: it could add a packet after the refresh.
      const blocked = await tick({ pollStartedAt: () => Date.parse(at('10:06:50')) });
      expect(blocked.details.buckets).toBe(0);
      expect(await q(`SELECT 1 FROM telemetry.rollup_5m`)).toHaveLength(0);
      const open = await tick({ pollStartedAt: () => undefined });
      expect(open.details.buckets).toBe(1);
    });

    it('a late packet re-refreshes its closed bucket, then the hour and the day built from it', async () => {
      await insertPackets(a, [
        [at('10:00:10'), { x: 2 }],
        [at('10:03:00'), { x: 6 }],
        [at('10:30:00'), { x: 10 }],
      ]);
      clock.t = Date.parse(at('11:05:00'));
      await drain();
      expect((await stats('rollup_1h', a)).map((x) => x.stats['x']!['max'])).toEqual([10]);
      // The poll writes a late packet into the closed 10:00 bucket and records it (docs/07 section 5).
      await insertPackets(a, [[at('10:04:00'), { x: 100 }]]);
      await lateRun([new Date(at('10:00:00')).toISOString()]);
      const late = await drain();
      expect(late.lateBuckets).toBe(1);
      const five = await stats('rollup_5m', a);
      expect(five[0]!.stats['x']).toEqual({ min: 2, max: 100, avg: 36, last: 100, n: 3 });
      expect(five[0]!.packets).toBe(3);
      expect((await stats('rollup_1h', a))[0]!.stats['x']).toMatchObject({ max: 100, n: 4 });
      // A late bucket that is not refreshed yet is left to the normal path (it is not a re-run).
      await lateRun([new Date(at('11:00:00')).toISOString()]);
      expect((await drain()).lateBuckets).toBe(0);

      // Close the Dubai day (ends 20:00 UTC) and make another late packet: the day follows.
      clock.t = Date.parse(at('20:30:00'));
      await drain();
      expect((await stats('rollup_1d', a))[0]!.stats['x']).toMatchObject({ max: 100, n: 4 });
      await insertPackets(a, [[at('10:04:30'), { x: 500 }]]);
      await lateRun([new Date(at('10:00:00')).toISOString()]);
      const again = await drain();
      expect(again.lateBuckets).toBe(1);
      expect((await stats('rollup_1d', a))[0]!.stats['x']).toMatchObject({ max: 500, n: 5 });
      const state = await new RollupStore(rig.db).loadState();
      expect(state).toMatchObject({ late: [], lateHours: [], lateDays: [], cursor: null });
    });

    it('a due normal bucket goes before waiting late buckets, and before one that is stopped half way', async () => {
      const assets = (
        await q<{ id: string }>(
          `SELECT id FROM core.asset WHERE external_id LIKE 'rollup-%' ORDER BY id`,
        )
      ).map((x) => x.id);
      const all = async (time: string, x: number) => {
        for (const id of assets) await insertPackets(id, [[at(time), { x }]]);
      };
      await all('10:01:00', 1);
      await all('10:06:00', 1);
      clock.t = Date.parse(at('10:20:00'));
      await drain();
      // Two closed buckets get late packets; then a new bucket closes while the first one is half done.
      await all('10:02:00', 2);
      await all('10:07:00', 2);
      await lateRun([iso0(Date.parse(at('10:00:00'))), iso0(Date.parse(at('10:05:00')))]);
      const order: string[] = [];
      class Watched extends RollupStore {
        override refresh(...args: Parameters<RollupStore['refresh']>) {
          order.push(`${args[0]} ${iso0(args[1]).slice(11, 16)} x${args[3].length}`);
          return super.refresh(...args);
        }
      }
      const step = () => tick({ store: new Watched(rig.db), budgetMs: 0, batchSize: 2 });
      await step();
      expect(order).toEqual(['5m 10:00 x2']);
      expect((await load()).cursor).toMatchObject({ kind: 'late' });
      await all('10:21:00', 3);
      clock.t = Date.parse(at('10:28:00'));
      await step(); // the normal bucket is stopped half way too: the late one keeps its place
      const st = await load();
      expect(st.cursor).toMatchObject({ kind: 'normal', from: iso0(Date.parse(at('10:20:00'))) });
      expect(st.paused).toMatchObject({ kind: 'late', from: iso0(Date.parse(at('10:00:00'))) });
      for (let i = 0; i < 20; i++) if ((await step()).idle) break;
      // The late bucket goes on after its first batch (it does not start again), then the other one gets its turn.
      expect(order).toEqual([
        '5m 10:00 x2',
        ...['x2', 'x2', 'x1'].map((n) => `5m 10:20 ${n}`),
        ...['x2', 'x1'].map((n) => `5m 10:00 ${n}`),
        ...['x2', 'x2', 'x1'].map((n) => `5m 10:05 ${n}`),
      ]);
      expect(await load()).toMatchObject({ late: [], cursor: null, paused: null });
      for (const id of assets) {
        expect((await stats('rollup_5m', id)).map((x) => x.stats['x']!['n'])).toEqual([2, 2, 1]);
      }
    });

    it('hours are UTC hours and days are Dubai days: midnight Dubai (20:00 UTC) starts a new day', async () => {
      await insertPackets(a, [
        [at('19:59:00'), { x: 1 }], // 23:59 Dubai on 10 March
        [at('20:01:00'), { x: 3 }], // 00:01 Dubai on 11 March
      ]);
      clock.t = Date.parse('2031-03-12T00:00:00Z');
      await drain();
      expect((await stats('rollup_1h', a)).map((x) => iso(x.bucket))).toEqual([
        '2031-03-10T19:00:00.000Z',
        '2031-03-10T20:00:00.000Z',
      ]);
      const days = await stats('rollup_1d', a);
      expect(days.map((x) => iso(x.bucket))).toEqual([
        '2031-03-09T20:00:00.000Z',
        '2031-03-10T20:00:00.000Z',
      ]);
      expect(days.map((x) => x.stats['x']!['max'])).toEqual([1, 3]);
      expect(days.map((x) => x.packets)).toEqual([1, 1]);
      // A Dubai day that is not over is not written yet.
      await insertPackets(b, [[at('01:00:00', '2031-03-12'), { x: 7 }]]);
      clock.t = Date.parse('2031-03-12T02:10:00Z');
      await drain();
      expect(await stats('rollup_1d', b)).toHaveLength(0); // the Dubai day of 12 March ends 20:00 UTC on the 12th
      expect(await stats('rollup_1h', b)).toHaveLength(1);
    });

    it('never recomputes an hour or a day whose source rows were dropped by retention (I6)', async () => {
      // A good hourly row from the time the 5-minute rows still existed. The February 5-minute partition
      // is gone (only March exists), as after retention.
      await rig.admin.query(
        `INSERT INTO telemetry.rollup_1h (asset_id, bucket, stats, packets)
         VALUES ($1, '2031-02-28T10:00:00Z', '{"x":{"min":1,"max":9,"avg":5,"last":9,"n":40}}', 40)`,
        [a],
      );
      const before = await q(`SELECT stats, packets, refreshed_at FROM telemetry.rollup_1h`);
      // The SQL function itself refuses to build a bucket from a source that may be incomplete.
      const direct = await q<{ n: number }>(
        `SELECT telemetry.refresh_rollup_combine('telemetry.rollup_5m','telemetry.rollup_1h','1 hour',
                '2031-02-28T09:00Z','2031-02-28T12:00Z') AS n`,
      );
      expect(direct[0]!.n).toBe(0);
      expect(await q(`SELECT stats, packets, refreshed_at FROM telemetry.rollup_1h`)).toEqual(
        before,
      );
      // And the job skips those periods and says so.
      const store = new RollupStore(rig.db);
      await store.saveState(
        {
          v: 1,
          fiveMin: '2031-02-28T10:00:00.000Z',
          hour: '2031-02-28T10:00:00.000Z',
          day: '2031-02-27T20:00:00.000Z',
          lastPollRunId: 0,
          late: ['2031-02-28T10:05:00.000Z'],
          lateHours: ['2031-02-28T10:00:00.000Z'],
          lateDays: [],
          repair: null,
          attempts: {},
          transientSince: {},
          retry: [],
          parked: [],
          cursor: null,
          paused: null,
        },
        undefined,
      );
      clock.t = Date.parse('2031-03-02T12:00:00Z');
      const first0 = await tick();
      expect(first0.details.warnings).toContainEqual(
        expect.objectContaining({ code: 'retention_skipped', level: '5m' }),
      );
      expect(first0.details.warnings).toContainEqual(
        expect.objectContaining({ code: 'retention_skipped', level: '1h' }),
      );
      await drain();
      const first = await load();
      expect(first.fiveMin >= '2031-03-01T00:00:00.000Z').toBe(true);
      expect(first.hour >= '2031-03-01T00:00:00.000Z').toBe(true);
      const hour = await q(
        `SELECT stats, packets, refreshed_at FROM telemetry.rollup_1h WHERE asset_id = $1 AND bucket < '2031-03-01'`,
        [a],
      );
      expect(hour).toEqual(before); // the good hourly row is untouched
      // The day is built from hours that still exist (their partition is there), so it is correct.
      const day = await stats('rollup_1d', a);
      expect(day.map((x) => iso(x.bucket))).toEqual(['2031-02-27T20:00:00.000Z']);
      expect(day[0]!.stats['x']).toEqual({ min: 1, max: 9, avg: 5, last: 9, n: 40 });
    });

    it('reports skipped periods as a retention_skipped warning (first tick)', async () => {
      const store = new RollupStore(rig.db);
      await store.saveState(
        {
          v: 1,
          fiveMin: '2031-02-28T22:00:00.000Z',
          hour: '2031-02-28T22:00:00.000Z',
          day: '2031-02-28T20:00:00.000Z',
          lastPollRunId: 0,
          late: [],
          lateHours: [],
          lateDays: [],
          repair: null,
          attempts: {},
          transientSince: {},
          retry: [],
          parked: [],
          cursor: null,
          paused: null,
        },
        undefined,
      );
      clock.t = Date.parse('2031-03-02T12:00:00Z');
      const first = await tick();
      expect(first.details.warnings).toContainEqual({
        code: 'retention_skipped',
        level: '5m',
        count: 24, // 22:00 to 24:00 UTC
      });
      expect(first.details.warnings).toContainEqual({
        code: 'retention_skipped',
        level: '1h',
        count: 2,
      });
    });

    it('catches up in bounded ticks: one unit per tick when the budget is used, same result as a full run', async () => {
      for (let i = 0; i < 40; i++) {
        await insertPackets(a, [
          [new Date(Date.parse(at('10:00:10')) + i * 5 * MIN).toISOString(), { x: i }],
        ]);
      }
      clock.t = Date.parse(at('14:00:00'));
      const perTick: number[] = [];
      let ticks = 0;
      for (; ticks < 100; ticks++) {
        const r = await tick({ budgetMs: 0 });
        const d = r.details;
        perTick.push(d.buckets + d.hours + d.days + d.lateBuckets);
        if (r.idle) break;
      }
      expect(Math.max(...perTick)).toBe(1); // never more than one unit in a tick
      expect(ticks).toBeGreaterThan(40);
      const five = await stats('rollup_5m', a);
      expect(five).toHaveLength(40);
      expect(five.map((x) => x.stats['x']!['max'])).toEqual([...Array(40).keys()]);
      const hours = await stats('rollup_1h', a);
      expect(hours.length).toBeGreaterThanOrEqual(3);
      // A tick that stops early says so, and a backlog is reported.
      await rig.admin.query(
        `TRUNCATE integration.cursor, telemetry.rollup_5m, telemetry.rollup_1h`,
      );
      const first = await tick({ budgetMs: 0 });
      expect(first.details.budgetReached).toBe(true);
      expect(first.details.warnings).toContainEqual({
        code: 'backlog',
        buckets: expect.any(Number),
      });
    });

    it('resumes between asset batches: a stopped unit continues after the last finished asset', async () => {
      const assets = (
        await q<{ id: string }>(
          `SELECT id FROM core.asset WHERE external_id LIKE 'rollup-%' ORDER BY id`,
        )
      ).map((x) => x.id);
      for (const id of assets) await insertPackets(id, [[at('10:01:00'), { x: 1 }]]);
      clock.t = Date.parse(at('10:20:00'));
      const t1 = await tick({ budgetMs: 0, batchSize: 2 });
      expect(t1.details.budgetReached).toBe(true);
      expect(await q(`SELECT 1 FROM telemetry.rollup_5m`)).toHaveLength(2);
      const mid = await load();
      expect(mid.cursor).toMatchObject({ level: '5m', kind: 'normal' });
      const t2 = await tick({ budgetMs: 0, batchSize: 2 });
      expect(t2.details.budgetReached).toBe(true);
      expect(await q(`SELECT 1 FROM telemetry.rollup_5m`)).toHaveLength(4);
      const t3 = await tick({ budgetMs: 0, batchSize: 2 });
      expect(t3.details.buckets).toBe(1); // the bucket counts as done in the tick that finishes it
      expect(await q(`SELECT 1 FROM telemetry.rollup_5m`)).toHaveLength(5);
      expect((await load()).cursor).toBeNull();
    });

    it('stops when the leader lock is lost (abort mid-run) and a later run finishes the same work', async () => {
      const assets = (
        await q<{ id: string }>(
          `SELECT id FROM core.asset WHERE external_id LIKE 'rollup-%' ORDER BY id`,
        )
      ).map((x) => x.id);
      for (const id of assets) await insertPackets(id, [[at('10:01:00'), { x: 2 }]]);
      clock.t = Date.parse(at('10:20:00'));
      const controller = new AbortController();
      class AbortingStore extends RollupStore {
        override async refresh(...args: Parameters<RollupStore['refresh']>) {
          const rows = await super.refresh(...args);
          controller.abort(); // the lock is lost right after the first batch
          return rows;
        }
      }
      await expect(
        tick({ store: new AbortingStore(rig.db), batchSize: 2 }, controller.signal),
      ).rejects.toMatchObject({ name: 'AbortError' });
      expect(await q(`SELECT 1 FROM telemetry.rollup_5m`)).toHaveLength(2); // no write after the abort
      expect(await q(`SELECT 1 FROM integration.cursor`)).toHaveLength(0);
      const done = await drain({ batchSize: 2 });
      expect(done.buckets).toBe(1);
      const rows = await q<{ n: number }>(`SELECT count(*)::int AS n FROM telemetry.rollup_5m`);
      expect(rows[0]!.n).toBe(5);
    });

    it('is idempotent: re-running everything (even with the progress lost) changes nothing', async () => {
      await insertPackets(a, [
        [at('19:59:00'), { x: 1.25, z: 7 }],
        [at('20:01:00'), { x: 3.5 }],
        [at('20:02:00'), { x: 4.75 }],
      ]);
      await insertPackets(b, [[at('12:00:00'), { x: 9 }]]);
      clock.t = Date.parse('2031-03-12T00:00:00Z');
      await drain();
      const snap = async () => ({
        five: await q(
          `SELECT asset_id, bucket, stats, packets FROM telemetry.rollup_5m ORDER BY 1, 2`,
        ),
        hour: await q(
          `SELECT asset_id, bucket, stats, packets FROM telemetry.rollup_1h ORDER BY 1, 2`,
        ),
        day: await q(
          `SELECT asset_id, bucket, stats, packets FROM telemetry.rollup_1d ORDER BY 1, 2`,
        ),
      });
      const first = await snap();
      expect(first.five.length).toBeGreaterThan(0);
      await rig.admin.query(`DELETE FROM integration.cursor`); // progress lost: everything is done again
      await drain();
      expect(await snap()).toEqual(first);
      // And the SQL functions themselves, for the same windows, any number of times.
      for (let i = 0; i < 2; i++) {
        await q(`SELECT telemetry.refresh_rollup_5m('2031-03-10T19:00Z','2031-03-10T21:00Z')`);
        await q(
          `SELECT telemetry.refresh_rollup_combine('telemetry.rollup_5m','telemetry.rollup_1h','1 hour','2031-03-10T19:00Z','2031-03-10T21:00Z')`,
        );
      }
      expect(await snap()).toEqual(first);
    });

    it('SQL functions: windows are widened to whole buckets and p_assets limits the work', async () => {
      await insertPackets(a, [
        [at('10:00:10'), { x: 1 }],
        [at('10:04:50'), { x: 3 }],
      ]);
      await insertPackets(b, [[at('10:02:00'), { x: 5 }]]);
      // An unaligned window (10:01 to 10:03) still builds the whole 10:00 bucket, never a partial one.
      const n1 = await q<{ n: number }>(
        `SELECT telemetry.refresh_rollup_5m('2031-03-10T10:01:00Z','2031-03-10T10:03:00Z', ARRAY[$1]::uuid[]) AS n`,
        [a],
      );
      expect(n1[0]!.n).toBe(1);
      expect((await stats('rollup_5m', a))[0]!.stats['x']).toEqual({
        min: 1,
        max: 3,
        avg: 2,
        last: 3,
        n: 2,
      });
      expect(await stats('rollup_5m', b)).toHaveLength(0); // not in p_assets
      await q(`SELECT telemetry.refresh_rollup_5m('2031-03-10T10:00:00Z','2031-03-10T10:05:00Z')`);
      expect(await stats('rollup_5m', b)).toHaveLength(1);
      // Hour from a window inside the hour, for one asset.
      const n2 = await q<{ n: number }>(
        `SELECT telemetry.refresh_rollup_combine('telemetry.rollup_5m','telemetry.rollup_1h','1 hour',
                '2031-03-10T10:20Z','2031-03-10T10:40Z','UTC', ARRAY[$1]::uuid[]) AS n`,
        [a],
      );
      expect(n2[0]!.n).toBe(1);
      expect(await stats('rollup_1h', b)).toHaveLength(0);
      expect(c).toBeDefined();
    });

    it('writes a typed sync_run row for work and none for an idle tick; warnings count a metric', async () => {
      await insertPackets(a, [[at('10:01:00'), { x: 1 }]]);
      clock.t = Date.parse(at('10:20:00'));
      let registered: ScheduledJob | undefined;
      const scheduler = {
        register: (j: ScheduledJob) => void (registered = j),
      } as unknown as SchedulerService;
      const counted: string[] = [];
      const metrics: Metrics = {
        increment: (name, attrs) => void counted.push(`${name}:${String(attrs?.['code'])}`),
      };
      const poll = { poller: { inFlightSince: undefined } } as unknown as LivePollJob;
      const job = new RollupJob(rig.db, metrics, scheduler, poll);
      job.onModuleInit();
      expect(registered).toBeDefined();
      const details = (await job.run(new AbortController().signal, () => clock.t)) as RollupDetails;
      expect(details.buckets).toBe(1);
      const rows = await q<{
        status: string;
        source_system: string;
        details: unknown;
        items_written: number;
        lag_seconds: number | null;
      }>(
        `SELECT status, source_system, details, items_written, lag_seconds FROM integration.sync_run WHERE job = 'rollup'`,
      );
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ status: 'ok', source_system: 'nexus', items_written: 1 });
      const parsed = syncRunDetailsSchema.parse(rows[0]!.details);
      expect(parsed).toMatchObject({ job: 'rollup', buckets: 1, bucketRows: 1 });
      // Nothing to do: no row.
      expect(await job.run(new AbortController().signal, () => clock.t)).toBeNull();
      expect(await q(`SELECT 1 FROM integration.sync_run WHERE job = 'rollup'`)).toHaveLength(1);
      // A skipped period is a warning: the row is partial and the metric is counted.
      await new RollupStore(rig.db).saveState(
        {
          v: 1,
          fiveMin: '2031-02-28T23:00:00.000Z',
          hour: '2031-02-28T23:00:00.000Z',
          day: '2031-02-28T20:00:00.000Z',
          lastPollRunId: 0,
          late: [],
          lateHours: [],
          lateDays: [],
          repair: null,
          attempts: {},
          transientSince: {},
          retry: [],
          parked: [],
          cursor: null,
          paused: null,
        },
        undefined,
      );
      await job.run(new AbortController().signal, () => clock.t);
      const partial = await q<{ status: string }>(
        `SELECT status FROM integration.sync_run WHERE job = 'rollup' ORDER BY id DESC LIMIT 1`,
      );
      expect(partial[0]!.status).toBe('partial');
      expect(counted).toContain(`${SYNC_WARNING_METRIC}:retention_skipped`);
    });

    it('a damaged cursor does not stop the job: it warns and starts again from the floors (M1c)', async () => {
      await insertPackets(a, [[at('10:01:00'), { x: 1 }]]);
      clock.t = Date.parse(at('10:20:00'));
      await rig.admin.query(
        `INSERT INTO integration.cursor (source_system, job, value) VALUES ('nexus','rollup','{"v":1,"fiveMin":"not a date"}'::jsonb)`,
      );
      const first = await tick();
      expect(first.details.warnings).toContainEqual({ code: 'cursor_invalid' });
      expect(first.details.buckets).toBe(1);
      expect(await stats('rollup_5m', a)).toHaveLength(1);
      // The damaged value is replaced: the next tick is clean.
      expect((await tick()).details.warnings).toEqual([]);
      expect(await new RollupStore(rig.db).loadState()).not.toBe('invalid');
    });

    it('a cursor that points outside what is possible is pulled back (L3)', async () => {
      await insertPackets(a, [[at('10:01:00'), { x: 1 }]]);
      clock.t = Date.parse(at('10:20:00'));
      await tick(); // creates the state
      const store = new RollupStore(rig.db);
      const state = (await store.loadState()) as Exclude<
        Awaited<ReturnType<RollupStore['loadState']>>,
        null | 'invalid'
      >;
      await store.saveState(
        {
          ...state,
          fiveMin: '2099-01-01T00:00:00.000Z', // in the future
          hour: '2099-01-01T00:00:00.000Z',
          day: '1999-01-01T00:00:00.000Z', // before 2020
          lastPollRunId: 999_999,
        },
        undefined,
      );
      await tick();
      const fixed = (await store.loadState()) as {
        fiveMin: string;
        hour: string;
        day: string;
        lastPollRunId: number;
      };
      expect(Date.parse(fixed.fiveMin)).toBeLessThanOrEqual(clock.t);
      expect(Date.parse(fixed.hour)).toBeLessThanOrEqual(Date.parse(fixed.fiveMin));
      expect(Date.parse(fixed.day)).toBeLessThanOrEqual(Date.parse(fixed.hour));
      expect(Date.parse(fixed.day)).toBeGreaterThan(Date.parse('2020-01-01'));
      expect(fixed.lastPollRunId).toBe(0); // no poll run exists
    });

    it('a stopped unit below the retention floor is not resumed, and a failing late unit is parked so the queue moves (M1a, M1b)', async () => {
      await insertPackets(a, [
        [at('10:01:00'), { x: 1 }],
        [at('10:11:00'), { x: 2 }],
      ]);
      clock.t = Date.parse(at('11:00:00'));
      await drain(); // 10:00 and 10:10 are done
      const store = new RollupStore(rig.db);
      const state = (await store.loadState()) as Exclude<
        Awaited<ReturnType<RollupStore['loadState']>>,
        null | 'invalid'
      >;
      // The partition under an interrupted late unit is gone (below the floor); two other late buckets wait,
      // one of which can never be refreshed.
      const bad = '2031-03-10T10:00:00.000Z';
      const good = '2031-03-10T10:10:00.000Z';
      await store.saveState(
        {
          ...state,
          late: [bad, good],
          cursor: { level: '5m', kind: 'late', from: '2031-02-20T10:00:00.000Z', after: null },
        },
        undefined,
      );
      await rig.admin.query(
        `UPDATE telemetry.rollup_5m SET stats = '{"x":{"min":0,"max":0,"avg":0,"last":0,"n":1}}' WHERE bucket = $1`,
        [good],
      );
      class FailingStore extends RollupStore {
        override async refresh(...args: Parameters<RollupStore['refresh']>) {
          // 23514 = check_violation (what a dropped partition gives): a permanent error
          if (args[0] === '5m' && args[1] === Date.parse(bad)) {
            throw Object.assign(new Error('boom'), { code: '23514' });
          }
          return super.refresh(...args);
        }
      }
      const failing = new FailingStore(rig.db);
      const t1 = await tick({ store: failing });
      expect(t1.details.warnings).toContainEqual({
        code: 'retention_skipped',
        level: '5m',
        count: 1,
      });
      expect(t1.details.warnings).toContainEqual(expect.objectContaining({ code: 'step_failed' }));
      expect(((await store.loadState()) as { cursor: unknown }).cursor).toBeNull();
      // The bad unit blocks the front of the queue for four more ticks, then it is parked.
      for (let i = 0; i < 3; i++) await tick({ store: failing });
      expect(((await store.loadState()) as { late: string[] }).late).toEqual([bad, good]);
      const t5 = await tick({ store: failing });
      expect(t5.details.warnings).toContainEqual({
        code: 'unit_parked',
        level: '5m',
        kind: 'late',
        from: bad,
      });
      expect(t5.details.parked).toBe(1);
      const parked = (await store.loadState()) as {
        late: string[];
        parked: { from: string }[];
        retry: { from: string }[];
        attempts: object;
      };
      expect(parked.late).toEqual([good]);
      expect(parked.parked.map((p) => p.from)).toEqual([bad]);
      expect(parked.retry.map((p) => p.from)).toEqual([bad]);
      expect(parked.attempts).toEqual({});
      // The queue moves again: the good bucket is refreshed on the next tick.
      const t6 = await tick({ store: failing });
      expect(t6.details.lateBuckets).toBe(1);
      expect(t6.details.retrying).toBe(1);
      expect((await stats('rollup_5m', a))[1]!.stats['x']).toMatchObject({ max: 2, n: 1 });
      // Not tried again within the hour, even when the cause is fixed ...
      expect((await tick({ store })).details.lateBuckets).toBe(0);
      // ... and after the hour it is retried and succeeds: the data was never given up.
      await rig.admin.query(`DELETE FROM telemetry.rollup_5m WHERE bucket = $1`, [bad]);
      clock.t += 61 * MIN;
      const retried = await tick({ store });
      expect(retried.details.lateBuckets).toBe(1);
      expect(retried.details.retrying).toBe(0);
      expect((await stats('rollup_5m', a))[0]!.stats['x']).toMatchObject({ max: 1, n: 1 });
      expect(((await store.loadState()) as { retry: unknown[] }).retry).toEqual([]);
    });

    for (const level of ['5m', '1h'] as const) {
      it(`a period on the retry list does not block the queue: new ${level} periods keep being rolled up (B1)`, async () => {
        await insertPackets(a, [
          [at('10:01:00'), { x: 1 }],
          [at('12:01:00'), { x: 5 }],
        ]);
        clock.t = Date.parse(at('11:30:00'));
        await drain();
        const store = new RollupStore(rig.db);
        const stuck = Date.parse(at('10:00:00'));
        class Stuck extends RollupStore {
          override async refresh(...args: Parameters<RollupStore['refresh']>): Promise<number> {
            if (args[0] === level && args[1] === stuck) {
              throw Object.assign(new Error('permanent'), { code: '22003' });
            }
            return super.refresh(...args);
          }
        }
        const failing = new Stuck(rig.db);
        // 1. The normal unit at 10:00 is made current again and fails with a permanent error: parked.
        const state = await load();
        await store.saveState(
          level === '5m' ? { ...state, fiveMin: iso0(stuck) } : { ...state, hour: iso0(stuck) },
          undefined,
        );
        for (let i = 0; i < 5; i++) await tick({ store: failing });
        const parked = await load();
        expect(parked.retry.map((r) => r.level)).toEqual([level]);
        // 2. A late packet in the parked period is recorded for the same period (and its hour), as the poll does.
        await store.saveState(
          {
            ...parked,
            late: ['2031-03-10T10:00:00.000Z'],
            lateHours: level === '1h' ? ['2031-03-10T10:00:00.000Z'] : [],
          },
          undefined,
        );
        // 3. The queue keeps moving: a later period (12:00) is rolled up although 10:00 keeps failing.
        clock.t = Date.parse(at('13:30:00'));
        await drain({ store: failing });
        const after = await load();
        expect(after.late).toEqual([]);
        expect(after.lateHours).toEqual([]);
        expect(Date.parse(after.fiveMin)).toBeGreaterThanOrEqual(Date.parse(at('13:00:00')));
        expect(Date.parse(after.hour)).toBeGreaterThanOrEqual(Date.parse(at('13:00:00')));
        const hours = (await stats('rollup_1h', a)).map((r) => iso(r.bucket));
        expect(hours).toContain('2031-03-10T12:00:00.000Z');
        expect(after.retry.map((r) => r.from)).toEqual(['2031-03-10T10:00:00.000Z']); // still retried
      });
    }

    it('a transient error never parks a unit, however often it repeats (N1a)', async () => {
      await insertPackets(a, [[at('10:01:00'), { x: 1 }]]);
      clock.t = Date.parse(at('11:00:00'));
      await drain();
      const store = new RollupStore(rig.db);
      const state = await load();
      const bad = '2031-03-10T10:00:00.000Z';
      await store.saveState({ ...state, late: [bad] }, undefined);
      for (const code of ['40001', '57014', '55P03', undefined]) {
        class Transient extends RollupStore {
          override async refresh(...args: Parameters<RollupStore['refresh']>): Promise<number> {
            void args;
            throw Object.assign(new Error('transient'), code ? { code } : {});
          }
        }
        for (let i = 0; i < 10; i++) await tick({ store: new Transient(rig.db) });
      }
      const after = await load();
      expect(after.late).toEqual([bad]);
      expect(after.parked).toEqual([]);
      expect(after.retry).toEqual([]);
      // Only a unit that has been failing for more than 24 h is parked.
      clock.t += 25 * 60 * MIN;
      class Always extends RollupStore {
        override async refresh(...args: Parameters<RollupStore['refresh']>): Promise<number> {
          void args;
          throw Object.assign(new Error('transient'), { code: '40001' });
        }
      }
      const t = await tick({ store: new Always(rig.db) });
      expect(t.details.warnings).toContainEqual(expect.objectContaining({ code: 'unit_parked' }));
    });

    it('a long unit with an occasional failure is not parked, because every good batch resets the count (N1b)', async () => {
      const assets = (
        await q<{ id: string }>(
          `SELECT id FROM core.asset WHERE external_id LIKE 'rollup-%' ORDER BY id`,
        )
      ).map((x) => x.id);
      for (const id of assets) await insertPackets(id, [[at('10:01:00'), { x: 1 }]]);
      clock.t = Date.parse(at('10:20:00'));
      let calls = 0;
      class Flaky extends RollupStore {
        override async refresh(...args: Parameters<RollupStore['refresh']>): Promise<number> {
          calls++;
          if (calls % 2 === 0) throw Object.assign(new Error('flaky'), { code: '23514' });
          return super.refresh(...args);
        }
      }
      const flaky = new Flaky(rig.db);
      let parkedCount = 0;
      for (let i = 0; i < 12; i++) {
        const r = await tick({ store: flaky, batchSize: 1 });
        parkedCount += r.details.parked;
        if (r.idle) break;
      }
      expect(parkedCount).toBe(0);
      expect(await q(`SELECT 1 FROM telemetry.rollup_5m`)).toHaveLength(5);
      expect((await load()).attempts).toEqual({});
    });

    it('the SQL functions refuse a wrong width or zone, a window over 2 days, and buckets with no partition (L1, M1d)', async () => {
      const bad = (text: string) => expect(rig.admin.query(text)).rejects.toThrow();
      await bad(
        `SELECT telemetry.refresh_rollup_combine('telemetry.rollup_5m','telemetry.rollup_1h','1 day','2031-03-10T00:00Z','2031-03-10T02:00Z')`,
      );
      await bad(
        `SELECT telemetry.refresh_rollup_combine('telemetry.rollup_5m','telemetry.rollup_1h','1 hour','2031-03-10T00:00Z','2031-03-10T02:00Z','Asia/Dubai')`,
      );
      await bad(
        `SELECT telemetry.refresh_rollup_combine('telemetry.rollup_1h','telemetry.rollup_1d','1 hour','2031-03-10T00:00Z','2031-03-10T02:00Z','Asia/Dubai')`,
      );
      await bad(
        `SELECT telemetry.refresh_rollup_combine('telemetry.rollup_1h','telemetry.rollup_1d','1 day','2031-03-10T00:00Z','2031-03-10T02:00Z','UTC')`,
      );
      await bad(
        `SELECT telemetry.refresh_rollup_combine('telemetry.rollup_5m','telemetry.rollup_1h','1 hour','2031-03-10T00:00Z','2031-03-12T00:00:01Z')`,
      );
      // NULL arguments and a 5-minute window over 2 days are refused too (N2).
      await bad(`SELECT telemetry.refresh_rollup_5m(NULL, '2031-03-10T02:00Z')`);
      await bad(`SELECT telemetry.refresh_rollup_5m('2031-03-10T00:00Z', NULL)`);
      await bad(`SELECT telemetry.refresh_rollup_5m('2031-03-10T00:00Z','2031-03-12T00:00:01Z')`);
      await bad(
        `SELECT telemetry.refresh_rollup_combine('telemetry.rollup_5m','telemetry.rollup_1h','1 hour','2031-03-10T00:00Z','2031-03-10T02:00Z',NULL)`,
      );
      await bad(
        `SELECT telemetry.refresh_rollup_combine('telemetry.rollup_5m','telemetry.rollup_1h',NULL,'2031-03-10T00:00Z','2031-03-10T02:00Z')`,
      );
      // The functions pin their search_path.
      const sp = await q<{ proconfig: string[] }>(
        `SELECT proconfig FROM pg_proc WHERE proname IN ('refresh_rollup_5m','refresh_rollup_combine')`,
      );
      expect(sp.every((r) => r.proconfig?.includes('search_path=pg_catalog, pg_temp'))).toBe(true);
      // A bucket before the oldest rollup_5m partition (March 2031) has no partition: 0 rows, not an error.
      await insertPackets(a, [[at('10:00:10', '2031-03-05'), { x: 1 }]]);
      const n = await q<{ n: number }>(
        `SELECT telemetry.refresh_rollup_5m('2031-02-28T10:00Z','2031-02-28T10:05Z') AS n`,
      );
      expect(n[0]!.n).toBe(0);
      // The target case: 5-minute rows kept longer than the hourly partitions (January has a 5-minute
      // partition but no hourly one): nothing is written and nothing fails.
      await q(
        `SELECT core.create_range_partitions('telemetry.rollup_5m','month',DATE '2031-01-01',1)`,
      );
      try {
        await q(
          `INSERT INTO telemetry.rollup_5m (asset_id, bucket, stats, packets)
           VALUES ($1, '2031-01-15T10:00:00Z', '{"x":{"min":1,"max":1,"avg":1,"last":1,"n":1}}', 1)`,
          [a],
        );
        const m = await q<{ n: number }>(
          `SELECT telemetry.refresh_rollup_combine('telemetry.rollup_5m','telemetry.rollup_1h','1 hour','2031-01-15T09:00Z','2031-01-15T12:00Z') AS n`,
        );
        expect(m[0]!.n).toBe(0);
        expect(await q(`SELECT 1 FROM telemetry.rollup_1h`)).toHaveLength(0);
      } finally {
        const kids = await q<{ name: string }>(
          `SELECT i.inhrelid::regclass::text AS name FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid
           WHERE i.inhparent = 'telemetry.rollup_5m'::regclass
             AND pg_get_expr(c.relpartbound, c.oid) LIKE '%2031-01-01%'`,
        );
        for (const k of kids) await rig.admin.query(`DROP TABLE ${k.name}`);
      }
    });

    it('the worker role can write the rollup tables and run the functions, and cannot delete from them', async () => {
      await expect(rig.db.deleteFrom('telemetry.rollup_5m').execute()).rejects.toThrow(
        /permission denied/,
      );
      await expect(rig.db.deleteFrom('telemetry.rollup_1d').execute()).rejects.toThrow(
        /permission denied/,
      );
    });

    it('a 5-minute bucket without any packet stays absent', async () => {
      await insertPackets(a, [[at('10:01:00'), { x: 1 }]]);
      clock.t = Date.parse(at('11:00:00'));
      await drain();
      const buckets = await q<{ n: number }>(`SELECT count(*)::int AS n FROM telemetry.rollup_5m`);
      expect(buckets[0]!.n).toBe(1); // 11 hours of nothing else, and no zero rows
      expect(D10).toBeGreaterThan(0);
    });
  },
);
