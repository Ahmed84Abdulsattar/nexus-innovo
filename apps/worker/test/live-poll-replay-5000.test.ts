import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { SourceReading, SourceReadingBatch } from '@nexus/connectors-core';
import { testDatabaseAdminUrl } from '@nexus/db/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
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

interface Row {
  asset_id: string;
  success: boolean;
  data?: { time: string; parameters: Record<string, unknown> };
}

/**
 * Replay at 5,000 assets (docs/14, the S3 scale check): real recorded rows (22 distinct shapes, DG
 * Sets with their 103 keys, AC meters, solar, fuel) cycled over 5,000 assets, polled in fleet pages
 * of 500 into a real PostgreSQL as nexus_worker. The poll and its writes must finish under 30 s,
 * and the closed-bucket rollup refresh under 30 s.
 */
describe.skipIf(testDatabaseAdminUrl === undefined)(
  'replay at 5,000 assets',
  { timeout: 600_000 },
  () => {
    let rig: DbRig;

    beforeAll(async () => {
      rig = await makeDbRig();
      // 5,000 assets typed by the four DATOMS categories of the recorded rows (as the catalogue would).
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

    it('polls 5,000 assets in under 30 s per poll, and refreshes a closed bucket in under 30 s', async () => {
      const recorded = (
        JSON.parse(readFileSync(`${FIXTURES}bulk-fleet-page1-run1.json`, 'utf8')) as {
          body: { data: Row[] };
        }
      ).body.data.filter((r) => r.success);
      const list = JSON.parse(readFileSync(`${FIXTURES}assets-list-legacy-22.json`, 'utf8')) as {
        body: { data: { id: string; category_name: string }[] };
      };
      // The row shape for each category, so an asset's keys match its source type.
      const byCategory = new Map<string, Row[]>();
      for (const a of list.body.data) {
        const row = recorded.find((r) => r.asset_id === a.id);
        if (row) byCategory.set(a.category_name, [...(byCategory.get(a.category_name) ?? []), row]);
      }
      const cats = list.body.data.map((a) => a.category_name);
      const assets = (
        await rig.admin.query<{ external_id: string; source_type_name: string }>(
          `SELECT external_id, source_type_name FROM core.asset WHERE name LIKE 'Replay %' ORDER BY external_id`,
        )
      ).rows;
      expect(assets).toHaveLength(N);
      expect(new Set(assets.map((a) => a.source_type_name)).size).toBeGreaterThanOrEqual(
        cats.length ? 4 : 0,
      );

      const now = Date.now();
      const bucket = Math.floor((now - 30 * MIN) / 300_000) * 300_000; // a bucket closed long ago
      const TICKS = 5;
      const readingsFor = (tick: number): SourceReading[] =>
        assets.map((a, i) => {
          const shapes = byCategory.get(a.source_type_name)!;
          const params = shapes[i % shapes.length]!.data!.parameters;
          return {
            externalAssetId: a.external_id,
            ts: new Date(bucket + (tick + 1) * 50_000), // 50 s apart, all inside the closed bucket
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
      const c = fakeConnector((call) => pages(readingsFor(call - 1)));
      const r = makePoller(rig.db, c, {}, { t: now });

      const durations: number[] = [];
      for (let tick = 0; tick < TICKS; tick++) {
        const t0 = performance.now();
        const res = await r.poller.run(new AbortController().signal);
        durations.push(Math.round(performance.now() - t0));
        expect(res.details).toMatchObject({
          requestMode: 'fleet',
          rows: N,
          written: N,
          unknownIds: 0,
        });
        r.clock.t += MIN;
      }
      console.info(
        `[bench 5000] poll+write ms per tick (first tick includes parameter discovery): ${durations.join(', ')}`,
      );
      for (const ms of durations) expect(ms).toBeLessThan(30_000);

      const packets = Number(await scalar(rig.admin, `SELECT count(*) FROM telemetry.packet`));
      expect(packets).toBe(N * TICKS);
      expect(Number(await scalar(rig.admin, `SELECT count(*) FROM telemetry.latest_packet`))).toBe(
        N,
      );
      const rows = Number(
        await scalar(rig.admin, `SELECT count(*) FROM telemetry.asset_parameter`),
      );
      console.info(`[bench 5000] asset_parameter pairs: ${rows}`);

      // The closed bucket is rolled up once.
      const t1 = performance.now();
      const refreshed = Number(
        await scalar(
          rig.admin,
          `SELECT telemetry.refresh_rollup_5m($1::timestamptz, $2::timestamptz)`,
          [new Date(bucket), new Date(bucket + 300_000)],
        ),
      );
      const refreshMs = Math.round(performance.now() - t1);
      console.info(
        `[bench 5000] refresh_rollup_5m of one closed bucket (${N * TICKS} packets): ${refreshMs} ms, ${refreshed} rows`,
      );
      expect(refreshed).toBe(N);
      expect(refreshMs).toBeLessThan(30_000);

      // Steady state: caches warm, one more newer tick (the same connector serves tick 6).
      r.clock.t += MIN;
      const t2 = performance.now();
      const again = await r.poller.run(new AbortController().signal);
      console.info(`[bench 5000] steady-state tick: ${Math.round(performance.now() - t2)} ms`);
      expect(again.details.written).toBe(N);
    });
  },
);
