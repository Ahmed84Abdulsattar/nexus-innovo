import type {
  ListModelProjectsOptions,
  ModelViewableRefSource,
  SourceModelProjectPage,
} from '@nexus/connectors-core';
import {
  AutodeskShapedTree,
  SyntheticModelShapeReader,
  SyntheticModelSourceConnector,
  SyntheticModelZoneReader,
  type SyntheticVersionDetail,
} from '@nexus/connectors-core/testing';
import { createDatabase, type Database } from '@nexus/db';
import { createTestDatabase, testDatabaseAdminUrl, type TestDatabase } from '@nexus/db/testing';
import { SYNC_NOT_SHOWN_MAX, syncRunDetailsSchema, type SyncNotShownItem } from '@nexus/shared';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { JobRunContext } from '../src/common/job-runner.js';
import {
  MODEL_LINK_TRACK_STEP_NAME,
  MODEL_TRACK_STEP_NAME,
} from '../src/jobs/bim-model-sync/link-track-step.js';
import {
  MODEL_SYNC_RETRY_MS,
  MODEL_SYNC_STEP_NAME,
  type ModelSyncSummary,
} from '../src/jobs/bim-model-sync/model-sync-step.js';
import { createBimSourceSyncSteps } from '../src/jobs/bim-source-sync/bim-source-sync-steps.factory.js';
import {
  cutNotShown,
  runBimSourceSync,
  sortNotShown,
  type BimSourceSyncMemory,
  type BimSourceSyncOutcome,
} from '../src/jobs/bim-source-sync/bim-source-sync.js';
import { LEVELS_PLANS_STEP_NAME } from '../src/jobs/bim-source-sync/levels-plans-step.js';
import {
  BIM_SHAPE_FILL_STEP,
  SHAPE_STEP_RUNS_AFTER,
  withShapeStep,
} from '../src/jobs/bim-shape-fill/bim-shape-fill.step.js';
import { BIM_ZONE_SYNC_STEP } from '../src/jobs/bim-zone-sync/bim-zone-sync.step.js';

/**
 * P2-50 on PostgreSQL, as the role `nexus_worker`: the automatic model sync, as the production list of steps runs
 * inside `bim-source-sync` (`createBimSourceSyncSteps`: link and track before the walks, track after them, then
 * P2-39's levels and plans, then the model sync), against the synthetic tree of the test kit. Nothing names a real
 * project: every name and code is made up.
 */

const SOURCE = 'autodesk_forma';
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

const G = { b1: 'lvl-b1', l00: 'lvl-00', l01: 'lvl-01', roof: 'lvl-roof' };
const V = { threeD: 'view-3d', sheet00: 'sheet-a100', sheet01: 'sheet-a101' };

/** A converted model: three floors and a roof, plans for two floors. `unit`: the unit the source states, if any. */
const tower = (unit?: string): SyntheticVersionDetail => ({
  derivativeState: 'success',
  converted: true,
  views: [
    { externalId: V.threeD, name: '{3D}', dimension: '3d', kind: 'view' },
    { externalId: V.sheet00, name: 'A-100', dimension: '2d', kind: 'sheet' },
    { externalId: V.sheet01, name: 'A-101', dimension: '2d', kind: 'sheet' },
  ],
  hasLevelData: true,
  levels: [
    { guid: G.b1, name: 'B1', elevation: -10, height: 10 },
    { guid: G.l00, name: 'Level 00', elevation: 0, height: 13 },
    { guid: G.l01, name: 'Level 01', elevation: 13, height: 12 },
    { guid: G.roof, name: 'Roof', elevation: 25 },
  ],
  ...(unit !== undefined ? { elevationUnit: unit } : {}),
  planTies: [
    { levelGuid: G.l00, viewExternalId: V.sheet00, via: 'sheet' },
    { levelGuid: G.l01, viewExternalId: V.sheet01, via: 'sheet' },
  ],
  invalidRows: 0,
  complete: true,
});

