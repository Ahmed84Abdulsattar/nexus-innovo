import { testDatabaseAdminUrl } from '@nexus/db/testing';
import { syncRunDetailsSchema } from '@nexus/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { isEmptyValues } from '../src/poll/poll-store.js';
import {
  batch,
  fakeConnector,
  lastRun,
  makeDbRig,
  makePoller,
  reading,
  scalar,
  seedFixtureCatalogue,
  setSetting,
  type DbRig,
} from './poll-rig.js';

const DG = '43512'; // a DG Set in the legacy 22-asset fixture
const AC = '42426'; // an AC Sub-Meter
const FUEL = '43644'; // a Fuel Tank
const MIN = 60_000;

/**
 * QA of Q86 (Ahmed 2026-12-04, branch data-decisions-1204): a successful bulk row with an empty or all-null parameter
 * set updates `latest_packet` and writes no `telemetry.packet` row; rows with values are written exactly as before.
 * The branch's own test (live-poll-pipeline) covers the basic case; this file adds the edges: a mix of nulls and a
 * value, the row stored unchanged, an empty reading after a full one, an older empty reading, and the sync_run
 * details over a few ticks. Writes as nexus_worker (the rig), so the 0017 column grants are exercised too.
 * Q92/Q93 (Ahmed 2026-12-07): an all-null reading counts as empty, and a reading with no values moves only the "last
 * seen" time (`latest_packet.ts`), keeping the last real values with their own time (`values_ts`, migration 0019).
 */
describe('isEmptyValues', () => {
  it('is true only for an object without an own non-null value (Q86, Q92)', () => {
    expect(isEmptyValues({})).toBe(true);
    expect(isEmptyValues(Object.create({ inherited: 1 }) as Record<string, unknown>)).toBe(true);
    // Nulls are dropped by the mapping (docs/07 section 4 item 7); one that still arrives is not a value (Q92).
    expect(isEmptyValues({ a: null, b: null })).toBe(true);
    expect(isEmptyValues({ a: 0 })).toBe(false);
    expect(isEmptyValues({ a: false })).toBe(false);
    expect(isEmptyValues({ a: '' })).toBe(false);
    expect(isEmptyValues({ a: null, b: 0 })).toBe(false);
  });
});

