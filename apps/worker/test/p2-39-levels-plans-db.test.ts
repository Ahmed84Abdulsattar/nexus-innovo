import { RequestBudget, type ModelVersionDetailReader } from '@nexus/connectors-core';
import {
  AutodeskShapedTree,
  SyntheticModelSourceConnector,
  modelVersionDetailViolations,
  type SyntheticModelCallClass,
  type SyntheticVersionDetail,
} from '@nexus/connectors-core/testing';
import { createDatabase, type Database } from '@nexus/db';
import { createTestDatabase, testDatabaseAdminUrl, type TestDatabase } from '@nexus/db/testing';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { JobCallTimeoutError, type JobRunContext } from '../src/common/job-runner.js';
import type { BimSourceSyncStep } from '../src/jobs/bim-source-sync/bim-source-steps.js';
import {
  runBimSourceSync,
  type BimSourceSyncMemory,
  type BimSourceSyncOutcome,
} from '../src/jobs/bim-source-sync/bim-source-sync.js';
import {
  LEVELS_PLANS_STEP_NAME,
  createLevelsPlansStep,
  linkFloorPlans,
  type LevelsPlansSummary,
} from '../src/jobs/bim-source-sync/levels-plans-step.js';

/**
 * P2-39 on PostgreSQL, as the role `nexus_worker` (so the column grants of migrations 0032 and 0033 are part of the
 * test): the levels and 2D plans step of `bim-source-sync`, against the synthetic tree of the test kit. What is
 * inside a version is given in the source-neutral form a connector returns; the Autodesk shapes behind it, and the
 * join of viewports and viewables, are tested in `packages/connectors/autodesk-forma/test/version-detail.test.ts`.
 */

const SOURCE = 'autodesk_forma';
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const LIMITS: Record<SyntheticModelCallClass, { perMinute: number }> = {
  projects: { perMinute: 50 },
  folders: { perMinute: 300 },
  versions: { perMinute: 800 },
  download: { perMinute: 60 },
  manifest: { perMinute: 300 },
  derivative: { perMinute: 300 },
};

/** Invented ids: the levels' ids inside the model, and the views' ids in the source's viewer. */
const G = { b1: 'lvl-b1', l00: 'lvl-00', l01: 'lvl-01', l02: 'lvl-02', roof: 'lvl-roof' };
const V = {
  threeD: 'view-3d',
  sheet00: 'sheet-a100',
  sheet01: 'sheet-a101',
  plan02: 'view-plan-02',
  planRoof: 'view-plan-roof',
  sheet00b: 'sheet-a100-rev-b',
};

const detail = (over: Partial<SyntheticVersionDetail> = {}): SyntheticVersionDetail => ({
  derivativeState: 'success',
  converted: true,
  views: [],
  hasLevelData: true,
  levels: [],
  planTies: [],
  invalidRows: 0,
  complete: true,
  ...over,
});

/**
 * A converted model: a 3D view, two sheets with the plans of two floors, the plan view of a third floor, and a view
 * NAMED after the roof that the model ties to no level. The basement has no 2D view at all.
 */
const tower = (): SyntheticVersionDetail =>
  detail({
    views: [
      { externalId: V.threeD, name: '{3D}', dimension: '3d', kind: 'view' },
      { externalId: V.sheet00, name: 'A-100 - Level 00 plan', dimension: '2d', kind: 'sheet' },
      { externalId: V.sheet01, name: 'A-101 - Level 01 plan', dimension: '2d', kind: 'sheet' },
      { externalId: V.plan02, name: 'Floor Plan: Level 02', dimension: '2d', kind: 'view' },
      { externalId: V.planRoof, name: 'Floor Plan: Roof', dimension: '2d' },
    ],
    levels: [
      { guid: G.b1, name: 'B1', elevation: -11.48, height: 11.48, buildingStory: true },
      { guid: G.l00, name: 'Level 00', elevation: 0, height: 13.78, buildingStory: true },
      { guid: G.l01, name: 'Level 01', elevation: 13.78, height: 11.81, buildingStory: true },
      { guid: G.l02, name: 'Level 02', elevation: 25.59, height: 11.81, buildingStory: true },
      { guid: G.roof, name: 'Roof', elevation: 37.4, height: 0, buildingStory: true },
    ],
    planTies: [
      { levelGuid: G.l00, viewExternalId: V.sheet00, via: 'sheet' },
      { levelGuid: G.l01, viewExternalId: V.sheet01, via: 'sheet' },
      { levelGuid: G.l02, viewExternalId: V.plan02, via: 'view' },
    ],
  });

