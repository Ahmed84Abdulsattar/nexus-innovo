import {
  AutodeskShapedTree,
  SyntheticModelShapeReader,
  SyntheticModelSourceConnector,
  SyntheticModelZoneReader,
  syntheticBoxOutline,
} from '@nexus/connectors-core/testing';
import { createDatabase, type Database } from '@nexus/db';
import { createTestDatabase, testDatabaseAdminUrl, type TestDatabase } from '@nexus/db/testing';
import {
  adminProjectSourcesSchema,
  buildingListSchema,
  integrationHealthSchema,
  integrationRunPageSchema,
  integrationSourceListSchema,
  modelAccessApsSchema,
  modelListSchema,
  projectOverviewSchema,
  zoneListSchema,
  type Building,
} from '@nexus/shared';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDbApp, type DbApp } from './helpers/db-app.js';
import { stubModelHost } from './helpers/fake-model-host.js';

/**
 * P2-50, the Tests line of the task: "a sync, then a read through P2-09". The worker's real steps (link and track,
 * P2-39's levels and plans, the model sync) run inside `bim-source-sync` against the synthetic tree of the test kit,
 * as the role `nexus_worker`; then the viewer read routes of P2-09 answer from what they wrote. Nothing names a real
 * project: every name and code is made up.
 *
 * P2-50b (Q616): the routes read what the worker wrote, the level's guid and its plan link, and integration health
 * shows the run's `notShown[]` for the model source.
 *
 * P2-26 (the phase 2 QA pass) widens it to the WHOLE phase 2 read path, with the production list of steps given
 * the synthetic shape reader (P2-48b) and the synthetic room reader (P2-51), as `jobs.module.ts` will give the real
 * ones (Q678, Q506). Two model files: `Tower.rvt` has an outline, two floors (one with a sheet) and four rooms (one
 * with an outline, one with nothing but a name, one with no level, one on a level the model does not have);
 * `Annex.rvt` has no georeference, one floor with no height and no 2D view, and no room list. Every field of every
 * answer is checked against what the source gave (hard rule 1): a value the source did not give is null (the "—"
 * of the screens), never a default, and what the sync could not show is in `notShown[]` with its reason. Read back
 * through: buildings and levels (shape, plan links), zones (and their filters), models, model access, the overview
 * box of the site layout, integration health, the run list and the project's source links; and a retired project
 * hides all of it.
 */
const SOURCE = 'autodesk_forma';
const CODE = 'JOB-P2-50-READ';
/** The project's point (longitude, latitude): the outlines are near it, so none is too far. Made up. */
const SITE: [number, number] = [55.2, 25.0];
const OUTLINE = syntheticBoxOutline(SITE, 40, 20, 10);
const d = 0.00008;
const LOBBY = {
  type: 'Polygon',
  coordinates: [
    [
      [SITE[0], SITE[1]],
      [Math.round((SITE[0] + d) * 1e7) / 1e7, SITE[1]],
      [Math.round((SITE[0] + d) * 1e7) / 1e7, Math.round((SITE[1] + d) * 1e7) / 1e7],
      [SITE[0], Math.round((SITE[1] + d) * 1e7) / 1e7],
      [SITE[0], SITE[1]],
    ],
  ],
};

