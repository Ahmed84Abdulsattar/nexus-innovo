import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { SourceReading, SourceReadingBatch } from '@nexus/connectors-core';
import { testDatabaseAdminUrl } from '@nexus/db/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runRollupTick } from '../src/rollup/rollup-runner.js';
import { ceilDayMs, floorTo, HOUR_MS, FIVE_MIN_MS } from '../src/rollup/rollup-time.js';
import {
  fakeConnector,
  makeDbRig,
  makePoller,
  scalar,
  setSetting,
  type DbRig,
} from './poll-rig.js';

const FIXTURES = fileURLToPath(
  new URL('../../../packages/datoms-client/fixtures/', import.meta.url),
);
const MIN = 60_000;
const N = 5_000;
const PAGE = 500;
const BUCKETS = 12; // one hour of 5-minute buckets, 5 packets each

interface Row {
  asset_id: string;
  success: boolean;
  data?: { time: string; parameters: Record<string, unknown> };
}

/**
 * The rollup job at design scale (S4-01): the 5,000-asset replay rig of S3-03 (real recorded rows cycled
 * over 5,000 assets, written by the real poll as nexus_worker), then one hour of 5-minute buckets, the hour
 * close and a Dubai day close, each run through the real rollup ticks. Every tick must stay under 30 s.
 * Measured numbers are printed as `[bench rollup]` and copied into docs/06 and docs/07.
 */
