import { createDatabase, type Database } from '@nexus/db';
import { createTestDatabase, testDatabaseAdminUrl, type TestDatabase } from '@nexus/db/testing';
import {
  buildingListSchema,
  integrationHealthSchema,
  modelListSchema,
  projectModulesSchema,
  zoneListSchema,
} from '@nexus/shared';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDbApp, type DbApp } from './helpers/db-app.js';

/**
 * P2-24, the laptop demo's content (Q750): the synthetic phase 2 content of `pnpm demo:start` is written by ONE run
 * of the worker's own `bim-source-sync` with the production list of steps, as the role `nexus_worker`, on the local
 * sample projects; then the API's read routes answer from what it wrote. The same function the demo runs
 * (`apps/worker/test/demo/synthetic-demo-content.ts`), on a throwaway database. Every name is made up.
 */
describe.skipIf(testDatabaseAdminUrl === undefined)(
  'P2-24 demo content: the worker steps, then the read routes (PostgreSQL)',
  () => {
    let testDb: TestDatabase;
    let admin: pg.Client;
    let worker: Database;
    let t: DbApp;
    let seedDemo: typeof import('../../worker/test/demo/synthetic-demo-content.js').seedSyntheticDemo;
    let first: Awaited<ReturnType<typeof seedDemo>>;
    const projectIds: Record<string, string> = {};

    beforeAll(async () => {
      testDb = await createTestDatabase({ seed: true });
      admin = new pg.Client({ connectionString: testDb.adminUrl });
      await admin.connect();
      for (const row of (
        await admin.query<{ id: string; code: string }>(
          `SELECT id, code FROM core.project WHERE code IN ('SMP-01', 'SMP-02')`,
        )
      ).rows) {
        projectIds[row.code] = row.id;
      }
      ({ seedSyntheticDemo: seedDemo } =
        await import('../../worker/test/demo/synthetic-demo-content.js'));
      worker = createDatabase({
        url: testDb.adminUrl,
        applicationName: 'test-demo-content',
        sessionRole: 'nexus_worker',
        poolMax: 2,
      });
      first = await seedDemo(worker);
      t = await createDbApp(testDb.adminUrl, {
        RATE_LIMIT_USER_PER_MINUTE: '100000',
        RATE_LIMIT_IP_PER_MINUTE: '100000',
      });
    }, 180_000);

    afterAll(async () => {
      await t?.app.close();
      await worker?.destroy();
      await admin?.end();
      await testDb?.drop();
    });

    it('the run is ok and wrote buildings, levels, models, outlines and zones in the two linked projects', () => {
      expect(first).toEqual({
        skipped: false,
        status: 'ok',
        counts: { projects: 2, buildings: 3, levels: 9, models: 3, outlines: 2, zones: 17 },
      });
    });

    it('a second run changes nothing: the content is loaded once', async () => {
      const runs = async () =>
        Number(
          (
            await admin.query<{ n: string }>(
              `SELECT count(*) AS n FROM integration.sync_run WHERE job = 'bim_source_sync'`,
            )
          ).rows[0]!.n,
        );
      const before = await runs();
      expect(await seedDemo(worker)).toEqual({ skipped: true });
      expect(await runs()).toBe(before);
    });

    it('nothing was written by hand: every synced row carries its source keys', async () => {
      const { rows } = await admin.query<{ t: string; n: string }>(
        `SELECT 'building' AS t, count(*) AS n FROM core.building WHERE source_system IS DISTINCT FROM 'bim' OR external_id IS NULL
         UNION ALL SELECT 'level', count(*) FROM core.level WHERE source_system IS DISTINCT FROM 'bim' OR external_id IS NULL
         UNION ALL SELECT 'zone', count(*) FROM core.zone WHERE source_system IS NULL OR external_id IS NULL`,
      );
      expect(rows.map((r) => [r.t, Number(r.n)])).toEqual([
        ['building', 0],
        ['level', 0],
        ['zone', 0],
      ]);
    });

    it('project A: the site layout tab, two buildings, the tower with its outline and plans, the podium without a shape', async () => {
      const id = projectIds['SMP-01']!;
      const modules = projectModulesSchema.parse(
        (await t.get(`/v1/projects/${id}/modules`, 'admin')).json(),
      );
      expect(modules.modules.map((m) => m.key)).toContain('site_layout');

      const res = await t.get(`/v1/projects/${id}/buildings`, 'admin');
      expect(res.statusCode, res.body).toBe(200);
      const buildings = buildingListSchema.parse(res.json()).items;
      expect(buildings.map((b) => b.name)).toEqual([
        'Synthetic Podium A.rvt',
        'Synthetic Tower A.rvt',
      ]);
      const [podium, tower] = buildings;
      expect(tower!.shape.footprint).not.toBeNull();
      expect(tower!.shape.footprintKind).toBe('outline');
      expect(
        tower!.levels.map((l) => [l.name, l.elevationM, l.plan?.name ?? l.planMissing]),
      ).toEqual([
        ['Synthetic B1', -4, 'no_2d_view_for_level'],
        ['Synthetic Level 00', 0, 'Synthetic A-100 Ground floor plan'],
        ['Synthetic Level 01', 5, 'Synthetic A-101 First floor plan'],
        ['Synthetic Roof', 9, 'no_2d_view_for_level'],
      ]);
      expect(podium!.shape.footprint).toBeNull();
      expect(podium!.shape.footprintMissingReason).toBe('no_georeference');
      expect(podium!.levels.map((l) => l.name)).toEqual([
        'Synthetic Podium 00',
        'Synthetic Podium 01',
      ]);

      const models = modelListSchema.parse(
        (await t.get(`/v1/projects/${id}/models`, 'admin')).json(),
      ).items;
      expect(models.map((m) => [m.name, m.currentVersion.delivery])).toEqual([
        ['Synthetic Podium A.rvt', 'aps_viewable'],
        ['Synthetic Tower A.rvt', 'aps_viewable'],
      ]);

      const zones = zoneListSchema.parse(
        (await t.get(`/v1/projects/${id}/zones`, 'admin')).json(),
      ).items;
      expect(zones).toHaveLength(9);
      expect(zones.filter((z) => z.boundary === null).map((z) => z.name)).toEqual([
        'Synthetic Store',
      ]);
      // Everything on screen says Synthetic: buildings, levels, plans, models and rooms.
      const names = [
        ...buildings.flatMap((b) => [
          b.name,
          ...b.levels.flatMap((l) => (l.plan ? [l.name, l.plan.name] : [l.name])),
        ]),
        ...models.map((m) => m.name),
        ...zones.map((z) => z.name),
      ];
      expect(names.filter((n) => !n.startsWith('Synthetic '))).toEqual([]);
    });

    it('project B: one building with a bounding box and rooms listed without outlines', async () => {
      const id = projectIds['SMP-02']!;
      const buildings = buildingListSchema.parse(
        (await t.get(`/v1/projects/${id}/buildings`, 'admin')).json(),
      ).items;
      expect(buildings.map((b) => [b.name, b.shape.footprintKind, b.levels.length])).toEqual([
        ['Synthetic Office B.rvt', 'bounding_box', 3],
      ]);
      const zones = zoneListSchema.parse(
        (await t.get(`/v1/projects/${id}/zones`, 'admin')).json(),
      ).items;
      expect(zones).toHaveLength(8);
      expect(zones.every((z) => z.boundary === null)).toBe(true);
      const names = [...buildings[0]!.levels.map((l) => l.name), ...zones.map((z) => z.name)];
      expect(names.filter((n) => !n.startsWith('Synthetic '))).toEqual([]);
    });

    it('integration health shows the run and what it could not show, by the source keys', async () => {
      const res = await t.get('/v1/admin/integrations/health?sourceSystem=autodesk_forma', 'admin');
      expect(res.statusCode, res.body).toBe(200);
      const run = integrationHealthSchema.parse(res.json()).jobs[0]!.lastRun!;
      expect(run).toMatchObject({ job: 'bim_source_sync', status: 'ok', detailsState: 'ok' });
      const notShown = run.details!.notShown!;
      expect(notShown).toContainEqual(
        expect.objectContaining({ kind: 'source_project', reason: 'no_project_code_match' }),
      );
      expect(notShown).toContainEqual(
        expect.objectContaining({
          kind: 'building_shape',
          projectId: projectIds['SMP-01'],
          reason: 'no_georeference',
        }),
      );
      expect(notShown).toContainEqual(
        expect.objectContaining({
          kind: 'floor_plan',
          projectId: projectIds['SMP-01'],
          name: 'Synthetic B1',
        }),
      );
    });

    it('a project with no source content has no site layout tab', async () => {
      const other = (
        await admin.query<{ id: string }>(`SELECT id FROM core.project WHERE code = 'SMP-03'`)
      ).rows[0]!.id;
      const modules = projectModulesSchema.parse(
        (await t.get(`/v1/projects/${other}/modules`, 'admin')).json(),
      );
      expect(modules.modules.map((m) => m.key)).not.toContain('site_layout');
    });
  },
);