describe.skipIf(testDatabaseAdminUrl === undefined)(
  'P2-39 levels and plans step (PostgreSQL)',
  () => {
    let testDb: TestDatabase;
    let admin: pg.Client;
    let db: Database;
    let clock: number;
    let tree: AutodeskShapedTree;
    let connector: SyntheticModelSourceConnector;
    let memory: BimSourceSyncMemory;
    let summaries: LevelsPlansSummary[];
    let errors: unknown[];
    /** True: the job may tell the connector to wait for budget room. */
    let waits: boolean;
    /** What a run has left of its time. */
    let remaining: number;

    const rows = async <T extends pg.QueryResultRow>(sql: string, params: unknown[] = []) =>
      (await admin.query<T>(sql, params)).rows;
    /** The call that is running now, on the test's clock. */
    let inCall: { started: number; timeoutMs: number; controller: AbortController } | undefined;
    /**
     * Time passes (a wait for budget room, a slow read). As the job runner does on the real clock: when the call
     * that is running has taken longer than its timeout, its signal aborts with the runner's timeout error.
     */
    const advance = (ms: number): void => {
      clock += ms;
      if (
        inCall &&
        !inCall.controller.signal.aborted &&
        clock - inCall.started > inCall.timeoutMs
      ) {
        inCall.controller.abort(new JobCallTimeoutError(inCall.timeoutMs));
      }
    };
    /**
     * The context `isolatedJob` gives a run. Its `call` keeps the call's timeout (10 s when none is given, the
     * runner's default): a call whose signal aborted at the timeout rejects with the runner's timeout error at
     * once, whatever the work itself ends with later, like the runner's race.
     */
    const context = (): JobRunContext => {
      const controller = new AbortController();
      return {
        signal: controller.signal,
        deadlineAt: clock + 3_000_000,
        remainingMs: () => remaining,
        timedOut: false,
        call: async (fn, options) => {
          const call = {
            started: clock,
            timeoutMs: options?.timeoutMs ?? 10_000,
            controller: new AbortController(),
          };
          inCall = call;
          // The runner's race: the call rejects AT the timeout, before the work has said how it ended.
          const timedOut = new Promise<never>((_, reject) => {
            call.controller.signal.addEventListener(
              'abort',
              () => reject(call.controller.signal.reason as Error),
              { once: true },
            );
          });
          timedOut.catch(() => {});
          const work = fn(call.controller.signal);
          work.catch(() => {});
          try {
            return await Promise.race([work, timedOut]);
          } finally {
            inCall = undefined;
          }
        },
      };
    };
    /** P2-50's place: here, every live .rvt file is tracked. */
    const trackRvt: BimSourceSyncStep = {
      name: 'mark-tracked-test',
      run: async (step) => {
        const result = await step.db
          .updateTable('bim.source_item')
          .set({ tracked: true })
          .where('file_type', '=', 'rvt')
          .where('tracked', '=', false)
          .where('retired_at', 'is', null)
          .executeTakeFirst();
        return { read: 0, written: Number(result.numUpdatedRows) };
      },
    };
    /** P2-50's `link` step: here, each source project gets a Nexus project of its own. Only linked ones are walked. */
    const linkAll: BimSourceSyncStep = {
      name: 'link-test',
      run: async () => {
        const result = await admin.query(
          `WITH due AS (SELECT id FROM bim.source_project WHERE project_id IS NULL AND retired_at IS NULL),
                made AS (INSERT INTO core.project (name, code)
                         SELECT 'Linked ' || due.id, 'LINK-' || due.id FROM due RETURNING id, code)
           UPDATE bim.source_project sp SET project_id = made.id FROM made WHERE made.code = 'LINK-' || sp.id`,
        );
        return { read: 0, written: result.rowCount ?? 0 };
      },
    };
    const run = (reader: ModelVersionDetailReader = connector): Promise<BimSourceSyncOutcome> =>
      runBimSourceSync(
        {
          db,
          source: {
            connector,
            ...(connector.budget ? { budget: connector.budget } : {}),
            ...(waits ? { setBudgetWait: (ms: number) => connector.setMaxBudgetWaitMs(ms) } : {}),
          },
          steps: {
            link: linkAll,
            markTracked: trackRvt,
            afterVersions: [
              createLevelsPlansStep(reader, {
                onSummary: (s) => summaries.push(s),
                onError: (e) => errors.push(e),
              }),
            ],
          },
          memory,
          now: () => new Date(clock),
        },
        context(),
      );
    const nextTick = (): void => void (clock += 15 * MINUTE);
    const nextDay = (): void => void (clock += DAY);
    const lastSummary = (): LevelsPlansSummary => summaries.at(-1)!;
    const stepOf = (outcome: BimSourceSyncOutcome) =>
      outcome.details.steps.find((s) => s.name === LEVELS_PLANS_STEP_NAME)!;
    const detailCalls = (from = 0): string[] =>
      connector.calls
        .slice(from)
        .flatMap((c) =>
          c.endpointClass === 'manifest' || c.endpointClass === 'derivative'
            ? [c.endpointClass]
            : [],
        );

    /** One project with one model file. `versions`: how many versions the file has. */
    const model = (name = 'Tower.rvt', versions = 1) => {
      const { projectId, topFolderId } = tree.addProject(`Project of ${name}`);
      const file = tree.addFile(topFolderId, name, versions);
      return { projectId, topFolderId, file };
    };
    const newest = (file: string): string => tree.newestVersionId(file);

    const levels = (file: string) =>
      rows<{
        id: string;
        guid: string | null;
        name: string;
        elevation: string | null;
        unit: string | null;
        plan: string | null;
        retired: boolean;
      }>(
        `SELECT l.id, l.level_guid AS guid, l.name, l.elevation::text AS elevation, l.elevation_unit AS unit,
              v.external_id AS plan, l.retired_at IS NOT NULL AS retired
         FROM bim.source_level l
         JOIN bim.source_item i ON i.id = l.source_item_id
         LEFT JOIN bim.source_view v ON v.id = l.plan_view_id
        WHERE i.external_id = $1 ORDER BY l.elevation NULLS LAST, l.name COLLATE "C", l.created_at, l.id`,
        [file],
      );
    const views = (file: string) =>
      rows<{ id: string; view: string; name: string; kind: string | null; retired: boolean }>(
        `SELECT v.id, v.external_id AS view, v.name, v.kind, v.retired_at IS NOT NULL AS retired
         FROM bim.source_view v JOIN bim.source_item i ON i.id = v.source_item_id
        WHERE i.external_id = $1 ORDER BY v.external_id COLLATE "C"`,
        [file],
      );
    /** Every floor plan link, live or retired, oldest first. */
    const plans = () =>
      rows<{ id: string; level: string; view: string; retired: boolean }>(
        `SELECT f.id, l.name AS level, v.external_id AS view, f.retired_at IS NOT NULL AS retired
         FROM bim.floor_plan f
         JOIN core.level l ON l.id = f.level_id
         JOIN bim.source_view v ON v.id = f.source_view_id
        ORDER BY f.created_at, l.name COLLATE "C", v.external_id COLLATE "C"`,
      );
    const livePlans = async () =>
      (await plans()).filter((p) => !p.retired).map(({ level, view }) => ({ level, view }));
    const versionState = (versionExternalId: string) =>
      rows<{ state: string | null; read: boolean }>(
        `SELECT derivative_state AS state, detail_read_at IS NOT NULL AS read
         FROM bim.source_version WHERE external_id = $1`,
        [versionExternalId],
      );

    /**
     * What P2-50 will do: the source project feeds a Nexus project, and the model's levels are Nexus levels, keyed by
     * `<source item external id>:<level guid>`.
     */
    const nexusLevels = async (
      m: { projectId: string; file: string },
      guids: Record<string, string>,
    ): Promise<{ project: string; building: string }> => {
      const project = (
        await rows<{ id: string }>(`INSERT INTO core.project (name) VALUES ($1) RETURNING id`, [
          `Nexus ${m.file}`,
        ])
      )[0]!.id;
      await admin.query(`UPDATE bim.source_project SET project_id = $1 WHERE external_id = $2`, [
        project,
        m.projectId,
      ]);
      const building = (
        await rows<{ id: string }>(
          `INSERT INTO core.building (project_id, name, source_system, external_id)
         VALUES ($1, 'Tower', 'bim', $2) RETURNING id`,
          [project, m.file],
        )
      )[0]!.id;
      for (const [name, guid] of Object.entries(guids)) {
        await admin.query(
          `INSERT INTO core.level (building_id, name, source_system, external_id, model_level_guid)
         VALUES ($1, $2, 'bim', $3, $4)`,
          [building, name, `${m.file}:${guid}`, guid],
        );
      }
      return { project, building };
    };
    const ALL_LEVELS = {
      B1: G.b1,
      'Level 00': G.l00,
      'Level 01': G.l01,
      'Level 02': G.l02,
      Roof: G.roof,
    };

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
                bim.floor_plan, integration.sync_run, integration.cursor RESTART IDENTITY CASCADE`,
      );
      await admin.query(`TRUNCATE core.project RESTART IDENTITY CASCADE`);
      await admin.query(
        `UPDATE core.setting SET value = '1'::jsonb WHERE key = 'catalogue.retire_after_misses'`,
      );
      tree = new AutodeskShapedTree();
      connector = new SyntheticModelSourceConnector({
        fixture: tree.fixture,
        sourceSystem: SOURCE,
      });
      memory = { budgetRestored: false };
      summaries = [];
      errors = [];
      waits = false;
      remaining = 3_000_000;
    });

    it('the fixtures of this file keep the contract of readVersionDetail', async () => {
      const m = model();
      tree.setDetail(newest(m.file), tower());
      const project = { externalId: m.projectId, hubExternalId: tree.hubId };
      const read = await connector.readVersionDetail({ externalId: newest(m.file), project });
      expect(modelVersionDetailViolations(read)).toEqual([]);
      expect(read.attempts).toBe(2);
      const nothing = await connector.readVersionDetail({ externalId: 'not-converted', project });
      expect(modelVersionDetailViolations(nothing)).toEqual([]);
      expect(nothing).toMatchObject({ converted: false, complete: false, attempts: 1 });
    });

    it('stores the views and levels of a tracked file, as reported, and waits for the Nexus levels before it links a plan', async () => {
      const m = model();
      tree.setDetail(newest(m.file), tower());
      const first = await run();
      expect(first.status).toBe('ok');
      expect(stepOf(first)).toMatchObject({ status: 'ok', read: 10 });
      expect(lastSummary()).toMatchObject({
        due: 1,
        complete: 1,
        partial: 0,
        waiting: 0,
        failed: 0,
      });
      // One read of the conversion's state and views, one of the level data. Nothing else, and nothing per user.
      expect(detailCalls()).toEqual(['manifest', 'derivative']);

      expect(await views(m.file)).toEqual([
        {
          id: expect.any(String),
          view: V.sheet00,
          name: 'A-100 - Level 00 plan',
          kind: 'sheet',
          retired: false,
        },
        {
          id: expect.any(String),
          view: V.sheet01,
          name: 'A-101 - Level 01 plan',
          kind: 'sheet',
          retired: false,
        },
        { id: expect.any(String), view: V.threeD, name: '{3D}', kind: 'view', retired: false },
        {
          id: expect.any(String),
          view: V.plan02,
          name: 'Floor Plan: Level 02',
          kind: 'view',
          retired: false,
        },
        // The model does not say whether this one is a sheet or a view: it is not guessed.
        {
          id: expect.any(String),
          view: V.planRoof,
          name: 'Floor Plan: Roof',
          kind: null,
          retired: false,
        },
      ]);
      // Elevations exactly as reported, and no unit: the source states none, so none is guessed.
      expect((await levels(m.file)).map(({ id: _id, ...rest }) => rest)).toEqual([
        { guid: G.b1, name: 'B1', elevation: '-11.48', unit: null, plan: null, retired: false },
        {
          guid: G.l00,
          name: 'Level 00',
          elevation: '0',
          unit: null,
          plan: V.sheet00,
          retired: false,
        },
        {
          guid: G.l01,
          name: 'Level 01',
          elevation: '13.78',
          unit: null,
          plan: V.sheet01,
          retired: false,
        },
        {
          guid: G.l02,
          name: 'Level 02',
          elevation: '25.59',
          unit: null,
          plan: V.plan02,
          retired: false,
        },
        // THE TRAP: a 2D view is called "Floor Plan: Roof", and the model ties it to no level. The roof has no plan.
        { guid: G.roof, name: 'Roof', elevation: '37.4', unit: null, plan: null, retired: false },
      ]);
      expect(await versionState(newest(m.file))).toEqual([{ state: 'success', read: true }]);

      // No core.level row exists yet (P2-50 makes them): the ties wait in the catalogue, and the run says so.
      expect(await plans()).toEqual([]);
      expect(lastSummary()).toMatchObject({ levelsWithoutNexusLevel: 5, plansLinked: 0 });
      expect(
        (await rows(`SELECT count(*)::int AS n FROM core.level WHERE source_system = 'bim'`))[0],
      ).toEqual({ n: 0 });

      // The same run again asks the source nothing and writes nothing.
      nextTick();
      const before = connector.calls.length;
      const again = await run();
      expect(detailCalls(before)).toEqual([]);
      expect(stepOf(again)).toMatchObject({ status: 'ok', read: 0, written: 0 });
      expect(lastSummary()).toMatchObject({ due: 0 });

      // P2-50 makes the Nexus levels. The next run links the three plans, still without a request, and never writes
      // a core.level itself.
      await nexusLevels(m, ALL_LEVELS);
      nextTick();
      const from = connector.calls.length;
      await run();
      expect(detailCalls(from)).toEqual([]);
      expect(lastSummary()).toMatchObject({ plansLinked: 3, levelsWithoutNexusLevel: 0 });
      expect(await livePlans()).toEqual([
        { level: 'Level 00', view: V.sheet00 },
        { level: 'Level 01', view: V.sheet01 },
        { level: 'Level 02', view: V.plan02 },
      ]);
      // Once more: nothing changes.
      nextTick();
      await run();
      expect(lastSummary()).toMatchObject({ plansLinked: 0, plansRetired: 0, plansRevived: 0 });
      expect(await plans()).toHaveLength(3);
    });

    it('a new version with new levels: the new ones are added, the others keep their rows', async () => {
      const m = model();
      const v1 = tower();
      v1.levels = v1.levels.slice(0, 3);
      v1.planTies = v1.planTies.slice(0, 2);
      tree.setDetail(newest(m.file), v1);
      await run();
      await nexusLevels(m, ALL_LEVELS);
      const before = await levels(m.file);
      expect(before.map((l) => l.name)).toEqual(['B1', 'Level 00', 'Level 01']);

      const v2 = tree.addVersion(m.file);
      tree.setDetail(v2, tower());
      nextTick();
      await run();
      expect(lastSummary()).toMatchObject({ due: 1, complete: 1, plansLinked: 3 });
      const after = await levels(m.file);
      expect(after.map((l) => l.name)).toEqual(['B1', 'Level 00', 'Level 01', 'Level 02', 'Roof']);
      expect(after.slice(0, 3).map((l) => l.id)).toEqual(before.map((l) => l.id));
      expect(after.every((l) => !l.retired)).toBe(true);
      expect(await livePlans()).toEqual([
        { level: 'Level 00', view: V.sheet00 },
        { level: 'Level 01', view: V.sheet01 },
        { level: 'Level 02', view: V.plan02 },
      ]);
      // Every row was seen last in the new version; the old rows were first seen in the first one.
      expect(
        await rows(
          `SELECT count(*) FILTER (WHERE l.last_seen_version_id = v2.id)::int AS last_v2,
                count(*) FILTER (WHERE l.first_seen_version_id = v2.id)::int AS first_v2
           FROM bim.source_level l JOIN bim.source_version v2 ON v2.external_id = $1`,
          [v2],
        ),
      ).toEqual([{ last_v2: 5, first_v2: 2 }]);
    });

    it('a level that is renamed keeps its row and its plan: the guid is the key', async () => {
      const m = model();
      tree.setDetail(newest(m.file), tower());
      await run();
      await nexusLevels(m, ALL_LEVELS);
      nextTick();
      await run();
      const before = await levels(m.file);
      const linksBefore = await plans();

      const renamed = tower();
      renamed.levels[1] = { ...renamed.levels[1]!, name: 'Ground Floor' };
      // A view is renamed too, to a name that looks like another level's: a name ties nothing.
      renamed.views[1] = { ...renamed.views[1]!, name: 'Floor Plan: Level 01' };
      tree.setDetail(tree.addVersion(m.file), renamed);
      nextTick();
      await run();
      const after = await levels(m.file);
      expect(after.map((l) => l.name)).toEqual([
        'B1',
        'Ground Floor',
        'Level 01',
        'Level 02',
        'Roof',
      ]);
      expect(after.map((l) => l.id)).toEqual(before.map((l) => l.id));
      expect(after[1]).toMatchObject({ guid: G.l00, plan: V.sheet00, retired: false });
      expect(after[2]).toMatchObject({ guid: G.l01, plan: V.sheet01 });
      // The links are the same rows: nothing was retired or made again.
      expect(await plans()).toEqual(linksBefore);
      expect(lastSummary()).toMatchObject({ plansLinked: 0, plansRetired: 0 });
    });

    it('a plan that moves to another view: the old link is retired and a new one is made; coming back, the old link is live again', async () => {
      const m = model();
      tree.setDetail(newest(m.file), tower());
      await run();
      await nexusLevels(m, ALL_LEVELS);
      nextTick();
      await run();
      const original = (await plans()).find((p) => p.level === 'Level 00')!;

      // Version 2: level 00 is now on a new sheet. The old sheet is still published.
      const moved = tower();
      moved.views.push({
        externalId: V.sheet00b,
        name: 'A-100 rev B',
        dimension: '2d',
        kind: 'sheet',
      });
      moved.planTies[0] = { levelGuid: G.l00, viewExternalId: V.sheet00b, via: 'sheet' };
      tree.setDetail(tree.addVersion(m.file), moved);
      nextTick();
      await run();
      expect(lastSummary()).toMatchObject({ plansLinked: 1, plansRetired: 1, plansRevived: 0 });
      expect((await plans()).filter((p) => p.level === 'Level 00')).toEqual([
        { ...original, retired: true },
        { id: expect.any(String), level: 'Level 00', view: V.sheet00b, retired: false },
      ]);
      // One live link per level, always.
      expect(await livePlans()).toEqual([
        { level: 'Level 01', view: V.sheet01 },
        { level: 'Level 02', view: V.plan02 },
        { level: 'Level 00', view: V.sheet00b },
      ]);

      // Version 3: back on the first sheet. The first link is made live again on its own row; none is inserted.
      tree.setDetail(tree.addVersion(m.file), tower());
      nextTick();
      await run();
      expect(lastSummary()).toMatchObject({ plansLinked: 0, plansRetired: 1, plansRevived: 1 });
      const level00 = (await plans()).filter((p) => p.level === 'Level 00');
      expect(level00).toHaveLength(2);
      expect(level00.find((p) => p.id === original.id)).toMatchObject({
        view: V.sheet00,
        retired: false,
      });
      // The sheet that is gone from version 3 is retired, never deleted.
      expect((await views(m.file)).find((v) => v.view === V.sheet00b)).toMatchObject({
        retired: true,
      });
    });

    it('a level with no plan gets no link, and a level that loses its plan loses its link', async () => {
      const m = model();
      tree.setDetail(newest(m.file), tower());
      await run();
      await nexusLevels(m, ALL_LEVELS);
      nextTick();
      await run();
      // The roof and the basement have a Nexus level and no plan: nothing is linked for them, by name or otherwise.
      expect((await livePlans()).map((p) => p.level)).toEqual(['Level 00', 'Level 01', 'Level 02']);

      // Version 2: the plan view of level 02 is no longer published, and nothing else shows that level.
      const without = tower();
      without.views = without.views.filter((v) => v.externalId !== V.plan02);
      without.planTies = without.planTies.filter((t) => t.levelGuid !== G.l02);
      tree.setDetail(tree.addVersion(m.file), without);
      nextTick();
      await run();
      expect(lastSummary()).toMatchObject({ plansRetired: 1, plansLinked: 0 });
      expect((await livePlans()).map((p) => p.level)).toEqual(['Level 00', 'Level 01']);
      expect((await levels(m.file)).find((l) => l.guid === G.l02)).toMatchObject({
        plan: null,
        retired: false,
      });
      expect((await views(m.file)).find((v) => v.view === V.plan02)).toMatchObject({
        retired: true,
      });
      expect(await plans()).toHaveLength(3);
    });

    it('several views tied to one level: its own plan view before a sheet, and the same choice at every run', async () => {
      const m = model();
      const both = tower();
      // Level 02 is tied to its plan view AND to two sheets that hold it; level 01 to two sheets.
      both.planTies.push(
        { levelGuid: G.l02, viewExternalId: V.sheet00, via: 'sheet' },
        { levelGuid: G.l02, viewExternalId: V.sheet01, via: 'sheet' },
        { levelGuid: G.l01, viewExternalId: V.sheet00, via: 'sheet' },
      );
      tree.setDetail(newest(m.file), both);
      await run();
      expect(lastSummary()).toMatchObject({ ambiguousPlans: 1 });
      const chosen = await levels(m.file);
      expect(chosen.find((l) => l.guid === G.l02)).toMatchObject({ plan: V.plan02 });
      const level01 = chosen.find((l) => l.guid === G.l01)!.plan;
      expect([V.sheet00, V.sheet01]).toContain(level01);
      // A new version with the same ties keeps the choice.
      tree.setDetail(tree.addVersion(m.file), both);
      nextTick();
      await run();
      expect((await levels(m.file)).find((l) => l.guid === G.l01)).toMatchObject({ plan: level01 });
    });

    it('duplicate names: two levels with one name are two rows, with a guid or without, and a sync never fails on a name', async () => {
      const m = model();
      const twins = detail({
        views: [{ externalId: V.sheet00, name: 'A-100', dimension: '2d', kind: 'sheet' }],
        levels: [
          { guid: 'gf-east', name: 'Ground Floor', elevation: 0 },
          { guid: 'gf-west', name: 'Ground Floor', elevation: 0.5 },
          { name: 'Mezzanine', elevation: 6 },
          { name: 'Mezzanine', elevation: 7 },
        ],
        planTies: [{ levelGuid: 'gf-west', viewExternalId: V.sheet00, via: 'sheet' }],
      });
      tree.setDetail(newest(m.file), twins);
      const first = await run();
      expect(first.status).toBe('ok');
      const before = await levels(m.file);
      expect(before.map(({ id: _id, unit: _unit, ...rest }) => rest)).toEqual([
        { guid: 'gf-east', name: 'Ground Floor', elevation: '0', plan: null, retired: false },
        {
          guid: 'gf-west',
          name: 'Ground Floor',
          elevation: '0.5',
          plan: V.sheet00,
          retired: false,
        },
        { guid: null, name: 'Mezzanine', elevation: '6', plan: null, retired: false },
        { guid: null, name: 'Mezzanine', elevation: '7', plan: null, retired: false },
      ]);

      // The next version lists them again, and one Mezzanine is gone: the rows are matched (by guid, and by name in
      // order where there is no guid), none is doubled, and the one that is gone is retired.
      twins.levels = twins.levels.slice(0, 3);
      tree.setDetail(tree.addVersion(m.file), twins);
      nextTick();
      await run();
      const after = await levels(m.file);
      expect(after).toHaveLength(4);
      expect(after.map((l) => l.id).sort()).toEqual(before.map((l) => l.id).sort());
      expect(
        after
          .filter((l) => l.name === 'Mezzanine')
          .map((l) => l.retired)
          .sort(),
      ).toEqual([false, true]);
      expect(after.filter((l) => l.name === 'Ground Floor').every((l) => !l.retired)).toBe(true);

      // Only the level the model ties gets the plan, although both are called "Ground Floor".
      await nexusLevels(m, { 'Ground Floor East': 'gf-east', 'Ground Floor West': 'gf-west' });
      nextTick();
      await run();
      expect(await livePlans()).toEqual([{ level: 'Ground Floor West', view: V.sheet00 }]);
    });

    it('a partial read retires nothing and takes no plan away, and the version is read again', async () => {
      const m = model();
      tree.setDetail(newest(m.file), tower());
      await run();
      await nexusLevels(m, ALL_LEVELS);
      nextTick();
      await run();
      const linksBefore = await plans();

      // Version 2 as a read that dropped a row: two levels, one view and every tie are missing from what came.
      const partial = tower();
      partial.levels = partial.levels.slice(0, 3);
      partial.levels[0] = { ...partial.levels[0]!, name: 'Basement 1' };
      partial.views = partial.views.slice(0, 4);
      partial.planTies = [];
      partial.invalidRows = 1;
      partial.complete = false;
      const v2 = tree.addVersion(m.file);
      tree.setDetail(v2, partial);
      nextTick();
      const outcome = await run();
      expect(outcome.status).toBe('ok');
      expect(lastSummary()).toMatchObject({ due: 1, complete: 0, partial: 1, plansRetired: 0 });
      // What was read is written (the new name), nothing is retired, and no tie or link is taken away.
      const after = await levels(m.file);
      expect(after.map((l) => l.name)).toEqual([
        'Basement 1',
        'Level 00',
        'Level 01',
        'Level 02',
        'Roof',
      ]);
      expect(after.every((l) => !l.retired)).toBe(true);
      expect(after.map((l) => l.plan)).toEqual([null, V.sheet00, V.sheet01, V.plan02, null]);
      expect((await views(m.file)).every((v) => !v.retired)).toBe(true);
      expect(await plans()).toEqual(linksBefore);
      expect(await versionState(v2)).toEqual([{ state: 'success', read: false }]);

      // L1: the version is not asked about at every run. Fifteen minutes later nothing is read.
      const whole = tower();
      whole.levels = whole.levels.slice(0, 4);
      tree.setDetail(v2, whole);
      nextTick();
      let from = connector.calls.length;
      await run();
      expect(detailCalls(from)).toEqual([]);
      expect(lastSummary()).toMatchObject({ due: 0 });

      // A day later it is read again. This time the read is complete: what the version does not have is retired,
      // and only now.
      nextDay();
      from = connector.calls.length;
      await run();
      expect(detailCalls(from)).toEqual(['manifest', 'derivative']);
      expect(lastSummary()).toMatchObject({ due: 1, complete: 1, partial: 0 });
      expect((await levels(m.file)).filter((l) => l.retired).map((l) => l.name)).toEqual(['Roof']);
      expect(await versionState(v2)).toEqual([{ state: 'success', read: true }]);
    });

    it('a version the source has not converted waits, and a read that fails keeps the last good rows', async () => {
      const m = model();
      tree.setDetail(newest(m.file), tower());
      await run();
      await nexusLevels(m, ALL_LEVELS);
      nextTick();
      await run();
      const good = {
        levels: await levels(m.file),
        views: await views(m.file),
        plans: await plans(),
      };

      // Version 2 exists and the source has no conversion of it: one read of its state, nothing is started, and the
      // rows of version 1 stay.
      const v2 = tree.addVersion(m.file);
      nextTick();
      let from = connector.calls.length;
      await run();
      expect(detailCalls(from)).toEqual(['manifest']);
      expect(connector.calls.slice(from).map((c) => c.endpointClass)).not.toContain('download');
      expect(lastSummary()).toMatchObject({ due: 1, waiting: 1, complete: 0 });
      expect(await versionState(v2)).toEqual([{ state: null, read: false }]);
      expect({
        levels: await levels(m.file),
        views: await views(m.file),
        plans: await plans(),
      }).toEqual(good);

      // The conversion is running: the state is kept as reported, nothing else.
      tree.setDetail(
        v2,
        detail({
          derivativeState: 'inprogress',
          converted: false,
          hasLevelData: false,
          complete: false,
        }),
      );
      nextTick();
      await run();
      expect(await versionState(v2)).toEqual([{ state: 'inprogress', read: false }]);
      expect({
        levels: await levels(m.file),
        views: await views(m.file),
        plans: await plans(),
      }).toEqual(good);

      // The read fails (the source answers 500): the step goes on, the run is not failed, and nothing changes.
      connector.failOn(v2, Object.assign(new Error('synthetic: HTTP 500'), { status: 500 }));
      nextTick();
      const failed = await run();
      expect(failed.status).toBe('ok');
      expect(stepOf(failed)).toMatchObject({ status: 'ok' });
      expect(lastSummary()).toMatchObject({ due: 1, failed: 1 });
      expect(errors).toHaveLength(1);
      expect({
        levels: await levels(m.file),
        views: await views(m.file),
        plans: await plans(),
      }).toEqual(good);

      // Converted at last, with one more level: now the rows move on.
      connector.failOn(v2, undefined);
      const done = tower();
      done.levels.push({ guid: 'lvl-plant', name: 'Plant', elevation: 45 });
      tree.setDetail(v2, done);
      // A read that failed is tried again a day later, not at the next run (L1).
      nextTick();
      from = connector.calls.length;
      await run();
      expect(detailCalls(from)).toEqual([]);
      nextDay();
      from = connector.calls.length;
      await run();
      expect(detailCalls(from)).toEqual(['manifest', 'derivative']);
      expect(lastSummary()).toMatchObject({ due: 1, complete: 1 });
      expect((await levels(m.file)).map((l) => l.name)).toContain('Plant');
      expect(await versionState(v2)).toEqual([{ state: 'success', read: true }]);
    });

    it('the budget cuts the step: what was read is kept, and the files that are left are read at the next run', async () => {
      const files = [model('A.rvt'), model('B.rvt'), model('C.rvt')];
      for (const m of files) tree.setDetail(newest(m.file), tower());
      // The source allows 4 reads of a conversion's state a minute; Nexus uses half: 2.
      connector = new SyntheticModelSourceConnector({
        fixture: tree.fixture,
        sourceSystem: SOURCE,
        budget: new RequestBudget<SyntheticModelCallClass>({
          classes: { ...LIMITS, manifest: { perMinute: 4 } },
          share: 1,
          now: () => clock,
        }),
        now: () => new Date(clock),
      });
      const first = await run();
      // The step says it was cut and keeps its counts; nothing failed. The run is partial (Q705).
      expect(first.details.warnings).toEqual([
        { code: 'step_cut', step: LEVELS_PLANS_STEP_NAME, reason: 'budget' },
      ]);
      expect(first.status).toBe('partial');
      expect(stepOf(first)).toMatchObject({ status: 'cut' });
      expect(lastSummary()).toMatchObject({ due: 3, complete: 2, cut: true });
      expect(connector.calls.filter((c) => c.endpointClass === 'manifest')).toHaveLength(2);
      const readAfter = async () =>
        (
          await rows<{ n: number }>(
            `SELECT count(DISTINCT source_item_id)::int AS n FROM bim.source_level`,
          )
        )[0]!.n;
      expect(await readAfter()).toBe(2);

      // Fifteen minutes later there is room again: only the third file is read.
      nextTick();
      const from = connector.calls.length;
      const second = await run();
      expect(second.status).toBe('ok');
      expect(detailCalls(from)).toEqual(['manifest', 'derivative']);
      expect(lastSummary()).toMatchObject({ due: 1, complete: 1, cut: false });
      expect(await readAfter()).toBe(3);
    });

    it('only tracked files are read, and only the newest version of each', async () => {
      const m = model('Tower.rvt', 3);
      const { topFolderId } = m;
      tree.addFile(topFolderId, 'Notes.pdf');
      tree.setDetail(newest(m.file), tower());
      await run();
      // Three versions and a file that is not tracked: one version was read.
      expect(connector.calls.filter((c) => c.endpointClass === 'manifest')).toHaveLength(1);
      expect(connector.calls.find((c) => c.endpointClass === 'manifest')!.id).toBe(newest(m.file));
      expect(
        await rows(
          `SELECT count(*)::int AS n FROM bim.source_version WHERE detail_read_at IS NOT NULL`,
        ),
      ).toEqual([{ n: 1 }]);
    });

    it('N5: a project that was retired with everything below it and is listed again gets its views, levels and plan links back on the same rows', async () => {
      const m = model();
      // A second project stays listed: an EMPTY project list retires nothing (P2-28).
      tree.addProject('Stays listed');
      tree.setDetail(newest(m.file), tower());
      await run();
      await nexusLevels(m, ALL_LEVELS);
      nextTick();
      await run();
      const before = {
        levels: await levels(m.file),
        views: await views(m.file),
        plans: await plans(),
      };
      expect(before.plans.filter((p) => !p.retired)).toHaveLength(3);

      // The project is gone from the source's list: after one complete read without it (the setting is 1) it is
      // retired, and its files, versions, views, levels and plan links with it.
      tree.removeProject(m.projectId);
      nextDay();
      await run();
      expect((await levels(m.file)).every((l) => l.retired)).toBe(true);
      expect((await views(m.file)).every((v) => v.retired)).toBe(true);
      expect((await plans()).every((p) => p.retired)).toBe(true);

      // It is listed again (the same ids). The walk makes the file live, the version list its version, and this step
      // reads the version again and makes the SAME rows live: nothing is inserted a second time.
      tree.restoreProject(m.projectId);
      nextDay();
      const from = connector.calls.length;
      await run();
      expect(detailCalls(from)).toEqual(['manifest', 'derivative']);
      expect(lastSummary()).toMatchObject({ due: 1, complete: 1, plansRevived: 3, plansLinked: 0 });
      expect({
        levels: await levels(m.file),
        views: await views(m.file),
        plans: await plans(),
      }).toEqual(before);
    });

    it('H1: a converted version with no level data retires no level and no plan link, and is tried again later', async () => {
      const m = model();
      tree.setDetail(newest(m.file), tower());
      await run();
      await nexusLevels(m, ALL_LEVELS);
      nextTick();
      await run();
      const good = { levels: await levels(m.file), plans: await plans() };
      expect(good.plans.filter((p) => !p.retired)).toHaveLength(3);

      // Version 2 is converted, lists the same views, and carries no level data at all (the read says "complete").
      const noLevelData = detail({ views: tower().views, hasLevelData: false });
      const v2 = tree.addVersion(m.file);
      tree.setDetail(v2, noLevelData);
      nextTick();
      const outcome = await run();
      expect(outcome.status).toBe('ok');
      expect(lastSummary()).toMatchObject({ due: 1, complete: 0, partial: 1, plansRetired: 0 });
      expect({ levels: await levels(m.file), plans: await plans() }).toEqual(good);
      expect(await versionState(v2)).toEqual([{ state: 'success', read: false }]);

      // Not asked again at the next run; asked again a day later, and still nothing is lost.
      nextTick();
      let from = connector.calls.length;
      await run();
      expect(detailCalls(from)).toEqual([]);
      nextDay();
      from = connector.calls.length;
      await run();
      expect(detailCalls(from)).toEqual(['manifest']);
      expect({ levels: await levels(m.file), plans: await plans() }).toEqual(good);

      // When the level data is there, the version is done.
      tree.setDetail(v2, tower());
      nextDay();
      await run();
      expect(lastSummary()).toMatchObject({ due: 1, complete: 1 });
      expect(await versionState(v2)).toEqual([{ state: 'success', read: true }]);

      // A file that never had a level (a drawing) is complete without level data.
      const drawing = model('Sheets.rvt');
      tree.setDetail(newest(drawing.file), noLevelData);
      nextDay();
      await run();
      expect(await versionState(newest(drawing.file))).toEqual([{ state: 'success', read: true }]);
      expect(await levels(drawing.file)).toEqual([]);
      expect((await views(drawing.file)).filter((v) => !v.retired)).toHaveLength(5);
    });

    it('M1: a read may wait for budget room longer than 10 s; a wait that is too long is a cut, never a failure', async () => {
      const files = [model('A.rvt'), model('B.rvt'), model('C.rvt')];
      for (const m of files) tree.setDetail(newest(m.file), tower());
      let slept = 0;
      let overshoot = 0;
      const tight = () =>
        new SyntheticModelSourceConnector({
          fixture: tree.fixture,
          sourceSystem: SOURCE,
          budget: new RequestBudget<SyntheticModelCallClass>({
            classes: { ...LIMITS, manifest: { perMinute: 4 } },
            share: 1,
            now: () => clock,
          }),
          now: () => new Date(clock),
          sleep: (ms: number): void => {
            slept += ms;
            advance(ms + overshoot);
          },
        });
      // Two reads a minute (half of 4). The third file waits for the next minute inside its call: far longer than
      // the runner's default of 10 s, and still not a failure.
      connector = tight();
      waits = true;
      const first = await run();
      expect(slept).toBeGreaterThan(10_000);
      expect(slept).toBeLessThanOrEqual(60_000);
      expect(lastSummary()).toMatchObject({ due: 3, complete: 3, failed: 0, cut: false });
      expect(stepOf(first)).toMatchObject({ status: 'ok' });
      expect(errors).toEqual([]);

      // A run with 20 seconds left: the connector may not wait a minute, so it refuses at once. The step is cut.
      for (const m of files) tree.setDetail(tree.addVersion(m.file), tower());
      nextTick();
      connector = tight();
      memory = { budgetRestored: false };
      remaining = 20_000;
      slept = 0;
      const short = await run();
      expect(slept).toBe(0);
      expect(stepOf(short)).toMatchObject({ status: 'cut' });
      expect(lastSummary()).toMatchObject({ due: 3, complete: 2, failed: 0, cut: true });

      // The wait takes far longer than the connector was allowed, so the call's timeout comes while the read is
      // still waiting for room. The read says so itself (a budget refusal, not a source that did not answer):
      // still a cut, the file is not counted as failed and is not put off for a day.
      remaining = 3_000_000;
      nextTick();
      connector = tight();
      memory = { budgetRestored: false };
      for (const m of files) tree.setDetail(tree.addVersion(m.file), tower());
      overshoot = 200_000;
      const lateStartedAt = clock;
      const late = await run();
      expect(stepOf(late)).toMatchObject({ status: 'cut' });
      expect(lastSummary()).toMatchObject({ due: 3, complete: 2, failed: 0, cut: true });
      expect(errors).toEqual([]);
      overshoot = 0;
      // Review N1: the version whose wait was cut goes behind the versions never tried for one poll interval (15
      // minutes, the default): it is not due a minute later, and it is due at the next run.
      expect(
        await rows(
          `SELECT detail_tried_at FROM bim.source_version
            WHERE detail_read_at IS NULL AND retired_at IS NULL AND detail_tried_at IS NOT NULL`,
        ),
      ).toEqual([{ detail_tried_at: new Date(lateStartedAt - DAY + 15 * MINUTE) }]);
      clock += MINUTE;
      expect(clock).toBeLessThan(lateStartedAt + 15 * MINUTE);
      connector = tight();
      memory = { budgetRestored: false };
      await run();
      expect(lastSummary()).toMatchObject({ due: 0 });
      clock = lateStartedAt + 15 * MINUTE;
      connector = tight();
      memory = { budgetRestored: false };
      await run();
      expect(lastSummary()).toMatchObject({ due: 1, complete: 1, failed: 0 });
    });

    it("R1: a read that does not answer in time, with no wait for the budget, is that file's failure: it is marked as tried and the next file is read in the same run", async () => {
      const files = [model('A.rvt'), model('B.rvt'), model('C.rvt')];
      for (const m of files) tree.setDetail(newest(m.file), tower());
      await run();
      const order = (
        await rows<{ external_id: string }>(
          `SELECT external_id FROM bim.source_item WHERE kind = 'file' ORDER BY id`,
        )
      ).map((r) => r.external_id);
      for (const file of order) tree.setDetail(tree.addVersion(file), tower());
      // The first file's read hangs for 200 s: longer than the download timeout plus any budget wait. The budget
      // has room all along, and the job is allowed to wait for it (so a budget wait is "possible" for every call).
      const slow = newest(order[0]!);
      waits = true;
      const reader: ModelVersionDetailReader = {
        readVersionDetail: async (version, options) => {
          if (version.externalId === slow) {
            advance(200_000);
            options?.signal?.throwIfAborted();
          }
          return connector.readVersionDetail(version, options);
        },
      };
      nextTick();
      const from = connector.calls.length;
      const outcome = await run(reader);
      expect(stepOf(outcome)).toMatchObject({ status: 'ok' });
      expect(lastSummary()).toMatchObject({ due: 3, complete: 2, failed: 1, cut: false });
      expect(errors).toHaveLength(1);
      expect((errors[0] as Error).name).toBe('JobCallTimeoutError');
      // The two files after it were read in this run.
      expect(
        connector.calls
          .slice(from)
          .filter((c) => c.endpointClass === 'manifest')
          .map((c) => c.id),
      ).toEqual([newest(order[1]!), newest(order[2]!)]);
      expect(
        await rows(
          `SELECT i.external_id AS file, v.detail_read_at IS NOT NULL AS read, v.detail_tried_at IS NOT NULL AS tried
             FROM bim.source_item i
             JOIN bim.source_version v ON v.source_item_id = i.id AND v.version_no = 2
            ORDER BY i.id`,
        ),
      ).toEqual(order.map((file, i) => ({ file, read: i !== 0, tried: i === 0 })));

      // It does not come first again at the next run: it is tried again a day later.
      nextTick();
      const again = connector.calls.length;
      await run(reader);
      expect(lastSummary()).toMatchObject({ due: 0 });
      expect(connector.calls.slice(again).filter((c) => c.endpointClass === 'manifest')).toEqual(
        [],
      );
    });

    it('M2: rows of one file that the database refuses do not stop the files after it', async () => {
      const files = [model('A.rvt'), model('B.rvt'), model('C.rvt')];
      for (const m of files) tree.setDetail(newest(m.file), tower());
      // The file that is read second lists a view with a dimension the catalogue does not take (a CHECK).
      const order = await (async () => {
        await run();
        const ids = await rows<{ external_id: string }>(
          `SELECT external_id FROM bim.source_item WHERE kind = 'file' ORDER BY id`,
        );
        return ids.map((r) => r.external_id);
      })();
      const second = order[1]!;
      const bad = tower();
      bad.views.push({ externalId: 'view-bad', name: 'Bad', dimension: '4d' as '2d' });
      for (const file of order)
        tree.setDetail(tree.addVersion(file), file === second ? bad : tower());
      nextTick();
      errors = [];
      const outcome = await run();
      expect(outcome.status).toBe('ok');
      expect(stepOf(outcome)).toMatchObject({ status: 'ok' });
      expect(lastSummary()).toMatchObject({ due: 3, complete: 2, failed: 1, cut: false });
      expect(errors).toHaveLength(1);
      // The files before and after it are done; the refused file keeps the rows of its last good version.
      expect(
        await rows(
          `SELECT i.external_id AS file, v.detail_read_at IS NOT NULL AS read, v.detail_tried_at IS NOT NULL AS tried
             FROM bim.source_item i
             JOIN bim.source_version v ON v.source_item_id = i.id AND v.version_no = 2
            ORDER BY i.id`,
        ),
      ).toEqual(order.map((file) => ({ file, read: file !== second, tried: file === second })));
      expect((await views(second)).map((v) => v.view)).not.toContain('view-bad');
      expect((await levels(second)).filter((l) => !l.retired)).toHaveLength(5);
    });

    it('L1: a version that was never tried goes before one that is due again, so a new version never waits behind a bad one', async () => {
      const old = model('Old.rvt');
      const partial = tower();
      partial.invalidRows = 1;
      partial.complete = false;
      tree.setDetail(newest(old.file), partial);
      await run();
      expect(lastSummary()).toMatchObject({ due: 1, partial: 1 });

      // A day later the old version is due again, and a new file has come. One read a minute is allowed.
      const fresh = model('New.rvt');
      tree.setDetail(newest(fresh.file), tower());
      nextDay();
      connector = new SyntheticModelSourceConnector({
        fixture: tree.fixture,
        sourceSystem: SOURCE,
        budget: new RequestBudget<SyntheticModelCallClass>({
          classes: { ...LIMITS, manifest: { perMinute: 2 } },
          share: 1,
          now: () => clock,
        }),
        now: () => new Date(clock),
      });
      memory = { budgetRestored: false };
      const from = connector.calls.length;
      await run();
      expect(lastSummary()).toMatchObject({ due: 2, complete: 1, cut: true });
      expect(connector.calls.slice(from).filter((c) => c.endpointClass === 'manifest')).toEqual([
        { endpointClass: 'manifest', id: newest(fresh.file) },
      ]);
    });

    it('L2: when the newest version is gone from the source, the version before it is read again and the catalogue follows it', async () => {
      const m = model('Tower.rvt', 2);
      const [v1] = (tree.fixture.versionsByItem[m.file]?.data ?? []).map((r) => r.id).sort();
      const three = tower();
      three.levels = three.levels.slice(0, 3);
      three.planTies = three.planTies.slice(0, 2);
      tree.setDetail(v1!, three);
      tree.setDetail(newest(m.file), tower());
      await run();
      expect((await levels(m.file)).filter((l) => !l.retired)).toHaveLength(5);
      expect(connector.calls.filter((c) => c.endpointClass === 'manifest')).toHaveLength(1);

      // Version 2 is no longer listed (the setting retires after one complete list without it).
      tree.removeNewestVersion(m.file);
      nextTick();
      const from = connector.calls.length;
      await run();
      expect(connector.calls.slice(from).filter((c) => c.endpointClass === 'manifest')).toEqual([
        { endpointClass: 'manifest', id: v1 },
      ]);
      expect(lastSummary()).toMatchObject({ due: 1, complete: 1 });
      const after = await levels(m.file);
      expect(after.filter((l) => !l.retired).map((l) => l.name)).toEqual([
        'B1',
        'Level 00',
        'Level 01',
      ]);
      expect(after.filter((l) => l.retired).map((l) => l.name)).toEqual(['Level 02', 'Roof']);
      expect(await versionState(v1!)).toEqual([{ state: 'success', read: true }]);
    });

    it('linkFloorPlans is the seam for P2-50: in its own transaction, for one file, with no request', async () => {
      const m = model();
      const other = model('Annex.rvt');
      tree.setDetail(newest(m.file), tower());
      tree.setDetail(newest(other.file), tower());
      await run();
      await nexusLevels(m, ALL_LEVELS);
      await nexusLevels(other, ALL_LEVELS);
      const itemId = (
        await rows<{ id: string }>(`SELECT id FROM bim.source_item WHERE external_id = $1`, [
          m.file,
        ])
      )[0]!.id;
      const calls = connector.calls.length;
      // As P2-50 would call it, right after it upserts the levels of one model.
      const result = await db
        .transaction()
        .execute((trx) => linkFloorPlans(trx, SOURCE, new Date(clock), itemId));
      expect(result).toEqual({ linked: 3, revived: 0, retired: 0, levelsWithoutNexusLevel: 0 });
      expect(connector.calls).toHaveLength(calls);
      // Only that file's levels were linked.
      expect(
        await rows(
          `SELECT i.external_id AS file, count(*)::int AS n FROM bim.floor_plan f
           JOIN bim.source_item i ON i.id = f.source_item_id GROUP BY 1`,
        ),
      ).toEqual([{ file: m.file, n: 3 }]);
      // A level of a building of ANOTHER Nexus project than the one the source project feeds is not linked.
      const stranger = (
        await rows<{ id: string }>(
          `INSERT INTO core.project (name) VALUES ('Stranger') RETURNING id`,
        )
      )[0]!.id;
      await admin.query(`UPDATE bim.source_project SET project_id = $1 WHERE external_id = $2`, [
        stranger,
        other.projectId,
      ]);
      const all = await db
        .transaction()
        .execute((trx) => linkFloorPlans(trx, SOURCE, new Date(clock)));
      expect(all).toEqual({ linked: 0, revived: 0, retired: 0, levelsWithoutNexusLevel: 5 });
    });
  },
);
