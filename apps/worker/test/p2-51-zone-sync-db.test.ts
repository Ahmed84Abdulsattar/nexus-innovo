import { RequestBudgetExceededError, type ModelSourceConnector } from '@nexus/connectors-core';
import { SyntheticModelZoneReader, syntheticRooms } from '@nexus/connectors-core/testing';
import { createDatabase, type Database } from '@nexus/db';
import { createTestDatabase, testDatabaseAdminUrl, type TestDatabase } from '@nexus/db/testing';
import { syncNotShownItemSchema, type SyncNotShownItem } from '@nexus/shared';
import {
  InsertQueryNode,
  type KyselyPlugin,
  type PluginTransformQueryArgs,
  type PluginTransformResultArgs,
  type QueryResult,
  type RootOperationNode,
  type UnknownRow,
} from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { JobRunContext } from '../src/common/job-runner.js';
import type { BimSourceSettings } from '../src/jobs/bim-source-sync/bim-source-settings.js';
import type { BimSourceStepResult } from '../src/jobs/bim-source-sync/bim-source-steps.js';
import {
  BimZoneStore,
  RETIRE_NET,
  retireZonesOfLevels,
  storedZonesByKeyQuery,
  storedZonesOfModelQuery,
  ZONE_KEY_LOOKUP_CHUNK,
} from '../src/jobs/bim-zone-sync/bim-zone-store.js';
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

  /**
   * One run of the step, 15 minutes after the last (or `afterMs`). `budgetWaits` gets the wait each read was
   * given, as the job's `callOptions` would set it on the connector.
   */
  const run = (
    options: {
      maxDistanceM?: number;
      budgetWaits?: number[];
      baseTimeouts?: number[];
      afterMs?: number;
      /** Another database (a wrapper that fails a write) and another run context. */
      database?: Database;
      runContext?: JobRunContext;
    } = {},
  ): Promise<BimSourceStepResult> => {
    const { budgetWaits, baseTimeouts, afterMs, database, runContext, ...stepOptions } = options;
    clock += afterMs ?? 15 * 60_000;
    return new BimZoneSyncStep({ reader, log: (line) => lines.push(line), ...stepOptions }).run({
      db: database ?? db,
      // The step reads rooms through its own reader; it never uses the model source connector.
      connector: {} as ModelSourceConnector,
      sourceSystem: SOURCE,
      run: runContext ?? context(),
      settings: {} as BimSourceSettings,
      startedAt: new Date(clock),
      callOptions: (baseTimeoutMs = 30_000) => {
        budgetWaits?.push(60_000);
        baseTimeouts?.push(baseTimeoutMs);
        return { timeoutMs: baseTimeoutMs + 60_000, budgetWaitMs: 60_000 };
      },
    });
  };
  const DAY = 24 * 60 * 60_000;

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

  it('a model with no rooms: no zones and no error; a version with no room list changes nothing and is asked again a day later', async () => {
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
    // Not asked again at the next run, but a day after the last try, and written once the list is there.
    reader.setZones(v3, []);
    expect(await run()).toMatchObject({ calls: 0 });
    expect(reader.calls.filter((c) => c.versionExternalId === v3)).toHaveLength(1);
    await run({ afterMs: DAY });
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

    // A project with no point stores no outline at all, near or far (Q643): one line a run counts them.
    await admin.query(`UPDATE core.project SET latitude = NULL, longitude = NULL WHERE id = $1`, [
      projectId,
    ]);
    lines = [];
    await run();
    expect((await zones()).map((z) => [z.name, z.boundary === null]).sort()).toEqual([
      ['Far too', true],
      ['Far', true],
      ['Near', true],
    ]);
    expect(lines).toEqual([
      { event: 'nexus.bim_zone.not_shown', reason: 'boundary_no_project_point', count: 3 },
    ]);
  });

  it('Q704: what is not shown goes to integration health, one counted line per project and reason, at every run, also when nothing is read', async () => {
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
      {
        externalId: 'r3',
        name: 'Open ring',
        levelGuid: G1,
        boundary: { type: 'Polygon', coordinates: [SQUARE.slice(0, 4)] },
      },
      { externalId: 'r4', name: 'Nowhere', levelGuid: 'level-guid-unknown' },
      { externalId: 'r5', name: 'No level', levelGuid: '' },
    ]);
    const byReason = (items: readonly SyncNotShownItem[] | undefined) =>
      [...(items ?? [])].sort((a, b) => (a.reason < b.reason ? -1 : a.reason > b.reason ? 1 : 0));
    const expected: SyncNotShownItem[] = [
      { kind: 'zone', projectId, name: null, reason: 'geometry_invalid', count: 1 },
      { kind: 'zone', projectId, name: null, reason: 'too_far_from_project', count: 1 },
      { kind: 'zone', projectId, name: null, reason: 'unknown_level', count: 2 },
    ];
    const first = await run();
    expect(byReason(first.notShown)).toEqual(expected);
    for (const item of first.notShown!) {
      expect(syncNotShownItemSchema.safeParse(item).success).toBe(true);
    }
    // The next run reads nothing, and the list is the same: it is the whole current picture.
    const second = await run();
    expect(second).toMatchObject({ read: 0, calls: 0 });
    expect(byReason(second.notShown)).toEqual(expected);
    // A new version whose rooms are all shown: no line.
    reader.setZones(await nextVersion(), [
      {
        externalId: 'r1',
        name: 'Near',
        levelGuid: G1,
        boundary: { type: 'Polygon', coordinates: [SQUARE] },
      },
    ]);
    const third = await run();
    expect(third.notShown).toBeUndefined();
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

    // A day later, the budget refuses: the step is cut, and the model is read at the next run, with no back-off.
    reader.fail(first, new RequestBudgetExceededError('derivative', 'per_minute', clock + 60_000));
    const waits: number[] = [];
    const cut = await run({ budgetWaits: waits, afterMs: DAY });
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

    // The net: a level retired by somebody who did not retire its zones. The levels changed, so the version is
    // read again; its room on that level is already retired.
    await admin.query(`UPDATE core.level SET retired_at = now() WHERE id = $1`, [levels[G1]]);
    expect(await run()).toMatchObject({ written: 1, calls: 1 });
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

  it('the cursor holds the version and the hash of its inputs, and forgets a model that is gone', async () => {
    reader.setZones(await nextVersion(), []);
    await run();
    const cursor = async () =>
      (
        await rows<{ value: unknown }>(
          `SELECT value FROM integration.cursor WHERE job = 'bim-zone-sync'`,
        )
      )[0]?.value;
    expect(await cursor()).toEqual({
      done: { [modelId]: { v: 'synthetic-version-1', h: expect.stringMatching(/^[\w-]{22}$/) } },
      tried: {},
    });
    await admin.query(`UPDATE bim.model SET retired_at = now() WHERE id = $1`, [modelId]);
    await run();
    expect(await cursor()).toEqual({ done: {}, tried: {} });
  });

  it('a cursor of another shape is read as empty: every model is read again', async () => {
    reader.setZones(await nextVersion(), []);
    await admin.query(
      `INSERT INTO integration.cursor (source_system, job, value) VALUES ($1, 'bim-zone-sync', $2)`,
      [
        SOURCE,
        JSON.stringify({
          done: { [modelId]: 'synthetic-version-1' },
          tried: { [modelId]: { v: 1 } },
        }),
      ],
    );
    expect(await run()).toMatchObject({ calls: 1 });
  });
  describe('the same version is read again when its inputs change, and only then (review H1)', () => {
    it('levels that arrive after the first read: the zones appear at the next run', async () => {
      const v1 = await nextVersion();
      reader.setZones(v1, [
        { externalId: 'r1', name: 'Store', levelGuid: G1 },
        { externalId: 'r2', name: 'Roof plant', levelGuid: 'level-guid-roof' },
      ]);
      await run();
      expect((await zones()).map((z) => z.key)).toEqual([`${FILE}:r1`]);

      // P2-50 writes the roof level later, for the same version.
      await admin.query(
        `INSERT INTO core.level (building_id, name, sort_order, source_system, external_id, model_level_guid)
         VALUES ($1, 'Roof', 9, 'bim', $2, 'level-guid-roof')`,
        [buildingId, `${FILE}:level-guid-roof`],
      );
      expect(await run()).toMatchObject({ read: 2, written: 1, calls: 1 });
      expect((await zones()).map((z) => [z.key, z.level, z.retired])).toEqual([
        [`${FILE}:r1`, G1, false],
        [`${FILE}:r2`, 'level-guid-roof', false],
      ]);
      // Nothing changes: no read.
      expect(await run()).toEqual({ read: 0, written: 0, calls: 0 });
      expect(reader.calls.map((c) => c.versionExternalId)).toEqual([v1, v1]);
    });

    it('a level retired then revived: its zones are retired, then live again on the same rows', async () => {
      const v1 = await nextVersion();
      reader.setZones(v1, [
        { externalId: 'r1', name: 'Store', levelGuid: G1 },
        { externalId: 'r2', name: 'Office', levelGuid: G2 },
      ]);
      await run();
      const first = (await zone('r1'))!;

      await admin.query(`UPDATE core.level SET retired_at = now() WHERE id = $1`, [levels[G1]]);
      await run();
      expect((await zone('r1'))!.retired).toBe(true);

      await admin.query(`UPDATE core.level SET retired_at = NULL WHERE id = $1`, [levels[G1]]);
      expect(await run()).toMatchObject({ written: 1, calls: 1 });
      const back = (await zone('r1'))!;
      expect([back.id, back.retired, back.level]).toEqual([first.id, false, G1]);
      expect((await zone('r2'))!.retired).toBe(false);
      expect(await run()).toMatchObject({ calls: 0 });
      expect(reader.calls).toHaveLength(3);
    });

    it('the project point moves: far outlines are checked again', async () => {
      const far = SQUARE.map(([x, y]) => [(x as number) + 1, y as number]);
      reader.setZones(await nextVersion(), [
        {
          externalId: 'r1',
          name: 'Far',
          levelGuid: G1,
          boundary: { type: 'Polygon', coordinates: [far] },
        },
      ]);
      await run();
      expect((await zone('r1'))!.boundary).toBeNull();

      // The project's point was wrong; it is put where the model is.
      await admin.query(`UPDATE core.project SET longitude = 56.2 WHERE id = $1`, [projectId]);
      expect(await run()).toMatchObject({ written: 1, calls: 1 });
      expect((await zone('r1'))!.boundary).toEqual({ type: 'Polygon', coordinates: [far] });
      expect(await run()).toMatchObject({ calls: 0 });
    });

    it('nothing changes: no second read, however many runs', async () => {
      reader.setZones(await nextVersion(), syntheticRooms(3, [G1, G2]));
      await run();
      // A level of another building, and a level of this one with no model id, are not inputs.
      const other = await one(
        `INSERT INTO core.building (project_id, name, source_system, external_id)
         VALUES ($1, 'Elsewhere', 'bim', 'file-elsewhere') RETURNING id`,
        [projectId],
      );
      await admin.query(
        `INSERT INTO core.level (building_id, name, sort_order, source_system, external_id, model_level_guid)
         VALUES ($1, 'Other', 0, 'bim', 'file-elsewhere:g', 'g')`,
        [other],
      );
      for (let i = 0; i < 3; i++) expect(await run()).toEqual({ read: 0, written: 0, calls: 0 });
      expect(reader.calls).toHaveLength(1);
    });
  });

  it('a model whose write fails is logged and tried again a day later; the models after it are still synced (review M1)', async () => {
    const b = await addModel(projectId, sourceProjectId, `${FILE}-b`, ['gb']);
    const c = await addModel(projectId, sourceProjectId, `${FILE}-c`, ['gc']);
    await nextVersion();
    await publish(b.model, projectId, 'synthetic-b-1', 1);
    await publish(c.model, projectId, 'synthetic-c-1', 1);
    const versionOf = new Map([
      [modelId, ['synthetic-version-1', G1]],
      [b.model, ['synthetic-b-1', 'gb']],
      [c.model, ['synthetic-c-1', 'gc']],
    ]);
    for (const [version, guid] of versionOf.values()) {
      reader.setZones(version!, [{ externalId: 'r1', name: 'Store', levelGuid: guid! }]);
    }
    // The models are read in the order of their ids: the second one's write fails.
    const order = [modelId, b.model, c.model].sort();
    const failing = order[1]!;
    await admin.query(`
      CREATE FUNCTION p2_51_test_fail_zone() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.bim_ref ->> 'modelId' = '${failing}' THEN RAISE EXCEPTION 'a detail of the database'; END IF;
        RETURN NEW;
      END $$`);
    await admin.query(
      `CREATE TRIGGER fail_zone BEFORE INSERT ON core.zone FOR EACH ROW EXECUTE FUNCTION p2_51_test_fail_zone()`,
    );
    try {
      const result = await run();
      expect(result).toMatchObject({ read: 3, written: 2, calls: 3 });
      expect(result.cut).toBeUndefined();
      expect(lines).toEqual([
        { event: 'nexus.bim_zone.write_failed', modelId: failing, reason: expect.any(String) },
      ]);
      expect(JSON.stringify(lines)).not.toContain('detail');
      const stored = await rows<{ model: string }>(
        `SELECT bim_ref ->> 'modelId' AS model FROM core.zone ORDER BY bim_ref ->> 'modelId' COLLATE "C"`,
      );
      expect(stored.map((r) => r.model)).toEqual([order[0], order[2]]);
      // Not tried again at the next run.
      expect(await run()).toMatchObject({ calls: 0 });
    } finally {
      await admin.query(`DROP TRIGGER fail_zone ON core.zone`);
      await admin.query(`DROP FUNCTION p2_51_test_fail_zone()`);
    }
    // A day later, it is.
    expect(await run({ afterMs: DAY })).toMatchObject({ written: 1, calls: 1 });
    expect(await zones()).toHaveLength(3);
  });

  describe('a read that stores nothing backs off for a day; a budget refusal does not (review M2)', () => {
    const cases: [string, (version: string) => void][] = [
      ['a read that fails', (v) => reader.fail(v, new Error('down'))],
      ['no room list', (v) => reader.setNothing(v, 'not_converted')],
      ['too many rooms', (v) => reader.setZones(v, syntheticRooms(20_001, [G1]))],
      [
        'too many outline positions',
        (v) => {
          // 1,001 rooms of 2,000 positions each: one ring, shared, so the test holds little memory.
          const ring = Array.from({ length: 2000 }, (_, i) => [55.2 + i * 1e-7, 25.0]);
          reader.setZones(
            v,
            Array.from({ length: 1001 }, (_, i) => ({
              externalId: `big-${i}`,
              name: `Big ${i}`,
              levelGuid: G1,
              boundary: { type: 'Polygon', coordinates: [ring] },
            })),
          );
        },
      ],
    ];
    for (const [what, make] of cases) {
      it(what, async () => {
        const v1 = await nextVersion();
        make(v1);
        expect(await run()).toMatchObject({ written: 0, calls: 1 });
        expect(await run()).toMatchObject({ calls: 0 });
        expect(await run({ afterMs: DAY - 30 * 60_000 })).toMatchObject({ calls: 0 });
        reader.setZones(v1, [{ externalId: 'r1', name: 'Store', levelGuid: G1 }]);
        expect(await run({ afterMs: 30 * 60_000 })).toMatchObject({ written: 1, calls: 1 });
        // A new version is read at once, whatever the last try.
        const v2 = await nextVersion();
        make(v2);
        await run();
        const v3 = await nextVersion();
        reader.setZones(v3, []);
        expect(await run()).toMatchObject({ written: 1, calls: 1 });
        expect((await zone('r1'))!.retired).toBe(true);
      });
    }

    it('a budget refusal', async () => {
      const v1 = await nextVersion();
      reader.fail(v1, new RequestBudgetExceededError('derivative', 'per_minute', clock + 60_000));
      expect(await run()).toMatchObject({ cut: true, calls: 0 });
      reader.setZones(v1, [{ externalId: 'r1', name: 'Store', levelGuid: G1 }]);
      expect(await run()).toMatchObject({ written: 1, calls: 1 });
    });
  });

  it('the net retires the zones of a retired model and of a retired project (review L3)', async () => {
    const b = await addModel(projectId, sourceProjectId, `${FILE}-b`, ['gb']);
    reader.setZones(await nextVersion(), [{ externalId: 'r1', name: 'Store', levelGuid: G1 }]);
    await publish(b.model, projectId, 'synthetic-b-1', 1);
    reader.setZones('synthetic-b-1', [{ externalId: 'r1', name: 'Store', levelGuid: 'gb' }]);
    await run();
    const live = async () =>
      (
        await rows<{ key: string }>(
          `SELECT external_id AS key FROM core.zone WHERE retired_at IS NULL ORDER BY external_id COLLATE "C"`,
        )
      ).map((r) => r.key);
    expect(await live()).toEqual([`${FILE}-b:r1`, `${FILE}:r1`]);

    // A retired model, its building and levels still live.
    await admin.query(`UPDATE bim.model SET retired_at = now() WHERE id = $1`, [b.model]);
    expect(await run()).toMatchObject({ written: 1, calls: 0 });
    expect(await live()).toEqual([`${FILE}:r1`]);

    // A retired project.
    await admin.query(`UPDATE core.project SET retired_at = now() WHERE id = $1`, [projectId]);
    expect(await run()).toMatchObject({ written: 1, calls: 0 });
    expect(await live()).toEqual([]);
    expect(await zones()).toHaveLength(2);
  });

  it('a reader sets its own read time limit; 60 s when it sets none', async () => {
    const timeouts: number[] = [];
    reader.setZones(await nextVersion(), []);
    await run({ baseTimeouts: timeouts });
    reader.readTimeoutMs = 5000;
    reader.setZones(await nextVersion(), []);
    await run({ baseTimeouts: timeouts });
    expect(timeouts).toEqual([60_000, 5000]);
  });

  it('at scale (100,000 zones on the levels of 100 models over 50 projects) the read of a model and the retire net use indexes, never a scan of core.zone, and the net retires exactly the orphans', async () => {
    const tag = Math.random().toString(36).slice(2);
    await admin.query(
      `INSERT INTO core.project (name, latitude, longitude)
       SELECT 'P2-51 scale ' || g || ' ' || $1, 25.0, 55.2 FROM generate_series(1, 50) g`,
      [tag],
    );
    // 100 models as P2-50 writes them: a building (key: the file) with 10 levels, and the model row. Model m is in
    // the scale project number m % 50 + 1, so models 10 and 60 share a project.
    await admin.query(
      `INSERT INTO core.building (project_id, name, source_system, external_id)
       SELECT p.id, 'Scale tower ' || m, 'bim', 'scale-file-' || m
         FROM generate_series(0, 99) m
         JOIN (SELECT id, row_number() OVER (ORDER BY id) AS n FROM core.project WHERE name LIKE 'P2-51 scale %') p
           ON p.n = m % 50 + 1`,
    );
    await admin.query(
      `INSERT INTO core.level (building_id, name, sort_order, source_system, external_id, model_level_guid)
       SELECT b.id, 'Level ' || k, k, 'bim', b.external_id || ':lv' || k, 'lv' || k
         FROM core.building b CROSS JOIN generate_series(0, 9) k
        WHERE b.external_id LIKE 'scale-file-%'`,
    );
    await admin.query(
      `INSERT INTO bim.model (project_id, building_id, kind, name, source_system, external_id)
       SELECT project_id, id, 'building', name, $1, external_id FROM core.building WHERE external_id LIKE 'scale-file-%'`,
      [SOURCE],
    );
    // 1,000 rooms per model, room g on level g % 10, every seventh one retired already. A model's rooms are
    // written together, as the sync writes them.
    await admin.query(
      `INSERT INTO core.zone (project_id, level_id, name, source_system, external_id, bim_ref, retired_at)
       SELECT m.project_id, l.id, 'Room ' || g, 'bim', m.external_id || ':r' || g,
              jsonb_build_object('modelId', m.id::text, 'roomId', 'r' || g),
              CASE WHEN g % 7 = 0 THEN now() END
         FROM generate_series(1, 100000) g
         JOIN bim.model m ON m.external_id = 'scale-file-' || ((g - 1) / 1000)
         JOIN core.level l ON l.building_id = m.building_id AND l.model_level_guid = 'lv' || (g % 10)
        ORDER BY g`,
    );
    await admin.query(`ANALYZE core.zone, core.project, core.level, core.building, bim.model`);
    expect(
      (
        await rows<{ n: number }>(
          `SELECT count(*)::int AS n FROM core.zone WHERE external_id LIKE 'scale-file-%'`,
        )
      )[0]!.n,
    ).toBe(100_000);

    // The orphans: three levels of model 5, model 7 (its building and levels still live), and the project of
    // models 10 and 60.
    await admin.query(
      `UPDATE core.level SET retired_at = now()
        WHERE external_id IN ('scale-file-5:lv1', 'scale-file-5:lv2', 'scale-file-5:lv3')`,
    );
    await admin.query(`UPDATE bim.model SET retired_at = now() WHERE external_id = 'scale-file-7'`);
    await admin.query(
      `UPDATE core.project SET retired_at = now()
        WHERE id = (SELECT project_id FROM bim.model WHERE external_id = 'scale-file-10')`,
    );
    expect(
      await rows(
        `SELECT 1 FROM bim.model a JOIN bim.model b ON b.project_id = a.project_id
          WHERE a.external_id = 'scale-file-10' AND b.external_id = 'scale-file-60'`,
      ),
    ).toHaveLength(1);
    await admin.query(`ANALYZE core.zone, core.project, core.level, core.building, bim.model`);

    interface PlanNode {
      'Node Type': string;
      'Relation Name'?: string;
      'Index Name'?: string;
      Plans?: PlanNode[];
    }
    /** Every scan of the plan: the node type, the table and the index. */
    const scans = async (compiled: { sql: string; parameters: readonly unknown[] }) => {
      const plan = (
        await admin.query<{ 'QUERY PLAN': unknown }>(`EXPLAIN (FORMAT JSON) ${compiled.sql}`, [
          ...compiled.parameters,
        ])
      ).rows[0]!['QUERY PLAN'] as { Plan: PlanNode }[];
      const found: string[] = [];
      const walk = (node: PlanNode): void => {
        if (node['Relation Name'] !== undefined || node['Index Name'] !== undefined) {
          found.push(
            `${node['Node Type']} ${node['Relation Name'] ?? ''} ${node['Index Name'] ?? ''}`.trim(),
          );
        }
        for (const child of node.Plans ?? []) walk(child);
      };
      walk(plan[0]!.Plan);
      return found;
    };
    const noZoneScan = (what: string, found: string[]) =>
      expect(
        found.filter((s) => /^Seq Scan zone\b/.test(s)),
        `${what}: ${found.join('; ')}`,
      ).toEqual([]);

    const someModel = (
      await rows<{ model: string; project: string }>(
        `SELECT id AS model, project_id AS project FROM bim.model WHERE external_id = 'scale-file-1'`,
      )
    )[0]!;
    // A read of that model: its zones, and the keys that are not among them, a chunk at a time.
    const ofModel = await scans(
      storedZonesOfModelQuery(db, { id: someModel.model, projectId: someModel.project }).compile(),
    );
    noZoneScan('the zones of a model', ofModel);
    expect(ofModel.join('; ')).toContain('zone_bim_model_idx');
    const keys = Array.from(
      { length: ZONE_KEY_LOOKUP_CHUNK },
      (_, i) => `scale-file-2:r${2001 + i}`,
    );
    noZoneScan('the zones under keys', await scans(storedZonesByKeyQuery(db, keys).compile()));

    // What the net runs at every run: the retired parents that still have a live zone.
    for (const part of RETIRE_NET) {
      noZoneScan(`the net's ${part.reason} part`, await scans(part.find.compile(db)));
    }
    // The net, as the worker: the live zones of those levels (257 of 300), of model 7 (858) and of the two models
    // of the retired project (1,714). Then nothing is left to retire, and the next run only probes.
    const store = new BimZoneStore(db, SOURCE);
    const started = Date.now();
    expect(await store.retireOrphans(new Date(clock))).toBe(257 + 858 + 1714);
    expect(Date.now() - started).toBeLessThan(5000);
    expect(await store.retireOrphans(new Date(clock))).toBe(0);
    for (const part of RETIRE_NET) {
      expect((await part.find.execute(db)).rows, `the ${part.reason} part after the net`).toEqual(
        [],
      );
    }
    expect(
      (
        await rows<{ n: number }>(
          `SELECT count(*)::int AS n FROM core.zone WHERE external_id LIKE 'scale-file-%' AND retired_at IS NULL`,
        )
      )[0]!.n,
    ).toBe(100_000 - Math.floor(100_000 / 7) - (257 + 858 + 1714));
  }, 180_000);

  describe('a cursor that cannot be saved', () => {
    /** The worker's database, but every write of `integration.cursor` is refused. */
    class RefuseCursorWrite implements KyselyPlugin {
      transformQuery(args: PluginTransformQueryArgs): RootOperationNode {
        const into = InsertQueryNode.is(args.node) ? args.node.into?.table : undefined;
        if (into?.schema?.name === 'integration' && into.identifier.name === 'cursor') {
          const error = new Error('the cursor write is refused');
          error.name = 'CursorWriteRefused';
          throw error;
        }
        return args.node;
      }
      transformResult(args: PluginTransformResultArgs): Promise<QueryResult<UnknownRow>> {
        return Promise.resolve(args.result);
      }
    }
    const failing = (): Database => db.withPlugin(new RefuseCursorWrite());
    const SAVE_FAILED = {
      event: 'nexus.bim_zone.cursor_save_failed',
      reason: 'CursorWriteRefused',
    };

    it('after a run that went well: the run throws the save error, and one line says so', async () => {
      reader.setZones(await nextVersion(), [{ externalId: 'r1', name: 'Store', levelGuid: G1 }]);
      await expect(run({ database: failing() })).rejects.toThrow('the cursor write is refused');
      expect(lines).toEqual([SAVE_FAILED]);
      // The zones were written in their own transaction; only the memory of the read is lost, so the version is
      // read again at the next run, and writes nothing.
      expect((await zones()).map((z) => [z.key, z.retired])).toEqual([[`${FILE}:r1`, false]]);
      expect(await run()).toMatchObject({ written: 0, calls: 1 });
      expect(reader.calls).toHaveLength(2);
    });

    it('after a run whose loop threw: the ORIGINAL error is thrown, and the save failure is still logged', async () => {
      const other = await addModel(projectId, sourceProjectId, `${FILE}-b`, ['gb']);
      reader.setZones(await nextVersion(), [{ externalId: 'r1', name: 'Store', levelGuid: G1 }]);
      await publish(other.model, projectId, 'synthetic-b-1', 1);
      reader.setZones('synthetic-b-1', [{ externalId: 'r1', name: 'Store', levelGuid: 'gb' }]);

      // The run's time ends right after the second model's rooms are read: the read of its stored zones then
      // throws (the store's transactions check the run's signal first), and the loop with it.
      const controller = new AbortController();
      let timedOut = false;
      const runContext: JobRunContext = {
        signal: controller.signal,
        deadlineAt: clock + 600_000,
        remainingMs: () => 600_000,
        get timedOut() {
          return timedOut;
        },
        call: (fn) => fn(controller.signal),
      };
      const readZones = reader.readZones.bind(reader);
      let reads = 0;
      reader.readZones = async (version, options) => {
        const answer = await readZones(version, options);
        reads += 1;
        if (reads === 2) {
          timedOut = true;
          controller.abort(new Error('the original error: the run time is over'));
        }
        return answer;
      };
      // The first model was done, so the cursor changed and a save is tried (the run timed out, it was not
      // cancelled); the save fails too.
      await expect(run({ database: failing(), runContext })).rejects.toThrow(
        'the original error: the run time is over',
      );
      expect(reads).toBe(2);
      expect(lines).toEqual([SAVE_FAILED]);
      expect(await zones()).toHaveLength(1);
    });
  });
});
