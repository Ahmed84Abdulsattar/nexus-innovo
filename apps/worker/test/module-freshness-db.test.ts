import { createDatomsConnector } from '@nexus/connectors-datoms';
import type { SourceConnector } from '@nexus/connectors-core';
import { testDatabaseAdminUrl } from '@nexus/db/testing';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { CatalogueSyncJob } from '../src/jobs/catalogue-sync.job.js';
import { sql } from 'kysely';
import {
  ModuleFreshnessStep,
  moduleFreshnessStatement,
  runModuleFreshness,
} from '../src/jobs/module-freshness.step.js';
import type { WorkerConnector } from '../src/jobs/worker-connector.js';
import { Metrics } from '../src/observability/metrics.js';
import type { SchedulerService } from '../src/scheduler/scheduler.service.js';
import { makeDbRig, setSetting, type DbRig } from './poll-rig.js';

/**
 * P2-03: the module-freshness step on a real PostgreSQL, writing as nexus_worker (so the grants are tested too).
 * It keeps the `equipment` and `energy` rows of core.project_module from what the poll and the catalogue stored.
 */

interface ModuleRow {
  module_key: string;
  source_system: string;
  feed_kind: string;
  poll_interval_seconds: number | null;
  last_data_at: Date | null;
  last_checked_at: Date | null;
  retired_at: Date | null;
  connected_at: Date;
}

class CountingMetrics extends Metrics {
  readonly calls: { name: string; attributes?: Record<string, string | number> }[] = [];
  increment(name: string, attributes?: Record<string, string | number>): void {
    this.calls.push({ name, ...(attributes ? { attributes } : {}) });
  }
}

