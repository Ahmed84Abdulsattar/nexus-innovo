import type { SourceAsset } from '@nexus/connectors-core';
import { testDatabaseAdminUrl } from '@nexus/db/testing';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiCallLog } from '../src/budget/api-call-store.js';
import { DatomsAuthGate, AUTH_FAILURE_RETRY_MS } from '../src/jobs/datoms-auth-gate.js';
import { scopeConnector } from '../src/jobs/scoped-connector.js';
import { MAX_NEW_PARAMETERS_PER_TICK } from '../src/poll/poll-store.js';
import { subsetForWrites } from '../src/poll/poll-settings.js';
import { Scheduler } from '../src/scheduler/scheduler.js';
import { MAX_NEW_STATUS_LABELS_PER_RUN, runAssetStateSync } from '../src/state/asset-state.js';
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

const DG = '43512';
const AC = '42426';
const FUEL = '43644';
const MIN = 60_000;
/** The seed of privacy.location_reviewed_category_ids (migration 0013, Q71). */
const REVIEWED_SEED = ['18', '71', '79', '93', '133', '135'];

describe('shared auth pause and scoped connector (L7)', () => {
  it('one gate pauses for 15 minutes and clears', () => {
    let t = 1_000;
    const gate = new DatomsAuthGate(() => t);
    expect(gate.paused).toBe(false);
    gate.trip();
    expect(gate.paused).toBe(true);
    t += AUTH_FAILURE_RETRY_MS - 1;
    expect(gate.paused).toBe(true);
    t += 1;
    expect(gate.paused).toBe(false);
    gate.trip();
    gate.clear();
    expect(gate.paused).toBe(false);
  });

  it('scopeConnector keeps only the subset and marks the walk incomplete (nothing is retired)', async () => {
    const assets: SourceAsset[] = [{ externalId: '1' }, { externalId: '2' }, { externalId: '3' }];
    const c = scopeConnector(
      {
        sourceSystem: 'datoms',
        listAssets: () => Promise.resolve({ assets, total: 3, complete: true }),
        readLatest: () => (async function* () {})(),
      },
      ['2'],
    );
    expect(await c.listAssets()).toMatchObject({
      assets: [{ externalId: '2' }],
      total: 1,
      complete: false,
    });
  });
});

describe('scheduler heartbeat (L3)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('beats every 15 s while a job runs, and stops when it ends', async () => {
    let beats = 0;
    const scheduler = new Scheduler({
      ensureLeader: () => Promise.resolve(true),
      heartbeat: () => {
        beats++;
        return Promise.resolve(true);
      },
    });
    scheduler.register({
      name: 'slow',
      runOnStart: false,
      intervalMs: () => 3_600_000,
      run: () => new Promise((resolve) => setTimeout(resolve, 50_000)),
    });
    const done = scheduler.runNow('slow');
    await vi.advanceTimersByTimeAsync(50_000);
    await done;
    expect(beats).toBe(3); // 15 s, 30 s, 45 s
    await vi.advanceTimersByTimeAsync(60_000);
    expect(beats).toBe(3);
  });
});

