import { Logger } from '@nestjs/common';
import { createTestDatabase, testDatabaseAdminUrl, type TestDatabase } from '@nexus/db/testing';
import { buildingListSchema, modelListSchema, type Building, type Model } from '@nexus/shared';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createDbApp, type DbApp } from './helpers/db-app.js';
import { usePerProjectAccess } from './helpers/per-project-access.js';
import {
  addBuilding,
  addLevel,
  addModel,
  addProject,
  addVersion,
  setShape,
  KNOWN_DELIVERY,
  setSiteLayoutFlag,
  siteLayoutStatements,
} from './helpers/site-layout-fixture.js';

/**
 * P2-09 (trimmed by ADR 0026 to the viewer read routes): GET /v1/projects/{projectId}/buildings and
 * GET /v1/projects/{projectId}/models on PostgreSQL. What is listed and in which order, the 2D plan reasons, the
 * current version, 404 for everything a caller may not see, and the ETag with its 304.
 */
const NO_SUCH = '99999999-0000-4000-8000-000000000001';
const PM_GROUP = '00000000-0000-4000-8000-00000000a003';
/** Words that would name a person. No key of these answers may hold one (the viewer routes name nobody). */
const PERSON_KEY =
  /(created|updated|published|retired|imported|uploaded)by|user|owner|author|email/i;

const keysOf = (value: unknown, found = new Set<string>()): Set<string> => {
  if (Array.isArray(value)) value.forEach((v) => keysOf(v, found));
  else if (value !== null && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      found.add(k);
      keysOf(v, found);
    }
  }
  return found;
};