describe.skipIf(testDatabaseAdminUrl === undefined)(
  'P2-50 sync, then a read through the P2-09 routes (PostgreSQL)',
  () => {
    let testDb: TestDatabase;
    let admin: pg.Client;
    let worker: Database;
    let t: DbApp;
    let projectId: string;
    let fileId: string;
    let annexId: string;
    let shapes: SyntheticModelShapeReader;
    let rooms: SyntheticModelZoneReader;
    /** One run of the job, as the worker runs it. */
    let runSync: () => Promise<{ status: string }>;

    const rows = async <T extends pg.QueryResultRow>(text: string, params: unknown[] = []) =>
      (await admin.query<T>(text, params)).rows;
    /** The model of a source file, its ready version and the version's viewer reference, as the worker stored them. */
    const stored = async (file: string) =>
      (
        await rows<{
          model: string;
          building: string;
          version: string;
          provider_ref: { urn: string; region: string };
        }>(
          `SELECT m.id AS model, m.building_id AS building, v.id AS version, v.provider_ref
             FROM bim.model m JOIN bim.model_version v ON v.model_id = m.id AND v.status = 'ready'
            WHERE m.external_id = $1`,
          [file],
        )
      )[0]!;
    const levelIds = async (file: string): Promise<Record<string, string>> =>
      Object.fromEntries(
        (
          await rows<{ guid: string; id: string }>(
            `SELECT l.model_level_guid AS guid, l.id FROM core.level l
               JOIN core.building b ON b.id = l.building_id
              WHERE b.source_system = 'bim' AND b.external_id = $1 AND l.retired_at IS NULL`,
            [file],
          )
        ).map((r) => [r.guid, r.id]),
      );
    const buildings = async (): Promise<Building[]> => {
      const res = await t.get(`/v1/projects/${projectId}/buildings`, 'admin');
      expect(res.statusCode, res.body).toBe(200);
      return buildingListSchema.parse(res.json()).items;
    };
    const byName = (items: readonly Building[], name: string): Building => {
      const found = items.find((b) => b.name === name);
      expect(found, name).toBeDefined();
      return found!;
    };

    beforeAll(async () => {
      testDb = await createTestDatabase({ seed: true });
      admin = new pg.Client({ connectionString: testDb.adminUrl });
      await admin.connect();
      projectId = (
        await admin.query<{ id: string }>(
          `INSERT INTO core.project (name, code, latitude, longitude)
             VALUES ('P2-50 read project', $1, $2, $3) RETURNING id`,
          [CODE, SITE[1], SITE[0]],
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
      // P2-26: a second file, with less: no 2D view, one floor with no height of its own.
      annexId = tree.addFile(source.topFolderId, 'Annex.rvt', 1);
      tree.setDetail(tree.newestVersionId(annexId), {
        derivativeState: 'success',
        converted: true,
        views: [{ externalId: 'annex-3d', name: '{3D}', dimension: '3d', kind: 'view' }],
        hasLevelData: true,
        levels: [{ guid: 'lvl-a1', name: 'A1', elevation: 0 }],
        elevationUnit: 'm',
        planTies: [],
        invalidRows: 0,
        complete: true,
      });
      const connector = new SyntheticModelSourceConnector({
        fixture: tree.fixture,
        sourceSystem: SOURCE,
      });

      // P2-48b's reader: the Tower's own outline, no box; the Annex has no georeference.
      shapes = new SyntheticModelShapeReader();
      shapes.setShape(tree.newestVersionId(fileId), { kind: 'outline', geometry: OUTLINE });
      shapes.setNoOutline(tree.newestVersionId(annexId), 'no_georeference');
      // P2-51's reader: the Tower's rooms; the Annex answers no room list (the reader's default, `not_exposed`).
      rooms = new SyntheticModelZoneReader();
      rooms.setZones(tree.newestVersionId(fileId), [
        {
          externalId: 'room-lobby',
          name: 'Lobby',
          number: '00.01',
          kind: 'Room',
          levelGuid: 'lvl-00',
          boundary: LOBBY,
        },
        // A name and a level, nothing else: no kind, no number, no outline.
        { externalId: 'room-store', name: 'Store', levelGuid: 'lvl-b1' },
        // Not zones: no level, and a level the model's building does not have.
        { externalId: 'room-roof', name: 'Roof plant', kind: 'Room' },
        { externalId: 'room-ghost', name: 'Ghost', kind: 'Room', levelGuid: 'lvl-99' },
      ]);

      // The worker's own code, as it runs in the worker (the precedent: admin-integrations-db.test.ts).
      const { runBimSourceSync } =
        await import('../../worker/src/jobs/bim-source-sync/bim-source-sync.js');
      // The production list of steps (P2-INTEG-W, Q706): link before the walks, then the levels and the models,
      // then (P2-26) the shape fill and the zones, as the factory adds them when a reader is given.
      const { createBimSourceSyncSteps } =
        await import('../../worker/src/jobs/bim-source-sync/bim-source-sync-steps.factory.js');
      worker = createDatabase({
        url: testDb.adminUrl,
        applicationName: 'test-worker',
        sessionRole: 'nexus_worker',
        poolMax: 2,
      });
      runSync = async () => {
        const controller = new AbortController();
        return runBimSourceSync(
          {
            db: worker,
            source: { connector },
            steps: createBimSourceSyncSteps(connector, {
              shapeReader: shapes,
              zoneReader: rooms,
              shape: { log: () => undefined },
              zones: { log: () => undefined },
            }),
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
      };
      expect((await runSync()).status).toBe('ok');

      t = await createDbApp(
        testDb.adminUrl,
        { RATE_LIMIT_USER_PER_MINUTE: '100000', RATE_LIMIT_IP_PER_MINUTE: '100000' },
        { modelHost: stubModelHost },
      );
    }, 180_000);

    afterAll(async () => {
      await t?.app.close();
      await worker?.destroy();
      await admin?.end();
      await testDb?.drop();
    });

    it('the readers were asked once per version (hard rule 4: what callers read comes from the stored rows)', () => {
      expect(shapes.calls).toHaveLength(2);
      expect(rooms.calls).toHaveLength(2);
    });

    it("GET /buildings lists the synced building and its levels, in the model's order, with elevationSource model", async () => {
      const items = await buildings();
      // Both files, by name.
      expect(items.map((b) => b.name)).toEqual(['Annex.rvt', 'Tower.rvt']);
      const building = byName(items, 'Tower.rvt');
      const model = await stored(fileId);
      expect(building).toMatchObject({ name: 'Tower.rvt', modelId: model.model });
      expect(building.id).toBe(model.building);
      expect(
        building.levels.map((l) => ({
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
      expect(building.levels.map((l) => [l.modelLevelGuid, l.plan, l.planMissing])).toEqual([
        ['lvl-b1', null, 'no_2d_view_for_level'],
        [
          'lvl-00',
          {
            modelId: model.model,
            versionId: model.version,
            viewableGuid: 'sheet-a100',
            name: 'A-100',
            role: '2d',
            kind: 'sheet',
          },
          null,
        ],
      ]);
    });

    it('P2-26: a floor the model gives no height and no 2D view is answered with null, never a default', async () => {
      const annex = byName(await buildings(), 'Annex.rvt');
      const model = await stored(annexId);
      expect(annex.modelId).toBe(model.model);
      expect(
        annex.levels.map((l) => ({
          name: l.name,
          elevationM: l.elevationM,
          elevationSource: l.elevationSource,
          heightM: l.heightM,
          sortOrder: l.sortOrder,
          modelLevelGuid: l.modelLevelGuid,
          plan: l.plan,
          planMissing: l.planMissing,
        })),
      ).toEqual([
        {
          name: 'A1',
          elevationM: 0,
          elevationSource: 'model',
          heightM: null,
          sortOrder: 0,
          modelLevelGuid: 'lvl-a1',
          plan: null,
          planMissing: 'no_2d_view_for_level',
        },
      ]);
    });

    it("P2-26: the building shape is the reader's outline as given, from the version shown; no base elevation is made up", async () => {
      const tower = byName(await buildings(), 'Tower.rvt');
      const model = await stored(fileId);
      expect(tower.shape).toMatchObject({
        footprint: OUTLINE,
        footprintSource: 'model',
        footprintKind: 'outline',
        footprintMissingReason: null,
        sourceVersionId: model.version,
        // No source gives a base elevation: never written, so "—".
        baseElevationM: null,
        // The building's size from the model's own floors (`05` section 7.2a): the last floor's elevation plus its
        // height, less the ground floor's elevation: 0 + 4 - 0.
        heightM: 4,
      });
      expect(tower.shape.missing).not.toContain('footprint');
      expect(tower.shape.display).not.toBe('none');
      expect(tower.shape.updatedAt).not.toBeNull();
    });

    it('P2-26: a model with no georeference has no outline and says why; nothing is placed by the pin', async () => {
      const annex = byName(await buildings(), 'Annex.rvt');
      const model = await stored(annexId);
      expect(annex.shape).toMatchObject({
        footprint: null,
        footprintSource: null,
        footprintKind: null,
        footprintMissingReason: 'no_georeference',
        sourceVersionId: model.version,
        baseElevationM: null,
        // One floor at 0 with no height of its own, and no box: the height is not known.
        heightM: null,
        display: 'none',
      });
      expect(annex.shape.missing).toContain('footprint');
    });

    it('P2-26: GET /zones lists the rooms on known floors as the model gives them; the others are not made zones', async () => {
      const tower = await stored(fileId);
      const levels = await levelIds(fileId);
      const res = await t.get(`/v1/projects/${projectId}/zones`, 'admin');
      expect(res.statusCode, res.body).toBe(200);
      const items = zoneListSchema.parse(res.json()).items;
      // By name: the room with no level and the room on an unknown level are not zones (Q704 counts them).
      expect(items.map((z) => ({ ...z, id: undefined }))).toEqual([
        {
          id: undefined,
          name: 'Lobby',
          kind: 'Room',
          levelId: levels['lvl-00'],
          buildingId: tower.building,
          boundary: LOBBY,
        },
        // The model gave no kind and no outline: null, never a default word or a box.
        {
          id: undefined,
          name: 'Store',
          kind: null,
          levelId: levels['lvl-b1'],
          buildingId: tower.building,
          boundary: null,
        },
      ]);
      // The room number is kept as the model gives it, in bim_ref only (Q641: the answer does not send it).
      expect(
        await rows(
          `SELECT name, bim_ref->>'number' AS number FROM core.zone WHERE project_id = $1 ORDER BY name`,
          [projectId],
        ),
      ).toEqual([
        { name: 'Lobby', number: '00.01' },
        { name: 'Store', number: null },
      ]);
      // The filters: one floor, and the site (rooms of a model always have a floor).
      const floor = zoneListSchema.parse(
        (
          await t.get(
            `/v1/projects/${projectId}/zones?scope=level&levelId=${levels['lvl-00']}`,
            'admin',
          )
        ).json(),
      ).items;
      expect(floor.map((z) => z.name)).toEqual(['Lobby']);
      const site = await t.get(`/v1/projects/${projectId}/zones?scope=site`, 'admin');
      expect(site.statusCode, site.body).toBe(200);
      expect(zoneListSchema.parse(site.json()).items).toEqual([]);
      // Every id the zones name is one the buildings answer lists (Q538).
      const all = await buildings();
      const levelSet = new Set(all.flatMap((b) => b.levels.map((l) => l.id)));
      const buildingSet = new Set(all.map((b) => b.id));
      for (const z of items) {
        expect(levelSet.has(z.levelId!), z.name).toBe(true);
        expect(buildingSet.has(z.buildingId!), z.name).toBe(true);
      }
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

    it('P2-26: the not-shown list names every thing the sync could not show, and nothing that is shown', async () => {
      const health = integrationHealthSchema.parse(
        (await t.get('/v1/admin/integrations/health?sourceSystem=autodesk_forma', 'admin')).json(),
      );
      const notShown = health.jobs[0]!.lastRun!.details!.notShown!;
      // Sorted for the comparison only: the job writes its own fixed order.
      const key = (i: (typeof notShown)[number]): string => `${i.kind} ${i.name ?? ''} ${i.reason}`;
      expect([...notShown].sort((a, b) => key(a).localeCompare(key(b)))).toEqual([
        { kind: 'building_shape', projectId, name: 'Annex.rvt', reason: 'no_georeference' },
        { kind: 'floor_plan', projectId, name: 'A1', reason: 'no_view_for_level' },
        { kind: 'floor_plan', projectId, name: 'B1', reason: 'no_view_for_level' },
        // The room with no level and the room on a level the building does not have: one line, counted.
        { kind: 'zone', projectId, name: null, reason: 'unknown_level', count: 2 },
      ]);
    });

    it('P2-26: the run list and the source list answer the same run as health, with the same details', async () => {
      const health = integrationHealthSchema.parse(
        (await t.get('/v1/admin/integrations/health?sourceSystem=autodesk_forma', 'admin')).json(),
      );
      const res = await t.get('/v1/admin/integrations/runs?job=bim_source_sync', 'admin');
      expect(res.statusCode, res.body).toBe(200);
      const page = integrationRunPageSchema.parse(res.json());
      expect(page.items).toHaveLength(1);
      const [run] = page.items;
      const last = health.jobs[0]!.lastRun!;
      expect(run).toMatchObject({ id: last.id, job: 'bim_source_sync', status: 'ok' });
      expect(run!.details!.notShown).toEqual(last.details!.notShown);
      expect(run!.details!.notShownCount).toBe(last.details!.notShownCount);
      // The source list (P2-50c) names the model source with the same newest run, as stored.
      const sources = await t.get('/v1/admin/integrations/sources', 'admin');
      expect(sources.statusCode, sources.body).toBe(200);
      const forma = integrationSourceListSchema
        .parse(sources.json())
        .items.find((i) => i.sourceSystem === SOURCE);
      expect(forma).toMatchObject({
        enabled: true,
        jobs: ['bim_source_sync'],
        lastRun: { job: 'bim_source_sync', status: 'ok', startedAt: last.startedAt },
      });
      // A non-admin never reads them (admin-wide, Q115).
      for (const user of ['leadership', 'project_manager', 'site_user', 'viewer']) {
        expect((await t.get('/v1/admin/integrations/sources', user)).statusCode, user).toBe(403);
        expect(
          (await t.get('/v1/admin/integrations/runs?job=bim_source_sync', user)).statusCode,
          user,
        ).toBe(403);
        expect(
          (await t.get('/v1/admin/integrations/health?sourceSystem=autodesk_forma', user))
            .statusCode,
          user,
        ).toBe(403);
      }
    });

    it('P2-26: the sync makes no source link of the project, and none can be made by hand (Q490, Q723)', async () => {
      // The admin's source links list no row the sync made, and the code link lives in bim.source_project. Since
      // P2-50c nobody can make one by hand either (Q723): the model source holds models, not sites.
      const res = await t.get(`/v1/admin/projects/${projectId}/sources`, 'admin');
      expect(res.statusCode, res.body).toBe(200);
      expect(adminProjectSourcesSchema.parse(res.json()).items).toEqual([]);
      const byHand = await t.app.inject({
        method: 'POST',
        url: `/v1/admin/projects/${projectId}/sources`,
        headers: { authorization: `Bearer ${t.tokens['admin']}` },
        payload: { sourceSystem: SOURCE, externalId: 'p2-26-by-hand' },
      });
      expect(byHand.statusCode, byHand.body).toBe(422);
      expect(byHand.json<{ code: string }>().code).toBe('source_system_not_linkable');
      expect(
        adminProjectSourcesSchema.parse(
          (await t.get(`/v1/admin/projects/${projectId}/sources`, 'admin')).json(),
        ).items,
      ).toEqual([]);
      expect(
        await rows(
          `SELECT job_number, project_id FROM bim.source_project
            WHERE source_system = $1 AND job_number = $2 AND retired_at IS NULL`,
          [SOURCE, CODE],
        ),
      ).toEqual([{ job_number: CODE, project_id: projectId }]);
    });

    it('GET /models lists the synced model with its current version, delivered by the source viewer', async () => {
      const res = await t.get(`/v1/projects/${projectId}/models`, 'admin');
      expect(res.statusCode, res.body).toBe(200);
      const items = modelListSchema.parse(res.json()).items;
      expect(items.map((m) => m.name)).toEqual(['Annex.rvt', 'Tower.rvt']);
      const model = items.find((m) => m.name === 'Tower.rvt');
      expect(model).toMatchObject({
        name: 'Tower.rvt',
        kind: 'building',
        currentVersion: { versionNo: 1, delivery: 'aps_viewable' },
      });
      expect(model!.id).toBe((await stored(fileId)).model);
      expect(items.find((m) => m.name === 'Annex.rvt')!.id).toBe((await stored(annexId)).model);
    });

    it('P2-26: model access gives the viewer reference the worker stored from the source, for the version shown', async () => {
      const tower = await stored(fileId);
      const res = await t.post(`/v1/projects/${projectId}/models/${tower.model}/access`, 'viewer');
      expect(res.statusCode, res.body).toBe(200);
      const body = modelAccessApsSchema.parse(res.json());
      expect(body).toMatchObject({
        delivery: 'aps_viewable',
        versionId: tower.version,
        urn: tower.provider_ref.urn,
        region: tower.provider_ref.region,
      });
      // The hub's region as the source tree reports it (the kit's default).
      expect(body.region).toBe('EMEA');
    });

    it('P2-26: the site layout box of the overview counts exactly what its routes list (Q710)', async () => {
      const res = await t.get(`/v1/projects/${projectId}/overview`, 'viewer');
      expect(res.statusCode, res.body).toBe(200);
      const body = projectOverviewSchema.parse(res.json());
      const feed = body.modules.find((m) => m.key === 'site_layout');
      expect(feed).toBeDefined();
      expect(feed!.lastDataAt).not.toBeNull();
      expect(body.summaries.site_layout).toEqual({
        state: 'ok',
        headline: { value: 2, label: 'models' },
        valueOrigin: 'counted',
        asOf: feed!.lastDataAt,
        lines: [
          { label: 'buildings', value: 2 },
          { label: 'levels', value: 3 },
          { label: 'zones', value: 2 },
        ],
      });
    });

    it('P2-26: every signed-in role reads the same synced answers (ADR 0024)', async () => {
      const urls = ['buildings', 'zones', 'models'].map((r) => `/v1/projects/${projectId}/${r}`);
      for (const url of urls) {
        const asAdmin = await t.get(url, 'admin');
        for (const user of ['leadership', 'project_manager', 'site_user', 'viewer']) {
          const res = await t.get(url, user);
          expect(res.statusCode, `${user} ${url}`).toBe(200);
          expect(res.json(), `${user} ${url}`).toEqual(asAdmin.json());
        }
      }
    });

    it('P2-26: a retired project hides all of it: 404 for every caller, as for an unknown id', async () => {
      const tower = await stored(fileId);
      await admin.query(`UPDATE core.project SET retired_at = now() WHERE id = $1`, [projectId]);
      try {
        for (const user of ['admin', 'leadership', 'project_manager', 'site_user', 'viewer']) {
          for (const route of ['buildings', 'zones', 'models', 'overview']) {
            const res = await t.get(`/v1/projects/${projectId}/${route}`, user);
            expect(res.statusCode, `${user} ${route}`).toBe(404);
          }
          const access = await t.post(
            `/v1/projects/${projectId}/models/${tower.model}/access`,
            user,
          );
          expect(access.statusCode, `${user} access`).toBe(404);
        }
      } finally {
        await admin.query(`UPDATE core.project SET retired_at = NULL WHERE id = $1`, [projectId]);
      }
      expect((await t.get(`/v1/projects/${projectId}/buildings`, 'viewer')).statusCode).toBe(200);
    });

    // The last test: it adds a second run, which the run list and health above count as one.
    it('P2-26: a second run reads no version again and changes no answer (once per version, hard rule 4)', async () => {
      const urls = ['buildings', 'zones', 'models'].map((r) => `/v1/projects/${projectId}/${r}`);
      const before = await Promise.all(
        urls.map(async (url) => (await t.get(url, 'viewer')).json()),
      );
      expect((await runSync()).status).toBe('ok');
      expect(shapes.calls).toHaveLength(2);
      expect(rooms.calls).toHaveLength(2);
      const after = await Promise.all(urls.map(async (url) => (await t.get(url, 'viewer')).json()));
      expect(after).toEqual(before);
    });
  },
);
