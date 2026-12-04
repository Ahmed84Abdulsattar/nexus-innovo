import { testDatabaseAdminUrl } from '@nexus/db/testing';
import { syncRunDetailsSchema } from '@nexus/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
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
 * The live poll on a real PostgreSQL, writing as nexus_worker (so the grants are tested too).
 * Timestamps are relative to the real clock because `telemetry.packet` has partitions around today.
 */
describe.skipIf(testDatabaseAdminUrl === undefined)(
  'live poll on PostgreSQL',
  { timeout: 120_000 },
  () => {
    let rig: DbRig;
    let base: number;

    const count = (table: string, where = 'true') =>
      scalar<string>(rig.admin, `SELECT count(*) FROM ${table} WHERE ${where}`).then(Number);
    const latest = async (external: string) =>
      (
        await rig.admin.query<{ ts: Date; values: Record<string, unknown> }>(
          `SELECT lp.ts, lp.values FROM telemetry.latest_packet lp JOIN core.asset a ON a.id = lp.asset_id
         WHERE a.external_id = $1`,
          [external],
        )
      ).rows[0];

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
      await rig.admin.query(`DELETE FROM telemetry.parameter WHERE key LIKE 'zz\\_%'`);
      await setSetting(rig.admin, 'poll.subset_external_ids', null);
      await rig.admin.query('UPDATE core.asset_type SET poll_interval_seconds = NULL');
      base = Date.now(); // the clock is "now"; packets are stamped just before it
    });

    const run = (r: ReturnType<typeof makePoller>) => r.poller.run(new AbortController().signal);

    it('writes packet, latest value, parameters and asset parameters (nulls kept as seen keys, not as values)', async () => {
      const ts = new Date(base - 20_000);
      const c = fakeConnector(() => [
        batch([
          reading(DG, ts, { zz_hz: 50, zz_state: 'on', zz_run: true, zz_cfg: { a: 1 } }, [
            'zz_null',
          ]),
          reading(AC, ts, { zz_hz: 49.9 }),
        ]),
      ]);
      const r = makePoller(rig.db, c, {}, { t: base });
      const res = await run(r);

      expect(res.status).toBe('ok');
      expect(res.details).toMatchObject({
        requestMode: 'fleet',
        rows: 2,
        written: 2,
        unchanged: 0,
        newParameters: 6,
      });
      expect(await count('telemetry.packet')).toBe(2);
      const dg = await latest(DG);
      expect(dg?.ts.toISOString()).toBe(ts.toISOString());
      expect(dg?.values).toEqual({ zz_hz: 50, zz_state: 'on', zz_run: true, zz_cfg: { a: 1 } }); // no zz_null

      // Parameter dictionary: per (source type, key), types from the first value, null-only keys keep the default.
      const params = await rig.admin.query<{
        source_type_name: string;
        key: string;
        data_type: string;
      }>(
        `SELECT source_type_name, key, data_type FROM telemetry.parameter
       WHERE key LIKE 'zz\\_%' AND source_type_name IN ('DG Set','AC Sub-Meter')
       ORDER BY source_type_name, key`,
      );
      const by = Object.fromEntries(
        params.rows.map((p) => [`${p.source_type_name}/${p.key}`, p.data_type]),
      );
      expect(by['DG Set/zz_state']).toBe('text');
      expect(by['DG Set/zz_run']).toBe('boolean');
      expect(by['DG Set/zz_cfg']).toBe('json');
      expect(by['DG Set/zz_null']).toBe('number');
      expect(by['AC Sub-Meter/zz_hz']).toBe('number');
      // 'hz' of the DG Set and of the AC Sub-Meter are two rows, never one shared by key (ADR 0011).
      expect(
        Object.keys(by)
          .filter((k) => k.endsWith('/zz_hz'))
          .sort(),
      ).toEqual(['AC Sub-Meter/zz_hz', 'DG Set/zz_hz']);
      expect(await count('telemetry.asset_parameter')).toBe(6); // 5 DG keys (incl. zz_null) + 1 AC

      // The sync_run row is typed and counts only.
      const row = await lastRun(rig.admin);
      expect(row.status).toBe('ok');
      expect(syncRunDetailsSchema.parse(row.details).job).toBe('live_poll');
      expect(row.items_written).toBe(2);
      expect(row.lag_seconds).toBe(20);
    });

    it('a newer packet REPLACES the values, it never merges them', async () => {
      const c = fakeConnector((call) => [
        call === 1
          ? batch([reading(DG, new Date(base - 120_000), { a: 1, b: 2, c: 3 })])
          : batch([reading(DG, new Date(base - 60_000), { a: 10 }, ['b', 'c'])]),
      ]);
      const r = makePoller(rig.db, c, {}, { t: base });
      await run(r);
      r.clock.t += MIN;
      await run(r);
      expect((await latest(DG))?.values).toEqual({ a: 10 }); // b and c are gone, not stale
      expect(await count('telemetry.packet')).toBe(2);
    });

    it('skips a ts that is not newer, and writes nothing for it', async () => {
      const ts = new Date(base - 60_000);
      const c = fakeConnector((call) => [
        call === 1
          ? batch([reading(DG, ts, { a: 1 })])
          : call === 2
            ? batch([reading(DG, ts, { a: 999 })]) // same ts, other value
            : batch([reading(DG, new Date(ts.getTime() - 30_000), { a: -1 })]), // older
      ]);
      const r = makePoller(rig.db, c, {}, { t: base });
      await run(r);
      const before = await scalar(rig.admin, `SELECT xmin::text FROM telemetry.latest_packet`);
      r.clock.t += MIN;
      const second = await run(r);
      r.clock.t += MIN;
      const third = await run(r);
      expect(second.details).toMatchObject({ written: 0, unchanged: 1 });
      expect(third.details).toMatchObject({ written: 0, unchanged: 1 });
      expect((await latest(DG))?.values).toEqual({ a: 1 });
      expect(await count('telemetry.packet')).toBe(1);
      expect(await scalar(rig.admin, `SELECT xmin::text FROM telemetry.latest_packet`)).toBe(
        before,
      );
    });

    it('rejects a ts more than 10 minutes in the future (and logs it), accepts one just inside', async () => {
      const c = fakeConnector(() => [
        batch([
          reading(DG, new Date(base + 11 * MIN), { a: 1 }),
          reading(AC, new Date(base + 9 * MIN), { a: 2 }),
        ]),
      ]);
      const r = makePoller(rig.db, c, {}, { t: base });
      const res = await run(r);
      expect(res.details).toMatchObject({ rejectedFuture: 1, written: 1, requestMode: 'fleet' });
      expect(await latest(DG)).toBeUndefined();
      expect(await latest(AC)).toBeDefined();
      expect(r.warnings).toContainEqual({ code: 'future_ts', count: 1 });
      expect(r.logs.some((l) => l.includes('nexus.poll.future_ts') && l.includes(DG))).toBe(true);
      expect(res.status).toBe('partial');
    });

    it('unknown ids are skipped and counted, and ask for an early catalogue sync; retired ids do not', async () => {
      await rig.admin.query(`UPDATE core.asset SET retired_at = now() WHERE external_id = $1`, [
        FUEL,
      ]);
      const ts = new Date(base - 10_000);
      const c = fakeConnector(() => [
        batch([
          reading(DG, ts, { a: 1 }),
          reading('999001', ts, { a: 1 }),
          reading('999002', ts, { a: 1 }),
          reading(FUEL, ts, { a: 1 }),
        ]),
      ]);
      const r = makePoller(rig.db, c, {}, { t: base });
      const res = await run(r);
      await rig.admin.query(`UPDATE core.asset SET retired_at = NULL WHERE external_id = $1`, [
        FUEL,
      ]);
      expect(res.details).toMatchObject({ unknownIds: 2, retiredSkipped: 1, written: 1 });
      expect(r.early).toEqual([2]);
      expect(r.warnings).toContainEqual({ code: 'unknown_ids', count: 2 });
      expect(await count('core.asset', `external_id LIKE '99900%'`)).toBe(0); // never invented
    });

    it('no per-poll bookkeeping UPDATEs: parameter and asset_parameter rows are untouched by later polls', async () => {
      const c = fakeConnector((call) => [
        batch([reading(DG, new Date(base - 5 * MIN + call * 20_000), { a: call, b: call })]),
      ]);
      const r = makePoller(rig.db, c, {}, { t: base });
      await run(r);
      const snap = async () => ({
        p: await scalar(
          rig.admin,
          `SELECT string_agg(xmin::text, ',' ORDER BY id) FROM telemetry.parameter WHERE key IN ('a','b') AND source_type_name = 'DG Set'`,
        ),
        ap: await scalar(
          rig.admin,
          `SELECT string_agg(xmin::text, ',' ORDER BY parameter_id) FROM telemetry.asset_parameter`,
        ),
      });
      const before = await snap();
      for (let i = 0; i < 4; i++) {
        r.clock.t += MIN;
        const res = await run(r);
        expect(res.details).toMatchObject({ written: 1, newParameters: 0, newAssetParameters: 0 });
      }
      expect(await snap()).toEqual(before);
      expect(await count('telemetry.packet')).toBe(5);
    });

    it('after a restart the caches reload and nothing is inserted twice', async () => {
      const mk = () =>
        fakeConnector((call) => [
          batch([reading(DG, new Date(base - 5 * MIN + call * 10_000), { a: 1, q: 'x' })]),
        ]);
      const first = makePoller(rig.db, mk(), {}, { t: base });
      await run(first);
      const second = makePoller(rig.db, mk(), {}, { t: base + MIN }); // a new process: empty caches
      const res = await run(second);
      expect(res.details).toMatchObject({ newParameters: 0, newAssetParameters: 0, unchanged: 1 });
      expect(await count('telemetry.asset_parameter')).toBe(2);
    });

    it('last_seen_at is refreshed at most once a day', async () => {
      const c = fakeConnector((call) => [
        batch([reading(DG, new Date(base - 5 * MIN + call * 10_000), { a: 1 })]),
      ]);
      const r = makePoller(rig.db, c, {}, { t: base });
      await run(r);
      await rig.admin.query(
        `UPDATE telemetry.parameter SET last_seen_at = '2020-01-01' WHERE key = 'a' AND source_type_name = 'DG Set'`,
      );
      r.clock.t += 23 * 60 * MIN;
      await run(r);
      const stale = await scalar<Date>(
        rig.admin,
        `SELECT last_seen_at FROM telemetry.parameter WHERE key = 'a' AND source_type_name = 'DG Set'`,
      );
      expect(stale.getTime()).toBeLessThan(Date.parse('2021-01-01')); // not refreshed after 23 h
      r.clock.t += 2 * 60 * MIN; // 25 h after start
      await run(r);
      const after = await scalar<Date>(
        rig.admin,
        `SELECT last_seen_at FROM telemetry.parameter WHERE key = 'a' AND source_type_name = 'DG Set'`,
      );
      expect(after.getTime()).toBeGreaterThan(Date.parse('2021-01-01'));
    });

    it('data_type is set once from the first value, also for a seeded row that has the default', async () => {
      await rig.admin.query(
        `INSERT INTO telemetry.parameter (source_system, source_type_name, key) VALUES ('datoms', 'DG Set', 'zz_seeded')`,
      );
      const c = fakeConnector((call) => [
        batch([
          reading(DG, new Date(base - 5 * MIN + call * 10_000), {
            zz_seeded: call === 1 ? 'idle' : 5,
          }),
        ]),
      ]);
      const r = makePoller(rig.db, c, {}, { t: base });
      await run(r);
      r.clock.t += MIN;
      await run(r); // a number later does not change the type again
      expect(
        await scalar(
          rig.admin,
          `SELECT data_type FROM telemetry.parameter WHERE key = 'zz_seeded'`,
        ),
      ).toBe('text');
    });

    it('a packet older than the oldest partition still updates the latest value but writes no history row', async () => {
      const old = new Date(base - 40 * 24 * 60 * MIN);
      const c = fakeConnector(() => [
        batch([reading(DG, old, { a: 1 }), reading(AC, new Date(base - 10_000), { a: 1 })]),
      ]);
      const r = makePoller(rig.db, c, {}, { t: base });
      const res = await run(r);
      expect(res.details).toMatchObject({ written: 2, historySkipped: 1 });
      expect((await latest(DG))?.ts.toISOString()).toBe(old.toISOString());
      expect(await count('telemetry.packet')).toBe(1);
      expect(r.warnings).toContainEqual({ code: 'history_skipped', count: 1 });
      // Its next poll with the same ts is "unchanged": the old packet is not written again.
      r.clock.t += MIN;
      const again = await run(r);
      expect(again.details.unchanged).toBeGreaterThanOrEqual(1);
    });

    it('an empty parameter set updates the latest reading time but writes no history row (Q86)', async () => {
      const t1 = new Date(base - 2 * MIN);
      const t2 = new Date(base - MIN);
      const c = fakeConnector((call) => [
        batch([
          // FUEL: `parameters: {}`; AC: only null-valued keys (null means "no data"); DG: a real value.
          reading(FUEL, call === 1 ? t1 : t2, {}),
          reading(AC, call === 1 ? t1 : t2, {}, ['zz_gone']),
          reading(DG, call === 1 ? t1 : t2, { zz_hz: 50 }),
        ]),
      ]);
      const r = makePoller(rig.db, c, {}, { t: base });
      const res = await run(r);
      expect(res.details).toMatchObject({ written: 3, historySkipped: 0, emptySkipped: 2 });
      expect(r.warnings).toEqual([]);
      expect(await latest(FUEL)).toEqual({ ts: t1, values: {} });
      expect((await latest(AC))?.ts.toISOString()).toBe(t1.toISOString());
      expect(await count('telemetry.packet')).toBe(1);
      expect(
        await count(
          'telemetry.packet p JOIN core.asset a ON a.id = p.asset_id',
          `a.external_id = '${DG}'`,
        ),
      ).toBe(1);
      // The null-only key is still recorded in the dictionary (seen keys), only the history row is skipped.
      expect(await count('telemetry.parameter', `key = 'zz_gone'`)).toBe(1);
      expect(syncRunDetailsSchema.safeParse(res.details).success).toBe(true);

      // The next reading moves the freshness time forward; still no history row for the empty ones.
      r.clock.t += MIN;
      const next = await run(r);
      expect(next.details).toMatchObject({ written: 3, emptySkipped: 2 });
      expect((await latest(FUEL))?.ts.toISOString()).toBe(t2.toISOString());
      expect(await count('telemetry.packet')).toBe(2);
      expect((await lastRun(rig.admin)).details).toMatchObject({ emptySkipped: 2 });
    });

    it('records the oldest ts written and the closed 5-minute buckets that got a late packet', async () => {
      const bucket = Math.floor((base - 30 * MIN) / 300_000) * 300_000; // closed long ago
      const late = new Date(bucket + 90_000);
      const fresh = new Date(base - 5_000);
      const c = fakeConnector(() => [
        batch([reading(DG, late, { a: 1 }), reading(AC, fresh, { a: 1 })]),
      ]);
      const r = makePoller(rig.db, c, {}, { t: base });
      const res = await run(r);
      expect(res.details.oldestTsWritten).toBe(late.toISOString());
      expect(res.details.lateBuckets).toEqual([new Date(bucket).toISOString()]); // the open bucket is not listed
    });

    it('counts the late buckets beyond 100 (late_truncated) and keeps the ones of pages already written when the tick fails (L5)', async () => {
      const start = Math.floor((base - 12 * 60 * MIN) / 300_000) * 300_000;
      const pages = Array.from({ length: 105 }, (_, i) =>
        batch([reading(DG, new Date(start + i * 300_000 + 60_000), { a: i })]),
      );
      const many = makePoller(
        rig.db,
        fakeConnector(() => pages),
        {},
        { t: base },
      );
      const res = await run(many);
      expect(res.details.lateBuckets).toHaveLength(100);
      expect(res.details.lateBuckets[0]).toBe(new Date(start).toISOString()); // the oldest are kept
      expect(res.details.warnings).toContainEqual({ code: 'late_truncated', count: 5 });

      const failing = {
        sourceSystem: 'datoms',
        readLatest: () =>
          (async function* () {
            yield batch([reading(AC, new Date(start + 60_000), { a: 1 })]);
            throw new Error('boom');
          })(),
      };
      const r = makePoller(rig.db, failing as never, {}, { t: base });
      await expect(run(r)).rejects.toThrow('boom');
      const row = await lastRun(rig.admin);
      expect(row.status).toBe('failed');
      expect((row.details as { lateBuckets: string[] }).lateBuckets).toEqual([
        new Date(start).toISOString(),
      ]);
    });

    it('only a closed bucket is rolled up: refresh_rollup_5m after the grace, and again only for a late packet', async () => {
      const bucket = Math.floor((base - 30 * MIN) / 300_000) * 300_000;
      const mk = (offsets: number[]) =>
        fakeConnector((call) => [
          batch([reading(DG, new Date(bucket + offsets[call - 1]!), { load: 10 * call })]),
        ]);
      const r = makePoller(rig.db, mk([60_000, 120_000, 30_000]), {}, { t: base });
      await run(r);
      r.clock.t += MIN;
      await run(r);
      const refresh = () =>
        scalar<number>(
          rig.admin,
          `SELECT telemetry.refresh_rollup_5m($1::timestamptz, $2::timestamptz)`,
          [new Date(bucket), new Date(bucket + 300_000)],
        );
      await refresh(); // once per closed bucket
      const rollup = async () =>
        (
          await rig.admin.query<{ packets: number; stats: Record<string, { n: number }> }>(
            `SELECT packets, stats FROM telemetry.rollup_5m`,
          )
        ).rows;
      expect((await rollup())[0]!.packets).toBe(2);
      // A third packet arrives late for the same closed bucket: it is not "newer" than the stored one
      // (ts 30 s is older than 120 s), so no history is written and no re-run is needed.
      r.clock.t += MIN;
      const third = await run(r);
      expect(third.details).toMatchObject({ unchanged: 1, written: 0, lateBuckets: [] });
      await refresh(); // idempotent
      expect((await rollup())[0]!.packets).toBe(2);
    });

    it('subset: only the configured ids are requested, in id mode', async () => {
      await setSetting(rig.admin, 'poll.subset_external_ids', [DG, AC, '999999']);
      const c = fakeConnector(() => [batch([reading(DG, new Date(base - 10_000), { a: 1 })])]);
      const r = makePoller(rig.db, c, {}, { t: base });
      const res = await run(r);
      expect(c.scopes).toEqual([{ mode: 'ids', externalIds: [DG, AC] }]);
      expect(res.details).toMatchObject({ requestMode: 'ids', requested: 2, unknownIds: 1 });
      expect(r.early).toEqual([1]); // the subset id the catalogue does not know
    });

    it('fleet mode when every asset is due, id mode for the due ones when types have longer intervals (ADR 0006)', async () => {
      await rig.admin.query(
        `UPDATE core.asset_type SET poll_interval_seconds = 300 WHERE code = 'diesel_generator'`,
      );
      const c = fakeConnector(() => [batch([])]);
      const r = makePoller(rig.db, c, {}, { t: base });
      await run(r);
      expect(c.scopes[0]).toEqual({ mode: 'fleet', expectedCount: 22 });
      r.clock.t += MIN;
      const second = await run(r);
      const scope = c.scopes[1] as { mode: string; externalIds: string[] };
      expect(scope.mode).toBe('ids');
      expect(scope.externalIds).not.toContain(DG);
      expect(scope.externalIds).toContain(AC);
      expect(scope.externalIds).toHaveLength(14); // 22 - 8 DG Sets
      expect(second.details.requestMode).toBe('ids');
      r.clock.t += 4 * MIN; // 5 min after the first tick: the DG Sets are due again, so everything is
      await run(r);
      expect(c.scopes[2]).toEqual({ mode: 'fleet', expectedCount: 22 });
    });

    it('the adaptive slow-down stretches every interval (x2: a 60 s type is not due after 60 s)', async () => {
      const c = fakeConnector(() => [batch([])]);
      const r = makePoller(rig.db, c, { slowdown: () => Promise.resolve(2) }, { t: base });
      await run(r);
      r.clock.t += MIN;
      const second = await run(r);
      expect(second.status).toBe('skipped');
      expect(second.details.skipped).toBe('nothing_due');
      expect(c.scopes).toHaveLength(1);
      r.clock.t += MIN + 1_000;
      await run(r);
      expect(c.scopes).toHaveLength(2);
      expect((await lastRun(rig.admin)).details).toMatchObject({ slowdown: 2 });
    });

    it('a budget skip is recorded as skipped, not failed', async () => {
      const skip = Object.assign(new Error('DATOMS call skipped by the budget tracker'), {
        name: 'BudgetSkippedError',
      });
      const c = fakeConnector(() => {
        throw skip;
      });
      const r = makePoller(rig.db, c, {}, { t: base });
      const res = await run(r);
      expect(res.status).toBe('skipped');
      const row = await lastRun(rig.admin);
      expect(row).toMatchObject({ status: 'skipped' });
      expect(row.details).toMatchObject({ skipped: 'budget', requestMode: 'none' });
    });

    it('an auth failure is recorded as failed with a sanitised error and rethrown', async () => {
      const auth = Object.assign(new Error('DATOMS /x failed: HTTP 401 token=abc123'), {
        name: 'DatomsApiError',
        kind: 'auth',
      });
      const c = fakeConnector(() => {
        throw auth;
      });
      const r = makePoller(rig.db, c, {}, { t: base });
      await expect(run(r)).rejects.toThrow();
      const row = await lastRun(rig.admin);
      expect(row.status).toBe('failed');
      expect(JSON.stringify(row.error)).not.toContain('abc123');
      expect(row.details).toMatchObject({ skipped: 'auth' });
    });

    it('L5: a live poll outside prod without a subset list fails closed and reads nothing', async () => {
      const c = fakeConnector(() => [batch([reading(DG, new Date(base - 1_000), { a: 1 })])]);
      const r = makePoller(rig.db, c, { mode: 'live', appEnv: 'dev' }, { t: base });
      await expect(run(r)).rejects.toThrow(/poll\.subset_external_ids/);
      expect(c.scopes).toHaveLength(0);
      expect((await lastRun(rig.admin)).status).toBe('failed');
      // With a list it runs (id mode, only those ids).
      await setSetting(rig.admin, 'poll.subset_external_ids', [DG]);
      await run(r);
      expect(c.scopes).toEqual([{ mode: 'ids', externalIds: [DG] }]);
    });

    it('a malformed subset setting fails closed: the poll never falls back to the whole fleet', async () => {
      await setSetting(rig.admin, 'poll.subset_external_ids', 'everything');
      const c = fakeConnector(() => [batch([])]);
      const r = makePoller(rig.db, c, {}, { t: base });
      await expect(run(r)).rejects.toThrow(/poll\.subset_external_ids/);
      expect(c.scopes).toHaveLength(0);
    });

    it('abort mid-call: the poll stops, writes nothing more, and is not recorded as ok', async () => {
      const ac = new AbortController();
      const c = fakeConnector((_call, _scope, signal) => {
        // A hung DATOMS call that ends only when the leader-term signal aborts.
        return new Promise((_res, rej) => {
          signal?.addEventListener('abort', () => rej(signal.reason));
        });
      });
      const r = makePoller(rig.db, c, {}, { t: base });
      const p = r.poller.run(ac.signal);
      setTimeout(() => ac.abort(new DOMException('leader lost', 'AbortError')), 30);
      await expect(p).rejects.toBeDefined();
      expect(await count('telemetry.latest_packet')).toBe(0);
      expect(await count('integration.sync_run', `job = 'live_poll' AND status = 'ok'`)).toBe(0);
    });

    it('an abort between pages leaves the committed pages and starts no new one', async () => {
      const ac = new AbortController();
      const c = fakeConnector(() => [
        batch([reading(DG, new Date(base - 10_000), { a: 1 })]),
        batch([reading(AC, new Date(base - 10_000), { a: 1 })]),
      ]);
      // Abort as soon as the first page has been written (the second yields after the abort).
      const original = c.readLatest.bind(c);
      c.readLatest = (scope, options) =>
        (async function* () {
          let n = 0;
          for await (const b of original(scope, options)) {
            if (n++ === 1) ac.abort(new DOMException('stop', 'AbortError'));
            yield b;
          }
        })();
      const r = makePoller(rig.db, c, {}, { t: base });
      await expect(r.poller.run(ac.signal)).rejects.toBeDefined();
      expect(await latest(DG)).toBeDefined();
      expect(await latest(AC)).toBeUndefined();
    });

    it('writes only what it should and nothing else: no status, location or alert rows come from the bulk path', async () => {
      const c = fakeConnector(() => [
        batch([reading(DG, new Date(base - 10_000), { lat: 25.1, long: 55.2, mc_st: 'on' })]),
      ]);
      await run(makePoller(rig.db, c, {}, { t: base }));
      expect(await count('telemetry.asset_status_current')).toBe(0);
      expect(await count('telemetry.asset_location_current')).toBe(0);
      expect(await count('events.event')).toBe(0);
      expect((await latest(DG))?.values).toMatchObject({ lat: 25.1, long: 55.2, mc_st: 'on' }); // ordinary values
    });
  },
);