describe.skipIf(testDatabaseAdminUrl === undefined)(
  'site layout reads on PostgreSQL (P2-09)',
  () => {
    let testDb: TestDatabase;
    let admin: pg.Client;
    let t: DbApp;

    // Project A: granted to the project manager. Project B: granted to nobody with a limited role.
    let A: string;
    let B: string;
    let EMPTY: string; // a project with no building and no model
    let RETIRED: string;
    type Key =
      | 'alpha'
      | 'alphaL2'
      | 'alphaL0'
      | 'alphaL1a'
      | 'alphaL1b'
      | 'alphaGone'
      | 'alphaModel'
      | 'alphaV2'
      | 'bravo'
      | 'bravoL0'
      | 'bravoModel'
      | 'charlie'
      | 'delta'
      | 'deltaL0'
      | 'deltaModel'
      | 'gone'
      | 'goneModel'
      | 'goneV1'
      | 'siteModel'
      | 'siteV1'
      | 'bBuilding'
      | 'bLevel'
      | 'bModel';
    const id = {} as Record<Key, string>;

    const buildings = async (project: string, user = 'admin'): Promise<Building[]> => {
      const res = await t.get(`/v1/projects/${project}/buildings`, user);
      expect(res.statusCode, res.body).toBe(200);
      return buildingListSchema.parse(res.json()).items;
    };
    const models = async (project: string, user = 'admin'): Promise<Model[]> => {
      const res = await t.get(`/v1/projects/${project}/models`, user);
      expect(res.statusCode, res.body).toBe(200);
      return modelListSchema.parse(res.json()).items;
    };
    const buildingNamed = async (name: string): Promise<Building> => {
      const found = (await buildings(A)).find((b) => b.name === name);
      if (!found) throw new Error(`No building ${name}`);
      return found;
    };

    beforeAll(async () => {
      testDb = await createTestDatabase({ seed: true });
      // Per-project access, by data: the scope rules ADR 0024 keeps (helpers/per-project-access.ts).
      await usePerProjectAccess(testDb.adminUrl);
      admin = new pg.Client({ connectionString: testDb.adminUrl });
      await admin.connect();
      await setSiteLayoutFlag(admin, true);

      A = await addProject(admin, 'P2-09 project A');
      B = await addProject(admin, 'P2-09 project B');
      EMPTY = await addProject(admin, 'P2-09 project with nothing');
      RETIRED = await addProject(admin, 'P2-09 retired project');
      await admin.query(
        `INSERT INTO access.project_access (project_id, entra_group_id) VALUES ($1, $2)`,
        [A, PM_GROUP],
      );

      // Building "Alpha": a model with a current version (version 2; version 1 was superseded).
      id['alpha'] = await addBuilding(admin, A, 'Alpha');
      id['alphaL2'] = await addLevel(admin, id['alpha'], {
        name: 'L02',
        sortOrder: 3,
        elevationM: 7.2,
        heightM: 3.6,
      });
      id['alphaL0'] = await addLevel(admin, id['alpha'], {
        name: 'L00',
        sortOrder: 1,
        elevationM: 0,
        heightM: 3.6,
        bimRef: { levelName: 'L00', arcgisLevelValue: 4 },
      });
      // Two levels with one sort order: the id breaks the tie.
      id['alphaL1a'] = await addLevel(admin, id['alpha'], {
        name: 'L01',
        sortOrder: 2,
        elevationM: 3.6,
        elevationSource: 'legacy',
      });
      id['alphaL1b'] = await addLevel(admin, id['alpha'], { name: 'L01 mezzanine', sortOrder: 2 });
      id['alphaGone'] = await addLevel(admin, id['alpha'], { name: 'Gone', sortOrder: 9 });
      await admin.query(`UPDATE core.level SET retired_at = now() WHERE id = $1`, [
        id['alphaGone'],
      ]);
      id['alphaModel'] = await addModel(admin, A, { name: 'Alpha model', buildingId: id['alpha'] });
      await addVersion(admin, A, id['alphaModel'], {
        versionNo: 1,
        status: 'superseded',
        readyAt: '2027-01-10T05:00:00.000Z',
      });
      id['alphaV2'] = await addVersion(admin, A, id['alphaModel'], {
        versionNo: 2,
        readyAt: '2027-01-11T05:10:00.000Z',
      });

      // Building "Bravo": a model whose only version is still syncing, so it has no current version.
      id['bravo'] = await addBuilding(admin, A, 'Bravo');
      id['bravoL0'] = await addLevel(admin, id['bravo'], { name: 'Ground', sortOrder: 1 });
      id['bravoModel'] = await addModel(admin, A, { name: 'Bravo model', buildingId: id['bravo'] });
      await addVersion(admin, A, id['bravoModel'], { versionNo: 1, status: 'syncing' });

      // Building "Charlie": no model at all, and no level.
      id['charlie'] = await addBuilding(admin, A, 'Charlie');

      // Building "Delta": its model is retired, with a version that was current.
      id['delta'] = await addBuilding(admin, A, 'Delta');
      id['deltaL0'] = await addLevel(admin, id['delta'], { name: 'L00', sortOrder: 1 });
      id['deltaModel'] = await addModel(admin, A, { name: 'Delta model', buildingId: id['delta'] });
      await addVersion(admin, A, id['deltaModel'], { versionNo: 1 });
      await admin.query(`UPDATE bim.model SET retired_at = now() WHERE id = $1`, [
        id['deltaModel'],
      ]);

      // A retired building, with a live level and a live model that has a current version.
      id['gone'] = await addBuilding(admin, A, 'Aardvark (retired)');
      await addLevel(admin, id['gone'], { name: 'L00', sortOrder: 1 });
      id['goneModel'] = await addModel(admin, A, { name: 'Zulu model', buildingId: id['gone'] });
      id['goneV1'] = await addVersion(admin, A, id['goneModel'], { versionNo: 3 });
      await admin.query(`UPDATE core.building SET retired_at = now() WHERE id = $1`, [id['gone']]);

      // A site model: no building.
      id['siteModel'] = await addModel(admin, A, { name: 'Site model', kind: 'site' });
      id['siteV1'] = await addVersion(admin, A, id['siteModel'], {
        versionNo: 1,
        readyAt: '2027-01-12T06:00:00.000Z',
      });

      // Project B has its own building and model: they must never show in A, nor to a caller without B.
      id['bBuilding'] = await addBuilding(admin, B, 'B building');
      id['bLevel'] = await addLevel(admin, id['bBuilding'], { name: 'B level', sortOrder: 1 });
      id['bModel'] = await addModel(admin, B, { name: 'B model', buildingId: id['bBuilding'] });
      await addVersion(admin, B, id['bModel'], { versionNo: 1 });

      await addBuilding(admin, RETIRED, 'Building of a retired project');
      await admin.query(`UPDATE core.project SET retired_at = now() WHERE id = $1`, [RETIRED]);

      t = await createDbApp(testDb.adminUrl, {
        RATE_LIMIT_USER_PER_MINUTE: '100000',
        RATE_LIMIT_IP_PER_MINUTE: '100000',
      });
    }, 180_000);

    afterAll(async () => {
      await t?.app.close();
      await admin?.end();
      await testDb?.drop();
    });

    describe('GET /projects/{projectId}/buildings', () => {
      it('lists the live buildings by name, each with its live levels in sort order, then id', async () => {
        const items = await buildings(A);
        expect(items.map((b) => b.name)).toEqual(['Alpha', 'Bravo', 'Charlie', 'Delta']);
        const alpha = items[0]!;
        expect(alpha.id).toBe(id['alpha']);
        const tie = [id['alphaL1a'], id['alphaL1b']].sort();
        expect(alpha.levels.map((l) => l.id)).toEqual([id['alphaL0'], ...tie, id['alphaL2']]);
        expect(items[2]!.levels).toEqual([]);
      });

      it('gives a level its name, order, elevation, source and height as stored, and null where nothing is stored', async () => {
        const alpha = await buildingNamed('Alpha');
        const byId = new Map(alpha.levels.map((l) => [l.id, l]));
        expect(byId.get(id['alphaL0'])).toMatchObject({
          name: 'L00',
          sortOrder: 1,
          elevationM: 0,
          elevationSource: 'model',
          heightM: 3.6,
          arcgisLevelValue: 4,
          // The column is not in the schema yet (P2-28): nothing is stored, so null.
          modelLevelGuid: null,
        });
        expect(byId.get(id['alphaL1a'])).toMatchObject({
          elevationM: 3.6,
          elevationSource: 'legacy',
          heightM: null,
          arcgisLevelValue: null,
        });
        // Not known is null, never 0.
        expect(byId.get(id['alphaL1b'])).toMatchObject({
          name: 'L01 mezzanine',
          elevationM: null,
          elevationSource: null,
          heightM: null,
        });
      });

      it('answers an elevation outside the contract as not known, and still answers the list', async () => {
        const level = await addLevel(admin, id['charlie'], {
          name: 'Out of range',
          sortOrder: 1,
          elevationM: 250_000,
        });
        try {
          const charlie = await buildingNamed('Charlie');
          expect(charlie.levels).toHaveLength(1);
          expect(charlie.levels[0]).toMatchObject({ elevationM: null, elevationSource: null });
        } finally {
          await admin.query(`UPDATE core.level SET retired_at = now() WHERE id = $1`, [level]);
        }
      });

      it('answers a stored NaN elevation as not known, and logs the building with no value (P2-48a)', async () => {
        // PostgreSQL's numeric takes NaN, and the column has no CHECK that refuses it. A building of its own:
        // the warn line is written once per building per hour, and other tests may have used up Charlie's.
        const building = await addBuilding(admin, A, 'Not a number');
        const level = await addLevel(admin, building, {
          name: 'Not a number',
          sortOrder: 1,
          elevationM: Number.NaN,
        });
        const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
        try {
          const stored = await admin.query<{ nan: boolean }>(
            `SELECT elevation_m = 'NaN'::numeric AS nan FROM core.level WHERE id = $1`,
            [level],
          );
          expect(stored.rows[0]?.nan).toBe(true);
          const answered = await buildingNamed('Not a number');
          expect(answered.levels).toHaveLength(1);
          expect(answered.levels[0]).toMatchObject({
            elevationM: null,
            elevationSource: null,
            slice: null,
            sliceMissing: 'elevation',
          });
          // A second read within the hour: the same answer, and no second line.
          await buildingNamed('Not a number');
          const lines = warn.mock.calls
            .map(([message]) => String(message))
            .filter((message) => message.includes(building));
          expect(lines).toHaveLength(1);
          expect(lines[0]).toContain('level.elevation_m');
          expect(lines[0]).not.toMatch(/NaN/);
        } finally {
          warn.mockRestore();
          await admin.query(`UPDATE core.level SET retired_at = now() WHERE id = $1`, [level]);
          await admin.query(`UPDATE core.building SET retired_at = now() WHERE id = $1`, [
            building,
          ]);
        }
      });

      it('names the model of a building only when that model has a current version', async () => {
        const items = await buildings(A);
        const modelOf = Object.fromEntries(items.map((b) => [b.name, b.modelId]));
        expect(modelOf).toEqual({
          Alpha: id['alphaModel'],
          Bravo: null, // its version is still syncing
          Charlie: null, // no model
          Delta: null, // its model is retired
        });
      });

      it('says why a level has no plan: no_model without a current version, not_read_yet with one', async () => {
        const items = await buildings(A);
        const reasons = Object.fromEntries(
          items.map((b) => [b.name, [...new Set(b.levels.map((l) => l.planMissing))]]),
        );
        expect(reasons).toEqual({
          Alpha: ['not_read_yet'],
          Bravo: ['no_model'],
          Charlie: [],
          Delta: ['no_model'],
        });
        // No source version of Alpha's current version was read (the fixture has no catalogue rows) and no link was
        // made: every plan is null, and plan and planMissing are never both set. The plans the worker links are read
        // in p2-50-sync-then-read-db.test.ts (P2-50b).
        for (const level of items.flatMap((b) => b.levels)) {
          expect(level.plan).toBeNull();
          expect(level.planMissing).not.toBeNull();
        }
      });

      it('a version of a delivery kind the contract dropped is not a current version', async () => {
        const building = await addBuilding(admin, EMPTY, 'Old kind');
        await addLevel(admin, building, { name: 'L00', sortOrder: 1 });
        const model = await addModel(admin, EMPTY, {
          name: 'Old kind model',
          buildingId: building,
        });
        const retire = async (): Promise<void> => {
          await admin.query(`UPDATE core.building SET retired_at = now() WHERE id = $1`, [
            building,
          ]);
          await admin.query(`UPDATE bim.model SET retired_at = now() WHERE id = $1`, [model]);
        };
        try {
          await addVersion(admin, EMPTY, model, { versionNo: 1, delivery: 'none' });
        } catch (error) {
          // The Autodesk migration takes `none` out of the column's CHECK; then no such row can exist.
          await retire();
          expect((error as { code?: string }).code).toBe('23514');
          return;
        }
        try {
          const [only] = await buildings(EMPTY);
          expect(only?.modelId).toBeNull();
          expect(only?.levels[0]?.planMissing).toBe('no_model');
          expect(await models(EMPTY)).toEqual([]);
        } finally {
          await retire();
        }
      });

      it('works out the ground level and the draw offset from the stored levels', async () => {
        const survey = await addProject(admin, 'P2-09 survey heights');
        const tower = await addBuilding(admin, survey, 'Tower');
        // Survey heights, written out of order, with a basement and a level that has no elevation.
        for (const [name, sortOrder, elevationM] of [
          ['L01', 3, 104.5],
          ['B1', 1, -2.4],
          ['L00', 2, 100.9],
          ['Roof', 4, undefined],
        ] as const) {
          await addLevel(admin, tower, { name, sortOrder, elevationM });
        }
        const below = await addBuilding(admin, survey, 'Basement only');
        await addLevel(admin, below, { name: 'B1', sortOrder: 1, elevationM: -3 });
        await addBuilding(admin, survey, 'No level');

        const shapes = new Map((await buildings(survey)).map((b) => [b.name, b.shape]));
        // No base is known, so the ground level stands on the ground of the map.
        expect(shapes.get('Tower')).toMatchObject({
          groundLevelElevationM: 100.9,
          drawOffsetM: -100.9,
          baseElevationM: null,
        });
        // No level at or above 0: no ground level, and nothing is moved. Never a guess.
        for (const name of ['Basement only', 'No level']) {
          expect(shapes.get(name), name).toMatchObject({
            groundLevelElevationM: null,
            drawOffsetM: 0,
          });
        }
      });

      it('a building whose shape the worker has not written is not_read_yet, with its slices worked out (P2-48a)', async () => {
        const alpha = await buildingNamed('Alpha');
        expect(alpha.shape).toEqual({
          footprint: null,
          footprintSource: null,
          footprintKind: null,
          footprintMissingReason: 'not_read_yet',
          sourceVersionId: null,
          baseElevationM: null,
          heightM: null,
          // Worked out from the stored levels: Alpha's lowest level at or above 0 is at 0.
          groundLevelElevationM: 0,
          drawOffsetM: 0,
          display: 'none',
          // The last level has its own height, and two floors have a slice: no `height` here.
          missing: ['footprint', 'base_elevation', 'level_elevation'],
          updatedAt: null,
        });
        // Exactly one of the two is null on every level: a slice, or the reason there is none (Q530, point 1).
        for (const level of alpha.levels) {
          expect((level.slice === null) !== (level.sliceMissing === null), level.name).toBe(true);
        }
        const byId = new Map(alpha.levels.map((l) => [l.id, l]));
        // The last level closes with its own height. The mezzanine has no elevation.
        expect(byId.get(id['alphaL2'])).toMatchObject({
          slice: { bottomM: 7.2, topM: 10.8 },
          sliceMissing: null,
        });
        expect(byId.get(id['alphaL1b'])).toMatchObject({ slice: null, sliceMissing: 'elevation' });
        // L01 and the mezzanine share a sort order, so the id decides which comes first. "The next level" goes by
        // that order: whichever stands before the mezzanine has no top, the other one has.
        const order = alpha.levels.map((l) => l.id);
        const mezzanineFirst = order.indexOf(id['alphaL1b']) < order.indexOf(id['alphaL1a']);
        expect(byId.get(id['alphaL0'])).toMatchObject(
          mezzanineFirst
            ? { slice: null, sliceMissing: 'next_level_unknown' }
            : { slice: { bottomM: 0, topM: 3.6 }, sliceMissing: null },
        );
        expect(byId.get(id['alphaL1a'])).toMatchObject(
          mezzanineFirst
            ? { slice: { bottomM: 3.6, topM: 7.2 }, sliceMissing: null }
            : { slice: null, sliceMissing: 'next_level_unknown' },
        );

        // A building whose only level has nothing to close it: no slice, and the height is what is missing.
        const only = await addBuilding(admin, EMPTY, 'All elevations known');
        await addLevel(admin, only, { name: 'L00', sortOrder: 1, elevationM: 0 });
        try {
          const [b] = await buildings(EMPTY);
          expect(b?.shape.missing).toEqual([
            'footprint',
            'base_elevation',
            'height',
            'top_level_height',
          ]);
          expect(b?.levels[0]).toMatchObject({ slice: null, sliceMissing: 'height' });
        } finally {
          await admin.query(`UPDATE core.building SET retired_at = now() WHERE id = $1`, [only]);
        }
      });

      it('gives the stored shape: the four display values, the kind, the version and the time (P2-48a)', async () => {
        const project = await addProject(admin, 'P2-48a shapes');
        const SQUARE = {
          type: 'Polygon',
          coordinates: [
            [
              [55.262, 25.045],
              [55.2625, 25.045],
              [55.2625, 25.0453],
              [55.262, 25.0453],
              [55.262, 25.045],
            ],
          ],
        };
        const WRITTEN = '2027-01-11T08:42:00.000Z';

        // "Slices": an outline, a height, and three levels; the last one is closed by the building's height.
        const slices = await addBuilding(admin, project, 'A slices');
        const model = await addModel(admin, project, { name: 'Slices model', buildingId: slices });
        const version = await addVersion(admin, project, model, { versionNo: 1 });
        for (const [name, sortOrder, elevationM] of [
          ['L00', 1, 0],
          ['L01', 2, 3.6],
          ['L02', 3, 7.2],
        ] as const) {
          await addLevel(admin, slices, { name, sortOrder, elevationM });
        }
        // A retired level between two live ones is not there (row 23 of the slice table).
        const gone = await addLevel(admin, slices, { name: 'Gone', sortOrder: 2, elevationM: 1.8 });
        await admin.query(`UPDATE core.level SET retired_at = now() WHERE id = $1`, [gone]);
        await setShape(admin, slices, {
          footprint: SQUARE,
          heightM: 10.8,
          sourceVersionId: version,
          updatedAt: WRITTEN,
        });

        // "Block": an outline that is a bounding box, a height, and no level with an elevation.
        const block = await addBuilding(admin, project, 'B block');
        await addLevel(admin, block, { name: 'Ground', sortOrder: 1 });
        await setShape(admin, block, {
          footprint: SQUARE,
          footprintKind: 'bounding_box',
          heightM: 9,
          sourceVersionId: version,
          updatedAt: WRITTEN,
        });

        // "Outline": an outline and nothing else.
        const outline = await addBuilding(admin, project, 'C outline');
        await setShape(admin, outline, {
          footprint: SQUARE,
          sourceVersionId: version,
          updatedAt: WRITTEN,
        });

        // "None", with the stored reason: the model has no georeference. The height is stored all the same.
        const none = await addBuilding(admin, project, 'D none');
        await setShape(admin, none, {
          missingReason: 'no_georeference',
          heightM: 12,
          sourceVersionId: version,
          updatedAt: WRITTEN,
        });

        // A stored outline that is not the contract's form (the database checks only its type and size).
        const broken = await addBuilding(admin, project, 'E broken');
        await setShape(admin, broken, {
          footprint: { type: 'Polygon', coordinates: [] },
          sourceVersionId: version,
          updatedAt: WRITTEN,
        });

        const byName = new Map((await buildings(project)).map((b) => [b.name, b]));

        expect(byName.get('A slices')?.shape).toEqual({
          footprint: SQUARE,
          footprintSource: 'model',
          footprintKind: 'outline',
          footprintMissingReason: null,
          sourceVersionId: version,
          baseElevationM: null,
          heightM: 10.8,
          groundLevelElevationM: 0,
          drawOffsetM: 0,
          display: 'slices',
          missing: ['base_elevation'],
          updatedAt: WRITTEN,
        });
        expect(
          byName.get('A slices')?.levels.map((l) => [l.name, l.slice, l.sliceMissing]),
        ).toEqual([
          ['L00', { bottomM: 0, topM: 3.6 }, null],
          ['L01', { bottomM: 3.6, topM: 7.2 }, null],
          ['L02', { bottomM: 7.2, topM: 10.8 }, null],
        ]);

        expect(byName.get('B block')?.shape).toMatchObject({
          footprint: SQUARE,
          footprintKind: 'bounding_box',
          heightM: 9,
          groundLevelElevationM: null,
          drawOffsetM: 0,
          display: 'block',
          missing: ['base_elevation', 'level_elevation'],
        });
        expect(byName.get('B block')?.levels[0]).toMatchObject({
          slice: null,
          sliceMissing: 'elevation',
        });

        expect(byName.get('C outline')?.shape).toMatchObject({
          footprint: SQUARE,
          heightM: null,
          display: 'outline',
          missing: ['base_elevation', 'height'],
        });

        expect(byName.get('D none')?.shape).toEqual({
          footprint: null,
          footprintSource: null,
          footprintKind: null,
          footprintMissingReason: 'no_georeference',
          sourceVersionId: version,
          baseElevationM: null,
          heightM: 12,
          groundLevelElevationM: null,
          drawOffsetM: 0,
          display: 'none',
          missing: ['footprint', 'georeference', 'base_elevation'],
          updatedAt: WRITTEN,
        });

        // Never a made-up box: the outline that cannot be drawn is answered as none, and the list still comes.
        expect(byName.get('E broken')?.shape).toMatchObject({
          footprint: null,
          footprintSource: null,
          footprintKind: null,
          footprintMissingReason: 'geometry_invalid',
          display: 'none',
        });
      });

      it('a sync, then a read: new levels give new slices, and the stored shape stays (P2-48a)', async () => {
        const project = await addProject(admin, 'P2-48a sync then read');
        const tower = await addBuilding(admin, project, 'Tower');
        const model = await addModel(admin, project, { name: 'Tower model', buildingId: tower });
        const v1 = await addVersion(admin, project, model, { versionNo: 1 });
        const l0 = await addLevel(admin, tower, { name: 'L00', sortOrder: 1, elevationM: 0 });
        const l1 = await addLevel(admin, tower, {
          name: 'L01',
          sortOrder: 2,
          elevationM: 3.6,
          heightM: 3.6,
        });
        const read = async () => (await buildings(project))[0]!;

        const before = await read();
        expect(before.shape.footprintMissingReason).toBe('not_read_yet');
        expect(before.levels.map((l) => [l.elevationSource, l.slice])).toEqual([
          ['model', { bottomM: 0, topM: 3.6 }],
          ['model', { bottomM: 3.6, topM: 7.2 }],
        ]);

        // The worker writes the shape of version 1.
        await setShape(admin, tower, {
          footprint: {
            type: 'Polygon',
            coordinates: [
              [
                [55.1, 25.1],
                [55.1005, 25.1],
                [55.1005, 25.1003],
                [55.1, 25.1],
              ],
            ],
          },
          heightM: 7.2,
          sourceVersionId: v1,
          updatedAt: '2027-01-11T08:42:00.000Z',
        });
        expect((await read()).shape).toMatchObject({ display: 'slices', sourceVersionId: v1 });

        // A newer version becomes current and its levels are written: one floor more, the old top floor gone.
        await admin.query(`UPDATE bim.model_version SET status = 'superseded' WHERE id = $1`, [v1]);
        await addVersion(admin, project, model, {
          versionNo: 2,
          readyAt: '2027-01-12T05:00:00.000Z',
        });
        await admin.query(`UPDATE core.level SET retired_at = now() WHERE id = $1`, [l1]);
        await addLevel(admin, tower, { name: 'L01', sortOrder: 2, elevationM: 4.2 });
        await addLevel(admin, tower, { name: 'L02', sortOrder: 3, elevationM: 8.4 });

        const after = await read();
        // The slices are those of the new levels. The last floor has no own height: the building's stored top
        // (0 + 7.2) is not above it, so it has no slice. Nothing is stretched.
        expect(after.levels.map((l) => [l.id === l0, l.name, l.slice, l.sliceMissing])).toEqual([
          [true, 'L00', { bottomM: 0, topM: 4.2 }, null],
          [false, 'L01', { bottomM: 4.2, topM: 8.4 }, null],
          [false, 'L02', null, 'height'],
        ]);
        // The shape is still the one read from version 1, and says so.
        expect(after.shape).toMatchObject({
          sourceVersionId: v1,
          heightM: 7.2,
          display: 'slices',
          missing: ['base_elevation', 'top_level_height'],
        });
      });

      it('answers an empty list for a project with no building', async () => {
        expect(await buildings(EMPTY)).toEqual([]);
      });

      it('never shows a row of another project', async () => {
        const text = (await t.get(`/v1/projects/${A}/buildings`)).body;
        for (const key of ['bBuilding', 'bLevel', 'bModel', 'gone', 'alphaGone'] as const) {
          expect(text, key).not.toContain(id[key]);
        }
        expect((await buildings(B)).map((b) => b.id)).toEqual([id['bBuilding']]);
      });
    });

    describe('GET /projects/{projectId}/models', () => {
      it('lists only live models with a current version, by name, each with that version', async () => {
        const items = await models(A);
        // Bravo (syncing only) and Delta (retired) are not listed. Zulu is: its building is retired, the model is not.
        expect(items.map((m) => m.name)).toEqual(['Alpha model', 'Site model', 'Zulu model']);
        expect(items[0]).toEqual({
          id: id['alphaModel'],
          name: 'Alpha model',
          kind: 'building',
          buildingId: id['alpha'],
          buildingCount: 1,
          levelCount: 4, // the retired level is not counted
          currentVersion: {
            id: id['alphaV2'],
            versionNo: 2,
            delivery: KNOWN_DELIVERY,
            currentSince: '2027-01-11T05:10:00.000Z',
            georeference: null,
          },
        });
      });

      it('a site model has no building, and a model whose building is retired names none', async () => {
        const items = await models(A);
        expect(items[1]).toMatchObject({
          id: id['siteModel'],
          kind: 'site',
          buildingId: null,
          currentVersion: { id: id['siteV1'], currentSince: '2027-01-12T06:00:00.000Z' },
        });
        expect(items[2]).toMatchObject({
          id: id['goneModel'],
          buildingId: null,
          currentVersion: { id: id['goneV1'], versionNo: 3 },
        });
        // Their counts are not known, so they are left out: never a 0 (Q536).
        for (const item of [items[1], items[2]]) {
          expect(item).not.toHaveProperty('buildingCount');
          expect(item).not.toHaveProperty('levelCount');
        }
      });

      it('answers an empty list for a project with no model, and never a model of another project', async () => {
        expect(await models(EMPTY)).toEqual([]);
        expect((await models(B)).map((m) => m.id)).toEqual([id['bModel']]);
        expect((await t.get(`/v1/projects/${A}/models`)).body).not.toContain(id['bModel']);
      });
    });

    describe.each(['buildings', 'models'])('%s: who may read, and what is hidden', (route) => {
      const url = (project: string): string => `/v1/projects/${project}/${route}`;
      const problem = (res: { body: string }): unknown => {
        const body = JSON.parse(res.body) as Record<string, unknown>;
        delete body['correlationId'];
        return body;
      };

      it('needs a token', async () => {
        const res = await t.app.inject({ method: 'GET', url: url(A) });
        expect(res.statusCode).toBe(401);
      });

      it('every role reads a project in its scope', async () => {
        for (const user of ['admin', 'leadership', 'project_manager']) {
          expect((await t.get(url(A), user)).statusCode, user).toBe(200);
        }
      });

      it('a project out of scope, an unknown one and a retired one look the same: 404', async () => {
        const unknown = await t.get(url(NO_SUCH), 'project_manager');
        expect(unknown.statusCode).toBe(404);
        for (const [name, project] of [
          ['out of scope', B],
          ['retired', RETIRED],
        ] as const) {
          const res = await t.get(url(project), 'project_manager');
          expect(res.statusCode, name).toBe(404);
          expect(problem(res), name).toEqual(problem(unknown));
          expect(res.headers['etag'], name).toBeUndefined();
        }
        // A caller with a limited role and no grant sees no project at all.
        expect((await t.get(url(A), 'viewer')).statusCode).toBe(404);
        // An all-projects role gets the same 404 for a retired and an unknown project.
        expect((await t.get(url(RETIRED))).statusCode).toBe(404);
        expect((await t.get(url(NO_SUCH))).statusCode).toBe(404);
        expect((await t.get(url('not-a-uuid'))).statusCode).toBe(404);
      });

      it('answers 404 while the feature flag project.bim is off, and again 200 when it is on', async () => {
        await setSiteLayoutFlag(admin, false);
        try {
          const off = await t.get(url(A));
          expect(off.statusCode).toBe(404);
          expect(problem(off)).toEqual(problem(await t.get(url(NO_SUCH))));
        } finally {
          await setSiteLayoutFlag(admin, true);
        }
        expect((await t.get(url(A))).statusCode).toBe(200);
      });

      it('a flag with no row is off: 404', async () => {
        await admin.query(
          `UPDATE core.feature_flag SET key = 'project.bim.away' WHERE key = 'project.bim'`,
        );
        try {
          const off = await t.get(url(A));
          expect(off.statusCode).toBe(404);
          expect(problem(off)).toEqual(problem(await t.get(url(NO_SUCH))));
        } finally {
          await admin.query(
            `UPDATE core.feature_flag SET key = 'project.bim' WHERE key = 'project.bim.away'`,
          );
        }
        expect((await t.get(url(A))).statusCode).toBe(200);
      });

      it('a 404 from the guard and one from the handler are the same: body and headers, no-store, no tag', async () => {
        // Headers that differ from one request to the next whatever the answer is.
        const PER_REQUEST = /^(date|x-correlation-id|x-request-id|(x-)?ratelimit-.*)$/;
        const headersOf = (res: { headers: Record<string, unknown> }): Record<string, unknown> =>
          Object.fromEntries(Object.entries(res.headers).filter(([k]) => !PER_REQUEST.test(k)));

        // From the ProjectScopeGuard: a project the caller may not see, and a path value that is not an id.
        const fromGuard = await t.get(url(B), 'project_manager');
        const notAnId = await t.get(url('not-a-uuid'));
        // From the handler: the project is in scope, and the module is off.
        await setSiteLayoutFlag(admin, false);
        let fromHandler: typeof fromGuard;
        try {
          fromHandler = await t.get(url(A), 'project_manager');
        } finally {
          await setSiteLayoutFlag(admin, true);
        }
        for (const [name, res] of [
          ['guard', fromGuard],
          ['not an id', notAnId],
          ['handler', fromHandler],
        ] as const) {
          expect(res.statusCode, name).toBe(404);
          expect(res.headers['cache-control'], name).toBe('no-store');
          expect(res.headers['etag'], name).toBeUndefined();
          expect(problem(res), name).toEqual(problem(fromGuard));
          expect(headersOf(res), name).toEqual(headersOf(fromGuard));
        }
        // Every other error of the route is not kept either.
        const noToken = await t.app.inject({ method: 'GET', url: url(A) });
        expect(noToken.statusCode).toBe(401);
        expect(noToken.headers['cache-control']).toBe('no-store');
        expect(noToken.headers['etag']).toBeUndefined();
      });

      it('names no person', async () => {
        const keys = [...keysOf((await t.get(url(A))).json())];
        expect(keys.filter((k) => PERSON_KEY.test(k))).toEqual([]);
      });

      it('carries a strong ETag and private, no-cache; the same tag answers 304 with no body', async () => {
        const first = await t.get(url(A));
        expect(first.statusCode).toBe(200);
        expect(first.headers['cache-control']).toBe('private, no-cache');
        const etag = first.headers['etag'] as string;
        expect(etag).toMatch(/^"[A-Za-z0-9_-]{43}"$/);
        // The same data gives the same tag.
        expect((await t.get(url(A))).headers['etag']).toBe(etag);

        const headers = { authorization: `Bearer ${t.tokens['admin']}` };
        for (const sent of [etag, `W/${etag}`, `"other", ${etag}`]) {
          const again = await t.app.inject({
            method: 'GET',
            url: url(A),
            headers: { ...headers, 'if-none-match': sent },
          });
          expect(again.statusCode, sent).toBe(304);
          expect(again.body, sent).toBe('');
          expect(again.headers['etag'], sent).toBe(etag);
          expect(again.headers['cache-control'], sent).toBe('private, no-cache');
          expect(again.headers['content-type'], sent).toBeUndefined();
        }
        const other = await t.app.inject({
          method: 'GET',
          url: url(A),
          headers: { ...headers, 'if-none-match': '"other"' },
        });
        expect(other.statusCode).toBe(200);
        expect(other.body).toBe(first.body);
        expect(other.headers['cache-control']).toBe('private, no-cache');

        // `*` names any answer the caller holds (RFC 9110): 304 for one that may read, never for one that may not.
        const any = await t.app.inject({
          method: 'GET',
          url: url(A),
          headers: { ...headers, 'if-none-match': '*' },
        });
        expect(any.statusCode).toBe(304);
        expect(any.body).toBe('');
        expect(any.headers['etag']).toBe(etag);
        const anyNoGrant = await t.app.inject({
          method: 'GET',
          url: url(A),
          headers: { authorization: `Bearer ${t.tokens['viewer']}`, 'if-none-match': '*' },
        });
        expect(anyNoGrant.statusCode).toBe(404);
        expect(anyNoGrant.headers['cache-control']).toBe('no-store');
      });

      it('answers HEAD as GET without the body: the same tag, the same 304 and the same checks', async () => {
        const get = await t.get(url(A));
        const etag = get.headers['etag'] as string;
        const headers = { authorization: `Bearer ${t.tokens['admin']}` };
        const head = await t.app.inject({ method: 'HEAD', url: url(A), headers });
        expect(head.statusCode).toBe(200);
        expect(head.body).toBe('');
        expect(head.headers['etag']).toBe(etag);
        expect(head.headers['cache-control']).toBe('private, no-cache');

        const same = await t.app.inject({
          method: 'HEAD',
          url: url(A),
          headers: { ...headers, 'if-none-match': etag },
        });
        expect(same.statusCode).toBe(304);
        expect(same.headers['etag']).toBe(etag);
        expect(same.headers['cache-control']).toBe('private, no-cache');

        const noToken = await t.app.inject({ method: 'HEAD', url: url(A) });
        expect(noToken.statusCode).toBe(401);
        expect(noToken.headers['etag']).toBeUndefined();
        expect(noToken.headers['cache-control']).toBe('no-store');
        const noGrant = await t.app.inject({
          method: 'HEAD',
          url: url(A),
          headers: { authorization: `Bearer ${t.tokens['viewer']}`, 'if-none-match': etag },
        });
        expect(noGrant.statusCode).toBe(404);
        expect(noGrant.headers['etag']).toBeUndefined();
        expect(noGrant.headers['cache-control']).toBe('no-store');
      });

      it('a matching tag never opens what the caller may not read', async () => {
        const etag = (await t.get(url(A))).headers['etag'] as string;
        const send = (token?: string) =>
          t.app.inject({
            method: 'GET',
            url: url(A),
            headers: {
              'if-none-match': etag,
              ...(token ? { authorization: `Bearer ${token}` } : {}),
            },
          });
        expect((await send()).statusCode).toBe(401);
        // The viewer has no grant on A here: 404, not 304.
        expect((await send(t.tokens['viewer'])).statusCode).toBe(404);
        await setSiteLayoutFlag(admin, false);
        try {
          expect((await send(t.tokens['admin'])).statusCode).toBe(404);
        } finally {
          await setSiteLayoutFlag(admin, true);
        }
      });
    });

    it('the tag of the buildings changes when a level changes', async () => {
      const before = (await t.get(`/v1/projects/${A}/buildings`)).headers['etag'];
      await admin.query(`UPDATE core.level SET name = 'L02 roof' WHERE id = $1`, [id['alphaL2']]);
      try {
        const after = await t.get(`/v1/projects/${A}/buildings`, 'admin');
        expect(after.headers['etag']).not.toBe(before);
        const stale = await t.app.inject({
          method: 'GET',
          url: `/v1/projects/${A}/buildings`,
          headers: {
            authorization: `Bearer ${t.tokens['admin']}`,
            'if-none-match': before as string,
          },
        });
        expect(stale.statusCode).toBe(200);
      } finally {
        await admin.query(`UPDATE core.level SET name = 'L02' WHERE id = $1`, [id['alphaL2']]);
      }
    });

    // P2-COMPRESS (docs/10 "Compression"). The rules themselves are in compression.test.ts; this is the real route.
    it('the buildings are compressed with br or gzip on request, with one ETag for all three', async () => {
      const project = await addProject(admin, 'P2-COMPRESS four buildings');
      for (let b = 0; b < 4; b += 1) {
        const building = await addBuilding(admin, project, `Tower ${b}`);
        for (let l = 0; l < 12; l += 1) {
          await addLevel(admin, building, { name: `L${l}`, sortOrder: l, elevationM: l * 3.6 });
        }
      }
      const url = `/v1/projects/${project}/buildings`;
      const send = (headers: Record<string, string>) =>
        t.app.inject({
          method: 'GET',
          url,
          headers: { authorization: `Bearer ${t.tokens['admin']}`, ...headers },
        });

      const plain = await send({});
      expect(plain.statusCode).toBe(200);
      expect(plain.headers['content-encoding']).toBeUndefined();
      expect(plain.rawPayload.length).toBeGreaterThan(1024);
      expect(String(plain.headers['vary']).toLowerCase()).toContain('accept-encoding');
      const etag = plain.headers['etag'] as string;
      expect(etag).toMatch(/^"[A-Za-z0-9_-]{43}"$/);

      for (const [encoding, decode] of [
        ['br', brotliDecompressSync],
        ['gzip', gunzipSync],
      ] as const) {
        const res = await send({ 'accept-encoding': encoding });
        expect(res.statusCode, encoding).toBe(200);
        expect(res.headers['content-encoding'], encoding).toBe(encoding);
        expect(res.headers['etag'], encoding).toBe(etag);
        expect(res.headers['cache-control'], encoding).toBe('private, no-cache');
        expect(String(res.headers['vary']).toLowerCase(), encoding).toContain('accept-encoding');
        expect(res.rawPayload.length, encoding).toBeLessThan(plain.rawPayload.length / 3);
        const body = decode(res.rawPayload);
        expect(body.equals(plain.rawPayload), encoding).toBe(true);
        expect(buildingListSchema.parse(JSON.parse(body.toString('utf8'))).items).toHaveLength(4);

        // The tag a compressed answer carried names the same answer: 304, no body, no encoding.
        for (const sent of [etag, `W/${etag}`]) {
          const again = await send({ 'accept-encoding': encoding, 'if-none-match': sent });
          expect(again.statusCode, `${encoding} ${sent}`).toBe(304);
          expect(again.rawPayload.length, `${encoding} ${sent}`).toBe(0);
          expect(again.headers['content-encoding'], `${encoding} ${sent}`).toBeUndefined();
          expect(again.headers['etag'], `${encoding} ${sent}`).toBe(etag);
        }
      }

      // A 404 of the route is small: sent as it is, with no tag.
      const unknown = await t.app.inject({
        method: 'GET',
        url: `/v1/projects/${NO_SUCH}/buildings`,
        headers: { authorization: `Bearer ${t.tokens['admin']}`, 'accept-encoding': 'br' },
      });
      expect(unknown.statusCode).toBe(404);
      expect(unknown.headers['content-encoding']).toBeUndefined();
      expect(unknown.headers['etag']).toBeUndefined();
      expect(unknown.headers['cache-control']).toBe('no-store');
    });

    it('the sign-in token of local development is never compressed (@NoCompression)', async () => {
      const res = await t.app.inject({
        method: 'POST',
        url: '/v1/dev/token',
        headers: { 'accept-encoding': 'br, gzip' },
        payload: { user: 'admin' },
      });
      expect(res.statusCode).toBe(200);
      expect(res.headers['content-encoding']).toBeUndefined();
      expect(res.headers['cache-control']).toBe('no-store');
      expect(String(res.headers['vary'] ?? '').toLowerCase()).not.toContain('accept-encoding');
      expect(res.json<{ accessToken: string }>().accessToken.length).toBeGreaterThan(100);
    });

    it('reads 12 buildings with the same statements as 1: never one per building', async () => {
      const few = await addProject(admin, 'P2-09 one building');
      const many = await addProject(admin, 'P2-09 twelve buildings');
      const fill = async (project: string, count: number): Promise<void> => {
        for (let b = 0; b < count; b += 1) {
          const building = await addBuilding(admin, project, `Building ${b}`);
          for (let l = 0; l < 3; l += 1) {
            await addLevel(admin, building, { name: `L0${l}`, sortOrder: l, elevationM: l * 3 });
          }
          const model = await addModel(admin, project, {
            name: `Model ${b}`,
            buildingId: building,
          });
          await addVersion(admin, project, model, { versionNo: 1 });
        }
      };
      await fill(few, 1);
      await fill(many, 12);
      // Warm up: the access rows of the caller are cached after the first call.
      expect(await buildings(few)).toHaveLength(1);
      expect(await models(few)).toHaveLength(1);

      // The statements that read the site layout tables, as the API's pool sends them.
      const query = vi.spyOn(pg.Client.prototype, 'query');
      try {
        const count = async (url: string): Promise<number> => {
          query.mockClear();
          expect((await t.get(url)).statusCode).toBe(200);
          return siteLayoutStatements(query.mock.calls).length;
        };
        // Buildings: one statement for the buildings, one for all their levels and one for all their plan links
        // (P2-50b). Models: one.
        for (const [route, statements] of [
          ['buildings', 3],
          ['models', 1],
        ] as const) {
          expect(await count(`/v1/projects/${few}/${route}`), route).toBe(statements);
          expect(await count(`/v1/projects/${many}/${route}`), route).toBe(statements);
        }
      } finally {
        query.mockRestore();
      }
      expect(await buildings(many)).toHaveLength(12);
    });
  },
);