describe.skipIf(testDatabaseAdminUrl === undefined)(
  'module-freshness step on PostgreSQL (P2-03)',
  { timeout: 120_000 },
  () => {
    let rig: DbRig;
    let counter = 0;

    /** `checked`: the source the calling run read to its end (null = none). */
    const run = (checked: string | null = 'datoms') =>
      runModuleFreshness(rig.db, { checkedSource: checked });

    async function newProject(): Promise<string> {
      const n = ++counter;
      const { rows } = await rig.admin.query<{ id: string }>(
        `INSERT INTO core.project (name, code, state) VALUES ($1, $2, 'active') RETURNING id`,
        [`Freshness project ${n}`, `FRS-${n}`],
      );
      return (rows[0] as { id: string }).id;
    }

    /** `ageSeconds` undefined = no stored reading. A negative age is a time ahead of the clock. */
    async function addAsset(a: {
      project: string | null;
      type?: string;
      kind?: string;
      source?: string;
      ageSeconds?: number;
      retired?: boolean;
    }): Promise<string> {
      const n = ++counter;
      const { rows } = await rig.admin.query<{ id: string }>(
        `INSERT INTO core.asset (project_id, asset_type_id, kind, name, source_system, external_id, retired_at)
         VALUES ($1, (SELECT id FROM core.asset_type WHERE code = $2), $3, $4, $5, $6,
                 CASE WHEN $7::boolean THEN now() END)
         RETURNING id`,
        [
          a.project,
          a.type ?? null,
          a.kind ?? 'physical',
          `Freshness asset ${n}`,
          a.source ?? 'datoms',
          `frs-${n}`,
          a.retired ?? false,
        ],
      );
      const id = (rows[0] as { id: string }).id;
      if (a.ageSeconds !== undefined) await setReading(id, a.ageSeconds);
      return id;
    }

    async function setReading(asset: string, ageSeconds: number): Promise<void> {
      await rig.admin.query(
        `INSERT INTO telemetry.latest_packet (asset_id, ts, values)
         VALUES ($1, now() - make_interval(secs => $2::double precision), '{}'::jsonb)
         ON CONFLICT (asset_id) DO UPDATE SET ts = EXCLUDED.ts`,
        [asset, ageSeconds],
      );
    }

    async function rowsOf(project: string): Promise<Map<string, ModuleRow>> {
      const { rows } = await rig.admin.query<ModuleRow>(
        `SELECT module_key, source_system, feed_kind, poll_interval_seconds, last_data_at, last_checked_at,
                retired_at, connected_at
           FROM core.project_module WHERE project_id = $1`,
        [project],
      );
      return new Map(rows.map((r) => [r.module_key, r]));
    }
    const ageOf = (at: Date | null | undefined): number =>
      at ? (Date.now() - at.getTime()) / 1000 : Number.NaN;

    beforeAll(async () => {
      rig = await makeDbRig();
    });
    afterAll(async () => {
      await rig?.close();
    });
    beforeEach(async () => {
      await rig.admin.query('UPDATE core.asset_type SET poll_interval_seconds = NULL');
      await setSetting(rig.admin, 'poll.interval_seconds', 60);
    });

    it('writes an equipment row for physical assets and an energy row for energy assets, with the newest owned reading', async () => {
      const project = await newProject();
      await addAsset({ project, type: 'tower_crane', ageSeconds: 500 });
      await addAsset({ project, type: 'hoist', ageSeconds: 40 });
      await addAsset({ project, type: 'diesel_generator', ageSeconds: 90 });
      await addAsset({ project, kind: 'site_metric', ageSeconds: 1 }); // never counts
      await addAsset({ project, type: 'truck', ageSeconds: 2, retired: true }); // never counts

      const result = await run();
      expect(result.written).toBeGreaterThanOrEqual(2);
      const rows = await rowsOf(project);
      expect([...rows.keys()].sort()).toEqual(['energy', 'equipment']);
      const equipment = rows.get('equipment');
      expect(equipment).toMatchObject({
        source_system: 'datoms',
        feed_kind: 'live',
        poll_interval_seconds: 60,
        retired_at: null,
      });
      // Energy assets are physical assets too: the equipment time is the newest of all three (40 s).
      expect(ageOf(equipment?.last_data_at)).toBeGreaterThan(30);
      expect(ageOf(equipment?.last_data_at)).toBeLessThan(80);
      // The energy time is the generator's own (90 s), not the hoist's.
      expect(ageOf(rows.get('energy')?.last_data_at)).toBeGreaterThan(85);
      expect(ageOf(rows.get('energy')?.last_data_at)).toBeLessThan(130);
      expect(ageOf(equipment?.last_checked_at)).toBeLessThan(30);
    });

    it('a project with only site-level records, or with no asset, gets no row', async () => {
      const onlySite = await newProject();
      await addAsset({ project: onlySite, kind: 'site_metric', ageSeconds: 5 });
      const empty = await newProject();
      await run();
      expect((await rowsOf(onlySite)).size).toBe(0);
      expect((await rowsOf(empty)).size).toBe(0);
    });

    it('an asset with no stored reading gives a row with a null time (connected, no data yet)', async () => {
      const project = await newProject();
      await addAsset({ project, type: 'hoist' });
      await run();
      const rows = await rowsOf(project);
      expect([...rows.keys()]).toEqual(['equipment']);
      expect(rows.get('equipment')?.last_data_at).toBeNull();
    });

    it('last_data_at only moves forward', async () => {
      const project = await newProject();
      const asset = await addAsset({ project, type: 'hoist', ageSeconds: 50 });
      await run();
      const first = (await rowsOf(project)).get('equipment')?.last_data_at as Date;
      // An older stored time (a repair, a restored row) never moves the module's time back.
      await setReading(asset, 5000);
      await run();
      expect((await rowsOf(project)).get('equipment')?.last_data_at).toEqual(first);
      // No stored reading at all: the time is kept, never cleared.
      await rig.admin.query('DELETE FROM telemetry.latest_packet WHERE asset_id = $1', [asset]);
      await run();
      expect((await rowsOf(project)).get('equipment')?.last_data_at).toEqual(first);
      // A newer one moves it forward.
      await setReading(asset, 3);
      await run();
      const moved = (await rowsOf(project)).get('equipment')?.last_data_at as Date;
      expect(moved.getTime()).toBeGreaterThan(first.getTime());
    });

    it('a stored time too far in the future never reaches last_data_at', async () => {
      const project = await newProject();
      const asset = await addAsset({ project, type: 'hoist', ageSeconds: -3600 }); // one hour ahead
      await run();
      expect((await rowsOf(project)).get('equipment')?.last_data_at).toBeNull();
      // Inside the poll's own tolerance (10 minutes) a device clock that runs ahead is accepted, as the poll does.
      await setReading(asset, -120);
      await run();
      const at = (await rowsOf(project)).get('equipment')?.last_data_at;
      expect(ageOf(at)).toBeLessThan(0);
      expect(ageOf(at)).toBeGreaterThan(-600);
    });

    it('a reading counts only for the project whose open period owns it', async () => {
      const from = await newProject();
      const to = await newProject();
      const asset = await addAsset({ project: from, type: 'hoist', ageSeconds: 100 });
      await run();
      const before = (await rowsOf(from)).get('equipment')?.last_data_at as Date;
      expect(before).not.toBeNull();

      // The asset moves: its stored reading was sent while it belonged to the first project.
      await rig.admin.query('UPDATE core.asset SET project_id = $1 WHERE id = $2', [to, asset]);
      await run();
      const moved = (await rowsOf(to)).get('equipment');
      expect(moved?.last_data_at).toBeNull();
      expect(moved?.retired_at).toBeNull();
      // The first project has no asset left: its row is retired, never deleted, and keeps its time.
      const left = (await rowsOf(from)).get('equipment');
      expect(left?.retired_at).not.toBeNull();
      expect(left?.last_data_at).toEqual(before);

      // A reading taken after the move belongs to the new project.
      await setReading(asset, -1);
      await run();
      expect((await rowsOf(to)).get('equipment')?.last_data_at).not.toBeNull();
      expect((await rowsOf(from)).get('equipment')?.last_data_at).toEqual(before);
    });

    it('retires a row when the last asset of that kind is retired, and brings it back with the same connected_at', async () => {
      const project = await newProject();
      const crane = await addAsset({ project, type: 'tower_crane', ageSeconds: 30 });
      const generator = await addAsset({ project, type: 'solar', ageSeconds: 30 });
      await run();
      const connected = (await rowsOf(project)).get('energy')?.connected_at as Date;

      await rig.admin.query('UPDATE core.asset SET retired_at = now() WHERE id = $1', [generator]);
      const second = await run();
      expect(second.retired).toBeGreaterThanOrEqual(1);
      let rows = await rowsOf(project);
      expect(rows.get('energy')?.retired_at).not.toBeNull();
      expect(rows.get('equipment')?.retired_at).toBeNull(); // the crane is still there
      const retiredAt = rows.get('energy')?.retired_at as Date;

      // A later run does not move the retire time.
      await run();
      expect((await rowsOf(project)).get('energy')?.retired_at).toEqual(retiredAt);

      await rig.admin.query('UPDATE core.asset SET retired_at = NULL WHERE id = $1', [generator]);
      await run();
      rows = await rowsOf(project);
      expect(rows.get('energy')?.retired_at).toBeNull();
      expect(rows.get('energy')?.connected_at).toEqual(connected);

      await rig.admin.query(
        'UPDATE core.asset SET retired_at = now() WHERE id = ANY ($1::uuid[])',
        [[crane, generator]],
      );
      await run();
      rows = await rowsOf(project);
      expect(rows.get('equipment')?.retired_at).not.toBeNull();
      expect(rows.get('energy')?.retired_at).not.toBeNull();
    });

    it('a retired project and a source system that is not enabled have no live row', async () => {
      const retired = await newProject();
      await addAsset({ project: retired, type: 'hoist', ageSeconds: 10 });
      const sampleOnly = await newProject();
      // The seeded 'sample' source is not enabled: it has no feed.
      await addAsset({ project: sampleOnly, type: 'hoist', source: 'sample', ageSeconds: 10 });
      await run();
      expect((await rowsOf(retired)).get('equipment')?.retired_at).toBeNull();
      expect((await rowsOf(sampleOnly)).size).toBe(0);

      await rig.admin.query('UPDATE core.project SET retired_at = now() WHERE id = $1', [retired]);
      await run();
      expect((await rowsOf(retired)).get('equipment')?.retired_at).not.toBeNull();
    });

    it('one row per source system of the assets', async () => {
      await rig.admin.query(
        `INSERT INTO core.source_system (code, name, enabled) VALUES ('frs_other', 'Other test source', true)
         ON CONFLICT (code) DO NOTHING`,
      );
      const project = await newProject();
      await addAsset({ project, type: 'hoist', ageSeconds: 10 });
      await addAsset({ project, type: 'hoist', source: 'frs_other', ageSeconds: 700 });
      await run();
      const { rows } = await rig.admin.query<{ source_system: string; age: number }>(
        `SELECT source_system, extract(epoch FROM now() - last_data_at)::float8 AS age
           FROM core.project_module WHERE project_id = $1 AND module_key = 'equipment' ORDER BY source_system`,
        [project],
      );
      expect(rows.map((r) => r.source_system)).toEqual(['datoms', 'frs_other']);
      expect(rows[0]?.age).toBeLessThan(100);
      expect(rows[1]?.age).toBeGreaterThan(600);

      // The run above read 'datoms' only: the other source's row is not marked as checked.
      const checked = async () =>
        (
          await rig.admin.query<{ source_system: string; checked: boolean }>(
            `SELECT source_system, last_checked_at IS NOT NULL AS checked
               FROM core.project_module WHERE project_id = $1 AND module_key = 'equipment' ORDER BY source_system`,
            [project],
          )
        ).rows.map((r) => [r.source_system, r.checked]);
      expect(await checked()).toEqual([
        ['datoms', true],
        ['frs_other', false],
      ]);
      await run('frs_other');
      expect(await checked()).toEqual([
        ['datoms', true],
        ['frs_other', true],
      ]);
    });

    it('poll_interval_seconds is the longest interval among the assets behind the row', async () => {
      await rig.admin.query(
        `UPDATE core.asset_type SET poll_interval_seconds = 900 WHERE code = 'fuel_tank'`,
      );
      await setSetting(rig.admin, 'poll.interval_seconds', 120);
      const project = await newProject();
      await addAsset({ project, type: 'hoist', ageSeconds: 10 });
      await addAsset({ project, type: 'fuel_tank', ageSeconds: 10 });
      const other = await newProject();
      await addAsset({ project: other, type: 'solar', ageSeconds: 10 });
      const result = await run();
      expect(result.pollIntervalSeconds).toBe(120);
      expect((await rowsOf(project)).get('equipment')?.poll_interval_seconds).toBe(900);
      expect((await rowsOf(project)).get('energy')?.poll_interval_seconds).toBe(900);
      expect((await rowsOf(other)).get('energy')?.poll_interval_seconds).toBe(120);

      // An invalid setting falls back to 60, as in the poll.
      await setSetting(rig.admin, 'poll.interval_seconds', 'fast');
      expect((await run()).pollIntervalSeconds).toBe(60);
      expect((await rowsOf(other)).get('energy')?.poll_interval_seconds).toBe(60);
    });

    it('last_checked_at moves only when the calling run read the source', async () => {
      const project = await newProject();
      await addAsset({ project, type: 'hoist', ageSeconds: 10 });
      await run(null);
      expect((await rowsOf(project)).get('equipment')?.last_checked_at).toBeNull();
      await run('datoms');
      const checked = (await rowsOf(project)).get('equipment')?.last_checked_at as Date;
      expect(checked).not.toBeNull();
      await run(null);
      expect((await rowsOf(project)).get('equipment')?.last_checked_at).toEqual(checked);
    });

    it('writes only the rows that change, so updated_at says when a row last changed', async () => {
      const project = await newProject();
      const asset = await addAsset({ project, type: 'solar', ageSeconds: 50 });
      await run(null);
      const stamps = async () =>
        (
          await rig.admin.query<{ module_key: string; updated_at: Date }>(
            `SELECT module_key, updated_at FROM core.project_module WHERE project_id = $1 ORDER BY module_key`,
            [project],
          )
        ).rows.map((r) => [r.module_key, r.updated_at.getTime()]);
      const first = await stamps();
      expect(first.map((r) => r[0])).toEqual(['energy', 'equipment']);

      // Nothing changed and no source was read: no row of this project is written.
      await run(null);
      expect(await stamps()).toEqual(first);

      // A newer reading changes both rows.
      await setReading(asset, 5);
      await run(null);
      const second = await stamps();
      for (const [i, row] of second.entries()) {
        expect(row[1]).toBeGreaterThan((first[i] as (string | number)[])[1] as number);
      }
      // A run that read the source moves last_checked_at, which is a change.
      await run('datoms');
      const third = await stamps();
      for (const [i, row] of third.entries()) {
        expect(row[1]).toBeGreaterThan((second[i] as (string | number)[])[1] as number);
      }
    });

    it('leaves the rows of other modules alone', async () => {
      await rig.admin.query(
        `INSERT INTO core.source_system (code, name, enabled) VALUES ('frs_sheet', 'Sheet test source', true)
         ON CONFLICT (code) DO NOTHING`,
      );
      const project = await newProject();
      await rig.admin.query(
        `INSERT INTO core.project_module (project_id, module_key, source_system, feed_kind, last_data_at)
         VALUES ($1, 'materials', 'frs_sheet', 'static', now() - interval '3 days'),
                ($1, 'trips', 'frs_sheet', 'live', now() - interval '1 minute')`,
        [project],
      );
      const before = await rowsOf(project);
      await run();
      const after = await rowsOf(project);
      expect(after).toEqual(before);
      expect(after.get('materials')?.retired_at).toBeNull();
      expect(after.get('trips')?.retired_at).toBeNull();
    });

    it('the design target in one run: 500 projects, 20,000 assets', async () => {
      const PROJECTS = 500;
      const ASSETS_PER_PROJECT = 40;
      await rig.admin.query(
        `INSERT INTO core.project (name, code, state)
         SELECT 'Freshness bulk ' || lpad(n::text, 4, '0'), 'FRB-' || lpad(n::text, 4, '0'), 'active'
           FROM generate_series(1, $1::int) n`,
        [PROJECTS],
      );
      // 40 assets per project (20,000 in all), 8 of them energy; every reading 20 s old. The insert trigger of
      // core.asset opens each asset's project period.
      await rig.admin.query(
        `INSERT INTO core.asset (project_id, asset_type_id, kind, name, source_system, external_id)
         SELECT p.id,
                (SELECT id FROM core.asset_type WHERE code = CASE WHEN n <= 8 THEN 'solar' ELSE 'hoist' END),
                'physical', 'Bulk asset ' || n, 'datoms', 'frs-bulk-' || p.code || '-' || n
           FROM core.project p CROSS JOIN generate_series(1, $1::int) n
          WHERE p.name LIKE 'Freshness bulk %'`,
        [ASSETS_PER_PROJECT],
      );
      await rig.admin.query(
        `INSERT INTO telemetry.latest_packet (asset_id, ts, values)
         SELECT a.id, now() - interval '20 seconds', '{}'::jsonb FROM core.asset a
          WHERE a.external_id LIKE 'frs-bulk-%'`,
      );
      await rig.admin.query('ANALYZE');

      const seen = await rig.admin.query<{ n: string }>(
        `SELECT count(*) AS n FROM core.project_module m JOIN core.project p ON p.id = m.project_id
          WHERE p.name LIKE 'Freshness bulk %'`,
      );
      expect(Number(seen.rows[0]?.n)).toBe(0);
      const placed = await rig.admin.query<{ assets: string; readings: string; periods: string }>(
        `SELECT count(*) AS assets, count(lp.asset_id) AS readings, count(pp.asset_id) AS periods
           FROM core.asset a
           LEFT JOIN telemetry.latest_packet lp ON lp.asset_id = a.id
           LEFT JOIN core.asset_project_period pp ON pp.asset_id = a.id AND pp.valid_to IS NULL
          WHERE a.external_id LIKE 'frs-bulk-%'`,
      );
      expect(placed.rows[0]).toEqual({ assets: '20000', readings: '20000', periods: '20000' });

      // The plan, as the worker role: each asset's stored reading and its periods are found by the asset's id
      // through an index, and the packet history (telemetry.packet and its partitions) is not read at all. For the
      // open period the planner may take either index on asset_id: the partial unique one (open periods only) or
      // (asset_id, valid_from); with one period per asset, as here, they cost the same.
      const explained = await sql<{
        'QUERY PLAN': string;
      }>`EXPLAIN (VERBOSE, COSTS OFF) ${moduleFreshnessStatement(60, 'datoms')}`.execute(rig.db);
      const plan = explained.rows.map((r) => r['QUERY PLAN']).join('\n');
      console.log(`\nP2-03 plan of the module-freshness statement:\n${plan}`);
      expect(plan).toMatch(/latest_packet_pkey/);
      expect(plan).toMatch(/Index Scan using asset_project_period_(open_uq|asset_idx)/);
      expect(plan).not.toMatch(/Seq Scan on core\.asset_project_period/);
      expect(plan).not.toMatch(/\bpacket/); // "latest_packet" does not match: "_" is a word character
      expect(plan).not.toMatch(/Seq Scan on telemetry\.latest_packet/);

      const started = Date.now();
      const result = await run();
      const elapsed = Date.now() - started;
      expect(result.written).toBeGreaterThanOrEqual(2 * PROJECTS);
      expect(elapsed).toBeLessThan(3_000);

      const { rows } = await rig.admin.query<{
        module_key: string;
        n: string;
        oldest: number;
        newest: number;
      }>(
        `SELECT m.module_key, count(*) AS n,
                max(extract(epoch FROM now() - m.last_data_at))::float8 AS oldest,
                min(extract(epoch FROM now() - m.last_data_at))::float8 AS newest
           FROM core.project_module m JOIN core.project p ON p.id = m.project_id
          WHERE p.name LIKE 'Freshness bulk %' AND m.retired_at IS NULL AND m.feed_kind = 'live'
          GROUP BY m.module_key ORDER BY m.module_key`,
      );
      expect(rows.map((r) => [r.module_key, Number(r.n)])).toEqual([
        ['energy', PROJECTS],
        ['equipment', PROJECTS],
      ]);
      for (const r of rows) {
        expect(r.newest).toBeGreaterThan(15);
        expect(r.oldest).toBeLessThan(120);
      }
      // A second run that read the source marks the same rows as checked: nothing is added, nothing is retired.
      const again = await run();
      expect(again.written).toBe(result.written);
      expect(again.retired).toBe(0);
      // A run over unchanged data that read no source writes nothing at all.
      const startedIdle = Date.now();
      const idle = await run(null);
      const elapsedIdle = Date.now() - startedIdle;
      expect(idle).toMatchObject({ written: 0, retired: 0 });
      expect(elapsedIdle).toBeLessThan(3_000);
      console.log(
        `\nP2-03 module-freshness: ${result.written} rows for ${PROJECTS} projects and ` +
          `${PROJECTS * ASSETS_PER_PROJECT} assets in ${elapsed} ms; unchanged run ${elapsedIdle} ms`,
      );
    });

    it('the step never fails the job that called it: a failure is a metric', async () => {
      const metrics = new CountingMetrics();
      const broken = new ModuleFreshnessStep(
        {
          selectFrom: () => {
            throw new Error('no database');
          },
        } as never,
        metrics,
      );
      expect(await broken.runAfter('live_poll', { checkedSource: 'datoms' })).toBeNull();
      expect(metrics.calls).toEqual([
        {
          name: 'nexus.sync.warning',
          attributes: { code: 'module_freshness_failed', job: 'live_poll' },
        },
      ]);
      // After the leader lock is lost no write starts.
      const good = new ModuleFreshnessStep(rig.db, metrics);
      const aborted = AbortSignal.abort();
      expect(
        await good.runAfter('live_poll', { checkedSource: 'datoms', signal: aborted }),
      ).toBeNull();
      expect(await good.runAfter('live_poll', { checkedSource: 'datoms' })).toMatchObject({
        retired: 0,
      });
    });

    it('the catalogue sync job runs the step after a sync', async () => {
      const { connector } = createDatomsConnector({ env: {}, maxShare: 0.1, maxShareCeiling: 0.1 });
      const metrics = new CountingMetrics();
      const asWorker = (c: SourceConnector): WorkerConnector =>
        Object.assign(c, {
          refreshBudgetShare: () => Promise.resolve(),
        }) as unknown as WorkerConnector;
      const job = new CatalogueSyncJob(
        rig.db,
        asWorker(connector),
        metrics,
        { register() {}, requestEarly: () => 'started' } as unknown as SchedulerService,
        'fixtures',
        undefined,
        undefined,
        new ModuleFreshnessStep(rig.db, metrics),
      );
      await job.run();
      // The fixture assets, assigned to one project as an admin would (DATOMS sends no sites).
      const project = await newProject();
      expect((await rowsOf(project)).size).toBe(0);
      await rig.admin.query(
        `UPDATE core.asset SET project_id = $1
          WHERE source_system = 'datoms' AND external_id NOT LIKE 'frs-%' AND kind = 'physical'
            AND retired_at IS NULL`,
        [project],
      );
      await job.run();
      const row = (await rowsOf(project)).get('equipment');
      expect(row).toMatchObject({ feed_kind: 'live', retired_at: null, last_data_at: null });
      // The catalogue sync reads no telemetry, so it does not say the feed was checked.
      expect(row?.last_checked_at).toBeNull();
    });
  },
);
