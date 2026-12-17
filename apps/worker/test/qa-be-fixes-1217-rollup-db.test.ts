import { testDatabaseAdminUrl } from '@nexus/db/testing';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ROLLUP_CURSOR, type RollupState } from '../src/rollup/rollup-state.js';
import { runRollupTick, type RollupDeps } from '../src/rollup/rollup-runner.js';
import { RollupStore } from '../src/rollup/rollup-store.js';
import { DAY_MS, dayStartMs, FIVE_MIN_MS, floorTo, HOUR_MS } from '../src/rollup/rollup-time.js';
import { makeDbRig, seedFixtureCatalogue, type DbRig } from './poll-rig.js';

const MIN = 60_000;

/** A small repeatable random generator (mulberry32). */
function rng(seed: number): () => number {
  let s = seed;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * QA of BE-FIXES-1217, Q57 and Q272. The measure of every test is the same: whatever happened on the way (stops, lost
 * leader locks, packets no poll listed), the rollup rows must be the ones a single uninterrupted run over the same
 * packets gives. Real rollup ticks as nexus_worker; `received_at` and `refreshed_at` are the database's own clock.
 */
describe.skipIf(testDatabaseAdminUrl === undefined)(
  'rollup repair and order, QA (Q57, Q272)',
  { timeout: 600_000 },
  () => {
    let rig: DbRig;
    let assets: string[];
    const base = Date.now();
    const clock = { t: base };
    const iso = (t: number): string => new Date(t).toISOString();

    const tick = (over: Partial<RollupDeps> = {}, signal = new AbortController().signal) =>
      runRollupTick({ db: rig.db, now: () => clock.t, ...over }, signal);
    const drain = async (over: Partial<RollupDeps> = {}) => {
      const total = { buckets: 0, lateBuckets: 0, repairBuckets: 0 };
      const warnings: string[] = [];
      for (let i = 0; i < 5_000; i++) {
        const { details, idle } = await tick(over);
        total.buckets += details.buckets;
        total.lateBuckets += details.lateBuckets;
        total.repairBuckets += details.repairBuckets ?? 0;
        warnings.push(...details.warnings.map((w) => w.code));
        if (idle) return { ...total, warnings };
      }
      throw new Error('the rollup job never became idle');
    };
    const packets = (rows: { a: string; t: number; v: unknown }[]) =>
      rig.admin.query(
        `INSERT INTO telemetry.packet (asset_id, ts, values)
         SELECT a, t, v FROM jsonb_to_recordset($1::jsonb) AS x(a uuid, t timestamptz, v jsonb) ON CONFLICT DO NOTHING`,
        [JSON.stringify(rows.map((r) => ({ ...r, t: iso(r.t) })))],
      );
    const lateRun = (buckets: number[]) =>
      rig.admin.query(
        `INSERT INTO integration.sync_run (source_system, job, status, details) VALUES ('datoms', 'live_poll', 'ok', $1)`,
        [JSON.stringify({ job: 'live_poll', lateBuckets: buckets.map(iso) })],
      );
    const load = async (): Promise<RollupState> => {
      const s = await new RollupStore(rig.db).loadState();
      if (s === null || s === 'invalid') throw new Error('no state');
      return s;
    };
    const snapshot = async () => {
      const out: Record<string, string[]> = {};
      for (const t of ['rollup_5m', 'rollup_1h', 'rollup_1d']) {
        const r = await rig.admin.query<{ x: string }>(
          `SELECT concat_ws(' ', asset_id, extract(epoch FROM bucket), packets, stats) AS x
             FROM telemetry.${t} ORDER BY asset_id, bucket`,
        );
        out[t] = r.rows.map((x) => x.x);
      }
      return out;
    };
    /** Compares the rows with those of one uninterrupted run from the start, and returns how many there are. */
    const expectSameAsOneRun = async () => {
      const got = await snapshot();
      await rig.admin.query(
        `TRUNCATE telemetry.rollup_5m, telemetry.rollup_1h, telemetry.rollup_1d, integration.cursor`,
      );
      await drain();
      const want = await snapshot();
      for (const t of Object.keys(want)) {
        const missing = want[t]!.filter((x) => !got[t]!.includes(x));
        expect(missing.slice(0, 3), `${t}: ${missing.length} rows differ`).toEqual([]);
        expect(got[t]!.length, t).toBe(want[t]!.length);
      }
      return {
        fiveMin: want['rollup_5m']!.length,
        hours: want['rollup_1h']!.length,
        days: want['rollup_1d']!.length,
      };
    };
    const readings = async (table: string, asset: string, bucket: number) =>
      (
        await rig.admin.query<{ n: number }>(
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
      assets = (
        await rig.admin.query<{ id: string }>(
          `SELECT id FROM core.asset WHERE source_system = 'datoms' ORDER BY id LIMIT 7`,
        )
      ).rows.map((r) => r.id);
      expect(assets).toHaveLength(7);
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
    });

    it('14 hours over a Dubai midnight, stopped after every batch, killed at random: the same rows as one run', async () => {
      const random = rng(57);
      // The last Dubai midnight that has 7 hours after it.
      let midnight = dayStartMs(base);
      if (base - midnight < 7 * HOUR_MS + 10 * MIN) midnight -= DAY_MS;
      const start = midnight - 7 * HOUR_MS;
      const stop = midnight + 7 * HOUR_MS;
      const pausedLevels = new Set<string>();
      let outOfOrder = 0;
      let kills = 0;
      let unlisted = 0;
      let killer: AbortController | null = null;
      class Watched extends RollupStore {
        override async refresh(...args: Parameters<RollupStore['refresh']>) {
          const [level, from] = args;
          const st = await super.loadState();
          if (st && st !== 'invalid' && !(level === '5m' && from >= Date.parse(st.fiveMin))) {
            // Other work runs: then no closed normal bucket with packets may be waiting.
            const closed = floorTo(clock.t - 2 * MIN, FIVE_MIN_MS);
            if ((await super.firstPacketIn(Date.parse(st.fiveMin), closed)) !== null) outOfOrder++;
          }
          const n = await super.refresh(...args);
          if (killer && random() < 0.5) killer.abort(new Error('the leader lock was lost')); // written, not saved
          return n;
        }
      }
      const store = new Watched(rig.db);
      for (let t = start; t < stop; t += FIVE_MIN_MS) {
        clock.t = t + FIVE_MIN_MS + 2 * MIN + 1_000; // the bucket t closed a second ago
        const rows = assets
          .filter(() => random() < 0.7)
          .map((a) => ({
            a,
            t: t + Math.floor(random() * FIVE_MIN_MS),
            v: { x: Math.round(random() * 50) } as object,
          }));
        const late: number[] = [];
        for (let i = Math.floor(random() * 3); i > 0; i--) {
          const lt = t - Math.floor(random() * 10 * HOUR_MS);
          if (lt < start) continue;
          const a = assets[Math.floor(random() * assets.length)]!;
          rows.push({ a, t: lt, v: random() < 0.9 ? { x: 100 + i, y: 1.234567 } : { s: 'text' } });
          if (random() < 0.5) late.push(floorTo(lt, FIVE_MIN_MS));
          else unlisted++;
        }
        await packets(rows);
        if (late.length > 0) await lateRun(late);
        for (let i = Math.floor(random() * 10); i >= 0; i--) {
          killer = random() < 0.08 ? new AbortController() : null;
          const signal = (killer ?? new AbortController()).signal;
          try {
            await tick({ store, budgetMs: 0, batchSize: 2 }, signal);
          } catch (error) {
            expect((error as Error).message).toBe('the leader lock was lost');
            kills++;
          }
          const st = await store.loadState();
          if (st && st !== 'invalid' && st.paused)
            pausedLevels.add(`${st.paused.level} ${st.paused.kind}`);
        }
      }
      killer = null;
      // From here with the normal time budget: the packets really arrived now, after the clock of this test, and a
      // search of arrivals past the watermark only ends when a tick has time for a second look.
      clock.t = Math.max(clock.t, base);
      for (let i = 0; i < 24; i++) {
        clock.t += HOUR_MS;
        const r = await drain({ store, batchSize: 2 });
        expect(r.warnings.filter((w) => w !== 'backlog')).toEqual([]);
        if (i > 1 && r.repairBuckets === 0) break;
      }
      const n = await expectSameAsOneRun();
      console.info(
        `[qa Q57] ${JSON.stringify(n)}, ${unlisted} late packets not listed, killed ${kills} times, ` +
          `stopped units set aside: ${[...pausedLevels].sort().join(', ')}`,
      );
      expect(outOfOrder).toBe(0);
      expect(kills).toBeGreaterThan(5);
      expect(pausedLevels.size).toBeGreaterThanOrEqual(2);
      expect(n.hours).toBeGreaterThan(50);
      expect(n.days).toBeGreaterThanOrEqual(7);
    });

    it('an hour that new buckets interrupt again and again gets every asset, and so does its day, with no late work to help', async () => {
      let midnight = dayStartMs(base);
      if (base - midnight < 4 * HOUR_MS) midnight -= DAY_MS;
      const paused = new Map<string, Set<string | null>>();
      const store = new RollupStore(rig.db);
      const rows = [];
      for (let t = midnight - 2 * HOUR_MS; t < midnight + 2 * HOUR_MS; t += FIVE_MIN_MS)
        for (const [i, a] of assets.entries()) rows.push({ a, t: t + i * 1_000, v: { x: i + 1 } });
      await packets(rows);
      await rig.admin.query(`UPDATE telemetry.packet SET received_at = ts`); // all in time: the repair has nothing to do
      clock.t = midnight - 2 * HOUR_MS + 2 * MIN;
      let done = 0;
      while (clock.t < midnight + 3 * HOUR_MS) {
        clock.t += MIN;
        const { details } = await tick({ store, budgetMs: 0, batchSize: 2 });
        done += details.repairBuckets ?? 0;
        const st = await store.loadState();
        if (st && st !== 'invalid' && st.paused) {
          const key = `${st.paused.level} ${st.paused.kind}`;
          paused.set(key, (paused.get(key) ?? new Set()).add(st.paused.after));
        }
      }
      await drain({ batchSize: 2 });
      console.info(
        `[qa Q272] places set aside: ${[...paused].map(([k, v]) => `${k} ${v.size}`).join(', ')}`,
      );
      expect(paused.get('1h normal')?.size).toBeGreaterThan(1);
      expect(done).toBe(0);
      const n = await expectSameAsOneRun();
      expect(n.hours).toBe(4 * 7);
      expect(n.days).toBe(7);
    });

    it('80 late buckets nobody listed, with the worker killed on the way: all repaired, at most 24 a run', async () => {
      const random = rng(24);
      const start = floorTo(base - 30 * HOUR_MS, HOUR_MS);
      await packets([{ a: assets[0]!, t: start, v: { x: 1 } }]);
      await drain();
      await packets(
        Array.from({ length: 80 }, (_, i) => ({
          a: assets[i % 5]!,
          t: start + i * 3 * FIVE_MIN_MS + MIN,
          v: { x: i },
        })),
      );
      let runs = 0;
      let last = -1;
      while (last !== 0 && runs < 10) {
        clock.t += HOUR_MS;
        runs++;
        last = 0;
        for (let i = 0; i < 2_000; i++) {
          const kill = new AbortController();
          class Killed extends RollupStore {
            override async saveState(...args: Parameters<RollupStore['saveState']>) {
              // Killed before or after the save: both must be harmless.
              if (random() < 0.05) kill.abort(new Error('killed'));
              await super.saveState(...args);
              if (random() < 0.05) kill.abort(new Error('killed'));
            }
          }
          try {
            const r = await tick({ store: new Killed(rig.db) }, kill.signal);
            last += r.details.lateBuckets;
            expect(r.details.repairBuckets).toBeLessThanOrEqual(24);
            if (r.idle) break;
          } catch (error) {
            expect((error as Error).message).toBe('killed');
            last++;
          }
        }
      }
      expect(runs).toBeGreaterThanOrEqual(4);
      expect(runs).toBeLessThan(10);
      expect((await expectSameAsOneRun()).fiveMin).toBe(80); // the first bucket is also one of the 80
    });

    it('a packet for an asset that a half done normal bucket already passed is repaired, listed or not', async () => {
      const bucket = floorTo(base - 3 * HOUR_MS, HOUR_MS);
      for (const listed of [true, false]) {
        await rig.admin.query(
          `TRUNCATE telemetry.packet, telemetry.rollup_5m, telemetry.rollup_1h, telemetry.rollup_1d, integration.cursor`,
        );
        clock.t = bucket + 8 * MIN;
        await packets(assets.map((a) => ({ a, t: bucket + MIN, v: { x: 1 } })));
        await tick({ budgetMs: 0, batchSize: 2 }); // the first two assets are done
        expect((await load()).cursor).toMatchObject({
          level: '5m',
          kind: 'normal',
          from: iso(bucket),
        });
        await packets([{ a: assets[0]!, t: bucket + 2 * MIN, v: { x: 9 } }]);
        if (listed) await lateRun([bucket]);
        // The bucket itself finishes without the packet; the hourly repair (its first run is due at once) finds it.
        await tick({ budgetMs: 0, batchSize: 4 });
        await tick({ budgetMs: 0, batchSize: 4 });
        expect(Date.parse((await load()).fiveMin)).toBeGreaterThan(bucket);
        expect(await readings('rollup_5m', assets[0]!, bucket)).toBe(1);
        clock.t += HOUR_MS + MIN;
        await drain({ batchSize: 2 });
        expect(await readings('rollup_5m', assets[0]!, bucket), `listed: ${listed}`).toBe(2);
        await expectSameAsOneRun();
      }
    });

    it('late buckets that overflow the queue of 1,000 are found by the repair', async () => {
      const start = floorTo(base - 4 * DAY_MS, HOUR_MS);
      await packets([{ a: assets[0]!, t: base - 20 * MIN, v: { x: 1 } }]);
      await drain();
      const st = await load();
      const filler = Array.from({ length: 1_000 }, (_, i) => iso(start + i * FIVE_MIN_MS));
      await new RollupStore(rig.db).saveState({ ...st, late: filler }, undefined);
      const mine = [0, 1, 2]
        .map((i) => base - 5 * HOUR_MS + i * FIVE_MIN_MS)
        .map((t) => floorTo(t, FIVE_MIN_MS));
      await packets(mine.map((t) => ({ a: assets[1]!, t: t + MIN, v: { x: 1 } })));
      await lateRun(mine);
      const first = await drain();
      expect(first.warnings).toContain('late_overflow');
      clock.t += HOUR_MS;
      await drain();
      for (const t of mine) expect(await readings('rollup_5m', assets[1]!, t)).toBe(1);
    });

    it('late work is finished while new buckets keep closing, and each new bucket is done in its own minute', async () => {
      const start = floorTo(base - 10 * HOUR_MS, HOUR_MS);
      clock.t = start + HOUR_MS + 2 * MIN;
      await packets([{ a: assets[0]!, t: start, v: { x: 1 } }]);
      await drain();
      const late = Array.from({ length: 12 }, (_, i) => start + i * FIVE_MIN_MS);
      await packets(late.flatMap((t) => assets.map((a) => ({ a, t: t + 90_000, v: { x: 5 } }))));
      await lateRun(late);
      let minutes = 0;
      // One tick a minute, one batch a tick: 4 batches for a bucket, so a late bucket is always stopped half way.
      for (; minutes < 240; minutes++) {
        clock.t += MIN;
        const open = floorTo(clock.t, FIVE_MIN_MS);
        if (minutes % 5 === 0) await packets([{ a: assets[2]!, t: open - MIN, v: { x: 1 } }]);
        await tick({ budgetMs: 0, batchSize: 2 });
        const st = await load();
        expect(clock.t - Date.parse(st.fiveMin)).toBeLessThanOrEqual(9 * MIN);
        if (st.late.length === 0 && st.lateHours.length === 0 && !st.cursor && !st.paused) break;
      }
      expect(minutes).toBeLessThan(120);
      await drain({ batchSize: 2 });
      await expectSameAsOneRun();
    });

    it('a place saved by the old code (no `repair`, no `paused`) is loaded and goes on after its last asset', async () => {
      const bucket = floorTo(base - 3 * HOUR_MS, HOUR_MS);
      await packets(assets.map((a) => ({ a, t: bucket + MIN, v: { x: 1 } })));
      await drain();
      await packets(assets.map((a) => ({ a, t: bucket + 2 * MIN, v: { x: 3 } })));
      const st = await load();
      const old: Partial<RollupState> = { ...st };
      delete old.repair;
      delete old.paused;
      const value = {
        ...old,
        late: [iso(bucket)],
        cursor: { level: '5m', kind: 'late', from: iso(bucket), after: assets[2] },
      };
      await rig.admin.query(
        `UPDATE integration.cursor SET value = $1 WHERE source_system = $2 AND job = $3`,
        [JSON.stringify(value), ROLLUP_CURSOR.source_system, ROLLUP_CURSOR.job],
      );
      const loaded = await load();
      expect(loaded).toMatchObject({ repair: null, paused: null, cursor: value.cursor });
      const { details } = await tick({ budgetMs: 60_000 });
      expect(details.warnings).toEqual([]);
      // The assets before the saved place were not done again by the late unit (the repair of the same tick finds them).
      expect(details.lateRows).toBe(4 + 7);
      await expectSameAsOneRun();
    });

    it('the state of the new code can be read by the old one: both new fields may be dropped in any state', async () => {
      const bucket = floorTo(base - 3 * HOUR_MS, HOUR_MS);
      clock.t = bucket + 8 * MIN;
      await packets(assets.map((a) => ({ a, t: bucket + MIN, v: { x: 1 } })));
      await drain();
      await packets(assets.map((a) => ({ a, t: bucket + 2 * MIN, v: { x: 2 } })));
      await packets(assets.map((a) => ({ a, t: bucket + 6 * MIN, v: { x: 2 } })));
      await lateRun([bucket]);
      await tick({ budgetMs: 0, batchSize: 2 });
      clock.t = bucket + 12 * MIN + 1_000;
      await tick({ budgetMs: 0, batchSize: 2 });
      const st = await load();
      expect(st.paused).toMatchObject({ kind: 'late', from: iso(bucket) });
      // A rollback: the old code drops `paused`, the late bucket is still in its queue and starts again.
      expect(st.late).toEqual([iso(bucket)]);
      await new RollupStore(rig.db).saveState({ ...st, paused: null, repair: null }, undefined);
      await drain({ batchSize: 2 });
      await expectSameAsOneRun();
    });

    // Found by QA (low: it needs a poll with more than 100 late buckets), Q280. `it.fails` turns red when it is fixed:
    // `received_at` is the start of the poll's transaction, so the row refreshed meanwhile looks newer than the packet.
    it.fails(
      'a packet whose transaction was open while its closed bucket was refreshed',
      async () => {
        const bucket = floorTo(base - 3 * HOUR_MS, HOUR_MS);
        await packets([{ a: assets[0]!, t: bucket + MIN, v: { x: 1 } }]);
        await drain();
        const poll = new pg.Client({ connectionString: rig.testDb.adminUrl });
        await poll.connect();
        try {
          await poll.query('BEGIN'); // received_at is the start of this transaction
          await poll.query(
            `INSERT INTO telemetry.packet (asset_id, ts, values) VALUES ($1, $2, '{"x": 7}')`,
            [assets[0], iso(bucket + 2 * MIN)],
          );
          await lateRun([bucket]); // another packet of an earlier poll: the bucket is refreshed now
          await drain();
          await poll.query('COMMIT');
        } finally {
          await poll.end();
        }
        clock.t += HOUR_MS;
        await drain();
        clock.t += HOUR_MS;
        await drain();
        expect(await readings('rollup_5m', assets[0]!, bucket)).toBe(2);
      },
    );
  },
);
