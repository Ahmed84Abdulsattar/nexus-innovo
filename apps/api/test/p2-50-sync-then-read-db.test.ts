import { AutodeskShapedTree, SyntheticModelSourceConnector } from '@nexus/connectors-core/testing';
import { createDatabase, type Database } from '@nexus/db';
import { createTestDatabase, testDatabaseAdminUrl, type TestDatabase } from '@nexus/db/testing';
import { buildingListSchema, integrationHealthSchema, modelListSchema } from '@nexus/shared';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDbApp, type DbApp } from './helpers/db-app.js';

/**
 * P2-50, the Tests line of the task: "a sync, then a read through P2-09". The worker's real steps (link and track,
 * P2-39's levels and plans, the model sync) run inside `bim-source-sync` against the synthetic tree of the test kit,
 * as the role `nexus_worker`; then the viewer read routes of P2-09 answer from what they wrote. Nothing names a real
 * project: every name and code is made up.
 *
 * P2-50b (Q616): the routes read what the worker wrote, the level's guid and its plan link, and integration health
 * shows the run's `notShown[]` for the model source.
 */
const SOURCE = 'autodesk_forma';
const CODE = 'JOB-P2-50-READ';

describe.skipIf(testDatabaseAdminUrl === undefined)(
  'P2-50 sync, then a read through the P2-09 routes (PostgreSQL)',
  () => {
    let testDb: TestDatabase;
    let admin: pg.Client;
    let worker: Database;
    let t: DbApp;
    let projectId: string;
    let fileId: string;

    beforeAll(async () => {
      testDb = await createTestDatabase({ seed: true });
      admin = new pg.Client({ connectionString: testDb.adminUrl });
      await admin.connect();
      projectId = (
        await admin.query<{ id: string }>(
          `INSERT INTO core.project (name, code) VALUES ('P2-50 read project', $1) RETURNING id`,
          [CODE],
        )
      ).rows[0]!.id;

      const tree = new AutodeskShapedTree();
      const source = tree.addProject('P2-50 source project', { jobNumber: CODE });
      fileId = tree.addFile(source.topFolderId, 'Tower.rvt', 1);
      tree.setDetail(tree.newestVersionId(fileId), {
        derivativeState: 'success',
        converted: true,
        views: [
          { externalId: 'view-3d', name: '{3D}', dimension: '3d', kind: 'view' },
          { externalId: 'sheet-a100', name: 'A-100', dimension: '2d', kind: 'sheet' },
        ],
        hasLevelData: true,
        levels: [
          { guid: 'lvl-b1', name: 'B1', elevation: -3.5, height: 3.5 },
          { guid: 'lvl-00', name: 'Level 00', elevation: 0, height: 4 },
        ],
        elevationUnit: 'm',
        planTies: [{ levelGuid: 'lvl-00', viewExternalId: 'sheet-a100', via: 'sheet' }],
        invalidRows: 0,
        complete: true,
      });
      const connector = new SyntheticModelSourceConnector({
        fixture: tree.fixture,
        sourceSystem: SOURCE,
      });

      // The worker's own code, as it runs in the worker (the precedent: admin-integrations-db.test.ts).
      const { runBimSourceSync } =
        await import('../../worker/src/jobs/bim-source-sync/bim-source-sync.js');
      const { createLevelsPlansStep } =
        await import('../../worker/src/jobs/bim-source-sync/levels-plans-step.js');
      const { createModelLinkTrackStep } =
        await import('../../worker/src/jobs/bim-model-sync/link-track-step.js');
      const { createModelSyncStep } =
        await import('../../worker/src/jobs/bim-model-sync/model-sync-step.js');
      worker = createDatabase({
        url: testDb.adminUrl,
        applicationName: 'test-worker',
        sessionRole: 'nexus_worker',
        poolMax: 2,
      });
      const controller = new AbortController();
      const outcome = await runBimSourceSync(
        {
          db: worker,
          source: { connector },
          steps: {
            markTracked: createModelLinkTrackStep(),
            afterVersions: [createLevelsPlansStep(connector), createModelSyncStep(connector)],
          },
          memory: { budgetRestored: false },
        },
        {
          signal: controller.signal,
          deadlineAt: Date.now() + 600_000,
          remainingMs: () => 600_000,
          timedOut: false,
          call: async (fn) => fn(controller.signal),
        },
      );
      expect(outcome.status).toBe('ok');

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

    it("GET /buildings lists the synced building and its levels, in the model's order, with elevationSource model", async () => {
      const res = await t.get(`/v1/projects/${projectId}/buildings`, 'admin');
      expect(res.statusCode, res.body).toBe(200);
      const [building, ...others] = buildingListSchema.parse(res.json()).items;
      expect(others).toEqual([]);
      const model = await admin.query<{ id: string }>(
        `SELECT id FROM bim.model WHERE external_id = $1`,
        [fileId],
      );
      expect(building).toMatchObject({ name: 'Tower.rvt', modelId: model.rows[0]!.id });
      expect(
        building!.levels.map((l) => ({
          name: l.name,
          elevationM: l.elevationM,
          elevationSource: l.elevationSource,
          heightM: l.heightM,
          sortOrder: l.sortOrder,
        })),
      ).toEqual([
        { name: 'B1', elevationM: -3.5, elevationSource: 'model', heightM: 3.5, sortOrder: 0 },
        { name: 'Level 00', elevationM: 0, elevationSource: 'model', heightM: 4, sortOrder: 1 },
      ]);
      // The worker wrote the guid and the plan link...
      expect(
        (
          await admin.query(
            `SELECT l.model_level_guid AS guid, f.id IS NOT NULL AS plan
               FROM core.level l JOIN core.building b ON b.id = l.building_id
               LEFT JOIN bim.floor_plan f ON f.level_id = l.id AND f.retired_at IS NULL
              WHERE b.source_system = 'bim' AND b.external_id = $1 ORDER BY l.sort_order`,
            [fileId],
          )
        ).rows,
      ).toEqual([
        { guid: 'lvl-b1', plan: false },
        { guid: 'lvl-00', plan: true },
      ]);
      // ...and the API answers them as stored (P2-50b, Q616). The version was read to the end, so the floor with no
      // tie says so; the other has the sheet the model ties to it, of the current version.
      const version = await admin.query<{ id: string }>(
        `SELECT v.id FROM bim.model_version v WHERE v.model_id = $1 AND v.status = 'ready'`,
        [model.rows[0]!.id],
      );
      expect(building!.levels.map((l) => [l.modelLevelGuid, l.plan, l.planMissing])).toEqual([
        ['lvl-b1', null, 'no_2d_view_for_level'],
        [
          'lvl-00',
          {
            modelId: model.rows[0]!.id,
            versionId: version.rows[0]!.id,
            viewableGuid: 'sheet-a100',
            name: 'A-100',
            role: '2d',
            kind: 'sheet',
          },
          null,
        ],
      ]);
    });

    it('integration health of the model source shows the run and what it could not show (P2-50b)', async () => {
      const res = await t.get('/v1/admin/integrations/health?sourceSystem=autodesk_forma', 'admin');
      expect(res.statusCode, res.body).toBe(200);
      const health = integrationHealthSchema.parse(res.json());
      expect(health.sourceSystem).toBe(SOURCE);
      expect(health.jobs.map((j) => j.job)).toEqual(['bim_source_sync']);
      const run = health.jobs[0]!.lastRun;
      expect(run).toMatchObject({ job: 'bim_source_sync', status: 'ok', detailsState: 'ok' });
      // The floor with no 2D view, by its own name, in the Nexus project.
      expect(run!.details!.notShown).toContainEqual({
        kind: 'floor_plan',
        projectId,
        name: 'B1',
        reason: 'no_view_for_level',
      });
      expect(run!.details!.notShownCount).toBe(run!.details!.notShown!.length);
      expect(run!.details!.notShownTruncated).toBe(false);
      // The DATOMS answer does not list it, and a code core.source_system does not have is refused.
      const datoms = integrationHealthSchema.parse(
        (await t.get('/v1/admin/integrations/health', 'admin')).json(),
      );
      expect(datoms.jobs.map((j) => j.job)).not.toContain('bim_source_sync');
      expect(
        (await t.get('/v1/admin/integrations/health?sourceSystem=no_such_source', 'admin'))
          .statusCode,
      ).toBe(422);
    });

    it('GET /models lists the synced model with its current version, delivered by the source viewer', async () => {
      const res = await t.get(`/v1/projects/${projectId}/models`, 'admin');
      expect(res.statusCode, res.body).toBe(200);
      const [model, ...others] = modelListSchema.parse(res.json()).items;
      expect(others).toEqual([]);
      expect(model).toMatchObject({
        name: 'Tower.rvt',
        kind: 'building',
        currentVersion: { versionNo: 1, delivery: 'aps_viewable' },
      });
      const stored = await admin.query<{ id: string; building_id: string }>(
        `SELECT id, building_id FROM bim.model WHERE external_id = $1`,
        [fileId],
      );
      expect(model!.id).toBe(stored.rows[0]!.id);
    });
  },
);
