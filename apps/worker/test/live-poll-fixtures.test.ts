import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { SourceReading } from '@nexus/connectors-core';
import { createDatomsConnector } from '@nexus/connectors-datoms';
import { testDatabaseAdminUrl } from '@nexus/db/testing';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ApiCallLog, CursorPageSizeStore } from '../src/budget/api-call-store.js';
import {
  batch,
  fakeConnector,
  lastRun,
  makeDbRig,
  makePoller,
  scalar,
  seedFixtureCatalogue,
  setSetting,
  type DbRig,
} from './poll-rig.js';

const FIXTURES = fileURLToPath(
  new URL('../../../packages/datoms-client/fixtures/', import.meta.url),
);
const MIN = 60_000;

interface RecordedRow {
  asset_id: string;
  success: boolean;
  data?: { time: string; parameters: Record<string, unknown> };
}
const loadRun = (n: number): RecordedRow[] =>
  (
    JSON.parse(readFileSync(`${FIXTURES}bulk-fleet-page1-run${n}.json`, 'utf8')) as {
      body: { data: RecordedRow[] };
    }
  ).body.data;

/** A recorded row as the connector hands it over: null keys dropped, every key seen, time shifted. */
function asReading(row: RecordedRow, shiftMs: number): SourceReading {
  const params = row.data!.parameters;
  return {
    externalAssetId: row.asset_id,
    ts: new Date(Date.parse(row.data!.time) + shiftMs),
    values: Object.fromEntries(Object.entries(params).filter(([, v]) => v !== null)),
    seenKeys: Object.keys(params),
  };
}

