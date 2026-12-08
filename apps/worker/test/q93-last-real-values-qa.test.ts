import { testDatabaseAdminUrl } from '@nexus/db/testing';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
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

const DG = '43512'; // a DG Set in the legacy 22-asset fixture
const AC = '42426'; // an AC Sub-Meter
const MIN = 60_000;

/**
 * QA of Q93 (Ahmed 2026-12-07, branch Q93-last-real-values): the edges the branch's own tests leave out.
 *   - one page holding a real and an empty reading of the same asset, and two readings with the same time;
 *   - an older real reading arriving after a newer empty one (dropped: only readings newer than `ts` count);
 *   - a partly-null reading is a real reading (null keys dropped by the mapping, the others kept, docs/07 s4 item 7);
 *   - the rolling deploy: a worker older than 0019 writing after the migration ran (why the runbook stops it first).
 * `it.fails` marks a known gap: the test states the Q93 behaviour and passes while the code does NOT do it yet, so it
 * turns red (and must become a plain `it`) when the gap is closed.
 */
describe.skipIf(testDatabaseAdminUrl === undefined)(
  'Q93 last real values on PostgreSQL (QA, edges)',
  { timeout: 120_000 },
  () => {
    let rig: DbRig;
    let base: number;

    const latest = async (external: string) =>
      (
        await rig.admin.query<{
          ts: Date;
          values_ts: Date | null;
          values: Record<string, unknown>;
        }>(
          `SELECT lp.ts, lp.values_ts, lp.values FROM telemetry.latest_packet lp
             JOIN core.asset a ON a.id = lp.asset_id WHERE a.external_id = $1`,
          [external],
        )
      ).rows[0];
    const history = async (external: string) =>
      (
        await rig.admin.query<{ ts: Date; values: Record<string, unknown> }>(
          `SELECT p.ts, p.values FROM telemetry.packet p JOIN core.asset a ON a.id = p.asset_id
            WHERE a.external_id = $1 ORDER BY p.ts`,
          [external],
        )
      ).rows;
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

    it('a partly-null reading is real: replaces the values (null keys gone), sets both times, writes history', async () => {
      const t1 = new Date(base - 3 * MIN);
      const t2 = new Date(base - 2 * MIN);
      // The mapping has already dropped the null key (it is only in seenKeys), as docs/07 s4 item 7 says.
      const c = fakeConnector((call) => [
        batch([
          call === 1
            ? reading(DG, t1, { qa_hz: 50, qa_kw: 10 })
            : reading(DG, t2, { qa_kw: 0 }, ['qa_hz']),
        ]),
      ]);
      const r = makePoller(rig.db, c, {}, { t: base });
      await run(r);
      r.clock.t += MIN;
      const res = await run(r);
      expect(res.details).toMatchObject({ written: 1, emptySkipped: 0 });
      // qa_hz went null: it is not kept from the older reading (replace, never merge); a reported 0 stays 0.
      expect(await latest(DG)).toEqual({ ts: t2, values_ts: t2, values: { qa_kw: 0 } });
      expect((await history(DG)).map((h) => h.values)).toEqual([
        { qa_hz: 50, qa_kw: 10 },
        { qa_kw: 0 },
      ]);
    });

    it('a long run of empty readings keeps the values and their time; only last seen moves', async () => {
      const t0 = new Date(base - 10 * MIN);
      let tick = 0;
      const c = fakeConnector(() => {
        tick++;
        const ts = new Date(t0.getTime() + (tick - 1) * MIN);
        return [batch([tick === 1 ? reading(AC, ts, { qa_v: 231.5 }) : reading(AC, ts, {})])];
      });
      const r = makePoller(rig.db, c, {}, { t: base });
      for (let i = 0; i < 6; i++) {
        await run(r);
        r.clock.t += MIN;
      }
      expect(await latest(AC)).toEqual({
        ts: new Date(t0.getTime() + 5 * MIN),
        values_ts: t0,
        values: { qa_v: 231.5 },
      });
      expect(await history(AC)).toHaveLength(1);
    });

    it('an empty reading with the same time as the stored real one changes nothing', async () => {
      const t1 = new Date(base - 3 * MIN);
      const c = fakeConnector((call) => [
        batch([call === 1 ? reading(DG, t1, { qa_hz: 50 }) : reading(DG, t1, {})]),
      ]);
      const r = makePoller(rig.db, c, {}, { t: base });
      await run(r);
      r.clock.t += MIN;
      await run(r);
      expect(await latest(DG)).toEqual({ ts: t1, values_ts: t1, values: { qa_hz: 50 } });
    });

    // Known gap (Low): dedupeAccepted keeps only the newest reading per asset and page, so a real reading followed in
    // the SAME page by a newer empty one is lost: not in latest_packet (the older values stay) and not in history.
    // Q93 says the last real values are kept; here they would be t1's. The bulk endpoint sends one row per asset, so
    // this needs DATOMS to repeat an asset in a page.
    it.fails(
      'one page with a real reading then a newer empty one for the same asset keeps the real one (Q93)',
      async () => {
        const t0 = new Date(base - 5 * MIN);
        const t1 = new Date(base - 3 * MIN);
        const t2 = new Date(base - 2 * MIN);
        const c = fakeConnector((call) => [
          batch(
            call === 1
              ? [reading(DG, t0, { qa_hz: 49 })]
              : [reading(DG, t1, { qa_hz: 50, qa_kw: 7 }), reading(DG, t2, {})],
          ),
        ]);
        const r = makePoller(rig.db, c, {}, { t: base });
        await run(r);
        r.clock.t += MIN;
        await run(r);
        expect(await latest(DG)).toEqual({
          ts: t2,
          values_ts: t1,
          values: { qa_hz: 50, qa_kw: 7 },
        });
      },
    );

    it('(current behaviour of the gap above) the older real reading of the page is dropped entirely', async () => {
      const t0 = new Date(base - 5 * MIN);
      const t1 = new Date(base - 3 * MIN);
      const t2 = new Date(base - 2 * MIN);
      const c = fakeConnector((call) => [
        batch(
          call === 1
            ? [reading(DG, t0, { qa_hz: 49 })]
            : [reading(DG, t1, { qa_hz: 50, qa_kw: 7 }), reading(DG, t2, {})],
        ),
      ]);
      const r = makePoller(rig.db, c, {}, { t: base });
      await run(r);
      r.clock.t += MIN;
      await run(r);
      expect(await latest(DG)).toEqual({ ts: t2, values_ts: t0, values: { qa_hz: 49 } });
      expect((await history(DG)).map((h) => h.ts)).toEqual([t0]);
    });

    // Known gap (Low): with two readings of one asset at the same time in one page, the first one wins
    // (dedupeAccepted uses a strict >). An empty one listed first hides the real one.
    it.fails(
      'same time in one page: the real reading wins over the empty one, whatever the order',
      async () => {
        const t1 = new Date(base - 3 * MIN);
        const c = fakeConnector(() => [
          batch([reading(AC, t1, {}), reading(AC, t1, { qa_v: 230 })]),
        ]);
        const r = makePoller(rig.db, c, {}, { t: base });
        await run(r);
        expect(await latest(AC)).toEqual({ ts: t1, values_ts: t1, values: { qa_v: 230 } });
      },
    );

    it('an older real reading after a newer empty one is dropped (not newer than last seen), no history either', async () => {
      const t1 = new Date(base - 5 * MIN);
      const tEmpty = new Date(base - 2 * MIN);
      const late = new Date(base - 3 * MIN);
      const c = fakeConnector((call) => [
        batch([
          call === 1
            ? reading(DG, t1, { qa_hz: 50 })
            : call === 2
              ? reading(DG, tEmpty, {})
              : reading(DG, late, { qa_hz: 51 }),
        ]),
      ]);
      const r = makePoller(rig.db, c, {}, { t: base });
      for (let i = 0; i < 3; i++) {
        await run(r);
        r.clock.t += MIN;
      }
      expect(await latest(DG)).toEqual({ ts: tEmpty, values_ts: t1, values: { qa_hz: 50 } });
      expect((await history(DG)).map((h) => h.ts)).toEqual([t1]);
    });

    describe('rolling deploy: a worker older than 0019 writes after the migration', () => {
      /** The latest_packet upsert of the worker before this branch (main 990b3ef), one reading. */
      const oldWorkerWrite = async (
        external: string,
        ts: Date,
        values: Record<string, unknown>,
      ) => {
        await rig.admin.query('SET ROLE nexus_worker');
        try {
          await rig.admin.query(
            `INSERT INTO telemetry.latest_packet AS lp (asset_id, ts, values)
             SELECT a.id, $2, $3::jsonb FROM core.asset a WHERE a.external_id = $1
             ON CONFLICT (asset_id) DO UPDATE
               SET ts = EXCLUDED.ts, values = EXCLUDED.values, received_at = now()
               WHERE EXCLUDED.ts > lp.ts`,
            [external, ts, JSON.stringify(values)],
          );
        } finally {
          await rig.admin.query('RESET ROLE');
        }
      };

      it('a first row written by the old worker has NULL values_ts (the API then reads it as values of ts)', async () => {
        const t1 = new Date(base - 3 * MIN);
        await oldWorkerWrite(DG, t1, { qa_hz: 50 });
        expect(await latest(DG)).toEqual({ ts: t1, values_ts: null, values: { qa_hz: 50 } });
      });

      // Why the runbook now stops the old worker before db:migrate (3fa903a, L1): an UPDATE by an old worker keeps
      // the values_ts the new worker wrote, so new values carry an older time, and a following empty reading of the
      // new worker keeps that wrong time until the next real reading. Not prevented in code; the deploy order is the
      // control (docs/runbooks/runbook.md, deploy step 3).
      it('if the old worker were not stopped: values of t2 would be labelled t1', async () => {
        const t1 = new Date(base - 5 * MIN);
        const t2 = new Date(base - 4 * MIN);
        const t3 = new Date(base - 3 * MIN);
        const c = fakeConnector((call) => [
          batch([call === 1 ? reading(DG, t1, { qa_hz: 50 }) : reading(DG, t3, {})]),
        ]);
        const r = makePoller(rig.db, c, {}, { t: base });
        await run(r);
        await oldWorkerWrite(DG, t2, { qa_hz: 51 });
        r.clock.t += MIN;
        await run(r);
        expect(await latest(DG)).toEqual({ ts: t3, values_ts: t1, values: { qa_hz: 51 } });
      });

      it('an empty reading by the old worker still empties the values (pre-Q93), keeping a non-null values_ts', async () => {
        const t1 = new Date(base - 5 * MIN);
        const t2 = new Date(base - 4 * MIN);
        const c = fakeConnector(() => [batch([reading(DG, t1, { qa_hz: 50 })])]);
        await run(makePoller(rig.db, c, {}, { t: base }));
        await oldWorkerWrite(DG, t2, {});
        expect(await latest(DG)).toEqual({ ts: t2, values_ts: t1, values: {} });
        // The next real reading of the new worker repairs both.
        const t3 = new Date(base - 3 * MIN);
        const c2 = fakeConnector(() => [batch([reading(DG, t3, { qa_hz: 52 })])]);
        await run(makePoller(rig.db, c2, {}, { t: base + MIN }));
        expect(await latest(DG)).toEqual({ ts: t3, values_ts: t3, values: { qa_hz: 52 } });
      });
    });

    it('values_ts is never later than ts after any mix of readings', async () => {
      const kinds = [true, false, false, true, false, true, true, false];
      let tick = 0;
      const c = fakeConnector(() => {
        const ts = new Date(base - 20 * MIN + tick * MIN);
        const real = kinds[tick] ?? false;
        tick++;
        return [batch([real ? reading(AC, ts, { qa_v: tick }) : reading(AC, ts, {}, ['qa_v'])])];
      });
      const r = makePoller(rig.db, c, {}, { t: base });
      for (let i = 0; i < kinds.length; i++) {
        await run(r);
        const bad = await scalar<string>(
          rig.admin,
          `SELECT count(*) FROM telemetry.latest_packet WHERE values_ts > ts
              OR (values_ts IS NULL) <> (values = '{}'::jsonb)`,
        );
        expect(Number(bad)).toBe(0);
        r.clock.t += MIN;
      }
      // The last real reading was tick 7 (index 6): value 7.
      expect(await latest(AC)).toMatchObject({
        values_ts: new Date(base - 20 * MIN + 6 * MIN),
        values: { qa_v: 7 },
      });
    });
  },
);