describe.skipIf(testDatabaseAdminUrl === undefined)('P2-50 model sync (PostgreSQL)', () => {
  let testDb: TestDatabase;
  let admin: pg.Client;
  let db: Database;
  let clock: number;
  let tree: AutodeskShapedTree;
  let connector: SyntheticModelSourceConnector;
  let memory: BimSourceSyncMemory;
  let summaries: ModelSyncSummary[];
  let errors: unknown[];
  let codes = 0;

  const rows = async <T extends pg.QueryResultRow>(sql: string, params: unknown[] = []) =>
    (await admin.query<T>(sql, params)).rows;
  const context = (): JobRunContext => {
    const controller = new AbortController();
    return {
      signal: controller.signal,
      deadlineAt: clock + 3_000_000,
      remainingMs: () => 3_000_000,
      timedOut: false,
      call: async (fn) => fn(controller.signal),
    };
  };
  /** One run of the job with the three steps. `refs`: where the model sync finds a viewer reference. */
  const run = (refs: ModelViewableRefSource = connector): Promise<BimSourceSyncOutcome> =>
    runBimSourceSync(
      {
        db,
        source: { connector },
        steps: createBimSourceSyncSteps(connector, {
          viewableRefs: refs,
          modelSync: {
            onSummary: (s) => summaries.push(s),
            onError: (e) => errors.push(e),
          },
        }),
        memory,
        now: () => new Date(clock),
      },
      context(),
    );
  const nextTick = (): void => void (clock += 15 * MINUTE);
  const nextDay = (): void => void (clock += DAY);
  const last = (): ModelSyncSummary => summaries.at(-1)!;
  const stepOf = (outcome: BimSourceSyncOutcome) =>
    outcome.details.steps.find((s) => s.name === MODEL_SYNC_STEP_NAME)!;

  /** A Nexus project with a code of its own. */
  const nexusProject = async (name: string, code?: string) => {
    const projectCode = code ?? `JOB-${(codes += 1)}`;
    const id = (
      await rows<{ id: string }>(
        `INSERT INTO core.project (name, code) VALUES ($1, $2) RETURNING id`,
        [name, projectCode],
      )
    )[0]!.id;
    return { id, code: projectCode };
  };
  /** A Nexus project and a source project with the same code, with one model file. */
  const linked = async (file = 'Tower.rvt', versions = 1) => {
    const nexus = await nexusProject(`Nexus ${file}`);
    const source = tree.addProject(`Source ${file}`, { jobNumber: nexus.code });
    const item = tree.addFile(source.topFolderId, file, versions);
    return { nexus, ...source, file: item };
  };
  const newest = (file: string): string => tree.newestVersionId(file);

  const models = () =>
    rows<{
      id: string;
      file: string;
      name: string;
      project: string;
      kind: string;
      building: string | null;
      retired: boolean;
    }>(
      `SELECT m.id, m.external_id AS file, m.name, m.project_id AS project, m.kind, m.building_id AS building,
              m.retired_at IS NOT NULL AS retired
         FROM bim.model m ORDER BY m.created_at, m.external_id COLLATE "C"`,
    );
  const versions = (file: string) =>
    rows<{
      id: string;
      no: number;
      source: string;
      status: string;
      delivery: string;
      ref: unknown;
      ready_at: Date | null;
      retired: boolean;
    }>(
      `SELECT v.id, v.version_no AS no, v.source_version_id AS source, v.status, v.delivery, v.provider_ref AS ref,
              v.ready_at, v.retired_at IS NOT NULL AS retired
         FROM bim.model_version v JOIN bim.model m ON m.id = v.model_id
        WHERE m.external_id = $1 ORDER BY v.version_no`,
      [file],
    );
  const levels = (file: string) =>
    rows<{
      id: string;
      key: string;
      name: string;
      guid: string | null;
      elevation: string | null;
      source: string | null;
      height: string | null;
      sort: number;
      retired: boolean;
    }>(
      `SELECT l.id, l.external_id AS key, l.name, l.model_level_guid AS guid, l.elevation_m::text AS elevation,
              l.elevation_source AS source, l.height_m::text AS height, l.sort_order AS sort,
              l.retired_at IS NOT NULL AS retired
         FROM core.level l JOIN core.building b ON b.id = l.building_id
        WHERE b.source_system = 'bim' AND b.external_id = $1 ORDER BY l.sort_order, l.name COLLATE "C"`,
      [file],
    );
  const building = (file: string) =>
    rows<{ id: string; name: string; project: string; retired: boolean }>(
      `SELECT id, name, project_id AS project, retired_at IS NOT NULL AS retired
         FROM core.building WHERE source_system = 'bim' AND external_id = $1`,
      [file],
    );
  const livePlans = () =>
    rows<{ level: string; view: string }>(
      `SELECT l.name AS level, v.external_id AS view
         FROM bim.floor_plan f JOIN core.level l ON l.id = f.level_id
         JOIN bim.source_view v ON v.id = f.source_view_id
        WHERE f.retired_at IS NULL ORDER BY l.name COLLATE "C"`,
    );
  const sourceLink = (projectId: string) =>
    rows<{ project_id: string | null; job_number: string | null }>(
      `SELECT project_id, job_number FROM bim.source_project WHERE external_id = $1`,
      [projectId],
    );
  const moduleRows = () =>
    rows<{ project: string; module: string; source: string; feed: string; retired: boolean }>(
      `SELECT project_id AS project, module_key AS module, source_system AS source, feed_kind AS feed,
              retired_at IS NOT NULL AS retired
         FROM core.project_module ORDER BY project_id`,
    );
  /** Everything the sync writes, for "the same run twice changes nothing". */
  const registry = async () => ({
    models: await rows(`SELECT to_jsonb(m) AS row FROM bim.model m ORDER BY id`),
    versions: await rows(`SELECT to_jsonb(v) AS row FROM bim.model_version v ORDER BY id`),
    buildings: await rows(`SELECT to_jsonb(b) AS row FROM core.building b ORDER BY id`),
    levels: await rows(`SELECT to_jsonb(l) AS row FROM core.level l ORDER BY id`),
    plans: await rows(`SELECT to_jsonb(f) AS row FROM bim.floor_plan f ORDER BY id`),
    modules: await rows(
      `SELECT to_jsonb(pm) AS row FROM core.project_module pm ORDER BY project_id`,
    ),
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
    clock = Date.parse('2026-12-10T06:00:00Z');
    await admin.query(
      `TRUNCATE bim.source_project, bim.source_item, bim.source_version, bim.source_view, bim.source_level,
                bim.floor_plan, bim.model, bim.model_version, integration.sync_run, integration.cursor
         RESTART IDENTITY CASCADE`,
    );
    await admin.query(`TRUNCATE core.project RESTART IDENTITY CASCADE`);
    await admin.query(
      `UPDATE core.setting SET value = '1'::jsonb WHERE key = 'catalogue.retire_after_misses'`,
    );
    tree = new AutodeskShapedTree();
    connector = new SyntheticModelSourceConnector({ fixture: tree.fixture, sourceSystem: SOURCE });
    memory = { budgetRestored: false };
    summaries = [];
    errors = [];
  });

  it('migration 0035 turns the site layout flag on', async () => {
    expect(await rows(`SELECT enabled FROM core.feature_flag WHERE key = 'project.bim'`)).toEqual([
      { enabled: true },
    ]);
  });

  it('a project with a matching code: its model file becomes a model, a current version, a building, levels and plans, in one run', async () => {
    const m = await linked();
    tree.addFile(m.topFolderId, 'Notes.pdf');
    tree.setDetail(newest(m.file), tower('m'));
    const outcome = await run();
    expect(outcome.status).toBe('ok');
    expect(stepOf(outcome)).toMatchObject({ status: 'ok', read: 1 });
    expect(errors).toEqual([]);

    // Linked by the code, and only the model file is tracked.
    expect(await sourceLink(m.projectId)).toEqual([
      { project_id: m.nexus.id, job_number: m.nexus.code },
    ]);
    expect(
      await rows(`SELECT name, tracked FROM bim.source_item WHERE kind = 'file' ORDER BY name`),
    ).toEqual([
      { name: 'Notes.pdf', tracked: false },
      { name: 'Tower.rvt', tracked: true },
    ]);

    const [model] = await models();
    const [b] = await building(m.file);
    expect(model).toMatchObject({
      file: m.file,
      name: 'Tower.rvt',
      project: m.nexus.id,
      kind: 'building',
      building: b!.id,
      retired: false,
    });
    expect(b).toMatchObject({ name: 'Tower.rvt', project: m.nexus.id, retired: false });
    // The model's source system is the source's own, so the API's view of files finds it.
    expect(await rows(`SELECT source_system FROM bim.model`)).toEqual([{ source_system: SOURCE }]);

    // One version, current, delivered by the source's viewer; its reference came from the connector, no request.
    const vs = await versions(m.file);
    expect(vs).toHaveLength(1);
    expect(vs[0]).toMatchObject({
      no: 1,
      source: newest(m.file),
      status: 'ready',
      delivery: 'aps_viewable',
      ref: connector.viewableRef({
        externalId: newest(m.file),
        project: { externalId: m.projectId, hubExternalId: tree.hubId, region: 'EMEA' },
      }),
      retired: false,
    });
    expect(vs[0]!.ready_at).toEqual(new Date(clock));

    // The levels: keyed by the file's id and the level's guid, in the model's order, with the model's values.
    expect((await levels(m.file)).map(({ id: _id, ...rest }) => rest)).toEqual([
      {
        key: `${m.file}:${G.b1}`,
        name: 'B1',
        guid: G.b1,
        elevation: '-10.00',
        source: 'model',
        height: '10.00',
        sort: 0,
        retired: false,
      },
      {
        key: `${m.file}:${G.l00}`,
        name: 'Level 00',
        guid: G.l00,
        elevation: '0.00',
        source: 'model',
        height: '13.00',
        sort: 1,
        retired: false,
      },
      {
        key: `${m.file}:${G.l01}`,
        name: 'Level 01',
        guid: G.l01,
        elevation: '13.00',
        source: 'model',
        height: '12.00',
        sort: 2,
        retired: false,
      },
      {
        key: `${m.file}:${G.roof}`,
        name: 'Roof',
        guid: G.roof,
        elevation: '25.00',
        source: 'model',
        height: null,
        sort: 3,
        retired: false,
      },
    ]);
    // The plans are linked in the same run (the seam of P2-39).
    expect(await livePlans()).toEqual([
      { level: 'Level 00', view: V.sheet00 },
      { level: 'Level 01', view: V.sheet01 },
    ]);
    // The project now lists the module.
    expect(await moduleRows()).toEqual([
      {
        project: m.nexus.id,
        module: 'site_layout',
        source: SOURCE,
        feed: 'static',
        retired: false,
      },
    ]);

    // What is not shown: the two floors the model ties no 2D view to. The details pass the shared schema.
    expect(outcome.details.notShown).toEqual([
      { kind: 'floor_plan', projectId: m.nexus.id, name: 'B1', reason: 'no_view_for_level' },
      { kind: 'floor_plan', projectId: m.nexus.id, name: 'Roof', reason: 'no_view_for_level' },
    ]);
    expect(outcome.details).toMatchObject({ notShownCount: 2, notShownTruncated: false });
    expect(syncRunDetailsSchema.safeParse(outcome.details).success).toBe(true);
    const stored = await rows<{ details: unknown }>(
      `SELECT details FROM integration.sync_run ORDER BY id DESC LIMIT 1`,
    );
    expect(stored[0]!.details).toMatchObject({ notShownCount: 2 });
  });

  it('the same run twice changes nothing and gives the same notShown', async () => {
    const m = await linked();
    await nexusProject('No model here');
    tree.addProject('No code at the source');
    tree.setDetail(newest(m.file), tower());
    const first = await run();
    const before = await registry();
    nextTick();
    const second = await run();
    expect(await registry()).toEqual(before);
    expect(stepOf(second)).toMatchObject({ status: 'ok', written: 0 });
    expect(second.details.notShown).toEqual(first.details.notShown);
    expect(second.details.notShownCount).toBe(first.details.notShownCount);
    expect(last()).toMatchObject({ modelsInserted: 0, versionsMadeCurrent: 0, levelsInserted: 0 });
  });

  it('no matching code, or two: no link, no model, and one line each on integration health; never by a name', async () => {
    // The same NAME as a Nexus project, and no code at the source.
    await nexusProject('Marina Tower', 'JOB-A');
    const noCode = tree.addProject('Marina Tower');
    tree.addFile(noCode.topFolderId, 'A.rvt');
    // A code that no Nexus project has.
    const stranger = tree.addProject('Stranger', { jobNumber: 'JOB-NOBODY' });
    tree.addFile(stranger.topFolderId, 'B.rvt');
    // A code that two Nexus projects have.
    await nexusProject('Twin one', 'JOB-TWIN');
    await nexusProject('Twin two', 'JOB-TWIN');
    const twin = tree.addProject('Twin source', { jobNumber: 'JOB-TWIN' });
    tree.addFile(twin.topFolderId, 'C.rvt');
    // A code that two source projects report.
    await nexusProject('Shared', 'JOB-SHARED');
    const one = tree.addProject('Shared source 1', { jobNumber: 'JOB-SHARED' });
    const two = tree.addProject('Shared source 2', { jobNumber: 'JOB-SHARED' });
    tree.addFile(one.topFolderId, 'D.rvt');
    tree.addFile(two.topFolderId, 'E.rvt');
    // A code that differs only by case is not a match.
    await nexusProject('Case', 'job-case');
    const cased = tree.addProject('Case source', { jobNumber: 'JOB-CASE' });
    tree.addFile(cased.topFolderId, 'F.rvt');

    const outcome = await run();
    expect(outcome.status).toBe('ok');
    expect(
      await rows(`SELECT count(*)::int AS n FROM bim.source_project WHERE project_id IS NOT NULL`),
    ).toEqual([{ n: 0 }]);
    expect(await rows(`SELECT count(*)::int AS n FROM bim.source_item WHERE tracked`)).toEqual([
      { n: 0 },
    ]);
    expect(await models()).toEqual([]);
    expect(await moduleRows()).toEqual([]);
    // No folder, no version list and no file was read for a project that is not linked.
    expect(connector.calls.filter((c) => c.endpointClass !== 'projects')).toEqual([]);
    // A code that names two is one line each; the projects that match nothing are one counted line (Q703).
    expect(outcome.details.notShown).toEqual([
      {
        kind: 'source_project',
        projectId: null,
        name: 'Shared source 1',
        reason: 'several_project_code_matches',
      },
      {
        kind: 'source_project',
        projectId: null,
        name: 'Shared source 2',
        reason: 'several_project_code_matches',
      },
      {
        kind: 'source_project',
        projectId: null,
        name: 'Twin source',
        reason: 'several_project_code_matches',
      },
      {
        kind: 'source_project',
        projectId: null,
        name: null,
        reason: 'no_project_code_match',
        count: 3,
      },
    ]);
    // A project that is not linked is never walked (Q701).
    expect(connector.calls.filter((c) => c.endpointClass === 'folders')).toEqual([]);
    expect(await rows(`SELECT count(*)::int AS n FROM bim.source_item`)).toEqual([{ n: 0 }]);
  });

  it('a new file in a linked project becomes a second model, with its own building', async () => {
    const m = await linked();
    tree.setDetail(newest(m.file), tower());
    await run();
    const annex = tree.addFile(m.topFolderId, 'Annex.rvt');
    tree.setDetail(newest(annex), tower());
    nextDay();
    await run();
    const all = await models();
    expect(all.map((x) => x.name)).toEqual(['Tower.rvt', 'Annex.rvt']);
    expect(new Set(all.map((x) => x.building)).size).toBe(2);
    expect(last()).toMatchObject({ files: 2, modelsInserted: 1, versionsMadeCurrent: 1 });
    // The same level guids in two files are two sets of levels: the key carries the file.
    expect((await levels(annex)).map((l) => l.key)).toContain(`${annex}:${G.l00}`);
    expect(await levels(m.file)).toHaveLength(4);
  });

  it('a new version: it waits while the source converts it, then becomes current; the level that is gone is retired', async () => {
    const m = await linked();
    tree.setDetail(newest(m.file), tower());
    await run();
    const v1 = (await versions(m.file))[0]!;
    const levelsV1 = await levels(m.file);

    // Version 2 exists and is not converted: nothing is started, no row is made, version 1 stays current.
    const v2 = tree.addVersion(m.file);
    nextTick();
    const waiting = await run();
    expect(await versions(m.file)).toEqual([v1]);
    expect(await levels(m.file)).toEqual(levelsV1);
    expect(waiting.details.notShown).toContainEqual({
      kind: 'model_version',
      projectId: m.nexus.id,
      name: 'Tower.rvt',
      reason: 'viewable_not_finished',
    });
    expect(connector.calls.map((c) => c.endpointClass)).not.toContain('download');

    // Converted, without the roof and with a renamed floor: version 2 is current, version 1 is superseded.
    const two = tower();
    two.levels = two.levels.slice(0, 3);
    two.levels[1] = { ...two.levels[1]!, name: 'Ground Floor' };
    tree.setDetail(v2, two);
    nextTick();
    const done = await run();
    const vs = await versions(m.file);
    expect(vs.map((v) => [v.no, v.status])).toEqual([
      [1, 'superseded'],
      [2, 'ready'],
    ]);
    expect(vs[0]!.id).toBe(v1.id);
    expect(vs[1]!.ready_at).toEqual(new Date(clock));
    const after = await levels(m.file);
    // The same rows: a rename keeps the level (the guid is the key), and the roof is retired, not deleted.
    expect(after.map((l) => l.id).sort()).toEqual(levelsV1.map((l) => l.id).sort());
    expect(after.filter((l) => !l.retired).map((l) => l.name)).toEqual([
      'B1',
      'Ground Floor',
      'Level 01',
    ]);
    expect(after.find((l) => l.guid === G.roof)).toMatchObject({ retired: true });
    expect(done.details.notShown).not.toContainEqual(
      expect.objectContaining({ reason: 'viewable_not_finished' }),
    );
    expect(await models()).toHaveLength(1);
  });

  it('a version the source no longer lists is retired, and the one before it is current again with a new ready_at; listed again, it comes back on its own row', async () => {
    const m = await linked('Tower.rvt', 1);
    tree.setDetail(newest(m.file), tower());
    await run();
    const v2 = tree.addVersion(m.file);
    tree.setDetail(v2, tower());
    nextTick();
    await run();
    const before = await versions(m.file);
    expect(before.map((v) => v.status)).toEqual(['superseded', 'ready']);
    const firstReadyAt = before[0]!.ready_at;

    // Version 2 is gone from the source (the setting retires after one complete list without it).
    const versionRows = tree.fixture.versionsByItem[m.file]!.data;
    const removed = versionRows[0]!;
    tree.removeNewestVersion(m.file);
    nextTick();
    await run();
    const after = await versions(m.file);
    expect(after.map((v) => [v.id, v.status, v.retired])).toEqual([
      [before[0]!.id, 'ready', false],
      [before[1]!.id, 'retired', true],
    ]);
    expect(after[0]!.ready_at).toEqual(new Date(clock));
    expect(after[0]!.ready_at).not.toEqual(firstReadyAt);
    expect(last()).toMatchObject({ versionsRetired: 1, versionsMadeCurrent: 1 });
    expect((await models())[0]).toMatchObject({ retired: false });

    // Listed again: the same row goes retired, syncing, ready. No second row (N5).
    versionRows.unshift(removed);
    nextTick();
    await run();
    const back = await versions(m.file);
    expect(back.map((v) => [v.id, v.status, v.retired])).toEqual([
      [before[0]!.id, 'superseded', false],
      [before[1]!.id, 'ready', false],
    ]);
    expect(back[1]!.ready_at).toEqual(new Date(clock));
  });

  it('a file that is gone is retired with its building and levels, never deleted; back again, the same rows are live (N5)', async () => {
    const m = await linked();
    const keep = await linked('Keep.rvt');
    tree.setDetail(newest(m.file), tower());
    tree.setDetail(newest(keep.file), tower());
    await run();
    const before = {
      models: await models(),
      versions: await versions(m.file),
      levels: await levels(m.file),
      building: await building(m.file),
      plans: await livePlans(),
    };
    const counts = async () =>
      (
        await rows<{ models: number; versions: number; buildings: number; levels: number }>(
          `SELECT (SELECT count(*)::int FROM bim.model) AS models,
                  (SELECT count(*)::int FROM bim.model_version) AS versions,
                  (SELECT count(*)::int FROM core.building) AS buildings,
                  (SELECT count(*)::int FROM core.level) AS levels`,
        )
      )[0]!;
    const total = await counts();

    // The source project is gone from the source's list: after one complete list without it, it is retired in
    // the catalogue with everything below it, and the model follows.
    tree.removeProject(m.projectId);
    nextDay();
    await run();
    expect((await models()).find((x) => x.file === m.file)).toMatchObject({ retired: true });
    expect(await building(m.file)).toEqual([{ ...before.building[0]!, retired: true }]);
    expect((await levels(m.file)).every((l) => l.retired)).toBe(true);
    expect(await livePlans()).toHaveLength(2);
    expect(await counts()).toEqual(total);
    expect(last()).toMatchObject({ modelsRetired: 1, levelsRetired: 4 });
    // The other project is untouched, and the retired project lists the module no more.
    expect((await models()).find((x) => x.file === keep.file)).toMatchObject({ retired: false });
    expect((await moduleRows()).map((r) => [r.project, r.retired])).toEqual(
      [
        [m.nexus.id, true],
        [keep.nexus.id, false],
      ].sort(),
    );

    // Listed again: every row is live again, and none was inserted a second time.
    tree.restoreProject(m.projectId);
    nextDay();
    await run();
    expect(await counts()).toEqual(total);
    expect(await models()).toEqual(before.models);
    expect(await building(m.file)).toEqual(before.building);
    expect(await levels(m.file)).toEqual(before.levels);
    expect(await livePlans()).toEqual(before.plans);
    expect((await versions(m.file)).map((v) => [v.id, v.status])).toEqual(
      before.versions.map((v) => [v.id, v.status]),
    );
    expect((await moduleRows()).every((r) => !r.retired)).toBe(true);
  });

  it('the link follows the key: a code that no longer matches unlinks the project and retires its models, and they come back with the code', async () => {
    const m = await linked();
    tree.setDetail(newest(m.file), tower());
    await run();
    const before = await models();

    await admin.query(`UPDATE core.project SET code = 'JOB-CHANGED' WHERE id = $1`, [m.nexus.id]);
    nextTick();
    const off = await run();
    expect(await sourceLink(m.projectId)).toEqual([{ project_id: null, job_number: m.nexus.code }]);
    expect(await rows(`SELECT count(*)::int AS n FROM bim.source_item WHERE tracked`)).toEqual([
      { n: 0 },
    ]);
    expect((await models())[0]).toMatchObject({ retired: true });
    expect(await livePlans()).toEqual([]);
    expect(off.details.notShown).toEqual([
      {
        kind: 'source_project',
        projectId: null,
        name: null,
        reason: 'no_project_code_match',
        count: 1,
      },
    ]);

    // The source's code changes to the new one (the project list is read once a day).
    tree.setJobNumber(m.projectId, 'JOB-CHANGED');
    nextDay();
    await run();
    expect(await sourceLink(m.projectId)).toEqual([
      { project_id: m.nexus.id, job_number: 'JOB-CHANGED' },
    ]);
    expect(await models()).toEqual(before);
    expect(await livePlans()).toHaveLength(2);
  });

  it('a level elevation is written only when the source states a known unit; otherwise the stored value is left alone and the run says so', async () => {
    const m = await linked();
    // No unit: the levels are made, with no elevation and no height.
    tree.setDetail(newest(m.file), tower());
    const first = await run();
    expect((await levels(m.file)).map((l) => [l.elevation, l.source, l.height])).toEqual([
      [null, null, null],
      [null, null, null],
      [null, null, null],
      [null, null, null],
    ]);
    expect(first.details.notShown).toContainEqual({
      kind: 'model_file',
      projectId: m.nexus.id,
      name: 'Tower.rvt',
      reason: 'level_unit_unknown',
    });

    // Feet: converted to metres, two decimals.
    tree.setDetail(tree.addVersion(m.file), tower('ft'));
    nextTick();
    const second = await run();
    expect((await levels(m.file)).map((l) => [l.name, l.elevation, l.source, l.height])).toEqual([
      ['B1', '-3.05', 'model', '3.05'],
      ['Level 00', '0.00', 'model', '3.96'],
      ['Level 01', '3.96', 'model', '3.66'],
      ['Roof', '7.62', 'model', null],
    ]);
    expect(second.details.notShown).not.toContainEqual(
      expect.objectContaining({ reason: 'level_unit_unknown' }),
    );

    // A later version states a unit nobody knows: the values of the version before are kept, and it is said.
    tree.setDetail(tree.addVersion(m.file), tower('cubits'));
    nextTick();
    const third = await run();
    expect((await levels(m.file)).map((l) => [l.elevation, l.source])).toEqual([
      ['-3.05', 'model'],
      ['0.00', 'model'],
      ['3.96', 'model'],
      ['7.62', 'model'],
    ]);
    expect(third.details.notShown).toContainEqual(
      expect.objectContaining({ kind: 'model_file', reason: 'level_unit_unknown' }),
    );
  });

  it('Q703: the projects that match no Nexus project are ONE counted line, last and always kept; the lines of linked projects come first; over 200 lines the list is cut with the real count', async () => {
    const m = await linked();
    tree.setDetail(newest(m.file), tower());
    for (let i = 1; i <= 250; i++) tree.addProject(`Unlinked ${String(i).padStart(3, '0')}`);
    const outcome = await run();
    const unlinkedLine: SyncNotShownItem = {
      kind: 'source_project',
      projectId: null,
      name: null,
      reason: 'no_project_code_match',
      count: 250,
    };
    const lines = outcome.details.notShown!;
    // The linked project's own lines (its floors with no 2D view, its levels with no unit), then the one line.
    expect(lines.length).toBeGreaterThanOrEqual(3);
    expect(lines.slice(0, -1).every((l) => l.projectId === m.nexus.id)).toBe(true);
    expect(lines).toContainEqual({
      kind: 'floor_plan',
      projectId: m.nexus.id,
      name: 'B1',
      reason: 'no_view_for_level',
    });
    expect(lines.at(-1)).toEqual(unlinkedLine);
    expect(outcome.details).toMatchObject({
      notShownCount: lines.length,
      notShownTruncated: false,
    });
    expect(syncRunDetailsSchema.safeParse(outcome.details).success).toBe(true);
    // None of the 250 was walked (Q701).
    expect(
      await rows(
        `SELECT count(*)::int AS n FROM bim.source_item i
           JOIN bim.source_project p ON p.id = i.source_project_id WHERE p.project_id IS NULL`,
      ),
    ).toEqual([{ n: 0 }]);

    // 230 source projects whose code names two Nexus projects: one line each, a mistake an admin can fix. With them
    // the list is over 200 lines: it is cut, the linked project's lines stay first and the counted line is kept.
    await nexusProject('Twin one', 'JOB-TWIN');
    await nexusProject('Twin two', 'JOB-TWIN');
    for (let i = 1; i <= 230; i++) {
      tree.addProject(`Twin source ${String(i).padStart(3, '0')}`, { jobNumber: 'JOB-TWIN' });
    }
    nextDay();
    const cut = await run();
    const own = lines.length - 1;
    expect(cut.details.notShown).toHaveLength(SYNC_NOT_SHOWN_MAX);
    expect(cut.details.notShownCount).toBe(own + 230 + 1);
    expect(cut.details.notShownTruncated).toBe(true);
    expect(cut.details.notShown!.slice(0, own)).toEqual(lines.slice(0, own));
    expect(cut.details.notShown![own]).toMatchObject({
      name: 'Twin source 001',
      reason: 'several_project_code_matches',
    });
    expect(cut.details.notShown!.at(-1)).toEqual(unlinkedLine);
    expect(syncRunDetailsSchema.safeParse(cut.details).success).toBe(true);

    // The order does not depend on the order the steps gave the lines in, and a long name is cut to the contract.
    const given: SyncNotShownItem[] = [
      { kind: 'floor_plan', projectId: 'b', name: 'L2', reason: 'no_view_for_level' },
      {
        kind: 'source_project',
        projectId: null,
        name: 'x'.repeat(400),
        reason: 'several_project_code_matches',
      },
      {
        kind: 'source_project',
        projectId: null,
        name: null,
        reason: 'no_project_code_match',
        count: 9,
      },
      { kind: 'zone', projectId: 'a', name: null, reason: 'unknown_level', count: 4 },
      { kind: 'floor_plan', projectId: 'a', name: 'L9', reason: 'no_view_for_level' },
    ];
    const sorted = sortNotShown(given);
    expect(sortNotShown([...given].reverse())).toEqual(sorted);
    expect(sorted.map((l) => [l.kind, l.projectId, l.name?.length ?? null])).toEqual([
      ['zone', 'a', null],
      ['floor_plan', 'a', 2],
      ['floor_plan', 'b', 2],
      ['source_project', null, 300],
      ['source_project', null, null],
    ]);
    // Cut to the limit: the counted line with no project is always kept.
    const many: SyncNotShownItem[] = Array.from({ length: SYNC_NOT_SHOWN_MAX + 5 }, (_, i) => ({
      kind: 'floor_plan',
      projectId: 'a',
      name: `L${String(i).padStart(3, '0')}`,
      reason: 'no_view_for_level',
    }));
    const kept = cutNotShown(sortNotShown([...many, given[2]!]));
    expect(kept).toHaveLength(SYNC_NOT_SHOWN_MAX);
    expect(kept.at(-1)).toEqual(given[2]);
    expect(kept.at(-2)).toMatchObject({
      name: `L${String(SYNC_NOT_SHOWN_MAX - 2).padStart(3, '0')}`,
    });
  });

  it('Q706: the production list of steps, in the order of one run; the zones step last, only with a room reader', () => {
    const names = (steps: ReturnType<typeof createBimSourceSyncSteps>) => [
      steps.link?.name,
      steps.markTracked?.name,
      ...(steps.afterVersions ?? []).map((step) => step.name),
    ];
    expect(names(createBimSourceSyncSteps(connector))).toEqual([
      MODEL_LINK_TRACK_STEP_NAME,
      MODEL_TRACK_STEP_NAME,
      LEVELS_PLANS_STEP_NAME,
      MODEL_SYNC_STEP_NAME,
    ]);
    expect(
      names(createBimSourceSyncSteps(connector, { zoneReader: new SyntheticModelZoneReader() })),
    ).toEqual([
      MODEL_LINK_TRACK_STEP_NAME,
      MODEL_TRACK_STEP_NAME,
      LEVELS_PLANS_STEP_NAME,
      MODEL_SYNC_STEP_NAME,
      BIM_ZONE_SYNC_STEP,
    ]);
    // P2-48b's shape fill, only with a shape reader: right after the model sync, the zones still last.
    const all = createBimSourceSyncSteps(connector, {
      shapeReader: new SyntheticModelShapeReader(),
      zoneReader: new SyntheticModelZoneReader(),
    });
    expect(names(all)).toEqual([
      MODEL_LINK_TRACK_STEP_NAME,
      MODEL_TRACK_STEP_NAME,
      LEVELS_PLANS_STEP_NAME,
      MODEL_SYNC_STEP_NAME,
      BIM_SHAPE_FILL_STEP,
      BIM_ZONE_SYNC_STEP,
    ]);
    // The same place as P2-48b's own rule: withShapeStep on the factory's list moves nothing.
    const afterVersions = all.afterVersions ?? [];
    const shape = afterVersions.find((step) => step.name === BIM_SHAPE_FILL_STEP)!;
    expect(withShapeStep(afterVersions, shape)).toEqual(afterVersions);
    expect(afterVersions.map((step) => step.name).indexOf(SHAPE_STEP_RUNS_AFTER[0]) + 1).toBe(
      afterVersions.indexOf(shape),
    );
    // With the shape reader alone: the shape fill is last, after the model sync.
    expect(
      names(createBimSourceSyncSteps(connector, { shapeReader: new SyntheticModelShapeReader() })),
    ).toEqual([
      MODEL_LINK_TRACK_STEP_NAME,
      MODEL_TRACK_STEP_NAME,
      LEVELS_PLANS_STEP_NAME,
      MODEL_SYNC_STEP_NAME,
      BIM_SHAPE_FILL_STEP,
    ]);
  });

  it('the worker is the only role that writes: an API session cannot write a model, a version, a building or a level', async () => {
    const m = await linked();
    tree.setDetail(newest(m.file), tower());
    await run();
    const api = new pg.Client({ connectionString: testDb.adminUrl });
    await api.connect();
    try {
      await api.query(`SET ROLE nexus_api`);
      for (const statement of [
        `UPDATE bim.model SET name = 'x'`,
        `UPDATE bim.model_version SET status = 'retired', retired_at = now()`,
        `UPDATE core.building SET name = 'x'`,
        `UPDATE core.level SET name = 'x'`,
        `UPDATE bim.source_project SET project_id = NULL`,
        `UPDATE bim.source_project SET job_number = 'x'`,
        `UPDATE bim.source_item SET tracked = false`,
        `DELETE FROM bim.model`,
      ]) {
        await expect(api.query(statement), statement).rejects.toMatchObject({ code: '42501' });
      }
    } finally {
      await api.end();
    }
    // And the worker itself never deletes.
    await expect(db.deleteFrom('bim.model').execute()).rejects.toMatchObject({ code: '42501' });
  });

  // ---- the fixes of the review (FIX FIRST, 2026-12-29) -----------------------------------------------------------

  const setMisses = (n: number) =>
    admin.query(
      `UPDATE core.setting SET value = $1::jsonb WHERE key = 'catalogue.retire_after_misses'`,
      [JSON.stringify(n)],
    );
  const liveLevels = async (file: string) =>
    (await levels(file)).filter((l) => !l.retired).map((l) => ({ id: l.id, name: l.name }));
  const line = (
    projectId: string | null,
    kind: SyncNotShownItem['kind'],
    reason: SyncNotShownItem['reason'],
    name = 'Tower.rvt',
  ): SyncNotShownItem => ({ kind, projectId, name, reason });

  it('M1: a newer version read only in part changes no floor and no plan; then, read to the end, it is shown with its floors', async () => {
    const m = await linked();
    tree.setDetail(newest(m.file), tower('m'));
    await run();
    const before = { levels: await levels(m.file), plans: await livePlans() };

    // Version 2: a new floor, no roof, and Level 00's plan on another sheet. The read drops a row.
    const v2 = tree.addVersion(m.file);
    const two = tower('m');
    two.levels = [...two.levels.slice(0, 3), { guid: 'lvl-02', name: 'Level 02', elevation: 37 }];
    two.planTies = [{ levelGuid: G.l00, viewExternalId: V.sheet01, via: 'sheet' }];
    tree.setDetail(v2, { ...two, complete: false });
    nextTick();
    const partial = await run();
    // P2-39 wrote what it read into the catalogue...
    expect(
      await rows(
        `SELECT 1 FROM bim.source_level WHERE level_guid = 'lvl-02' AND retired_at IS NULL`,
      ),
    ).toHaveLength(1);
    // ...but the floors and plans are still those of version 1, the one the viewer opens.
    expect((await versions(m.file)).map((v) => [v.no, v.status])).toEqual([[1, 'ready']]);
    expect(await levels(m.file)).toEqual(before.levels);
    expect(await livePlans()).toEqual(before.plans);
    expect(partial.details.notShown).toEqual(
      expect.arrayContaining([
        line(m.nexus.id, 'model_version', 'viewable_not_finished'),
        line(m.nexus.id, 'model_file', 'levels_pending_newer_version'),
      ]),
    );

    // Read to the end at its next try (a day later): version 2 is shown, with its own floors and plan.
    tree.setDetail(v2, two);
    nextDay();
    const done = await run();
    expect((await versions(m.file)).map((v) => [v.no, v.status])).toEqual([
      [1, 'superseded'],
      [2, 'ready'],
    ]);
    expect((await liveLevels(m.file)).map((l) => l.name)).toEqual([
      'B1',
      'Level 00',
      'Level 01',
      'Level 02',
    ]);
    expect(await livePlans()).toEqual([{ level: 'Level 00', view: V.sheet01 }]);
    expect(done.details.notShown).not.toContainEqual(
      expect.objectContaining({ reason: 'levels_pending_newer_version' }),
    );
  });

  it('M1 scenario B (rollback): the source takes the newest version away; the one before is current at once (Q612), and its floors come back when it is read again', async () => {
    const m = await linked();
    tree.setDetail(newest(m.file), tower());
    await run();
    const v1Levels = await liveLevels(m.file);
    const v1Id = newest(m.file);
    const v1Row = (await versions(m.file))[0]!;

    const v2 = tree.addVersion(m.file);
    const two = tower();
    two.levels = [...two.levels.slice(0, 3), { guid: 'lvl-02', name: 'Level 02', elevation: 37 }];
    tree.setDetail(v2, two);
    nextTick();
    await run();
    const v2Levels = await levels(m.file);
    expect(v2Levels.filter((l) => !l.retired).map((l) => l.name)).toEqual([
      'B1',
      'Level 00',
      'Level 01',
      'Level 02',
    ]);

    // Version 2 leaves the source, and the read of version 1 again fails in this run.
    connector.failOn(v1Id, new Error('synthetic: the read failed'));
    tree.removeNewestVersion(m.file);
    nextTick();
    const rolled = await run();
    // P2-39 L2: every version of the file is "not read" again, so version 1 is due for a read.
    expect(
      await rows(
        `SELECT detail_read_at IS NULL AS unread FROM bim.source_version WHERE external_id = $1`,
        [v1Id],
      ),
    ).toEqual([{ unread: true }]);
    // Version 1 is current again at once, on its own row; its floors wait for the read.
    expect((await versions(m.file)).map((v) => [v.id, v.status])).toEqual([
      [v1Row.id, 'ready'],
      [expect.any(String), 'retired'],
    ]);
    expect(await levels(m.file)).toEqual(v2Levels);
    expect(rolled.details.notShown).toContainEqual(
      line(m.nexus.id, 'model_file', 'levels_pending_newer_version'),
    );

    // The read works again (P2-39 tries after its day of back-off): version 1's floors replace version 2's, on the
    // same rows.
    connector.failOn(v1Id, undefined);
    nextDay();
    const back = await run();
    expect(await liveLevels(m.file)).toEqual(v1Levels);
    expect((await levels(m.file)).find((l) => l.guid === 'lvl-02')).toMatchObject({
      retired: true,
    });
    expect(await livePlans()).toEqual([
      { level: 'Level 00', view: V.sheet00 },
      { level: 'Level 01', view: V.sheet01 },
    ]);
    expect(back.details.notShown).not.toContainEqual(
      expect.objectContaining({ reason: 'levels_pending_newer_version' }),
    );
  });

  it('M2: one project list without the code, or with one too long, keeps the code and the link; N lists in a row unlink; the stored code again resets the count', async () => {
    await setMisses(2);
    const m = await linked();
    tree.setDetail(newest(m.file), tower());
    await run();
    const misses = async () =>
      (
        await rows<{ job_number: string | null; misses: number; linked: boolean }>(
          `SELECT job_number, job_number_misses AS misses, project_id IS NOT NULL AS linked
             FROM bim.source_project WHERE external_id = $1`,
          [m.projectId],
        )
      )[0];

    // One read without the field: nothing changes but the count.
    tree.setJobNumber(m.projectId, undefined);
    nextDay();
    await run();
    expect(await misses()).toEqual({ job_number: m.nexus.code, misses: 1, linked: true });
    expect((await models())[0]).toMatchObject({ retired: false });

    // The stored code again: the count starts again.
    tree.setJobNumber(m.projectId, m.nexus.code);
    nextDay();
    await run();
    expect(await misses()).toEqual({ job_number: m.nexus.code, misses: 0, linked: true });

    // A code too long for the column is not "no code", it is unknown: a miss, the link stays.
    tree.setJobNumber(m.projectId, 'J'.repeat(101));
    nextDay();
    await run();
    expect(await misses()).toEqual({ job_number: m.nexus.code, misses: 1, linked: true });

    // Another valid code: the second miss in a row. Now the reported value is taken, and the link goes.
    tree.setJobNumber(m.projectId, 'JOB-SOMEONE-ELSE');
    nextDay();
    const off = await run();
    expect(await misses()).toEqual({ job_number: 'JOB-SOMEONE-ELSE', misses: 0, linked: false });
    expect((await models())[0]).toMatchObject({ retired: true });
    expect(off.details.notShown).toContainEqual({
      ...line(null, 'source_project', 'no_project_code_match'),
      name: null,
      count: 1,
    });
  });

  it('M2: a second source project with the code of a project that is already fed is not linked; the link stays, and the run warns with both ids', async () => {
    const m = await linked();
    tree.setDetail(newest(m.file), tower());
    await run();
    const twin = tree.addProject('Second source', { jobNumber: m.nexus.code });
    tree.addFile(twin.topFolderId, 'Twin.rvt');
    nextDay();
    const outcome = await run();
    expect(await sourceLink(m.projectId)).toEqual([
      { project_id: m.nexus.id, job_number: m.nexus.code },
    ]);
    expect(await sourceLink(twin.projectId)).toEqual([
      { project_id: null, job_number: m.nexus.code },
    ]);
    expect((await models()).map((x) => [x.name, x.retired])).toEqual([['Tower.rvt', false]]);
    expect(outcome.status).toBe('partial');
    expect(outcome.details.warnings).toContainEqual({
      code: 'source_project_ambiguous',
      kept: m.projectId,
      others: [twin.projectId],
    });
    expect(outcome.details.notShown).toContainEqual(
      line(null, 'source_project', 'several_project_code_matches', 'Second source'),
    );
    expect(syncRunDetailsSchema.safeParse(outcome.details).success).toBe(true);
  });

  it('M3, L2, L4: a file whose rows the database refuses does not stop the others, is said on integration health, and is tried again a day later', async () => {
    const a = await linked('A.rvt');
    const b = await linked('B.rvt');
    tree.setDetail(newest(a.file), tower());
    tree.setDetail(newest(b.file), tower());
    // The database refuses the model of file A (a trigger of the test, dropped at the end).
    await admin.query(`CREATE TABLE public.p2_50_refuse (external_id text PRIMARY KEY)`);
    await admin.query(`INSERT INTO public.p2_50_refuse VALUES ($1)`, [a.file]);
    await admin.query(`
      CREATE FUNCTION public.p2_50_refuse() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
      SET search_path = pg_catalog, public AS $$
      BEGIN
        IF EXISTS (SELECT 1 FROM public.p2_50_refuse r WHERE r.external_id = NEW.external_id) THEN
          RAISE EXCEPTION 'p2_50 test: refused';
        END IF;
        RETURN NEW;
      END $$`);
    await admin.query(`CREATE TRIGGER p2_50_refuse BEFORE INSERT OR UPDATE ON bim.model
                         FOR EACH ROW EXECUTE FUNCTION public.p2_50_refuse()`);
    const failedAt = async () =>
      (
        await rows<{ at: Date | null }>(
          `SELECT model_sync_failed_at AS at FROM bim.source_item WHERE external_id = $1`,
          [a.file],
        )
      )[0]!.at;
    try {
      const first = await run();
      expect((await models()).map((x) => x.name)).toEqual(['B.rvt']);
      expect(await levels(b.file)).toHaveLength(4);
      expect(last()).toMatchObject({ files: 2, failed: 1, backedOff: 0, modelsInserted: 1 });
      expect(errors).toHaveLength(1);
      expect(first.status).toBe('partial');
      expect(first.details.warnings).toContainEqual({ code: 'model_files_failed', count: 1 });
      expect(await failedAt()).toEqual(new Date(clock));

      // The next run does not try it again (no new error), and still says it.
      nextTick();
      const second = await run();
      expect(errors).toHaveLength(1);
      expect(last()).toMatchObject({ failed: 0, backedOff: 1 });
      expect(second.details.warnings).toContainEqual({ code: 'model_files_failed', count: 1 });
    } finally {
      await admin.query(`DROP TRIGGER p2_50_refuse ON bim.model`);
      await admin.query(`DROP FUNCTION public.p2_50_refuse()`);
      await admin.query(`DROP TABLE public.p2_50_refuse`);
    }

    // The refusal is gone, but the day is not over: still not tried.
    nextTick();
    await run();
    expect((await models()).map((x) => x.name)).toEqual(['B.rvt']);
    // A day after the failure: tried, shown, and the mark is cleared.
    clock += MODEL_SYNC_RETRY_MS;
    const fixed = await run();
    expect((await models()).map((x) => x.name).sort()).toEqual(['A.rvt', 'B.rvt']);
    expect(await failedAt()).toBeNull();
    expect(last()).toMatchObject({ failed: 0, backedOff: 0 });
    expect(fixed.details.warnings).not.toContainEqual(
      expect.objectContaining({ code: 'model_files_failed' }),
    );
  });

  it('M3: a version with no viewer reference (a region the connector does not know) is not made, and is said as viewable_unknown_region', async () => {
    const m = await linked();
    tree.setDetail(newest(m.file), tower());
    const none = await run({ viewableRef: () => undefined });
    expect(await versions(m.file)).toEqual([]);
    expect(await building(m.file)).toEqual([]);
    expect(none.details.notShown).toContainEqual(
      line(m.nexus.id, 'model_version', 'viewable_unknown_region'),
    );
    expect(none.details.notShown).not.toContainEqual(
      expect.objectContaining({ reason: 'viewable_not_finished' }),
    );
    nextTick();
    await run();
    expect((await versions(m.file)).map((v) => v.status)).toEqual(['ready']);
  });

  it('P2-50c (Q692): a hub in a region the connector does not know is a counted source_hub line at every run, until it is read', async () => {
    const m = await linked();
    tree.setDetail(newest(m.file), tower());
    // The connector knows other regions only: the tree's hub (EMEA) is not read, so none of its projects is listed.
    connector = new SyntheticModelSourceConnector({
      fixture: tree.fixture,
      sourceSystem: SOURCE,
      knownRegions: ['US'],
    });
    const hubLine: SyncNotShownItem = {
      kind: 'source_hub',
      projectId: null,
      name: 'Synthetic tree hub',
      reason: 'hub_region_unknown',
    };
    const first = await run();
    expect(first.details.notShown).toEqual([hubLine]);
    expect(first.details).toMatchObject({ notShownCount: 1, notShownTruncated: false });
    // Not complete, so nothing is retired; no invalid row is counted for it.
    expect(first.details.projects).toMatchObject({ listed: true, complete: false, seen: 0 });
    expect(first.details.warnings).toContainEqual({ code: 'projects_incomplete' });
    expect(first.details.warnings).not.toContainEqual(
      expect.objectContaining({ code: 'invalid_rows' }),
    );
    expect(await models()).toEqual([]);
    // The stored run is the shared typed shape, with the new kind and reason.
    const stored = await rows<{ details: unknown }>(
      `SELECT details FROM integration.sync_run ORDER BY id DESC LIMIT 1`,
    );
    expect(syncRunDetailsSchema.parse(stored[0]!.details)).toMatchObject({
      notShown: [hubLine],
    });

    // The project list is read once a day: the run in between does not read it, and still names the hub.
    nextTick();
    const between = await run();
    expect(between.details.projects.listed).toBe(false);
    expect(between.details.notShown).toEqual([hubLine]);

    // The connector knows the region now: the next list reads the hub, the line goes and the model shows.
    connector = new SyntheticModelSourceConnector({
      fixture: tree.fixture,
      sourceSystem: SOURCE,
      knownRegions: ['US', 'EMEA'],
    });
    nextDay();
    const read = await run();
    expect(read.details.projects).toMatchObject({ listed: true, complete: true });
    expect(read.details.notShown).not.toContainEqual(
      expect.objectContaining({ kind: 'source_hub' }),
    );
    expect((await models()).map((x) => x.name)).toEqual(['Tower.rvt']);
    expect(
      await rows(
        `SELECT value ? 'hubsNotRead' AS kept FROM integration.cursor WHERE job = 'bim_source_sync'`,
      ),
    ).toEqual([{ kept: false }]);
  });

  it('P2-50c review L2: a project whose hub is not read on a later day is not retired, and its model stays shown', async () => {
    const m = await linked();
    tree.setDetail(newest(m.file), tower());
    await run();
    expect((await models()).map((x) => [x.name, x.retired])).toEqual([['Tower.rvt', false]]);
    // The next day the connector no longer knows the hub's region: the project is not in the list.
    connector = new SyntheticModelSourceConnector({
      fixture: tree.fixture,
      sourceSystem: SOURCE,
      knownRegions: ['US'],
    });
    nextDay();
    const unread = await run();
    expect(unread.details.projects).toMatchObject({ listed: true, complete: false, retired: 0 });
    // retire_after_misses is 1 in this suite: a list taken as complete would retire it at once.
    expect(
      await rows(`SELECT retired_at, missed_reads FROM bim.source_project WHERE external_id = $1`, [
        m.projectId,
      ]),
    ).toEqual([{ retired_at: null, missed_reads: 0 }]);
    expect((await models()).map((x) => [x.name, x.retired])).toEqual([['Tower.rvt', false]]);
    expect((await versions(m.file)).map((v) => v.status)).toEqual(['ready']);
    expect(unread.details.notShown).toContainEqual(
      expect.objectContaining({ kind: 'source_hub', reason: 'hub_region_unknown' }),
    );
  });

  it('P2-50c review L1, P2-SEC item 11: an incomplete list that names no hub keeps the stored hubs it lists no project of, drops the hubs it lists a project of; a complete one clears them', async () => {
    // A second hub, with no project, in another region the first connector does not know either.
    const otherHub = 'b.00000000-0000-4000-8000-00000000f002';
    tree.fixture.hubs.data.push({
      type: 'hubs',
      id: otherHub,
      attributes: { name: 'Second synthetic hub', region: 'APAC' },
    });
    const line = (name: string): SyncNotShownItem => ({
      kind: 'source_hub',
      projectId: null,
      name,
      reason: 'hub_region_unknown',
    });
    const hubLines = (outcome: BimSourceSyncOutcome) =>
      (outcome.details.notShown ?? []).filter((l) => l.kind === 'source_hub');
    const storedHubs = async () =>
      (
        await rows<{ hubs: unknown }>(
          `SELECT value -> 'hubsNotRead' AS hubs FROM integration.cursor WHERE job = 'bim_source_sync'`,
        )
      )[0]?.hubs;
    connector = new SyntheticModelSourceConnector({
      fixture: tree.fixture,
      sourceSystem: SOURCE,
      knownRegions: ['US'],
    });
    await linked();
    const first = await run();
    expect(hubLines(first)).toHaveLength(2);
    expect(hubLines(first)).toEqual(
      expect.arrayContaining([line('Synthetic tree hub'), line('Second synthetic hub')]),
    );
    expect(await storedHubs()).toEqual([
      { id: tree.hubId, name: 'Synthetic tree hub' },
      { id: otherHub, name: 'Second synthetic hub' },
    ]);
    // The next list knows every region but has an invalid row in the first hub: not complete, and it names no hub.
    connector = new SyntheticModelSourceConnector({ fixture: tree.fixture, sourceSystem: SOURCE });
    tree.fixture.projectsByHub[tree.hubId]![0]!.data.push({ type: 'projects', id: 'b.bad-row' });
    nextDay();
    const incomplete = await run();
    expect(incomplete.details.projects).toMatchObject({
      listed: true,
      complete: false,
      retired: 0,
    });
    // The first hub's project is in the list, which proves that hub was read (the contract forbids listing a
    // project of a hub not read): its line goes. Nothing of the second hub is listed, so nothing proves it was read
    // in this incomplete list: its line stays (L1).
    expect(hubLines(incomplete)).toEqual([line('Second synthetic hub')]);
    expect(await storedHubs()).toEqual([{ id: otherHub, name: 'Second synthetic hub' }]);
    // A complete list clears them.
    tree.fixture.projectsByHub[tree.hubId]![0]!.data.pop();
    nextDay();
    const complete = await run();
    expect(complete.details.projects).toMatchObject({ listed: true, complete: true });
    expect(hubLines(complete)).toEqual([]);
    expect(await storedHubs()).toBeNull();
  });

  it('P2-SEC item 12: a connector that wrongly says complete together with hubsNotRead: the list is not complete and nothing is retired', async () => {
    const wrongHub = 'b.00000000-0000-4000-8000-00000000f003';
    /** Breaks the contract on purpose: its last page says complete AND names a hub it did not read. */
    class CompleteWithHubsNotRead extends SyntheticModelSourceConnector {
      override async *listProjects(
        options?: ListModelProjectsOptions,
      ): AsyncIterable<SourceModelProjectPage> {
        for await (const page of super.listProjects(options)) {
          yield page.last
            ? {
                ...page,
                complete: true,
                hubsNotRead: [
                  { externalId: wrongHub, name: 'Hub not read', reason: 'region_unknown' },
                ],
              }
            : page;
        }
      }
    }
    const m = await linked();
    tree.setDetail(newest(m.file), tower());
    await run();
    expect((await models()).map((x) => [x.name, x.retired])).toEqual([['Tower.rvt', false]]);
    // The next day the project is gone from the list, and the connector says the list is complete.
    tree.removeProject(m.projectId);
    connector = new CompleteWithHubsNotRead({ fixture: tree.fixture, sourceSystem: SOURCE });
    nextDay();
    const wrong = await run();
    // The guard `&& hubsNotRead.length === 0`: never complete with a hub not read.
    expect(wrong.details.projects).toMatchObject({ listed: true, complete: false, retired: 0 });
    expect(wrong.details.warnings).toContainEqual({ code: 'projects_incomplete' });
    // retire_after_misses is 1 in this suite: a list taken as complete would retire the project at once.
    expect(
      await rows(`SELECT retired_at, missed_reads FROM bim.source_project WHERE external_id = $1`, [
        m.projectId,
      ]),
    ).toEqual([{ retired_at: null, missed_reads: 0 }]);
    expect((await models()).map((x) => [x.name, x.retired])).toEqual([['Tower.rvt', false]]);
    expect(wrong.details.notShown).toContainEqual({
      kind: 'source_hub',
      projectId: null,
      name: 'Hub not read',
      reason: 'hub_region_unknown',
    });
  });

  it('M3 (Q609): a source project that now feeds another Nexus project: its model stays in the first, and the second says model_in_other_project', async () => {
    const m = await linked();
    tree.setDetail(newest(m.file), tower());
    await run();
    // The code moves to another Nexus project (a change on the Nexus side takes effect at once).
    await admin.query(`UPDATE core.project SET code = 'JOB-OLD' WHERE id = $1`, [m.nexus.id]);
    const other = await nexusProject('Takes the code over', m.nexus.code);
    nextTick();
    const moved = await run();
    expect(await sourceLink(m.projectId)).toEqual([
      { project_id: other.id, job_number: m.nexus.code },
    ]);
    expect((await models()).map((x) => [x.project, x.retired])).toEqual([[m.nexus.id, true]]);
    expect(moved.details.notShown).toContainEqual(
      line(other.id, 'model_file', 'model_in_other_project'),
    );
    expect(errors).toEqual([]);
  });

  it('L1: two live versions with one number: no 23505 at any run, the shown version stays, and it is said as duplicate_version_number', async () => {
    const m = await linked();
    tree.setDetail(newest(m.file), tower());
    await run();
    const v1 = (await versions(m.file))[0]!;
    const v2 = tree.addVersion(m.file);
    (
      tree.fixture.versionsByItem[m.file]!.data[0]!.attributes as { versionNumber: number }
    ).versionNumber = 1;
    tree.setDetail(v2, tower());
    const outcomes: BimSourceSyncOutcome[] = [];
    for (let i = 0; i < 2; i++) {
      nextTick();
      outcomes.push(await run());
    }
    expect(errors).toEqual([]);
    expect(outcomes.map((o) => stepOf(o).status)).toEqual(['ok', 'ok']);
    expect((await versions(m.file)).map((v) => [v.id, v.status])).toEqual([[v1.id, 'ready']]);
    for (const o of outcomes) {
      expect(o.details.notShown).toContainEqual(
        line(m.nexus.id, 'model_version', 'duplicate_version_number'),
      );
    }
    expect(outcomes[1]!.details.notShown).toEqual(outcomes[0]!.details.notShown);
  });

  it('L2: a source level without a guid gets no Nexus level; the floors are sorted by the number (-2, 9, 13), not as text', async () => {
    const m = await linked();
    tree.setDetail(newest(m.file), {
      ...tower('m'),
      levels: [
        { guid: 'lvl-x', name: 'X thirteen', elevation: 13 },
        { guid: 'lvl-y', name: 'Y nine', elevation: 9 },
        { guid: 'lvl-z', name: 'Z minus two', elevation: -2 },
        { name: 'No guid', elevation: 5 },
      ],
      planTies: [],
    });
    await run();
    expect(
      await rows(
        `SELECT name FROM bim.source_level WHERE level_guid IS NULL AND retired_at IS NULL`,
      ),
    ).toEqual([{ name: 'No guid' }]);
    expect((await levels(m.file)).map((l) => [l.sort, l.name, l.elevation])).toEqual([
      [0, 'Z minus two', '-2.00'],
      [1, 'Y nine', '9.00'],
      [2, 'X thirteen', '13.00'],
    ]);
  });

  it('L3: a model with no version to show any more: its building and levels are retired in the same run; they come back on the same rows', async () => {
    const m = await linked();
    tree.setDetail(newest(m.file), tower());
    await run();
    const before = { building: await building(m.file), levels: await levels(m.file) };
    expect(await livePlans()).toHaveLength(2);

    // Version 2 is not converted yet, and the source no longer lists version 1.
    const v2 = tree.addVersion(m.file);
    tree.fixture.versionsByItem[m.file]!.data.pop();
    nextTick();
    const empty = await run();
    expect((await versions(m.file)).map((v) => v.status)).toEqual(['retired']);
    expect(await building(m.file)).toEqual([{ ...before.building[0]!, retired: true }]);
    expect((await levels(m.file)).every((l) => l.retired)).toBe(true);
    expect(await livePlans()).toEqual([]);
    expect((await moduleRows()).map((r) => r.retired)).toEqual([true]);
    expect(last()).toMatchObject({ buildingsRetired: 1, levelsRetired: 4, plansRetired: 2 });
    expect(empty.details.notShown).toContainEqual(
      line(m.nexus.id, 'model_version', 'viewable_not_finished'),
    );

    // Version 2 is converted: the same building and levels are live again.
    tree.setDetail(v2, tower());
    nextTick();
    await run();
    expect((await versions(m.file)).map((v) => [v.no, v.status])).toEqual([
      [1, 'retired'],
      [2, 'ready'],
    ]);
    expect(await building(m.file)).toEqual(before.building);
    expect(await levels(m.file)).toEqual(before.levels);
    expect(await livePlans()).toHaveLength(2);
    expect(last()).toMatchObject({ buildingsRevived: 1, levelsRevived: 4 });
  });

  it('L5: 35 ambiguous projects and a failed file: 10 ambiguity warnings, one count for the rest, and model_files_failed is still in the list', async () => {
    // 35 Nexus projects, each fed by a source project; then a second source project with each code.
    const holders: { code: string; projectId: string }[] = [];
    for (let i = 1; i <= 35; i++) {
      const nexus = await nexusProject(`Fed ${i}`);
      holders.push({
        code: nexus.code,
        projectId: tree.addProject(`Holder ${i}`, { jobNumber: nexus.code }).projectId,
      });
    }
    // One model file that the database refuses (a trigger of the test, dropped at the end).
    const bad = await linked('Refused.rvt');
    tree.setDetail(newest(bad.file), tower());
    await admin.query(`
      CREATE FUNCTION public.p2_50_refuse_l5() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'p2_50 test: refused'; END $$`);
    await admin.query(`CREATE TRIGGER p2_50_refuse_l5 BEFORE INSERT OR UPDATE ON bim.model
                         FOR EACH ROW EXECUTE FUNCTION public.p2_50_refuse_l5()`);
    try {
      await run();
      expect(
        await rows(
          `SELECT count(*)::int AS n FROM bim.source_project WHERE project_id IS NOT NULL`,
        ),
      ).toEqual([{ n: 36 }]);
      for (const [i, h] of holders.entries())
        tree.addProject(`Newcomer ${i + 1}`, { jobNumber: h.code });
      nextDay();
      const outcome = await run();
      const warnings = outcome.details.warnings;
      expect(warnings.length).toBeLessThanOrEqual(30);
      expect(warnings).toContainEqual({ code: 'model_files_failed', count: 1 });
      expect(warnings.filter((w) => w.code === 'source_project_ambiguous')).toHaveLength(10);
      expect(warnings).toContainEqual({ code: 'source_project_ambiguous_more', count: 25 });
      expect(syncRunDetailsSchema.safeParse(outcome.details).success).toBe(true);
      // Every link stayed where it was.
      expect(
        await rows(
          `SELECT count(*)::int AS n FROM bim.source_project WHERE project_id IS NOT NULL`,
        ),
      ).toEqual([{ n: 36 }]);
    } finally {
      await admin.query(`DROP TRIGGER p2_50_refuse_l5 ON bim.model`);
      await admin.query(`DROP FUNCTION public.p2_50_refuse_l5()`);
    }
  });

  it('with the zone step of P2-51 (withZoneStep): a building retired for want of a version (L3) and revived on the same rows gets its zones back on the same rows', async () => {
    const reader = new SyntheticModelZoneReader();
    const runWithZones = (): Promise<BimSourceSyncOutcome> =>
      runBimSourceSync(
        {
          db,
          source: { connector },
          steps: createBimSourceSyncSteps(connector, { zoneReader: reader }),
          memory,
          now: () => new Date(clock),
        },
        context(),
      );
    const zones = () =>
      rows<{ id: string; level: string | null; retired: boolean }>(
        `SELECT z.id, l.name AS level, z.retired_at IS NOT NULL AS retired
           FROM core.zone z LEFT JOIN core.level l ON l.id = z.level_id
          WHERE z.source_system = 'bim' ORDER BY z.external_id`,
      );
    const m = await linked();
    const v1 = newest(m.file);
    tree.setDetail(v1, tower());
    reader.setZones(v1, [{ externalId: 'r1', name: 'Lobby', levelGuid: G.l00 }]);
    await runWithZones();
    const before = await zones();
    expect(before.map((z) => [z.level, z.retired])).toEqual([['Level 00', false]]);

    // No version to show: the building and levels are retired (L3), and the zone with them (P2-51's retire net).
    const v2 = tree.addVersion(m.file);
    tree.fixture.versionsByItem[m.file]!.data.pop();
    nextTick();
    await runWithZones();
    expect((await building(m.file))[0]).toMatchObject({ retired: true });
    expect((await zones()).map((z) => [z.id, z.retired])).toEqual([[before[0]!.id, true]]);

    // Version 2 is shown: the same building and levels come back, and the zone step reads the model again (it
    // forgot it while it had no current version), so the zone is live again on its own row.
    tree.setDetail(v2, tower());
    reader.setZones(v2, [{ externalId: 'r1', name: 'Lobby', levelGuid: G.l00 }]);
    nextTick();
    await runWithZones();
    expect((await building(m.file))[0]).toMatchObject({ retired: false });
    expect(await zones()).toEqual(before);
  });
});