describe.skipIf(testDatabaseAdminUrl === undefined)(
  'live poll on the recorded DATOMS fixtures',
  { timeout: 300_000 },
  () => {
    let rig: DbRig;
    const count = (table: string, where = 'true') =>
      scalar<string>(rig.admin, `SELECT count(*) FROM ${table} WHERE ${where}`).then(Number);

    beforeAll(async () => {
      rig = await makeDbRig();
      await seedFixtureCatalogue(rig.db);
    });
    afterAll(async () => {
      await rig?.close();
    });
    beforeEach(async () => {
      await rig.admin.query(
        'TRUNCATE telemetry.latest_packet, telemetry.packet, telemetry.asset_parameter, telemetry.rollup_5m, integration.sync_run, integration.api_call, integration.cursor RESTART IDENTITY',
      );
    });

    it('acceptance (S3-03): the connector in fixtures mode fills latest values; a second poll writes nothing; usage is persisted', async () => {
      await setSetting(rig.admin, 'poll.subset_external_ids', null);
      const calls = new ApiCallLog(rig.db);
      // Prod share: 1.
      const handle = createDatomsConnector({
        env: { DATOMS_LIVE: 'false' },
        maxShare: 1,
        maxShareCeiling: 1,
        callStore: calls,
        pageSizes: new CursorPageSizeStore(rig.db),
      });
      await handle.restoreBudget();
      const clock = { t: Date.now() };
      const r = makePoller(
        rig.db,
        handle.connector,
        {
          usage: () => {
            const u = calls.drain();
            return { bulkCalls: u.bulkCalls, bulkCredits: u.bulkCredits };
          },
        },
        clock,
      );

      const first = await r.poller.run(new AbortController().signal);
      expect(first.details).toMatchObject({
        requestMode: 'fleet',
        rows: 22,
        written: 22,
        unknownIds: 0,
      });
      expect(await count('telemetry.latest_packet')).toBe(22);
      // The recorded packets are from October, older than the partitions: latest is written, history is not.
      expect(first.details.historySkipped).toBe(22);
      const row = await lastRun(rig.admin);
      expect(row.items_written).toBe(22);
      expect(
        await scalar(
          rig.admin,
          `SELECT api_calls || ' calls, ' || credits_used || ' credits' FROM integration.sync_run WHERE job = 'live_poll'`,
        ),
      ).toBe('1 calls, 22 credits');

      clock.t += MIN;
      const second = await r.poller.run(new AbortController().signal);
      expect(second.details).toMatchObject({ written: 0, unchanged: 22 });

      // Every call is in integration.api_call (L3) and comes back after a restart.
      for (let i = 0; i < 50 && (await count('integration.api_call')) < 2; i++) {
        await new Promise((res) => setTimeout(res, 50)); // the audit write is fire-and-forget
      }
      expect(
        await count('integration.api_call', `endpoint = 'telemetry.bulk' AND credits = 22`),
      ).toBe(2);
      const restored = await new ApiCallLog(rig.db).loadSince(Date.now() - 3_600_000);
      expect(restored.filter((c) => c.mode === 'fleet')).toHaveLength(2);
      expect(JSON.stringify(restored)).not.toMatch(/token|bearer/i);
      await createDatomsConnector({
        env: {},
        maxShare: 0.1,
        maxShareCeiling: 0.1,
        callStore: new ApiCallLog(rig.db),
      }).restoreBudget();
    });

    it('the default dev scope (4 ids) is read in id mode and costs 4 credits', async () => {
      await setSetting(rig.admin, 'poll.subset_external_ids', ['43644', '43514', '43512', '42426']); // the dev seed
      const handle = createDatomsConnector({ env: {}, maxShare: 0.1, maxShareCeiling: 0.1 });
      const r = makePoller(rig.db, handle.connector);
      const res = await r.poller.run(new AbortController().signal);
      expect(res.details).toMatchObject({ requestMode: 'ids', requested: 4, rows: 4, written: 4 });
      expect(await count('telemetry.latest_packet')).toBe(4);
    });

    it('the learned page size lives in integration.cursor and is written only when it changes', async () => {
      const store = new CursorPageSizeStore(rig.db);
      expect(await store.get()).toBeUndefined();
      await store.set({ limit: 250, learnedAt: 1_700_000_000_000 });
      expect(await store.get()).toEqual({ limit: 250, learnedAt: 1_700_000_000_000 });
      expect(
        await scalar(
          rig.admin,
          `SELECT value->>'pageLimit' FROM integration.cursor WHERE job = 'live_poll'`,
        ),
      ).toBe('250');
      await store.set({ limit: 500, learnedAt: 1_700_000_100_000 });
      expect(await count('integration.cursor', `job = 'live_poll'`)).toBe(1);
      // A malformed value is ignored (the poll then starts at 500), never trusted.
      await rig.admin.query(
        `UPDATE integration.cursor SET value = '{"pageLimit": 99999}'::jsonb WHERE job = 'live_poll'`,
      );
      expect(await store.get()).toBeUndefined();
    });

    it('replays the four recorded fleet runs: latest is the newest packet, history has each distinct packet once', async () => {
      await setSetting(rig.admin, 'poll.subset_external_ids', null);
      const runs = [1, 2, 3, 4].map(loadRun);
      const newest = Math.max(
        ...runs[3]!.filter((r) => r.success).map((r) => Date.parse(r.data!.time)),
      );
      const shift = Date.now() - newest - 30_000; // the last run's newest packet is 30 s old
      const c = fakeConnector((call) => [
        batch(runs[call - 1]!.filter((r) => r.success).map((r) => asReading(r, shift))),
      ]);
      const clock = { t: Date.now() };
      const r = makePoller(rig.db, c, {}, clock);
      const written: number[] = [];
      for (let i = 0; i < 4; i++) {
        const res = await r.poller.run(new AbortController().signal);
        written.push(res.details.written);
        clock.t += MIN;
      }
      // Run 1 writes all 22; later runs write only the assets whose data.time advanced (19 of 22 did).
      expect(written[0]).toBe(22);
      const distinct = new Set(
        runs.flatMap((run) => run.map((x) => `${x.asset_id}|${x.data!.time}`)),
      );
      expect(written.reduce((a, b) => a + b, 0)).toBe(distinct.size);
      // The three frozen assets (42485, 42484, 33851) never advanced: one latest row each. After the time
      // shift their packet is older than the oldest partition, so their history row is skipped (counted).
      expect(await count('telemetry.packet')).toBe(distinct.size - 3);
      expect(
        await count(
          'telemetry.latest_packet',
          `asset_id = (SELECT id FROM core.asset WHERE external_id = '42485')`,
        ),
      ).toBe(1);
      // Latest = newest packet; lag in sync_run is "now minus the newest ts".
      const lag = (await lastRun(rig.admin)).lag_seconds;
      expect(lag).toBeGreaterThanOrEqual(0);
      // Every latest row equals the last recorded row without its null keys.
      for (const row of runs[3]!) {
        const stored = await rig.admin.query<{ values: Record<string, unknown> }>(
          `SELECT lp.values FROM telemetry.latest_packet lp JOIN core.asset a ON a.id = lp.asset_id WHERE a.external_id = $1`,
          [row.asset_id],
        );
        expect(stored.rows[0]!.values).toEqual(asReading(row, shift).values);
      }
      // A key that is null in every run is a known parameter for the asset but has no value.
      expect(await count('telemetry.asset_parameter')).toBeGreaterThan(100);
    });

    it('D10 benchmark: one poll of the full recorded fixture set', async () => {
      await setSetting(rig.admin, 'poll.subset_external_ids', null);
      const run1 = loadRun(1).filter((r) => r.success);
      const newest = Math.max(...run1.map((r) => Date.parse(r.data!.time)));
      const shift = Date.now() - newest - 20_000;
      const c = fakeConnector(() => [batch(run1.map((r) => asReading(r, shift)))]);
      const r = makePoller(rig.db, c);
      const t0 = performance.now();
      const res = await r.poller.run(new AbortController().signal);
      const ms = Math.round(performance.now() - t0);
      console.info(
        `[bench D10] one poll, ${res.details.rows} assets, first poll with parameter discovery: ${ms} ms (details.durationMs ${res.details.durationMs})`,
      );
      expect(res.details.written).toBe(22);
      expect(ms).toBeLessThan(10_000);
      // Steady state: the same assets with a newer ts each tick, caches warm (the first tick warms them).
      const c2 = fakeConnector((call) => [
        batch(run1.map((x) => asReading(x, shift + call * 60_000))),
      ]);
      const r2 = makePoller(rig.db, c2, {}, { t: Date.now() + MIN });
      await r2.poller.run(new AbortController().signal);
      r2.clock.t += MIN;
      const t1 = performance.now();
      const steady = await r2.poller.run(new AbortController().signal);
      const ms2 = Math.round(performance.now() - t1);
      console.info(
        `[bench D10] steady-state poll, ${steady.details.written} packets written: ${ms2} ms`,
      );
      expect(steady.details.written).toBe(22);
      expect(ms2).toBeLessThan(5_000);
    });

    it('QA: at the dev ceiling 0.1 and at 0.25 a fleet-mode poll of the 22 recorded assets runs (not skipped)', async () => {
      await setSetting(rig.admin, 'poll.subset_external_ids', null);
      for (const share of [0.1, 0.25]) {
        await rig.admin.query(
          'TRUNCATE telemetry.latest_packet, telemetry.packet, integration.sync_run',
        );
        const handle = createDatomsConnector({ env: {}, maxShare: share, maxShareCeiling: share });
        const r = makePoller(rig.db, handle.connector, {
          fleetSize: (n) => handle.setFleetSize(n),
        });
        const res = await r.poller.run(new AbortController().signal);
        expect(res.details.skipped).toBeUndefined();
        expect(res.details).toMatchObject({ requestMode: 'fleet', rows: 22, written: 22 });
      }
    });
  },
);
