import { testDatabaseAdminUrl } from '@nexus/db/testing';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { dedupeAccepted, type Accepted, type KnownAsset } from '../src/poll/poll-store.js';
import {
  batch,
  fakeConnector,
  lastRun,
  makeDbRig,
  makePoller,
  reading,
  seedFixtureCatalogue,
  setSetting,
  type DbRig,
} from './poll-rig.js';

const MIN = 60_000;

/**
 * QA round 2 of Q93 (545d71d): `dedupeAccepted` keeps per asset and page the newest reading WITH values (for values,
 * values_ts and history) and the newest time of any kind (for `ts`); the live poller passes every newer reading of a
 * page to the store and keeps the newest time per asset in memory across the pages of one tick.
 */
describe('dedupeAccepted (Q93, pure)', () => {
  const asset = (id: string): KnownAsset => ({
    id,
    externalId: id,
    sourceTypeName: null,
    sourceTypeId: null,
    assetTypeId: null,
  });
  const A = asset('a');
  const B = asset('b');
  const at = (m: number) => new Date(Date.UTC(2031, 0, 1, 0, m));
  const item = (a: KnownAsset, m: number, values: Record<string, unknown>): Accepted => ({
    asset: a,
    reading: reading(a.externalId, at(m), values),
  });
  const one = (items: Accepted[]) => {
    const out = dedupeAccepted(items);
    return out.map((d) => ({
      id: d.asset.id,
      ts: d.reading.ts,
      values: d.reading.values,
      lastSeen: d.lastSeen,
    }));
  };

  it('equal time, real and empty in either order: the real one wins, last seen is that time', () => {
    for (const items of [
      [item(A, 1, {}), item(A, 1, { v: 1 })],
      [item(A, 1, { v: 1 }), item(A, 1, {})],
      [item(A, 1, { v: null }), item(A, 1, { v: 1 })],
    ]) {
      expect(one(items)).toEqual([{ id: 'a', ts: at(1), values: { v: 1 }, lastSeen: at(1) }]);
    }
  });

  it('several real readings and newer empty ones: the newest real reading, the newest time', () => {
    expect(
      one([
        item(A, 3, { v: 3 }),
        item(A, 1, { v: 1 }),
        item(A, 6, {}),
        item(A, 4, { v: 4 }),
        item(A, 5, {}),
        item(A, 2, { v: 2 }),
      ]),
    ).toEqual([{ id: 'a', ts: at(4), values: { v: 4 }, lastSeen: at(6) }]);
  });

  it('an empty reading older than a real one changes nothing; only empty readings: the newest one', () => {
    expect(one([item(A, 5, { v: 5 }), item(A, 2, {})])).toEqual([
      { id: 'a', ts: at(5), values: { v: 5 }, lastSeen: at(5) },
    ]);
    expect(one([item(A, 2, {}), item(A, 7, {}), item(A, 4, {})])).toEqual([
      { id: 'a', ts: at(7), values: {}, lastSeen: at(7) },
    ]);
  });

  it('two real readings with the same time keep the first; assets never mix', () => {
    expect(
      one([
        item(A, 1, { v: 'first' }),
        item(B, 9, {}),
        item(A, 1, { v: 'second' }),
        item(B, 3, { w: 3 }),
      ]),
    ).toEqual([
      { id: 'a', ts: at(1), values: { v: 'first' }, lastSeen: at(1) },
      { id: 'b', ts: at(3), values: { w: 3 }, lastSeen: at(9) },
    ]);
  });

  it('does not change its input', () => {
    const items = [item(A, 1, { v: 1 }), item(A, 2, {})];
    const copy = JSON.stringify(items);
    dedupeAccepted(items);
    expect(JSON.stringify(items)).toBe(copy);
  });
});

