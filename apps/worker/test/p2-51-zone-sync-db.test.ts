import { RequestBudgetExceededError, type ModelSourceConnector } from '@nexus/connectors-core';
import { SyntheticModelZoneReader, syntheticRooms } from '@nexus/connectors-core/testing';
import { createDatabase, type Database } from '@nexus/db';
import { createTestDatabase, testDatabaseAdminUrl, type TestDatabase } from '@nexus/db/testing';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { JobRunContext } from '../src/common/job-runner.js';
import type { BimSourceSettings } from '../src/jobs/bim-source-sync/bim-source-settings.js';
import type { BimSourceStepResult } from '../src/jobs/bim-source-sync/bim-source-steps.js';
import { retireZonesOfLevels } from '../src/jobs/bim-zone-sync/bim-zone-store.js';
import {
  BimZoneSyncStep,
  type ZoneSyncLogLine,
} from '../src/jobs/bim-zone-sync/bim-zone-sync.step.js';

/**
 * P2-51 on PostgreSQL, writing as the role `nexus_worker` (so the column grants and the source guard of the spatial
 * tables are part of the test), with the synthetic room reader of the test-only kit. No network and no vendor.
 * The model, its current version, its building and its levels are written by an administrator session, with the
 * keys P2-50 writes them with.
 */

const SOURCE = 'autodesk_forma';
const FILE = 'urn:adsk.wipprod:dm.lineage:synthetic-tower';
const G1 = 'level-guid-ground';
const G2 = 'level-guid-first';

// A square near the project (55.2, 25.0), counter-clockwise, and the same one clockwise.
const SQUARE = [
  [55.2, 25.0],
  [55.2001, 25.0],
  [55.2001, 25.0001],
  [55.2, 25.0001],
  [55.2, 25.0],
];
const SQUARE_CW = [...SQUARE].reverse();

