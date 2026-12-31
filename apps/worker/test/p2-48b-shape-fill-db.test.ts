import { RequestBudgetExceededError, type ModelSourceConnector } from '@nexus/connectors-core';
import { SyntheticModelShapeReader, syntheticBoxOutline } from '@nexus/connectors-core/testing';
import { createDatabase, type Database } from '@nexus/db';
import { createTestDatabase, testDatabaseAdminUrl, type TestDatabase } from '@nexus/db/testing';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { JobRunContext } from '../src/common/job-runner.js';
import type { BimSourceSettings } from '../src/jobs/bim-source-sync/bim-source-settings.js';
import type { BimSourceStepResult } from '../src/jobs/bim-source-sync/bim-source-steps.js';
import {
  BimShapeFillStep,
  SHAPE_RETRY_MS,
  type ShapeFillLogLine,
} from '../src/jobs/bim-shape-fill/bim-shape-fill.step.js';

/**
 * P2-48b on PostgreSQL, writing as the role `nexus_worker` (so the column grants, the source guard of the spatial
 * tables and the unit check of migration 0037 are part of the test), with the synthetic shape reader of the
 * test-only kit. No network and no vendor. The model, its current version, its building and its levels are written
 * by an administrator session, with the keys P2-50 writes them with. Everything is made up.
 */

const SOURCE = 'autodesk_forma';
const FILE = 'urn:adsk.wipprod:dm.lineage:synthetic-tower';
const SITE: [number, number] = [55.2, 25.0];
const DAY = 24 * 60 * 60_000;

