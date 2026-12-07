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
 */
describe('isEmptyValues', () => {
  it('is true only for an object without own keys', () => {
    expect(isEmptyValues({})).toBe(true);
    expect(isEmptyValues(Object.create({ inherited: 1 }) as Record<string, unknown>)).toBe(true);
    expect(isEmptyValues({ a: 0 })).toBe(false);
    expect(isEmptyValues({ a: false })).toBe(false);
    expect(isEmptyValues({ a: '' })).toBe(false);
    expect(isEmptyValues({ a: null })).toBe(false); // nulls are dropped before this point (docs/07 section 4 item 7)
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
    const latest = async (external: string) =>
      (
        await rig.admin.query<{ ts: Date; values: Record<string, unknown> }>(
          `SELECT lp.ts, lp.values FROM telemetry.latest_packet lp JOIN core.asset a ON a.id = lp.asset_id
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
      expect(await latest(DG)).toEqual({ ts, values: { qa_kw: 0 } });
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

    it('an empty reading after a full one: latest moves to the new time with no values; history keeps only the full one', async () => {
      const t1 = new Date(base - 3 * MIN);
      const t2 = new Date(base - 2 * MIN);
      const c = fakeConnector((call) => [
        batch([call === 1 ? reading(AC, t1, { qa_v: 230 }) : reading(AC, t2, {}, ['qa_v'])]),
      ]);
      const r = makePoller(rig.db, c, {}, { t: base });
      const first = await run(r);
      expect(first.details).toMatchObject({ written: 1, emptySkipped: 0 });
      r.clock.t += MIN;
      const second = await run(r);
      expect(second.details).toMatchObject({ written: 1, emptySkipped: 1 });
      // Replace, never merge (docs/06 section 4): the reading time is the newest, its values are what was sent.
      expect(await latest(AC)).toEqual({ ts: t2, values: {} });
      expect(await packetsOf(AC)).toEqual([{ ts: t1, values: { qa_v: 230 } }]);
    });

    it('an empty reading older than the stored latest changes nothing and writes no history', async () => {
      const newer = new Date(base - MIN);
      const older = new Date(base - 5 * MIN);
      await rig.admin.query(
        `INSERT INTO telemetry.latest_packet (asset_id, ts, values)
         SELECT id, $2, '{"qa_v": 1}'::jsonb FROM core.asset WHERE external_id = $1`,
        [FUEL, newer],
      );
      const c = fakeConnector(() => [batch([reading(FUEL, older, {})])]);
      const r = makePoller(rig.db, c, {}, { t: base });
      await run(r);
      expect(await latest(FUEL)).toEqual({ ts: newer, values: { qa_v: 1 } });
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