describe.skipIf(testDatabaseAdminUrl === undefined)(
  'Q86 empty readings on PostgreSQL (QA)',
  { timeout: 120_000 },
  () => {
    let rig: DbRig;
    let base: number;

    const count = (table: string, where = 'true') =>
      scalar<string>(rig.admin, `SELECT count(*) FROM ${table} WHERE ${where}`).then(Number);
    const packetsOf = async (external: string) =>
      (
        await rig.admin.query<{ ts: Date; values: Record<string, unknown> }>(
          `SELECT p.ts, p.values FROM telemetry.packet p JOIN core.asset a ON a.id = p.asset_id
            WHERE a.external_id = $1 ORDER BY p.ts`,
          [external],
        )
      ).rows;
    /** The row with both times (Q93): `ts` = last seen, `values_ts` = time of `values`. */
    const latestFull = async (external: string) =>
      (
        await rig.admin.query<{
          ts: Date;
          values_ts: Date | null;
          values: Record<string, unknown>;
        }>(
          `SELECT lp.ts, lp.values_ts, lp.values FROM telemetry.latest_packet lp
             JOIN core.asset a ON a.id = lp.asset_id
            WHERE a.external_id = $1`,
          [external],
        )
      ).rows[0];
    const run = (r: ReturnType<typeof makePoller>) => r.poller.run(new AbortController().signal);

    beforeAll(async () => {
      rig = await makeDbRig();
      await seedFixtureCatalogue(rig.db);
    });
    afterAll(async () => {
      await rig?.close();
    });
    beforeEach(async () => {
      await rig.admin.query(
        'TRUNCATE telemetry.latest_packet, telemetry.packet, telemetry.asset_parameter, integration.sync_run RESTART IDENTITY',
      );
      await rig.admin.query(`DELETE FROM telemetry.parameter WHERE key LIKE 'qa\\_%'`);
      await setSetting(rig.admin, 'poll.subset_external_ids', null);
      base = Date.now();
    });

    it('a reading with some nulls and one value is written whole, exactly as before (only the value)', async () => {
      const ts = new Date(base - 30_000);
      const c = fakeConnector(() => [
        batch([reading(DG, ts, { qa_kw: 0 }, ['qa_gone', 'qa_also_gone'])]),
      ]);
      const r = makePoller(rig.db, c, {}, { t: base });
      const res = await run(r);
      expect(res.details).toMatchObject({ written: 1, emptySkipped: 0 });
      expect(await packetsOf(DG)).toEqual([{ ts, values: { qa_kw: 0 } }]);
      expect(await latestFull(DG)).toEqual({ ts, values_ts: ts, values: { qa_kw: 0 } });
      // The worker still adds new dictionary rows (identity and data type only, 0017 M1), the null-only ones too.
      const params = await rig.admin.query<{
        key: string;
        data_type: string | null;
        display_format: string | null;
        energy_role: string | null;
        display_name: string | null;
      }>(
        `SELECT key, data_type, display_format, energy_role, display_name FROM telemetry.parameter
          WHERE key LIKE 'qa\\_%' ORDER BY key`,
      );
      expect(params.rows.map((p) => p.key)).toEqual(['qa_also_gone', 'qa_gone', 'qa_kw']);
      for (const p of params.rows) {
        expect(p).toMatchObject({ display_format: null, energy_role: null, display_name: null });
      }
      expect(params.rows.find((p) => p.key === 'qa_kw')?.data_type).toBe('number');
      expect(res.details.newParameters).toBe(3);
    });

    it('an empty reading after a full one keeps the last real values with their own time; only last seen moves (Q93)', async () => {
      const t1 = new Date(base - 3 * MIN);
      const t2 = new Date(base - 2 * MIN);
      const c = fakeConnector((call) => [
        batch([call === 1 ? reading(AC, t1, { qa_v: 230 }) : reading(AC, t2, {}, ['qa_v'])]),
      ]);
      const r = makePoller(rig.db, c, {}, { t: base });
      const first = await run(r);
      expect(first.details).toMatchObject({ written: 1, emptySkipped: 0 });
      const receivedFirst = await scalar<Date>(
        rig.admin,
        'SELECT received_at FROM telemetry.latest_packet',
      );
      r.clock.t += MIN;
      const second = await run(r);
      expect(second.details).toMatchObject({ written: 1, emptySkipped: 1 });
      expect(await latestFull(AC)).toEqual({ ts: t2, values_ts: t1, values: { qa_v: 230 } });
      // received_at follows the newest reading (it was written again).
      const receivedSecond = await scalar<Date>(
        rig.admin,
        'SELECT received_at FROM telemetry.latest_packet',
      );
      expect(receivedSecond.getTime()).toBeGreaterThanOrEqual(receivedFirst.getTime());
      expect(await packetsOf(AC)).toEqual([{ ts: t1, values: { qa_v: 230 } }]);
    });

    it('an all-null reading after a full one is an empty reading too (Q92)', async () => {
      const t1 = new Date(base - 3 * MIN);
      const t2 = new Date(base - 2 * MIN);
      const c = fakeConnector((call) => [
        batch([
          call === 1
            ? reading(AC, t1, { qa_v: 230, qa_a: 4 })
            : reading(AC, t2, { qa_v: null, qa_a: null }),
        ]),
      ]);
      const r = makePoller(rig.db, c, {}, { t: base });
      await run(r);
      r.clock.t += MIN;
      const second = await run(r);
      expect(second.details).toMatchObject({ written: 1, emptySkipped: 1 });
      expect(await latestFull(AC)).toEqual({
        ts: t2,
        values_ts: t1,
        values: { qa_v: 230, qa_a: 4 },
      });
      expect(await packetsOf(AC)).toEqual([{ ts: t1, values: { qa_v: 230, qa_a: 4 } }]);
    });

    it('a real reading after empty ones replaces the values completely and sets both times (no merging)', async () => {
      const t1 = new Date(base - 4 * MIN);
      const t2 = new Date(base - 3 * MIN);
      const t3 = new Date(base - 2 * MIN);
      const c = fakeConnector((call) => [
        batch([
          call === 1
            ? reading(DG, t1, { qa_hz: 50, qa_rpm: 1500 })
            : call === 2
              ? reading(DG, t2, {})
              : reading(DG, t3, { qa_kw: 12 }, ['qa_hz']),
        ]),
      ]);
      const r = makePoller(rig.db, c, {}, { t: base });
      await run(r);
      r.clock.t += MIN;
      await run(r);
      expect(await latestFull(DG)).toEqual({
        ts: t2,
        values_ts: t1,
        values: { qa_hz: 50, qa_rpm: 1500 },
      });
      r.clock.t += MIN;
      await run(r);
      // qa_hz went null and qa_rpm was not sent: neither is kept from the older real reading.
      expect(await latestFull(DG)).toEqual({ ts: t3, values_ts: t3, values: { qa_kw: 12 } });
    });

    it('a first reading with no values stores {} and no values time; the next real one fills both', async () => {
      const t1 = new Date(base - 3 * MIN);
      const t2 = new Date(base - 2 * MIN);
      const c = fakeConnector((call) => [
        batch([call === 1 ? reading(FUEL, t1, {}) : reading(FUEL, t2, { qa_level: 40 })]),
      ]);
      const r = makePoller(rig.db, c, {}, { t: base });
      await run(r);
      expect(await latestFull(FUEL)).toEqual({ ts: t1, values_ts: null, values: {} });
      r.clock.t += MIN;
      await run(r);
      expect(await latestFull(FUEL)).toEqual({ ts: t2, values_ts: t2, values: { qa_level: 40 } });
    });

    it('a real reading older than the stored last seen changes nothing (only newer readings count)', async () => {
      const t1 = new Date(base - 5 * MIN);
      const t2 = new Date(base - 3 * MIN);
      const between = new Date(base - 4 * MIN);
      const c = fakeConnector((call) => [
        batch([
          call === 1
            ? reading(DG, t1, { qa_hz: 50 })
            : call === 2
              ? reading(DG, t2, {})
              : reading(DG, between, { qa_hz: 49 }),
        ]),
      ]);
      const r = makePoller(rig.db, c, {}, { t: base });
      for (let i = 0; i < 3; i++) {
        await run(r);
        r.clock.t += MIN;
      }
      expect(await latestFull(DG)).toEqual({ ts: t2, values_ts: t1, values: { qa_hz: 50 } });
    });

    it('an empty reading older than the stored latest changes nothing and writes no history', async () => {
      const newer = new Date(base - MIN);
      const older = new Date(base - 5 * MIN);
      await rig.admin.query(
        `INSERT INTO telemetry.latest_packet (asset_id, ts, values, values_ts)
         SELECT id, $2, '{"qa_v": 1}'::jsonb, $2 FROM core.asset WHERE external_id = $1`,
        [FUEL, newer],
      );
      const c = fakeConnector(() => [batch([reading(FUEL, older, {})])]);
      const r = makePoller(rig.db, c, {}, { t: base });
      await run(r);
      expect(await latestFull(FUEL)).toEqual({ ts: newer, values_ts: newer, values: { qa_v: 1 } });
      expect(await count('telemetry.packet')).toBe(0);
    });

    it('emptySkipped is recorded per run in sync_run.details and validates against the shared schema', async () => {
      let tick = 0;
      const c = fakeConnector(() => {
        tick++;
        const ts = new Date(base - 10 * MIN + tick * MIN);
        return [
          batch([
            reading(FUEL, ts, {}),
            reading(AC, ts, {}, ['qa_null']),
            reading(DG, ts, { qa_hz: 50 }),
          ]),
        ];
      });
      const r = makePoller(rig.db, c, {}, { t: base });
      for (let i = 0; i < 3; i++) {
        const res = await run(r);
        expect(res.details).toMatchObject({ written: 3, emptySkipped: 2, historySkipped: 0 });
        const row = await lastRun(rig.admin);
        expect(row.details).toMatchObject({ emptySkipped: 2 });
        expect(syncRunDetailsSchema.safeParse(row.details).success).toBe(true);
        r.clock.t += MIN;
      }
      expect(await count('telemetry.packet')).toBe(3);
      expect((await packetsOf(DG)).map((p) => p.values)).toEqual([
        { qa_hz: 50 },
        { qa_hz: 50 },
        { qa_hz: 50 },
      ]);
    });
  },
);