describe.skipIf(testDatabaseAdminUrl === undefined)('P2-48b shape fill (PostgreSQL)', () => {
  let testDb: TestDatabase;
  let admin: pg.Client;
  let db: Database;
  let reader: SyntheticModelShapeReader;
  let lines: ShapeFillLogLine[];
  let clock: number;
  let projectId: string;
  let sourceProjectId: string;
  let itemId: string;
  let buildingId: string;
  let modelId: string;
  let versionNo: number;

  const rows = async <T extends pg.QueryResultRow>(text: string, params: unknown[] = []) =>
    (await admin.query<T>(text, params)).rows;
  const one = async (text: string, params: unknown[] = []): Promise<string> =>
    (await admin.query<{ id: string }>(text, params)).rows[0]!.id;

  const context = (options: { timedOut?: boolean } = {}): JobRunContext => {
    const controller = new AbortController();
    return {
      signal: controller.signal,
      deadlineAt: clock + 600_000,
      remainingMs: () => 600_000,
      timedOut: options.timedOut ?? false,
      call: (fn) => fn(controller.signal),
    };
  };

  /** Any use of the model source connector fails the test: the step reads only through its reader. */
  const noConnector = new Proxy({} as ModelSourceConnector, {
    get: (_target, property) => {
      throw new Error(`the shape fill used the model source connector (${String(property)})`);
    },
  });

  /** One run of the step, 15 minutes after the last (or `afterMs`). */
  const run = (
    options: {
      maxDistanceM?: number;
      afterMs?: number;
      runContext?: JobRunContext;
      timeouts?: number[];
    } = {},
  ): Promise<BimSourceStepResult> => {
    const { afterMs, runContext, timeouts, ...stepOptions } = options;
    clock += afterMs ?? 15 * 60_000;
    return new BimShapeFillStep({ reader, log: (line) => lines.push(line), ...stepOptions }).run({
      db,
      connector: noConnector,
      sourceSystem: SOURCE,
      run: runContext ?? context(),
      settings: {} as BimSourceSettings,
      startedAt: new Date(clock),
      callOptions: (baseTimeoutMs = 30_000) => {
        timeouts?.push(baseTimeoutMs);
        return { timeoutMs: baseTimeoutMs + 60_000, budgetWaitMs: 60_000 };
      },
    });
  };

  interface ShapeRow {
    footprint: { type: string; coordinates: unknown } | null;
    footprint_source: string | null;
    footprint_kind: string | null;
    footprint_missing_reason: string | null;
    base_elevation_m: string | null;
    height_m: string | null;
    shape_updated_at: Date | null;
    shape_source_version_id: string | null;
  }
  const shape = async (): Promise<ShapeRow> =>
    (
      await rows<ShapeRow>(
        `SELECT footprint, footprint_source, footprint_kind, footprint_missing_reason, base_elevation_m::text,
                height_m::text, shape_updated_at, shape_source_version_id
           FROM core.building WHERE id = $1`,
        [buildingId],
      )
    )[0]!;

  const setLevels = async (
    levels: readonly [guid: string, elevation: number | null, height: number | null][],
  ) => {
    await admin.query(
      `UPDATE core.level SET retired_at = now() WHERE building_id = $1 AND retired_at IS NULL`,
      [buildingId],
    );
    for (const [index, [guid, elevation, height]] of levels.entries()) {
      await admin.query(
        `INSERT INTO core.level (building_id, name, sort_order, elevation_m, elevation_source, height_m, source_system,
                                 external_id, model_level_guid)
         VALUES ($1, $2, $3, $4, CASE WHEN $4::numeric IS NULL THEN NULL ELSE 'model' END, $5, 'bim', $6, $7)
         ON CONFLICT (source_system, external_id) DO UPDATE
           SET elevation_m = EXCLUDED.elevation_m, elevation_source = EXCLUDED.elevation_source,
               height_m = EXCLUDED.height_m, sort_order = EXCLUDED.sort_order, retired_at = NULL`,
        [buildingId, `Level ${index}`, index, elevation, height, `${FILE}:${guid}`, guid],
      );
    }
  };

  /**
   * Makes a new version current, as P2-50 does: the source version (read to the end, so its levels are the ones
   * stored), the model version `ready`, the one before `superseded`. Returns the source's id and the version's id.
   */
  const nextVersion = async (
    options: { read?: boolean } = {},
  ): Promise<{ source: string; id: string }> => {
    versionNo += 1;
    const source = `synthetic-version-${versionNo}`;
    await admin.query(
      `INSERT INTO bim.source_version (source_item_id, external_id, version_no, detail_read_at)
       VALUES ($1, $2, $3, CASE WHEN $4 THEN now() END)`,
      [itemId, source, versionNo, options.read !== false],
    );
    await admin.query(
      `UPDATE bim.model_version SET status = 'superseded' WHERE model_id = $1 AND status = 'ready'`,
      [modelId],
    );
    const id = await one(
      `INSERT INTO bim.model_version (model_id, project_id, version_no, source_version_id, delivery, provider_ref,
                                      status, ready_at)
       VALUES ($1, $2, $3, $4, 'aps_viewable', '{"urn":"dXJuOnRlc3Q","region":"EMEA"}', 'ready', now()) RETURNING id`,
      [modelId, projectId, versionNo, source],
    );
    return { source, id };
  };
  const outline = (
    center: [number, number] = SITE,
    kind: 'outline' | 'bounding_box' = 'outline',
  ) => ({
    kind,
    geometry: syntheticBoxOutline(center, 40, 20, 10),
  });

  beforeAll(async () => {
    testDb = await createTestDatabase();
    admin = new pg.Client({ connectionString: testDb.adminUrl });
    await admin.connect();
    db = createDatabase({
      url: testDb.adminUrl,
      applicationName: 'test',
      sessionRole: 'nexus_worker',
      poolMax: 4,
    });
  });
  afterAll(async () => {
    await db?.destroy();
    await admin?.end();
    await testDb?.drop();
  });
  beforeEach(async () => {
    clock = Date.parse('2027-01-11T06:00:00Z');
    await admin.query(
      `TRUNCATE bim.model_version, bim.model, core.level, core.building, bim.source_project, bim.source_item,
                bim.source_version, integration.cursor RESTART IDENTITY CASCADE`,
    );
    reader = new SyntheticModelShapeReader();
    lines = [];
    versionNo = 0;
    projectId = await one(
      `INSERT INTO core.project (name, latitude, longitude) VALUES ($1, $2, $3) RETURNING id`,
      [`P2-48b project ${Math.random().toString(36).slice(2)}`, SITE[1], SITE[0]],
    );
    sourceProjectId = await one(
      `INSERT INTO bim.source_project (source_system, external_id, hub_external_id, name, region, project_id)
       VALUES ($1, 'b.synthetic-project', 'b.synthetic-hub', 'Synthetic project', 'EMEA', $2) RETURNING id`,
      [SOURCE, projectId],
    );
    itemId = await one(
      `INSERT INTO bim.source_item (source_project_id, external_id, kind, name, path, file_type, tracked)
       VALUES ($1, $2, 'file', 'Synthetic.rvt', 'Project Files/Synthetic.rvt', 'rvt', true) RETURNING id`,
      [sourceProjectId, FILE],
    );
    buildingId = await one(
      `INSERT INTO core.building (project_id, name, source_system, external_id) VALUES ($1, 'Synthetic tower', 'bim', $2) RETURNING id`,
      [projectId, FILE],
    );
    modelId = await one(
      `INSERT INTO bim.model (project_id, building_id, kind, name, source_system, external_id)
       VALUES ($1, $2, 'building', 'Synthetic tower', $3, $4) RETURNING id`,
      [projectId, buildingId, SOURCE, FILE],
    );
    await setLevels([
      ['g0', 0, null],
      ['g1', 3.6, null],
      ['g2', 7.2, 3.6],
    ]);
  });

  it('fills the shape of the current version: the outline, its kind and source, the height, the version, the time', async () => {
    const v1 = await nextVersion();
    reader.setShape(v1.source, outline());
    const timeouts: number[] = [];
    const result = await run({ timeouts });
    expect(result).toMatchObject({ read: 1, written: 1, calls: 1, notShown: [] });
    expect(result.cut).toBeUndefined();
    // One read, for the current version, with the project as the catalogue has it, with the default read time.
    expect(reader.calls).toEqual([
      {
        versionExternalId: v1.source,
        project: {
          externalId: 'b.synthetic-project',
          hubExternalId: 'b.synthetic-hub',
          region: 'EMEA',
        },
      },
    ]);
    expect(timeouts).toEqual([60_000]);
    expect(await shape()).toEqual({
      footprint: syntheticBoxOutline(SITE, 40, 20, 10),
      footprint_source: 'model',
      footprint_kind: 'outline',
      footprint_missing_reason: null,
      base_elevation_m: null,
      height_m: '10.80',
      shape_updated_at: new Date(clock),
      shape_source_version_id: v1.id,
    });
    expect(lines).toEqual([]);
  });

  it('a version is read once: the next runs make no read and write nothing', async () => {
    const v1 = await nextVersion();
    reader.setShape(v1.source, outline());
    await run();
    const before = await shape();
    expect(await run()).toEqual({ read: 0, written: 0, calls: 0, notShown: [] });
    expect(await run({ afterMs: 3 * DAY })).toEqual({
      read: 0,
      written: 0,
      calls: 0,
      notShown: [],
    });
    expect(reader.calls).toHaveLength(1);
    expect(await shape()).toEqual(before);
  });

  it('a bounding box is stored with footprint_kind = bounding_box', async () => {
    const v1 = await nextVersion();
    reader.setShape(v1.source, outline(SITE, 'bounding_box'));
    await run();
    expect((await shape()).footprint_kind).toBe('bounding_box');
  });

  it('no georeference: no outline and never a pin; the height, the reason, the version; a notShown line', async () => {
    const v1 = await nextVersion();
    reader.setNoOutline(v1.source, 'no_georeference');
    const result = await run();
    expect(await shape()).toMatchObject({
      footprint: null,
      footprint_source: null,
      footprint_kind: null,
      footprint_missing_reason: 'no_georeference',
      height_m: '10.80',
      shape_source_version_id: v1.id,
    });
    expect(result.notShown).toEqual([
      { kind: 'building_shape', projectId, name: 'Synthetic tower', reason: 'no_georeference' },
    ]);
    // The list is the step's full current list: the next run, with no read, gives it again.
    expect((await run()).notShown).toEqual(result.notShown);
  });

  it('a model with a default location far from the project: too_far_from_project', async () => {
    const v1 = await nextVersion();
    reader.setShape(v1.source, outline([0, 0]));
    await run();
    expect(await shape()).toMatchObject({
      footprint: null,
      footprint_missing_reason: 'too_far_from_project',
    });
    // The distance limit is the worker's configuration: a wider one reads the version again and stores it.
    const near = await nextVersion();
    reader.setShape(near.source, outline([55.23, 25.0]));
    await run({ maxDistanceM: 1000 });
    expect((await shape()).footprint_missing_reason).toBe('too_far_from_project');
    await run({ maxDistanceM: 5000 });
    expect(await shape()).toMatchObject({
      footprint_missing_reason: null,
      footprint_kind: 'outline',
    });
  });

  it('a project with no point and no boundary stores no outline: no_project_point (Q767)', async () => {
    await admin.query(
      `UPDATE core.project SET latitude = NULL, longitude = NULL, boundary = NULL WHERE id = $1`,
      [projectId],
    );
    const v1 = await nextVersion();
    reader.setShape(v1.source, outline([10, 10]));
    await run();
    expect(await shape()).toMatchObject({
      footprint_kind: null,
      footprint_missing_reason: 'no_project_point',
    });
  });

  it('the project boundary wins over its point; a boundary that is not clean geometry counts as none', async () => {
    await admin.query(`UPDATE core.project SET boundary = $2 WHERE id = $1`, [
      projectId,
      JSON.stringify(syntheticBoxOutline([55.3, 25.0], 2000, 2000)),
    ]);
    const v1 = await nextVersion();
    reader.setShape(v1.source, outline([55.3, 25.0]));
    await run();
    expect((await shape()).footprint_kind).toBe('outline');
    // A boundary that is not a polygon: the point is used, the outline is 10 km from it. Read again: the input changed.
    await admin.query(
      `UPDATE core.project SET boundary = '{"type":"Point","coordinates":[55.3,25]}' WHERE id = $1`,
      [projectId],
    );
    await run();
    expect(reader.calls).toHaveLength(2);
    expect(await shape()).toMatchObject({
      footprint: null,
      footprint_missing_reason: 'too_far_from_project',
    });
    expect(lines).toContainEqual({
      event: 'nexus.bim_shape.not_shown',
      reason: 'project_boundary_unusable',
      count: 1,
    });
  });

  it('a new version whose read succeeds replaces the shape, and shape_source_version_id moves', async () => {
    const v1 = await nextVersion();
    reader.setShape(v1.source, outline());
    await run();
    const v2 = await nextVersion();
    reader.setShape(v2.source, outline([55.2005, 25.0005], 'bounding_box'));
    await setLevels([
      ['g0', 0, null],
      ['g1', 4, 4],
    ]);
    await run();
    expect(await shape()).toMatchObject({
      footprint: syntheticBoxOutline([55.2005, 25.0005], 40, 20, 10),
      footprint_kind: 'bounding_box',
      height_m: '8.00',
      shape_source_version_id: v2.id,
    });
  });

  it('a failed read and a read with a reason keep the old shape whole, with a notShown line', async () => {
    const v1 = await nextVersion();
    reader.setShape(v1.source, outline());
    await run();
    const old = await shape();

    // A failed read: nothing is written, and the version is not read again for a day.
    const v2 = await nextVersion();
    reader.fail(v2.source, new Error('socket hang up'));
    let result = await run();
    expect(await shape()).toEqual(old);
    expect(result.notShown).toEqual([
      {
        kind: 'building_shape',
        projectId,
        name: 'Synthetic tower',
        reason: 'outline_not_readable',
      },
    ]);
    expect(lines).toContainEqual({
      event: 'nexus.bim_shape.read_failed',
      modelId,
      reason: 'Error',
    });
    await run({ afterMs: SHAPE_RETRY_MS - 30 * 60_000 });
    expect(reader.calls).toHaveLength(2);

    // After the day, read again: now it ends with a reason (the new version lost its georeference).
    reader.setNoOutline(v2.source, 'no_georeference');
    result = await run({ afterMs: DAY });
    expect(reader.calls).toHaveLength(3);
    expect(await shape()).toEqual(old);
    expect(result.notShown).toEqual([
      { kind: 'building_shape', projectId, name: 'Synthetic tower', reason: 'no_georeference' },
    ]);
    expect(lines).toContainEqual({
      event: 'nexus.bim_shape.not_shown',
      modelId,
      reason: 'no_georeference',
      kept: true,
    });
  });

  it("a new version with other levels whose outline read fails: the levels are new, the shape is all the old version's", async () => {
    const v1 = await nextVersion();
    reader.setShape(v1.source, outline());
    await run();
    const old = await shape();
    expect(old.height_m).toBe('10.80');

    const v2 = await nextVersion();
    await setLevels([
      ['g0', 0, null],
      ['g1', 5, 5],
    ]);
    reader.setShape(v2.source, {
      kind: 'outline',
      geometry: {
        type: 'Polygon',
        coordinates: [
          [
            [55.2, 25],
            [55.203, 25.002],
            [55.203, 25],
            [55.2, 25.001],
            [55.2, 25],
          ],
        ],
      },
    });
    const result = await run();
    expect(await shape()).toEqual(old);
    expect(result.notShown).toEqual([
      { kind: 'building_shape', projectId, name: 'Synthetic tower', reason: 'geometry_invalid' },
    ]);
    expect(lines).toContainEqual({
      event: 'nexus.bim_shape.not_shown',
      modelId,
      reason: 'geometry_invalid',
      detail: 'ring_crosses_itself',
      kept: true,
    });
    expect(
      await rows(
        `SELECT model_level_guid, elevation_m::text FROM core.level WHERE building_id = $1 AND retired_at IS NULL ORDER BY sort_order`,
        [buildingId],
      ),
    ).toEqual([
      { model_level_guid: 'g0', elevation_m: '0.00' },
      { model_level_guid: 'g1', elevation_m: '5.00' },
    ]);
  });

  it('a height that would mix the box with a level elevation is null while the shared zero is not proven', async () => {
    await setLevels([
      ['g0', 0, null],
      ['g1', 3.6, null],
    ]);
    const v1 = await nextVersion();
    reader.setShape(v1.source, outline(), { bottomM: -1, topM: 14, sharesLevelZero: false });
    await run();
    expect((await shape()).height_m).toBeNull();
    expect(lines).toContainEqual({
      event: 'nexus.bim_shape.height_not_stored',
      modelId,
      reason: 'box_zero_not_proven',
    });
  });

  it('the source cannot answer yet: nothing is written, and the version is asked again after the back-off', async () => {
    const v1 = await nextVersion();
    reader.setNothing(v1.source, 'not_converted');
    await run();
    expect(await shape()).toMatchObject({
      footprint: null,
      footprint_missing_reason: null,
      shape_source_version_id: null,
    });
    await run();
    expect(reader.calls).toHaveLength(1);
    reader.setShape(v1.source, outline());
    await run({ afterMs: DAY });
    expect(reader.calls).toHaveLength(2);
    expect((await shape()).footprint_kind).toBe('outline');
  });

  it('a 429 that the budget cannot wait for cuts the step with no back-off; the next run reads', async () => {
    const v1 = await nextVersion();
    reader.fail(
      v1.source,
      new RequestBudgetExceededError('derivative', 'per_minute', clock + 60_000),
    );
    const result = await run();
    expect(result.cut).toBe(true);
    expect(await shape()).toMatchObject({ shape_source_version_id: null });
    reader.setShape(v1.source, outline());
    await run();
    expect(reader.calls).toHaveLength(2);
    expect((await shape()).shape_source_version_id).toBe(v1.id);
  });

  it("the end of the run's time cuts before a read", async () => {
    const v1 = await nextVersion();
    reader.setShape(v1.source, outline());
    expect((await run({ runContext: context({ timedOut: true }) })).cut).toBe(true);
    expect(reader.calls).toHaveLength(0);
  });

  it('waits while the stored levels are not those of the version shown (P2-50 review M1)', async () => {
    const v1 = await nextVersion();
    reader.setShape(v1.source, outline());
    // The catalogue has a newer version that is not read to the end: P2-50 has not written its levels.
    versionNo += 1;
    await admin.query(
      `INSERT INTO bim.source_version (source_item_id, external_id, version_no) VALUES ($1, 'newer', $2)`,
      [itemId, versionNo],
    );
    await run();
    expect(reader.calls).toHaveLength(0);
    expect(lines).toContainEqual({
      event: 'nexus.bim_shape.not_shown',
      reason: 'levels_pending',
      count: 1,
    });
  });

  it('reads through its reader only: it never uses the model source connector, and starts no conversion', async () => {
    const v1 = await nextVersion();
    reader.setShape(v1.source, outline());
    // `run` gives the step a connector that throws on any use.
    await expect(run()).resolves.toMatchObject({ read: 1 });
    // The reader interface has one read and nothing else.
    expect(
      Object.getOwnPropertyNames(Object.getPrototypeOf(reader))
        .filter((n) => n !== 'constructor')
        .sort(),
    ).toEqual(['fail', 'readShape', 'setNoOutline', 'setNothing', 'setShape']);
  });

  it('a retired building is never written', async () => {
    const v1 = await nextVersion();
    reader.setShape(v1.source, outline());
    await admin.query(`UPDATE core.building SET retired_at = now() WHERE id = $1`, [buildingId]);
    const result = await run();
    expect(result).toMatchObject({ read: 0, written: 0 });
    expect(reader.calls).toHaveLength(0);
    expect(lines).toContainEqual({
      event: 'nexus.bim_shape.not_shown',
      reason: 'no_building',
      count: 1,
    });
  });

  /** The reader answers only after `during` ran: what changes in the database while a read is out. */
  const whileReading = (during: () => Promise<unknown>): void => {
    const inner = reader.readShape.bind(reader);
    reader.readShape = async (version, options) => {
      await during();
      return inner(version, options);
    };
  };

  it.each([
    [
      'the version is superseded',
      () =>
        admin.query(`UPDATE bim.model_version SET status = 'superseded' WHERE model_id = $1`, [
          modelId,
        ]),
    ],
    [
      'the building is retired',
      () => admin.query(`UPDATE core.building SET retired_at = now() WHERE id = $1`, [buildingId]),
    ],
    [
      'the model is retired (L2)',
      () => admin.query(`UPDATE bim.model SET retired_at = now() WHERE id = $1`, [modelId]),
    ],
    [
      'the model is linked to no building (L2)',
      () => admin.query(`UPDATE bim.model SET building_id = NULL WHERE id = $1`, [modelId]),
    ],
  ])(
    'the write is guarded: when %s during the read, nothing is written (L1)',
    async (_what, during) => {
      const v1 = await nextVersion();
      reader.setShape(v1.source, outline());
      whileReading(during);
      const result = await run();
      expect(reader.calls).toHaveLength(1);
      expect(result).toMatchObject({ read: 1, written: 0 });
      expect(await shape()).toMatchObject({
        footprint: null,
        shape_updated_at: null,
        shape_source_version_id: null,
      });
    },
  );

  it('a rollback (Q612): the version is withdrawn, the shape waits for the levels, then the version before is read again and its reason replaces the withdrawn outline (L3, L4)', async () => {
    const v1 = await nextVersion();
    reader.setShape(v1.source, outline());
    await run();
    const v2 = await nextVersion();
    reader.setShape(v2.source, outline([55.2004, 25.0004]));
    await run();
    expect((await shape()).shape_source_version_id).toBe(v2.id);

    // The source takes v2 away. As P2-39 and P2-50 do: the source version retired, the file's reads cleared,
    // v2 retired and v1 current again.
    await admin.query(`UPDATE bim.source_version SET retired_at = now() WHERE external_id = $1`, [
      v2.source,
    ]);
    await admin.query(
      `UPDATE bim.source_version SET detail_read_at = NULL WHERE source_item_id = $1`,
      [itemId],
    );
    await admin.query(
      `UPDATE bim.model_version SET status = 'retired', retired_at = now() WHERE id = $1`,
      [v2.id],
    );
    await admin.query(`UPDATE bim.model_version SET status = 'ready' WHERE id = $1`, [v1.id]);
    reader.setNoOutline(v1.source, 'no_georeference');

    // v1's levels are not read again yet: no read.
    let result = await run();
    expect(reader.calls).toHaveLength(2);
    expect(lines).toContainEqual({
      event: 'nexus.bim_shape.not_shown',
      reason: 'levels_pending',
      count: 1,
    });
    expect((await shape()).shape_source_version_id).toBe(v2.id);

    // Read again: v1 is read, and its reason replaces the outline of the retired v2.
    await admin.query(
      `UPDATE bim.source_version SET detail_read_at = now() WHERE external_id = $1`,
      [v1.source],
    );
    result = await run();
    expect(reader.calls).toHaveLength(3);
    expect(reader.calls[2]?.versionExternalId).toBe(v1.source);
    expect(await shape()).toMatchObject({
      footprint: null,
      footprint_kind: null,
      footprint_missing_reason: 'no_georeference',
      shape_source_version_id: v1.id,
    });
    expect(result.notShown).toEqual([
      { kind: 'building_shape', projectId, name: 'Synthetic tower', reason: 'no_georeference' },
    ]);
  });

  it('new levels or a moved project read the SAME version again; nothing else does (L4)', async () => {
    const v1 = await nextVersion();
    reader.setShape(v1.source, outline());
    await run();
    expect((await shape()).height_m).toBe('10.80');
    await run();
    expect(reader.calls).toHaveLength(1);

    await setLevels([
      ['g0', 0, null],
      ['g1', 5, 5],
    ]);
    await run();
    expect(reader.calls).toHaveLength(2);
    expect(await shape()).toMatchObject({ height_m: '10.00', shape_source_version_id: v1.id });

    await admin.query(`UPDATE core.project SET longitude = $2 WHERE id = $1`, [
      projectId,
      SITE[0] + 0.001,
    ]);
    await run();
    expect(reader.calls).toHaveLength(3);
    expect(reader.calls.every((c) => c.versionExternalId === v1.source)).toBe(true);
    await run();
    expect(reader.calls).toHaveLength(3);
  });

  it('the cursor forgets a model that is gone (L4)', async () => {
    const v1 = await nextVersion();
    reader.setShape(v1.source, outline());
    await run();
    const cursor = async (): Promise<{ done: Record<string, unknown> }> =>
      (
        await rows<{ value: { done: Record<string, unknown> } }>(
          `SELECT value FROM integration.cursor WHERE source_system = $1 AND job = 'bim-shape-fill'`,
          [SOURCE],
        )
      )[0]!.value;
    expect(Object.keys((await cursor()).done)).toEqual([modelId]);
    await admin.query(`UPDATE bim.model SET retired_at = now() WHERE id = $1`, [modelId]);
    await run();
    expect((await cursor()).done).toEqual({});
  });

  it('a failed read of a newer version never shows the reason of an earlier one (N3)', async () => {
    const v1 = await nextVersion();
    reader.setNoOutline(v1.source, 'no_georeference');
    expect((await run()).notShown).toEqual([
      { kind: 'building_shape', projectId, name: 'Synthetic tower', reason: 'no_georeference' },
    ]);
    const v2 = await nextVersion();
    reader.fail(v2.source, new Error('socket hang up'));
    expect((await run()).notShown).toEqual([
      {
        kind: 'building_shape',
        projectId,
        name: 'Synthetic tower',
        reason: 'outline_not_readable',
      },
    ]);
  });

  it('an outline kept behind a reason is looked at again once its version is retired: the reason replaces it (re-check L1)', async () => {
    const v1 = await nextVersion();
    reader.setShape(v1.source, outline());
    await run();
    const v2 = await nextVersion();
    reader.setNoOutline(v2.source, 'no_georeference');
    await run();
    // v1's outline is kept behind v2's reason; nothing changes, so v2 is not read again.
    expect(await shape()).toMatchObject({
      footprint_kind: 'outline',
      shape_source_version_id: v1.id,
    });
    await run();
    expect(reader.calls).toHaveLength(2);

    // The source takes v1 away.
    await admin.query(`UPDATE bim.source_version SET retired_at = now() WHERE external_id = $1`, [
      v1.source,
    ]);
    await admin.query(
      `UPDATE bim.model_version SET status = 'retired', retired_at = now() WHERE id = $1`,
      [v1.id],
    );
    const result = await run();
    expect(reader.calls).toHaveLength(3);
    expect(reader.calls[2]?.versionExternalId).toBe(v2.source);
    expect(await shape()).toMatchObject({
      footprint: null,
      footprint_missing_reason: 'no_georeference',
      shape_source_version_id: v2.id,
    });
    expect(result.notShown).toEqual([
      { kind: 'building_shape', projectId, name: 'Synthetic tower', reason: 'no_georeference' },
    ]);
    // Written: the next run makes no read.
    await run();
    expect(reader.calls).toHaveLength(3);
  });
});