describe.skipIf(testDatabaseAdminUrl === undefined)(
  'Q93 page dedupe through the live poller (QA, PostgreSQL)',
  { timeout: 120_000 },
  () => {
    const DG = '43512';
    const AC = '42426';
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
        await rig.admin.query<{ ts: Date }>(
          `SELECT p.ts FROM telemetry.packet p JOIN core.asset a ON a.id = p.asset_id
            WHERE a.external_id = $1 ORDER BY p.ts`,
          [external],
        )
      ).rows.map((r) => r.ts);
    const run = (r: ReturnType<typeof makePoller>) => r.poller.run(new AbortController().signal);
    const t = (minAgo: number) => new Date(base - minAgo * MIN);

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

    it('several real readings in one page: values of the newest real one; history keeps only that one', async () => {
      const c = fakeConnector(() => [
        batch([
          reading(DG, t(9), { qa_hz: 1 }),
          reading(DG, t(7), { qa_hz: 3 }),
          reading(DG, t(8), { qa_hz: 2 }),
          reading(DG, t(6), {}),
        ]),
      ]);
      const res = await run(makePoller(rig.db, c, {}, { t: base }));
      expect(await latest(DG)).toEqual({ ts: t(6), values_ts: t(7), values: { qa_hz: 3 } });
      // One row per asset reaches the store: the two older real readings are not history (as before 545d71d).
      expect(await history(DG)).toEqual([t(7)]);
      expect(res.details).toMatchObject({ written: 1, emptySkipped: 0, unchanged: 0 });
    });

    it('a real reading older than the stored ts is dropped by the poller, even with a newer empty one in the page', async () => {
      const r = makePoller(
        rig.db,
        fakeConnector((call) => [
          batch(
            call === 1
              ? [reading(AC, t(5), { qa_v: 230 })]
              : [reading(AC, t(7), { qa_v: 999 }), reading(AC, t(3), {})],
          ),
        ]),
        {},
        { t: base },
      );
      await run(r);
      r.clock.t += MIN;
      const res = await run(r);
      expect(await latest(AC)).toEqual({ ts: t(3), values_ts: t(5), values: { qa_v: 230 } });
      expect(await history(AC)).toEqual([t(5)]);
      expect(res.details).toMatchObject({ unchanged: 1, written: 1, emptySkipped: 1 });
    });

    it('the in-memory last time spans the pages of one tick: an older reading in a later page is unchanged', async () => {
      const c = fakeConnector(() => [
        batch([reading(DG, t(5), { qa_hz: 50 }), reading(DG, t(3), {})]),
        // Page 2: a real reading older than page 1's empty one (last seen t(3)), and one equal to it.
        batch([reading(DG, t(4), { qa_hz: 49 }), reading(DG, t(3), { qa_hz: 48 })]),
      ]);
      const res = await run(makePoller(rig.db, c, {}, { t: base }));
      expect(await latest(DG)).toEqual({ ts: t(3), values_ts: t(5), values: { qa_hz: 50 } });
      expect(await history(DG)).toEqual([t(5)]);
      expect(res.details).toMatchObject({ unchanged: 2 });
    });

    it('a real reading in a later page of the same tick, newer than page 1, replaces the values', async () => {
      const c = fakeConnector(() => [
        batch([reading(DG, t(5), { qa_hz: 50 }), reading(DG, t(4), {})]),
        batch([reading(DG, t(2), { qa_kw: 7 })]),
      ]);
      await run(makePoller(rig.db, c, {}, { t: base }));
      expect(await latest(DG)).toEqual({ ts: t(2), values_ts: t(2), values: { qa_kw: 7 } });
      expect(await history(DG)).toEqual([t(5), t(2)]);
    });

    it('a first reading of an asset can be real-then-empty in one page: values and both times on insert', async () => {
      const c = fakeConnector(() => [
        batch([reading(AC, t(4), {}), reading(AC, t(5), { qa_v: 1 })]),
      ]);
      await run(makePoller(rig.db, c, {}, { t: base }));
      expect(await latest(AC)).toEqual({ ts: t(4), values_ts: t(5), values: { qa_v: 1 } });
    });

    it('oldestTsWritten counts every accepted reading, also one the page dedupe did not write (Info)', async () => {
      const c = fakeConnector(() => [
        batch([reading(DG, t(9), { qa_hz: 1 }), reading(DG, t(7), { qa_hz: 3 })]),
      ]);
      await run(makePoller(rig.db, c, {}, { t: base }));
      expect(await history(DG)).toEqual([t(7)]);
      const row = await lastRun(rig.admin);
      // t(9) was never stored; the rollup catch-up only re-reads a bucket more than needed.
      expect(row.details?.['oldestTsWritten']).toBe(t(9).toISOString());
    });
  },
);