describe.skipIf(testDatabaseAdminUrl === undefined)('P2-51 zone sync (PostgreSQL)', () => {
  let testDb: TestDatabase;
  let admin: pg.Client;
  let db: Database;
  let reader: SyntheticModelZoneReader;
  let lines: ZoneSyncLogLine[];
  let clock: number;
  let projectId: string;
  let buildingId: string;
  let modelId: string;
  let levels: Record<string, string>;
  let versionNo: number;

  const rows = async <T extends pg.QueryResultRow>(text: string, params: unknown[] = []) =>
    (await admin.query<T>(text, params)).rows;
  const one = async (text: string, params: unknown[] = []): Promise<string> =>
    (await admin.query<{ id: string }>(text, params)).rows[0]!.id;

  const context = (options: { remainingMs?: number } = {}): JobRunContext => {
    const controller = new AbortController();
    return {
      signal: controller.signal,
      deadlineAt: clock + 600_000,
      remainingMs: () => options.remainingMs ?? 600_000,
      timedOut: false,
      call: (fn) => fn(controller.signal),
    };
  };

  const run = (
    options: { maxDistanceM?: number; setBudgetWait?: (ms: number) => void } = {},
  ): Promise<BimSourceStepResult> => {
    clock += 15 * 60_000;
    return new BimZoneSyncStep({ reader, log: (line) => lines.push(line), ...options }).run({
      db,
      // The step reads rooms through its own reader; it never uses the model source connector.
      connector: {} as ModelSourceConnector,
      sourceSystem: SOURCE,
      run: context(),
      settings: {} as BimSourceSettings,
      startedAt: new Date(clock),
    });
  };

  interface ZoneRow {
    id: string;
    key: string;
    name: string;
    kind: string | null;
    level: string | null;
    boundary: unknown;
    bim_ref: Record<string, unknown>;
    retired: boolean;
    source_system: string;
    project_id: string;
    updated_at: Date;
  }
  const zones = (): Promise<ZoneRow[]> =>
    rows<ZoneRow>(
      `SELECT z.id, z.external_id AS key, z.name, z.kind, l.model_level_guid AS level, z.boundary, z.bim_ref,
              z.retired_at IS NOT NULL AS retired, z.source_system, z.project_id, z.updated_at
         FROM core.zone z LEFT JOIN core.level l ON l.id = z.level_id
        ORDER BY z.external_id`,
    );
  const zone = async (roomId: string): Promise<ZoneRow | undefined> =>
    (await zones()).find((z) => z.key.endsWith(`:${roomId}`));

  /** A model as P2-50 makes it: the file in the catalogue, the building, its levels, the model, a current version. */
  const addModel = async (
    project: string,
    sourceProject: string,
    file: string,
    guids: readonly string[],
    options: { building?: boolean } = {},
  ) => {
    await admin.query(
      `INSERT INTO bim.source_item (source_project_id, external_id, kind, name, path, file_type, tracked)
       VALUES ($1, $2, 'file', 'Synthetic.rvt', 'Project Files/Synthetic.rvt', 'rvt', true)`,
      [sourceProject, file],
    );
    let building: string | null = null;
    const levelIds: Record<string, string> = {};
    if (options.building !== false) {
      building = await one(
        `INSERT INTO core.building (project_id, name, source_system, external_id)
         VALUES ($1, 'Synthetic tower', 'bim', $2) RETURNING id`,
        [project, file],
      );
      for (const [index, guid] of guids.entries()) {
        levelIds[guid] = await one(
          `INSERT INTO core.level (building_id, name, sort_order, source_system, external_id, model_level_guid)
           VALUES ($1, $2, $3, 'bim', $4, $5) RETURNING id`,
          [building, `Level ${index}`, index, `${file}:${guid}`, guid],
        );
      }
    }
    const model = await one(
      `INSERT INTO bim.model (project_id, building_id, kind, name, source_system, external_id)
       VALUES ($1, $2, 'building', 'Synthetic tower', $3, $4) RETURNING id`,
      [project, building, SOURCE, file],
    );
    return { building, levelIds, model };
  };

  /** Makes `sourceVersionId` the current version of a model. */
  const publish = async (model: string, project: string, sourceVersionId: string, no: number) => {
    await admin.query(
      `UPDATE bim.model_version SET status = 'superseded' WHERE model_id = $1 AND status = 'ready'`,
      [model],
    );
    await admin.query(
      `INSERT INTO bim.model_version (model_id, project_id, version_no, source_version_id, delivery, provider_ref,
                                      status, ready_at)
       VALUES ($1, $2, $3, $4, 'aps_viewable', '{"urn":"dXJuOnRlc3Q","region":"EMEA"}', 'ready', now())`,
      [model, project, no, sourceVersionId],
    );
  };
  const nextVersion = async (): Promise<string> => {
    versionNo += 1;
    const id = `synthetic-version-${versionNo}`;
    await publish(modelId, projectId, id, versionNo);
    return id;
  };

  let sourceProjectId: string;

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
      `TRUNCATE core.zone, bim.model_version, bim.model, core.level, core.building, bim.source_project,
                bim.source_item, bim.source_version, bim.source_view, bim.source_level, bim.floor_plan,
                integration.cursor RESTART IDENTITY CASCADE`,
    );
    reader = new SyntheticModelZoneReader();
    lines = [];
    versionNo = 0;
    projectId = await one(
      `INSERT INTO core.project (name, latitude, longitude) VALUES ($1, 25.0, 55.2) RETURNING id`,
      [`P2-51 project ${Math.random().toString(36).slice(2)}`],
    );
    sourceProjectId = await one(
      `INSERT INTO bim.source_project (source_system, external_id, hub_external_id, name, region, project_id)
       VALUES ($1, 'b.synthetic-project', 'b.synthetic-hub', 'Synthetic project', 'EMEA', $2) RETURNING id`,
      [SOURCE, projectId],
    );
    const made = await addModel(projectId, sourceProjectId, FILE, [G1, G2]);
    buildingId = made.building as string;
    modelId = made.model;
    levels = made.levelIds;
  });

  it('new rooms become zones: the name, number and kind as the model gives them, on the level the model names', async () => {
    const v1 = await nextVersion();
    reader.setZones(v1, [
      {
        externalId: 'r1',
        name: 'Plant room',
        number: 'G.01',
        kind: 'Room',
        levelGuid: G1,
        boundary: { type: 'Polygon', coordinates: [SQUARE_CW] },
      },
      { externalId: 'r2', name: 'Plant room', kind: 'Area', levelGuid: G2 },
      { externalId: 'r3', name: 'Lobby', number: 'G.02', levelGuid: G1 },
    ]);
    const result = await run();
    expect(result).toMatchObject({ read: 3, written: 3, calls: 1 });
    expect(result.cut).toBeUndefined();
    // One read, for the current version, with the project as the catalogue has it.
    expect(reader.calls).toEqual([
      {
        versionExternalId: v1,
        project: {
          externalId: 'b.synthetic-project',
          hubExternalId: 'b.synthetic-hub',
          region: 'EMEA',
        },
      },
    ]);
    const stored = await zones();
    expect(
      stored.map((z) => [z.key, z.name, z.kind, z.level, z.retired, z.source_system, z.project_id]),
    ).toEqual([
      [`${FILE}:r1`, 'Plant room', 'Room', G1, false, 'bim', projectId],
      [`${FILE}:r2`, 'Plant room', 'Area', G2, false, 'bim', projectId],
      [`${FILE}:r3`, 'Lobby', null, G1, false, 'bim', projectId],
    ]);
    expect(stored.map((z) => z.bim_ref)).toEqual([
      { modelId, roomId: 'r1', number: 'G.01' },
      { modelId, roomId: 'r2' },
      { modelId, roomId: 'r3', number: 'G.02' },
    ]);
    // The outline is stored in the ring direction of RFC 7946; a room with none has none.
    expect(stored.map((z) => z.boundary)).toEqual([
      { type: 'Polygon', coordinates: [SQUARE] },
      null,
      null,
    ]);
    expect(lines).toEqual([]);
    void buildingId;
    void levels;
  });

  it('a version is read once: the next runs make no read and write nothing', async () => {
    const v1 = await nextVersion();
    reader.setZones(v1, syntheticRooms(5, [G1, G2]));
    await run();
    const before = await zones();
    expect(await run()).toEqual({ read: 0, written: 0, calls: 0 });
    expect(await run()).toEqual({ read: 0, written: 0, calls: 0 });
    expect(reader.calls).toHaveLength(1);
    expect(await zones()).toEqual(before);
  });

  it('a new version: a renamed room keeps its row, a room that is gone is retired and never deleted, the rest is not written', async () => {
    reader.setZones(await nextVersion(), [
      { externalId: 'r1', name: 'Store', levelGuid: G1 },
      { externalId: 'r2', name: 'Office', levelGuid: G1 },
      { externalId: 'r3', name: 'Lobby', levelGuid: G2 },
    ]);
    await run();
    const before = await zones();

    reader.setZones(await nextVersion(), [
      { externalId: 'r1', name: 'Main store', levelGuid: G2 },
      { externalId: 'r3', name: 'Lobby', levelGuid: G2 },
      { externalId: 'r4', name: 'Kitchen', levelGuid: G1 },
    ]);
    const result = await run();
    expect(result).toMatchObject({ read: 3, written: 3 });
    const after = await zones();
    expect(after.map((z) => [z.key, z.name, z.level, z.retired])).toEqual([
      [`${FILE}:r1`, 'Main store', G2, false],
      [`${FILE}:r2`, 'Office', G1, true],
      [`${FILE}:r3`, 'Lobby', G2, false],
      [`${FILE}:r4`, 'Kitchen', G1, false],
    ]);
    // The same rows: ids are stable, and the room that did not change was not touched.
    expect(after.slice(0, 3).map((z) => z.id)).toEqual(before.map((z) => z.id));
    expect(after[2]!.updated_at).toEqual(before[2]!.updated_at);
    expect(
      (await rows(`SELECT retired_at FROM core.zone WHERE external_id = $1`, [`${FILE}:r2`]))[0]!
        .retired_at,
    ).toEqual(new Date(clock));
  });

  it('a room that comes back is live again on the same row', async () => {
    reader.setZones(await nextVersion(), [{ externalId: 'r1', name: 'Store', levelGuid: G1 }]);
    await run();
    const first = (await zone('r1'))!;
    reader.setZones(await nextVersion(), []);
    await run();
    expect((await zone('r1'))!.retired).toBe(true);
    reader.setZones(await nextVersion(), [{ externalId: 'r1', name: 'Store', levelGuid: G1 }]);
    await run();
    const back = (await zone('r1'))!;
    expect(back.retired).toBe(false);
    expect(back.id).toBe(first.id);
    expect(await zones()).toHaveLength(1);
  });

  it('a room on a level Nexus does not know, or with no level, makes no zone, and one log line says so', async () => {
    reader.setZones(await nextVersion(), [
      { externalId: 'r1', name: 'Store', levelGuid: G1 },
      { externalId: 'r2', name: 'Loft', levelGuid: 'level-guid-nobody-knows' },
      { externalId: 'r3', name: 'Attic', levelGuid: 'level-guid-nobody-knows' },
      { externalId: 'r4', name: 'Yard' },
    ]);
    await run();
    expect((await zones()).map((z) => z.key)).toEqual([`${FILE}:r1`]);
    expect(lines).toEqual([
      { event: 'nexus.bim_zone.not_shown', modelId, reason: 'unknown_level', count: 2 },
      { event: 'nexus.bim_zone.not_shown', modelId, reason: 'no_level', count: 1 },
    ]);
  });

  it('a zone whose room moves to a level Nexus does not know is retired', async () => {
    reader.setZones(await nextVersion(), [{ externalId: 'r1', name: 'Store', levelGuid: G1 }]);
    await run();
    reader.setZones(await nextVersion(), [
      { externalId: 'r1', name: 'Store', levelGuid: 'level-guid-nobody-knows' },
    ]);
    await run();
    expect((await zone('r1'))!.retired).toBe(true);
  });

  it('a model with no rooms: no zones and no error; a version with no room list changes nothing and is asked again', async () => {
    const v1 = await nextVersion();
    reader.setZones(v1, []);
    expect(await run()).toMatchObject({ read: 0, written: 0, calls: 1 });
    expect(await zones()).toEqual([]);
    expect(lines).toEqual([]);
    await run();
    expect(reader.calls).toHaveLength(1);

    reader.setZones(await nextVersion(), [{ externalId: 'r1', name: 'Store', levelGuid: G1 }]);
    await run();
    const v3 = await nextVersion();
    reader.setNothing(v3, 'not_converted');
    lines = [];
    expect(await run()).toMatchObject({ read: 0, written: 0, calls: 1 });
    expect((await zone('r1'))!.retired).toBe(false);
    expect(lines).toEqual([
      { event: 'nexus.bim_zone.not_shown', modelId, reason: 'not_converted' },
    ]);
    // Asked again at the next run, and written once the list is there.
    reader.setZones(v3, []);
    await run();
    expect(reader.calls.filter((c) => c.versionExternalId === v3)).toHaveLength(2);
    expect((await zone('r1'))!.retired).toBe(true);
  });

  it('an outline that is not clean geometry is not stored; the room is still a zone of its floor', async () => {
    reader.setZones(await nextVersion(), [
      {
        externalId: 'r1',
        name: 'Open ring',
        levelGuid: G1,
        boundary: { type: 'Polygon', coordinates: [SQUARE.slice(0, 4)] },
      },
      {
        externalId: 'r2',
        name: 'A point',
        levelGuid: G1,
        boundary: { type: 'Point', coordinates: [55.2, 25.0] },
      },
      {
        externalId: 'r3',
        name: 'With a crs',
        levelGuid: G1,
        boundary: { type: 'Polygon', coordinates: [SQUARE], crs: { type: 'name' } },
      },
      {
        externalId: 'r4',
        name: 'Metres',
        levelGuid: G1,
        boundary: {
          type: 'Polygon',
          coordinates: [
            [
              [500000, 2780000],
              [500010, 2780000],
              [500010, 2780010],
              [500000, 2780000],
            ],
          ],
        },
      },
      {
        externalId: 'r5',
        name: 'Clean',
        levelGuid: G1,
        boundary: { type: 'Polygon', coordinates: [SQUARE] },
      },
    ]);
    await run();
    const stored = await zones();
    expect(stored.map((z) => [z.name, z.boundary === null])).toEqual([
      ['Open ring', true],
      ['A point', true],
      ['With a crs', true],
      ['Metres', true],
      ['Clean', false],
    ]);
    expect(lines.map((l) => [l.reason, l.count]).sort()).toEqual([
      ['boundary_not_a_polygon', 1],
      ['boundary_other_member', 1],
      ['boundary_out_of_range', 1],
      ['boundary_ring_not_closed', 1],
    ]);
  });

  it('an outline too far from the project is not stored, and it is counted in one line for the whole run', async () => {
    // A second model of the same project.
    const other = await addModel(projectId, sourceProjectId, `${FILE}-b`, ['gb']);
    await publish(other.model, projectId, 'synthetic-b-1', 1);
    const far = SQUARE.map(([x, y]) => [(x as number) + 1, y as number]);
    reader.setZones(await nextVersion(), [
      {
        externalId: 'r1',
        name: 'Near',
        levelGuid: G1,
        boundary: { type: 'Polygon', coordinates: [SQUARE] },
      },
      {
        externalId: 'r2',
        name: 'Far',
        levelGuid: G1,
        boundary: { type: 'Polygon', coordinates: [far] },
      },
    ]);
    reader.setZones('synthetic-b-1', [
      {
        externalId: 'r1',
        name: 'Far too',
        levelGuid: 'gb',
        boundary: { type: 'Polygon', coordinates: [far] },
      },
    ]);
    await run();
    expect((await zones()).map((z) => [z.name, z.boundary === null]).sort()).toEqual([
      ['Far too', true],
      ['Far', true],
      ['Near', false],
    ]);
    expect(lines).toEqual([
      { event: 'nexus.bim_zone.not_shown', reason: 'boundary_too_far_from_project', count: 2 },
    ]);

    // A project with no point is not checked.
    await admin.query(`UPDATE core.project SET latitude = NULL, longitude = NULL WHERE id = $1`, [
      projectId,
    ]);
    reader.setZones(await nextVersion(), [
      {
        externalId: 'r2',
        name: 'Far',
        levelGuid: G1,
        boundary: { type: 'Polygon', coordinates: [far] },
      },
    ]);
    await run();
    expect((await zone('r2'))!.boundary).toEqual({ type: 'Polygon', coordinates: [far] });
  });

  it('a list that may be incomplete retires nothing', async () => {
    reader.setZones(await nextVersion(), [
      { externalId: 'r1', name: 'Store', levelGuid: G1 },
      { externalId: 'r2', name: 'Office', levelGuid: G1 },
    ]);
    await run();
    // The source dropped a row it could not read: r2 may be that row.
    reader.setZones(await nextVersion(), [{ externalId: 'r1', name: 'Store', levelGuid: G1 }], 1);
    await run();
    expect((await zone('r2'))!.retired).toBe(false);
    expect(lines).toEqual([
      { event: 'nexus.bim_zone.not_shown', modelId, reason: 'invalid_rows', count: 1 },
      { event: 'nexus.bim_zone.not_shown', modelId, reason: 'retire_skipped', count: 1 },
    ]);
    // A row with no name is counted the same way, and is not stored.
    reader.setZones(await nextVersion(), [{ externalId: 'r9', name: '', levelGuid: G1 }]);
    await run();
    expect((await zones()).map((z) => [z.key, z.retired])).toEqual([
      [`${FILE}:r1`, false],
      [`${FILE}:r2`, false],
    ]);
  });

  it('a read that fails leaves the model as it is and the others go on; a budget refusal cuts the step', async () => {
    const other = await addModel(projectId, sourceProjectId, `${FILE}-b`, ['gb']);
    await publish(other.model, projectId, 'synthetic-b-1', 1);
    const v1 = await nextVersion();
    const ids = [modelId, other.model].sort();
    const first = ids[0] === modelId ? v1 : 'synthetic-b-1';
    const second = ids[0] === modelId ? 'synthetic-b-1' : v1;
    const roomsOf = (version: string) => [
      { externalId: 'r1', name: 'Store', levelGuid: version === v1 ? G1 : 'gb' },
    ];

    // The first model's read fails with a message that must not reach the log.
    const failure = new Error('secret-token-in-a-message');
    failure.name = 'AutodeskRequestError';
    reader.fail(first, failure);
    reader.setZones(second, roomsOf(second));
    const result = await run();
    expect(result).toMatchObject({ read: 1, written: 1 });
    expect(result.cut).toBeUndefined();
    expect(JSON.stringify(lines)).not.toContain('secret');
    expect(lines).toEqual([
      { event: 'nexus.bim_zone.read_failed', modelId: ids[0], reason: 'AutodeskRequestError' },
    ]);
    expect(await zones()).toHaveLength(1);

    // The budget refuses: the step is cut, and the model is read at a later run.
    reader.fail(first, new RequestBudgetExceededError('derivative', 'per_minute', clock + 60_000));
    const waits: number[] = [];
    const cut = await run({ setBudgetWait: (ms) => waits.push(ms) });
    expect(cut.cut).toBe(true);
    expect(cut.written).toBe(0);
    expect(waits).toEqual([60_000]);
    reader.setZones(first, roomsOf(first));
    expect(await run()).toMatchObject({ read: 1, written: 1 });
    expect(await zones()).toHaveLength(2);
  });

  it('the zones of a retired level or building are retired at the next run, and in the level writer own transaction', async () => {
    reader.setZones(await nextVersion(), [
      { externalId: 'r1', name: 'Store', levelGuid: G1 },
      { externalId: 'r2', name: 'Office', levelGuid: G2 },
    ]);
    await run();

    // The net: a level retired by somebody who did not retire its zones.
    await admin.query(`UPDATE core.level SET retired_at = now() WHERE id = $1`, [levels[G1]]);
    expect(await run()).toMatchObject({ written: 1, calls: 0 });
    expect((await zones()).map((z) => [z.key, z.retired])).toEqual([
      [`${FILE}:r1`, true],
      [`${FILE}:r2`, false],
    ]);

    // The helper for the level writer, as the worker, in one transaction.
    const retired = await db
      .transaction()
      .execute((trx) => retireZonesOfLevels(trx, [levels[G2] as string], new Date(clock)));
    expect(retired).toBe(1);
    expect((await zone('r2'))!.retired).toBe(true);
    expect(
      await db.transaction().execute((trx) => retireZonesOfLevels(trx, [], new Date(clock))),
    ).toBe(0);

    // A retired building: its model has no live building, so it is skipped and counted.
    await admin.query(`UPDATE core.building SET retired_at = now() WHERE id = $1`, [buildingId]);
    lines = [];
    await nextVersion();
    expect(await run()).toMatchObject({ read: 0, calls: 0 });
    expect(lines).toEqual([{ event: 'nexus.bim_zone.not_shown', reason: 'no_building', count: 1 }]);
  });

  it('a model with no building yet is skipped and counted; a model of another source system is not read', async () => {
    const pending = await addModel(projectId, sourceProjectId, `${FILE}-pending`, [], {
      building: false,
    });
    await publish(pending.model, projectId, 'synthetic-pending-1', 1);
    // The same file key under the source system `bim` is another model: not this source's.
    await admin.query(
      `INSERT INTO bim.model (project_id, kind, name, source_system, external_id) VALUES ($1, 'building', 'Other', 'bim', $2)`,
      [projectId, `${FILE}-other`],
    );
    reader.setZones(await nextVersion(), [{ externalId: 'r1', name: 'Store', levelGuid: G1 }]);
    await run();
    expect(reader.calls.map((c) => c.versionExternalId)).toEqual(['synthetic-version-1']);
    expect(lines).toEqual([{ event: 'nexus.bim_zone.not_shown', reason: 'no_building', count: 1 }]);
  });

  it('a room key stored under another project is left as it is', async () => {
    const elsewhere = await one(
      `INSERT INTO core.project (name) VALUES ('P2-51 elsewhere') RETURNING id`,
    );
    await admin.query(
      `INSERT INTO core.zone (project_id, name, source_system, external_id) VALUES ($1, 'Old', 'bim', $2)`,
      [elsewhere, `${FILE}:r1`],
    );
    reader.setZones(await nextVersion(), [
      { externalId: 'r1', name: 'Store', levelGuid: G1 },
      { externalId: 'r2', name: 'Office', levelGuid: G1 },
    ]);
    await run();
    expect((await zones()).map((z) => [z.key, z.name, z.project_id])).toEqual([
      [`${FILE}:r1`, 'Old', elsewhere],
      [`${FILE}:r2`, 'Office', projectId],
    ]);
    expect(lines).toEqual([
      { event: 'nexus.bim_zone.not_shown', modelId, reason: 'other_project', count: 1 },
    ]);
  });

  it('2,000 rooms with outlines are written in one run, and a second version that changes nothing writes nothing', async () => {
    reader.setZones(await nextVersion(), syntheticRooms(2000, [G1, G2], { boundaries: true }));
    expect(await run()).toMatchObject({ read: 2000, written: 2000, calls: 1 });
    expect(
      (
        await rows(
          `SELECT count(*)::int AS n FROM core.zone WHERE retired_at IS NULL AND boundary IS NOT NULL`,
        )
      )[0]!.n,
    ).toBe(2000);
    reader.setZones(await nextVersion(), syntheticRooms(2000, [G1, G2], { boundaries: true }));
    expect(await run()).toMatchObject({ read: 2000, written: 0, calls: 1 });
    expect(lines).toEqual([]);
  });

  it('the cursor forgets a model that is gone', async () => {
    reader.setZones(await nextVersion(), []);
    await run();
    const cursor = async () =>
      (
        await rows<{ value: { done: Record<string, string> } }>(
          `SELECT value FROM integration.cursor WHERE job = 'bim-zone-sync'`,
        )
      )[0]?.value;
    expect(await cursor()).toEqual({ done: { [modelId]: 'synthetic-version-1' } });
    await admin.query(`UPDATE bim.model SET retired_at = now() WHERE id = $1`, [modelId]);
    await run();
    expect(await cursor()).toEqual({ done: {} });
  });
});