describe.skipIf(testDatabaseAdminUrl === undefined)(
  'S3-03 review fixes on PostgreSQL',
  { timeout: 180_000 },
  () => {
    let rig: DbRig;
    let base: number;
    const count = (table: string, where = 'true') =>
      scalar<string>(rig.admin, `SELECT count(*) FROM ${table} WHERE ${where}`).then(Number);
    const run = (r: ReturnType<typeof makePoller>) => r.poller.run(new AbortController().signal);
    const latest = async (external: string) =>
      (
        await rig.admin.query<{ values: Record<string, unknown> }>(
          `SELECT lp.values FROM telemetry.latest_packet lp JOIN core.asset a ON a.id = lp.asset_id WHERE a.external_id = $1`,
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
        `TRUNCATE telemetry.latest_packet, telemetry.packet, telemetry.asset_parameter,
       telemetry.asset_status_current, telemetry.asset_status_history, telemetry.asset_location_current,
       telemetry.asset_location_history, integration.sync_run, integration.link_todo, integration.api_call`,
      );
      await rig.admin.query(`DELETE FROM telemetry.parameter WHERE key LIKE 'zz\\_%'`);
      await rig.admin.query(`UPDATE core.asset SET source_type_id = '18'`);
      await setSetting(rig.admin, 'poll.subset_external_ids', null);
      await setSetting(rig.admin, 'privacy.location_withheld_category_ids', ['67', '132', '98']);
      // The seed of migration 0013 (Q71): the known categories that are not withheld.
      await setSetting(rig.admin, 'privacy.location_reviewed_category_ids', REVIEWED_SEED);
      base = Date.now();
    });

    describe('M1: a duplicate asset in one page', () => {
      it('does not fail the tick: the newest ts of the duplicates is written once', async () => {
        const older = new Date(base - 120_000);
        const newer = new Date(base - 60_000);
        const c = fakeConnector(() => [
          batch([
            reading(DG, older, { a: 1 }),
            reading(DG, newer, { a: 2 }),
            reading(DG, older, { a: 3 }),
            reading(AC, newer, { a: 9 }),
          ]),
        ]);
        const r = makePoller(rig.db, c, {}, { t: base });
        const res = await run(r);
        expect(res.status).not.toBe('failed');
        expect(res.details).toMatchObject({ written: 2 });
        expect((await latest(DG))?.values).toEqual({ a: 2 });
        expect(await count('telemetry.packet')).toBe(2);
      });

      it('asset-state: a duplicate row in the walk is one change, the first wins', async () => {
        const now = new Date(base);
        const r = await runAssetStateSync({
          db: rig.db,
          connector: {
            sourceSystem: 'datoms',
            listAssets: () =>
              Promise.resolve({
                assets: [
                  {
                    externalId: DG,
                    sourceStatus: 'running',
                    sourceTypeId: '18',
                    location: { lat: 25.1, lon: 55.1 },
                  },
                  {
                    externalId: DG,
                    sourceStatus: 'stopped',
                    sourceTypeId: '18',
                    location: { lat: 25.2, lon: 55.2 },
                  },
                ],
                total: 2,
                complete: true,
              }),
          },
          mode: 'fixtures',
          now: () => now,
        });
        expect(r.details).toMatchObject({ statusChanged: 1, locationChanged: 1 });
        expect(
          await scalar(rig.admin, `SELECT source_value FROM telemetry.asset_status_current`),
        ).toBe('running');
      });
    });

    describe('M3: withheld categories never get a position, from the asset list or from the bulk rows', () => {
      it('lat and long are dropped from packet, latest_packet and asset_parameter for a withheld category', async () => {
        await rig.admin.query(
          `UPDATE core.asset SET source_type_id = '67' WHERE external_id = $1`,
          [AC],
        );
        const ts = new Date(base - 10_000);
        const c = fakeConnector(() => [
          batch([
            reading(AC, ts, { lat: 25.1, long: 55.2, rpm: 10 }, ['mc_st']),
            reading(DG, ts, { lat: 25.1, long: 55.2, rpm: 10 }),
          ]),
        ]);
        await run(makePoller(rig.db, c, {}, { t: base }));
        expect((await latest(AC))?.values).toEqual({ rpm: 10 });
        expect((await latest(DG))?.values).toEqual({ lat: 25.1, long: 55.2, rpm: 10 });
        const packet = await rig.admin.query(
          `SELECT p.values FROM telemetry.packet p JOIN core.asset a ON a.id = p.asset_id WHERE a.external_id = $1`,
          [AC],
        );
        expect(JSON.stringify(packet.rows)).not.toMatch(/"lat"|"long"/);
        const pairs = await rig.admin.query(
          `SELECT p.key FROM telemetry.asset_parameter ap JOIN telemetry.parameter p ON p.id = ap.parameter_id
         JOIN core.asset a ON a.id = ap.asset_id WHERE a.external_id = $1 ORDER BY p.key`,
          [AC],
        );
        expect(pairs.rows.map((x) => x.key)).toEqual(['mc_st', 'rpm']);
      });

      it('an asset whose category id is not known yet fails closed while the setting is not empty', async () => {
        await rig.admin.query(
          `UPDATE core.asset SET source_type_id = NULL WHERE external_id = $1`,
          [FUEL],
        );
        const c = fakeConnector(() => [
          batch([reading(FUEL, new Date(base - 5_000), { lat: 25.1, long: 55.2, x: 1 })]),
        ]);
        await run(makePoller(rig.db, c, {}, { t: base }));
        expect((await latest(FUEL))?.values).toEqual({ x: 1 });
      });

      it('an empty withheld list withholds nothing more: a reviewed category keeps its position', async () => {
        await setSetting(rig.admin, 'privacy.location_withheld_category_ids', []);
        await setSetting(rig.admin, 'privacy.location_reviewed_category_ids', [
          ...REVIEWED_SEED,
          '67',
        ]);
        await rig.admin.query(
          `UPDATE core.asset SET source_type_id = '67' WHERE external_id = $1`,
          [AC],
        );
        const c = fakeConnector(() => [
          batch([reading(AC, new Date(base - 5_000), { lat: 25.1, long: 55.2 })]),
        ]);
        await run(makePoller(rig.db, c, {}, { t: base }));
        expect((await latest(AC))?.values).toEqual({ lat: 25.1, long: 55.2 });
      });

      it('Q71: with nothing withheld, an unreviewed or unknown category still gets no position', async () => {
        await setSetting(rig.admin, 'privacy.location_withheld_category_ids', []);
        await rig.admin.query(
          `UPDATE core.asset SET source_type_id = '999' WHERE external_id = $1`,
          [AC],
        );
        await rig.admin.query(
          `UPDATE core.asset SET source_type_id = NULL WHERE external_id = $1`,
          [FUEL],
        );
        const ts = new Date(base - 5_000);
        const c = fakeConnector(() => [
          batch([
            reading(AC, ts, { lat: 25.1, long: 55.2, rpm: 1 }),
            reading(FUEL, ts, { lat: 25.1, long: 55.2, x: 1 }),
            reading(DG, ts, { lat: 25.1, long: 55.2, rpm: 2 }),
          ]),
        ]);
        await run(makePoller(rig.db, c, {}, { t: base }));
        expect((await latest(AC))?.values).toEqual({ rpm: 1 });
        expect((await latest(FUEL))?.values).toEqual({ x: 1 });
        expect((await latest(DG))?.values).toEqual({ lat: 25.1, long: 55.2, rpm: 2 });
      });

      it('Q71: a missing or malformed reviewed list stores no position but does not stop the poll', async () => {
        for (const broken of ['missing', 'none', ['bad id']] as const) {
          await rig.admin.query(`TRUNCATE telemetry.latest_packet, telemetry.packet`);
          if (broken === 'missing') {
            await rig.admin.query(
              `DELETE FROM core.setting WHERE key = 'privacy.location_reviewed_category_ids'`,
            );
          } else {
            await setSetting(rig.admin, 'privacy.location_reviewed_category_ids', broken);
          }
          const c = fakeConnector(() => [
            batch([reading(DG, new Date(base - 5_000), { lat: 25.1, long: 55.2, rpm: 3 })]),
          ]);
          const res = await run(makePoller(rig.db, c, {}, { t: base }));
          expect(res.status, JSON.stringify(broken)).toBe('ok');
          expect((await latest(DG))?.values, JSON.stringify(broken)).toEqual({ rpm: 3 });
        }
      });

      it('a malformed privacy setting fails the tick: the poll never guesses "nothing withheld"', async () => {
        await setSetting(rig.admin, 'privacy.location_withheld_category_ids', 'none');
        const c = fakeConnector(() => [batch([])]);
        await expect(run(makePoller(rig.db, c, {}, { t: base }))).rejects.toThrow(
          /privacy\.location_withheld/,
        );
        expect(c.scopes).toHaveLength(0);
      });

      it('asset state: the position of a withheld or unknown category is not stored; the category id is written', async () => {
        const sync = (assets: SourceAsset[]) =>
          runAssetStateSync({
            db: rig.db,
            connector: {
              sourceSystem: 'datoms',
              listAssets: () => Promise.resolve({ assets, total: assets.length, complete: true }),
            },
            mode: 'fixtures',
            now: () => new Date(base),
          });
        await sync([
          { externalId: DG, sourceTypeId: '18', location: { lat: 25.1, lon: 55.1 } },
          { externalId: AC, sourceTypeId: '67', location: { lat: 25.2, lon: 55.2 } },
          { externalId: FUEL, location: { lat: 25.3, lon: 55.3 } }, // no category id: fail closed
        ]);
        const loc = await rig.admin.query(
          `SELECT a.external_id FROM telemetry.asset_location_current l JOIN core.asset a ON a.id = l.asset_id`,
        );
        expect(loc.rows).toEqual([{ external_id: DG }]);
        expect(
          await scalar(
            rig.admin,
            `SELECT source_type_id FROM core.asset WHERE external_id = '${AC}'`,
          ),
        ).toBe('67');
        expect(
          await scalar(
            rig.admin,
            `SELECT source_type_id FROM core.asset WHERE external_id = '${DG}'`,
          ),
        ).toBe('18');
      });

      it('Q71 review M2: a category id that turns null clears the stored one, so no new position is stored', async () => {
        const sync = (assets: SourceAsset[], at: number) =>
          runAssetStateSync({
            db: rig.db,
            connector: {
              sourceSystem: 'datoms',
              listAssets: () => Promise.resolve({ assets, total: assets.length, complete: true }),
            },
            mode: 'fixtures',
            now: () => new Date(at),
          });
        // Stored with the reviewed DG Set id and a position.
        await sync(
          [{ externalId: DG, sourceTypeId: '18', location: { lat: 25.1, lon: 55.1 } }],
          base,
        );
        expect(
          await scalar(
            rig.admin,
            `SELECT source_type_id FROM core.asset WHERE external_id = '${DG}'`,
          ),
        ).toBe('18');
        // DATOMS now reports `category_id: null` and a new position. The mapping turns a null or invalid category id
        // into an absent sourceTypeId (mapCategoryId, packages/datoms-client tests), which is what the job receives.
        await sync([{ externalId: DG, location: { lat: 25.9, lon: 55.9 } }], base + 300_000);
        expect(
          await scalar(
            rig.admin,
            `SELECT source_type_id FROM core.asset WHERE external_id = '${DG}'`,
          ),
        ).toBeNull();
        // No new position: the stored one is unchanged and no history row was added.
        const loc = await rig.admin.query(
          `SELECT l.latitude::float8 AS lat FROM telemetry.asset_location_current l
             JOIN core.asset a ON a.id = l.asset_id WHERE a.external_id = $1`,
          [DG],
        );
        expect(loc.rows).toEqual([{ lat: 25.1 }]);
        expect(await count('telemetry.asset_location_history')).toBe(1);
        // The bulk rows lose their position keys too.
        const c = fakeConnector(() => [
          batch([reading(DG, new Date(base - 5_000), { lat: 25.9, long: 55.9, rpm: 7 })]),
        ]);
        await run(makePoller(rig.db, c, {}, { t: base }));
        expect((await latest(DG))?.values).toEqual({ rpm: 7 });
      });
    });

    describe('M6: the parameter dictionary has growth limits', () => {
      it('stops adding keys at the per-tick limit, keeps the value in the packet and warns', async () => {
        const keys = Object.fromEntries(
          Array.from({ length: MAX_NEW_PARAMETERS_PER_TICK + 300 }, (_, i) => [`zz_k${i}`, i]),
        );
        const c = fakeConnector(() => [batch([reading(DG, new Date(base - 5_000), keys)])]);
        const r = makePoller(rig.db, c, {}, { t: base });
        const res = await run(r);
        // The DG Set already has its seeded keys: the per-type ceiling (2,000 keys) is what stops it here.
        expect(await count('telemetry.parameter', `source_type_name = 'DG Set'`)).toBe(2_000);
        const added = await count('telemetry.parameter', `key LIKE 'zz\\_k%'`);
        expect(added).toBeGreaterThan(1_500);
        expect(added).toBeLessThanOrEqual(MAX_NEW_PARAMETERS_PER_TICK);
        expect(res.details.warnings).toContainEqual({
          code: 'parameter_flood',
          count: MAX_NEW_PARAMETERS_PER_TICK + 300 - added,
        });
        expect(res.status).toBe('partial');
        const stored = (await latest(DG))?.values ?? {};
        expect(Object.keys(stored)).toHaveLength(MAX_NEW_PARAMETERS_PER_TICK + 300); // values are not lost
      });
    });

    describe('L9, L10, L5', () => {
      it('L9: at most 100 new status labels are recorded per run, the rest is counted and reported', async () => {
        await rig.admin.query(
          `INSERT INTO core.asset (name, source_system, external_id, source_type_name)
         SELECT 'zz asset ' || g, 'datoms', 'zz-st-' || g, 'DG Set' FROM generate_series(1, 130) g`,
        );
        const skippedSeen: number[] = [];
        const assets: SourceAsset[] = Array.from({ length: 130 }, (_, i) => ({
          externalId: `zz-st-${i + 1}`,
          sourceStatus: `zz-label-${i}`,
        }));
        const r = await runAssetStateSync({
          db: rig.db,
          connector: {
            sourceSystem: 'datoms',
            listAssets: () => Promise.resolve({ assets, total: 130, complete: true }),
          },
          mode: 'fixtures',
          onLabelsCapped: (n) => skippedSeen.push(n),
        });
        expect(MAX_NEW_STATUS_LABELS_PER_RUN).toBe(100);
        expect(r.details).toMatchObject({
          statusChanged: 130,
          newStatusLabels: 100,
          skippedStatusLabels: 30,
        });
        expect(skippedSeen).toEqual([30]);
        expect(await count('integration.link_todo', `entity_type = 'status_value'`)).toBe(100);
        await rig.admin.query(`DELETE FROM core.asset WHERE external_id LIKE 'zz-st-%'`);
      });

      it('L10: rejected future timestamps give ONE summary line per tick with a few sample ids', async () => {
        const future = new Date(base + 30 * MIN);
        const c = fakeConnector(() => [
          batch(
            ['43512', '42426', '43644', '43514', '42425'].map((id) =>
              reading(id, future, { a: 1 }),
            ),
          ),
        ]);
        const r = makePoller(rig.db, c, {}, { t: base });
        await run(r);
        const lines = r.logs.filter((l) => l.includes('nexus.poll.future_ts'));
        expect(lines).toHaveLength(1);
        const parsed = JSON.parse(lines[0]!) as { count: number; sampleExternalIds: string[] };
        expect(parsed.count).toBe(5);
        expect(parsed.sampleExternalIds).toHaveLength(3);
      });

      it('L5: a parameter named __proto__ or constructor is stored as an ordinary key', async () => {
        const values: Record<string, unknown> = {};
        Object.defineProperty(values, '__proto__', {
          value: 7,
          enumerable: true,
          configurable: true,
          writable: true,
        });
        Object.defineProperty(values, 'constructor', {
          value: 'c',
          enumerable: true,
          configurable: true,
          writable: true,
        });
        const c = fakeConnector(() => [batch([reading(DG, new Date(base - 5_000), values)])]);
        const res = await run(makePoller(rig.db, c, {}, { t: base }));
        expect(res.status).not.toBe('failed');
        expect(
          await count('telemetry.parameter', `key IN ('__proto__','constructor')`),
        ).toBeGreaterThanOrEqual(2);
      });
    });

    describe('L7: outside prod a live run writes only for the subset', () => {
      it('subsetForWrites is null in prod and in fixtures mode, the list otherwise', async () => {
        await setSetting(rig.admin, 'poll.subset_external_ids', [DG]);
        expect(await subsetForWrites(rig.db, 'prod', 'live')).toBeNull();
        expect(await subsetForWrites(rig.db, 'dev', 'fixtures')).toBeNull();
        expect(await subsetForWrites(rig.db, 'dev', 'live')).toEqual([DG]);
      });

      it('asset-state with a subset writes nothing for the rest of the fleet', async () => {
        await runAssetStateSync({
          db: rig.db,
          connector: {
            sourceSystem: 'datoms',
            listAssets: () =>
              Promise.resolve({
                assets: [
                  { externalId: DG, sourceStatus: 'running' },
                  { externalId: AC, sourceStatus: 'running' },
                ],
                total: 2,
                complete: true,
              }),
          },
          mode: 'live',
          subset: [DG],
        });
        expect(await count('telemetry.asset_status_current')).toBe(1);
      });
    });

    describe('L8: least-privilege grants for nexus_worker', () => {
      const asWorker = async (text: string): Promise<{ code?: string }> => {
        try {
          await rig.db.transaction().execute(async (trx) => {
            const { sql } = await import('kysely');
            await sql.raw(text).execute(trx);
          });
          return {};
        } catch (error) {
          return { code: (error as { code?: string }).code };
        }
      };

      it('cannot update the call log or the parameter names and units; can update data_type and last_seen_at', async () => {
        await rig.admin.query(
          `INSERT INTO telemetry.parameter (source_system, source_type_name, key) VALUES ('datoms', 'X', 'zz_grant')`,
        );
        await rig.admin.query(
          `INSERT INTO integration.api_call (source_system, endpoint) VALUES ('datoms', 'telemetry.bulk')`,
        );
        expect(await asWorker(`UPDATE integration.api_call SET credits = 1`)).toEqual({
          code: '42501',
        });
        expect(
          await asWorker(
            `UPDATE telemetry.parameter SET display_name = 'x' WHERE key = 'zz_grant'`,
          ),
        ).toEqual({ code: '42501' });
        expect(
          await asWorker(`UPDATE telemetry.parameter SET unit = 'x' WHERE key = 'zz_grant'`),
        ).toEqual({ code: '42501' });
        expect(
          await asWorker(
            `UPDATE telemetry.parameter SET data_type = 'text', last_seen_at = now() WHERE key = 'zz_grant'`,
          ),
        ).toEqual({});
        expect(
          await asWorker(
            `INSERT INTO integration.api_call (source_system, endpoint) VALUES ('datoms', 'x')`,
          ),
        ).toEqual({});
      });
    });

    describe('M5: the usage restore is an SQL aggregate', () => {
      it('loadBuckets sums per minute and group; loadBlocks returns a running 429 pause per group', async () => {
        const log = new ApiCallLog(rig.db);
        const now = Date.now();
        await rig.admin.query(
          `INSERT INTO integration.api_call (at, source_system, endpoint, http_status, credits, rate_limit) VALUES
         ($1, 'datoms', 'telemetry.bulk', 200, 10, '{}'),
         ($1, 'datoms', 'telemetry.bulk', 200, 5, '{}'),
         ($1, 'datoms', 'assets.list', 200, 0, '{}'),
         ($2, 'datoms', 'telemetry.bulk', 429, 0, '{"retryAfterMs": 600000}')`,
          [new Date(now - 90_000), new Date(now - 1_000)],
        );
        const buckets = await log.loadBuckets(now - 3_600_000);
        const bulk = buckets.filter((b) => b.group === 'bulk');
        expect(bulk.reduce((n, b) => n + b.credits, 0)).toBe(15);
        expect(bulk.reduce((n, b) => n + b.requests, 0)).toBe(3);
        expect(buckets.find((b) => b.group === 'assets')).toMatchObject({
          requests: 1,
          credits: 0,
        });
        expect(buckets.every((b) => b.minuteMs % 60_000 === 0)).toBe(true);
        const blocks = await log.loadBlocks();
        expect(blocks.bulk).toBeGreaterThan(now + 500_000);
        // D21-01: the pause belongs to the bulk group only; the Asset List is not paused.
        expect(blocks.assets).toBeUndefined();
      });

      it('a restart over 100,000 stored calls reads a few hundred aggregate rows, fast', async () => {
        await rig.admin.query(
          `INSERT INTO integration.api_call (at, source_system, endpoint, http_status, credits)
         SELECT now() - (g % 7200) * interval '1 second', 'datoms', 'telemetry.bulk', 200, 22
         FROM generate_series(1, 100000) g`,
        );
        const log = new ApiCallLog(rig.db);
        const t0 = performance.now();
        const buckets = await log.loadBuckets(Date.now() - 30 * 24 * 3_600_000);
        const ms = Math.round(performance.now() - t0);
        console.info(
          `[bench budget] SQL restore of 100000 api_call rows: ${ms} ms, ${buckets.length} bucket rows`,
        );
        expect(buckets.length).toBeLessThanOrEqual(121);
        expect(buckets.reduce((n, b) => n + b.requests, 0)).toBe(100_000);
        expect(ms).toBeLessThan(5_000);
      });
    });

    it('sync_run rows of the new warnings parse (typed union)', async () => {
      const c = fakeConnector(() => [batch([reading(DG, new Date(base + 30 * MIN), { a: 1 })])]);
      await run(makePoller(rig.db, c, {}, { t: base }));
      const row = await lastRun(rig.admin);
      expect(row.status).toBe('partial');
    });
  },
);