describe.skipIf(testDatabaseAdminUrl === undefined)(
  'rollups at 5,000 assets',
  { timeout: 1_800_000 },
  () => {
    let rig: DbRig;

    beforeAll(async () => {
      rig = await makeDbRig();
      const list = JSON.parse(readFileSync(`${FIXTURES}assets-list-legacy-22.json`, 'utf8')) as {
        body: { data: { id: string; category_name: string }[] };
      };
      const categories = list.body.data.map((a) => a.category_name);
      await rig.admin.query(
        `INSERT INTO core.asset (name, source_system, external_id, source_type_name, source_type_id, asset_type_id)
       SELECT 'Replay ' || g, 'datoms', (100000 + g)::text, c.cat, '18',
              (SELECT id FROM core.asset_type WHERE c.cat = ANY (source_names) LIMIT 1)
       FROM generate_series(1, $1::int) g
       JOIN LATERAL (SELECT ($2::text[])[1 + (g % $3::int)] AS cat) c ON true`,
        [N, categories, categories.length],
      );
      await setSetting(rig.admin, 'poll.subset_external_ids', null);
    });
    afterAll(async () => {
      await rig?.close();
    });

    it('every tick stays under 30 s: closed buckets, the hour close and the Dubai day close', async () => {
      const recorded = (
        JSON.parse(readFileSync(`${FIXTURES}bulk-fleet-page1-run1.json`, 'utf8')) as {
          body: { data: Row[] };
        }
      ).body.data.filter((r) => r.success);
      const list = JSON.parse(readFileSync(`${FIXTURES}assets-list-legacy-22.json`, 'utf8')) as {
        body: { data: { id: string; category_name: string }[] };
      };
      const byCategory = new Map<string, Row[]>();
      for (const a of list.body.data) {
        const row = recorded.find((r) => r.asset_id === a.id);
        if (row) byCategory.set(a.category_name, [...(byCategory.get(a.category_name) ?? []), row]);
      }
      const assets = (
        await rig.admin.query<{ external_id: string; source_type_name: string }>(
          `SELECT external_id, source_type_name FROM core.asset WHERE name LIKE 'Replay %' ORDER BY external_id`,
        )
      ).rows;
      expect(assets).toHaveLength(N);

      // A Dubai day two days ahead: inside the packet partitions the test database has, and "closed" for a
      // rollup clock set after it. The poll's own clock is set inside the first hour of that day.
      const day = ceilDayMs(Date.now() + 2 * 24 * HOUR_MS);
      const H0 = day + 3 * HOUR_MS; // 03:00 Dubai
      const pollClock = { t: H0 + 8 * MIN };
      const readingsFor = (tick: number): SourceReading[] =>
        assets.map((a, i) => {
          const shapes = byCategory.get(a.source_type_name)!;
          const params = shapes[i % shapes.length]!.data!.parameters;
          return {
            externalAssetId: a.external_id,
            ts: new Date(H0 + (tick + 1) * 50_000),
            values: Object.fromEntries(Object.entries(params).filter(([, v]) => v !== null)),
            seenKeys: Object.keys(params),
          };
        });
      const pages = (readings: SourceReading[]): SourceReadingBatch[] => {
        const out: SourceReadingBatch[] = [];
        for (let i = 0; i < readings.length; i += PAGE) {
          out.push({ readings: readings.slice(i, i + PAGE), noData: [], invalid: [] });
        }
        return out;
      };
      const poller = makePoller(
        rig.db,
        fakeConnector((call) => pages(readingsFor(call - 1))),
        {},
        pollClock,
      );
      for (let tick = 0; tick < 5; tick++) {
        await poller.poller.run(new AbortController().signal);
        pollClock.t += MIN;
      }
      // The other 11 buckets of the hour are copies of the first (same values, shifted time): the load is real
      // (25,000 packets and 103-key DG Set rows per bucket); only the polling of them is skipped.
      const t0 = performance.now();
      for (let k = 1; k < BUCKETS; k++) {
        await rig.admin.query(
          `INSERT INTO telemetry.packet (asset_id, ts, values, received_at)
           SELECT asset_id, ts + $1::int * interval '5 minutes', values, received_at
           FROM telemetry.packet WHERE ts >= $2::timestamptz AND ts < $3::timestamptz`,
          [k, new Date(H0), new Date(H0 + FIVE_MIN_MS)],
        );
      }
      const packets = Number(await scalar(rig.admin, `SELECT count(*) FROM telemetry.packet`));
      console.info(
        `[bench rollup] ${packets} packets in ${BUCKETS} buckets (copy took ${Math.round(performance.now() - t0)} ms)`,
      );
      expect(packets).toBe(N * 5 * BUCKETS);

      // --- 5-minute buckets and the hour: one tick per five minutes of (fake) clock time.
      const clock = { t: 0 };
      const durations: {
        label: string;
        ms: number;
        buckets: number;
        hours: number;
        days: number;
      }[] = [];
      const run = async (label: string) => {
        const t = performance.now();
        const r = await runRollupTick(
          { db: rig.db, now: () => clock.t },
          new AbortController().signal,
        );
        const ms = Math.round(performance.now() - t);
        durations.push({
          label,
          ms,
          buckets: r.details.buckets,
          hours: r.details.hours,
          days: r.details.days,
        });
        expect(ms, label).toBeLessThan(30_000);
        return r;
      };
      for (let i = 0; i < BUCKETS; i++) {
        clock.t = H0 + (i + 1) * FIVE_MIN_MS + 130_000; // bucket i has just closed (2 x 60 s grace + 10 s)
        await run(`bucket ${i}`);
      }
      // The hour closes right after its last bucket: either in the same tick or in the next one.
      clock.t += MIN;
      // A slow machine may need more ticks (each stops at its budget): go on until a tick has nothing to do.
      for (let i = 0; i < 30; i++) {
        if ((await run(`after bucket ${BUCKETS - 1} #${i}`)).idle) break;
      }
      expect(Number(await scalar(rig.admin, `SELECT count(*) FROM telemetry.rollup_5m`))).toBe(
        N * BUCKETS,
      );
      expect(Number(await scalar(rig.admin, `SELECT count(*) FROM telemetry.rollup_1h`))).toBe(N);

      // How the hourly close reads rollup_5m (docs/06 section 7): by asset id and bucket (the primary key), with
      // the asset ids paged from core.asset. Logged as evidence for the "no bucket index" decision.
      const plan = await rig.admin.query<{ 'QUERY PLAN': string }>(
        `EXPLAIN SELECT s.asset_id FROM telemetry.rollup_5m s
         WHERE s.bucket >= $1::timestamptz AND s.bucket < $2::timestamptz
           AND s.asset_id = ANY (ARRAY(SELECT id FROM core.asset ORDER BY id LIMIT 1000))`,
        [new Date(H0), new Date(H0 + HOUR_MS)],
      );
      console.info(
        `[bench rollup] plan of the hourly read:\n${plan.rows.map((r) => r['QUERY PLAN']).join('\n')}`,
      );

      // --- A Dubai day: fill the other 23 hours with copies of the hour rows, then close the day.
      for (let h = 0; h < 24; h++) {
        const hour = day + h * HOUR_MS;
        if (hour === floorTo(H0, HOUR_MS)) continue;
        await rig.admin.query(
          `INSERT INTO telemetry.rollup_1h (asset_id, bucket, stats, packets)
           SELECT asset_id, $1::timestamptz, stats, packets FROM telemetry.rollup_1h WHERE bucket = $2::timestamptz`,
          [new Date(hour), new Date(floorTo(H0, HOUR_MS))],
        );
      }
      // The 5-minute watermark has not moved; move the (fake) clock to the end of the day plus the grace.
      clock.t = day + 24 * HOUR_MS + 5 * MIN;
      let dayTicks = 0;
      for (; dayTicks < 20; dayTicks++) {
        const r = await run(`day close #${dayTicks}`);
        if (r.idle) break;
      }
      expect(Number(await scalar(rig.admin, `SELECT count(*) FROM telemetry.rollup_1d`))).toBe(N);
      const state = await rig.admin.query<{ value: { day: string } }>(
        `SELECT value FROM integration.cursor WHERE job = 'rollup'`,
      );
      expect(Date.parse(state.rows[0]!.value.day)).toBeGreaterThanOrEqual(day + 24 * HOUR_MS);

      const max = Math.max(...durations.map((d) => d.ms));
      for (const d of durations) {
        console.info(
          `[bench rollup] ${d.label}: ${d.ms} ms (buckets ${d.buckets}, hours ${d.hours}, days ${d.days})`,
        );
      }
      console.info(`[bench rollup] slowest tick: ${max} ms`);
      expect(max).toBeLessThan(30_000);
    });
  },
);
