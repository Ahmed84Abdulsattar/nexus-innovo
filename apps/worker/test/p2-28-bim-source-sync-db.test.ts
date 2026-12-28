import { RequestBudget } from '@nexus/connectors-core';
import {
  AutodeskShapedTree,
  SyntheticModelSourceConnector,
  type SyntheticModelCallClass,
} from '@nexus/connectors-core/testing';
import { createDatabase, type Database } from '@nexus/db';
import { createTestDatabase, testDatabaseAdminUrl, type TestDatabase } from '@nexus/db/testing';
import { syncRunDetailsSchema, type BimSourceSyncDetails } from '@nexus/shared';
import { sql } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { JobRunContext } from '../src/common/job-runner.js';
import { BimSourceSyncJob } from '../src/jobs/bim-source-sync/bim-source-sync.job.js';
import type {
  BimSourceSyncStep,
  BimSourceSyncSteps,
} from '../src/jobs/bim-source-sync/bim-source-steps.js';
import {
  runBimSourceSync,
  type BimSourceSyncMemory,
  type BimSourceSyncOutcome,
} from '../src/jobs/bim-source-sync/bim-source-sync.js';
import type { Metrics } from '../src/observability/metrics.js';
import type { SchedulerService } from '../src/scheduler/scheduler.service.js';

/**
 * P2-28 on PostgreSQL, writing as the role `nexus_worker` (so the column grants of migration 0032 are part of the
 * test), against the synthetic Autodesk-shaped tree of the test-only kit. No network and no vendor.
 */

const SOURCE = 'autodesk_forma';
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
/** The source's own limits per minute; the job uses `bim.source_budget_share` (0.5) of each. */
const LIMITS: Record<SyntheticModelCallClass, { perMinute: number }> = {
  projects: { perMinute: 50 },
  folders: { perMinute: 300 },
  versions: { perMinute: 800 },
  download: { perMinute: 60 },
};

describe.skipIf(testDatabaseAdminUrl === undefined)('P2-28 bim-source-sync (PostgreSQL)', () => {
  let testDb: TestDatabase;
  let admin: pg.Client;
  let db: Database;
  let apiDb: Database;
  let clock: number;
  let tree: AutodeskShapedTree;
  let connector: SyntheticModelSourceConnector;
  let memory: BimSourceSyncMemory;

  const rows = async <T extends pg.QueryResultRow>(sql: string, params: unknown[] = []) =>
    (await admin.query<T>(sql, params)).rows;

  /** The context `isolatedJob` gives a run. `stopWhen`: the run's time is up at the first call after it is true. */
  const context = (stopWhen?: () => boolean): JobRunContext => {
    const controller = new AbortController();
    let timedOut = false;
    return {
      signal: controller.signal,
      deadlineAt: clock + 3_000_000,
      remainingMs: () => 3_000_000,
      get timedOut() {
        return timedOut;
      },
      call: async (fn) => {
        if (stopWhen?.() === true) {
          timedOut = true;
          controller.abort(new Error('the maximum run time was reached'));
        }
        controller.signal.throwIfAborted();
        return fn(controller.signal);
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
        .where('kind', '=', 'file')
        .where('file_type', '=', 'rvt')
        .where('tracked', '=', false)
        .where('retired_at', 'is', null)
        .executeTakeFirst();
      return { read: 0, written: Number(result.numUpdatedRows) };
    },
  };

  const run = (
    options: { steps?: BimSourceSyncSteps; ctx?: JobRunContext; database?: Database } = {},
  ): Promise<BimSourceSyncOutcome> =>
    runBimSourceSync(
      {
        db: options.database ?? db,
        source: { connector, ...(connector.budget ? { budget: connector.budget } : {}) },
        steps: options.steps ?? { markTracked: trackRvt },
        memory,
        now: () => new Date(clock),
      },
      options.ctx ?? context(),
    );
  const nextDay = (): void => void (clock += DAY);
  const nextTick = (): void => void (clock += 15 * MINUTE);

  const item = async (externalId: string) =>
    (
      await rows<{
        id: string;
        parent: string | null;
        path: string;
        missed_reads: number;
        retired: boolean;
        latest_version_no: number | null;
        tracked: boolean;
      }>(
        `SELECT i.id, p.external_id AS parent, i.path, i.missed_reads, i.retired_at IS NOT NULL AS retired,
                i.latest_version_no, i.tracked
           FROM bim.source_item i LEFT JOIN bim.source_item p ON p.id = i.parent_id WHERE i.external_id = $1`,
        [externalId],
      )
    )[0];
  /** Every row and every column of the catalogue, but when a walk last ran (each walk moves it, and the row's updated_at with it). */
  const catalogue = async () => ({
    projects: await rows(
      `SELECT to_jsonb(p) - 'last_walk_at' - 'updated_at' AS row FROM bim.source_project p ORDER BY external_id`,
    ),
    items: await rows(`SELECT to_jsonb(i) AS row FROM bim.source_item i ORDER BY id`),
    versions: await rows(`SELECT to_jsonb(v) AS row FROM bim.source_version v ORDER BY id`),
  });
  const counts = async () =>
    (
      await rows<{
        projects: number;
        items: number;
        versions: number;
        retired: number;
        missed: number;
      }>(
        `SELECT (SELECT count(*)::int FROM bim.source_project) AS projects,
                (SELECT count(*)::int FROM bim.source_item) AS items,
                (SELECT count(*)::int FROM bim.source_version) AS versions,
                (SELECT count(*)::int FROM bim.source_project WHERE retired_at IS NOT NULL)
                  + (SELECT count(*)::int FROM bim.source_item WHERE retired_at IS NOT NULL)
                  + (SELECT count(*)::int FROM bim.source_version WHERE retired_at IS NOT NULL) AS retired,
                (SELECT coalesce(sum(missed_reads), 0)::int FROM bim.source_project)
                  + (SELECT coalesce(sum(missed_reads), 0)::int FROM bim.source_item)
                  + (SELECT coalesce(sum(missed_reads), 0)::int FROM bim.source_version) AS missed`,
      )
    )[0]!;
  const setting = (key: string, value: unknown) =>
    admin.query(`UPDATE core.setting SET value = $2::jsonb WHERE key = $1`, [
      key,
      JSON.stringify(value),
    ]);
  const codes = (details: BimSourceSyncDetails): string[] => details.warnings.map((w) => w.code);

  /** One project: Project Files / Models / Tower.rvt (2 versions) and Notes.pdf, and an empty Drawings folder. */
  const smallTree = () => {
    const { projectId, topFolderId } = tree.addProject('Synthetic project');
    const models = tree.addFolder(topFolderId, 'Models');
    const drawings = tree.addFolder(topFolderId, 'Drawings');
    const tower = tree.addFile(models, 'Tower.rvt', 2);
    const notes = tree.addFile(models, 'Notes.pdf');
    return { projectId, topFolderId, models, drawings, tower, notes };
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
    apiDb = createDatabase({
      url: testDb.adminUrl,
      applicationName: 'test',
      sessionRole: 'nexus_api',
      poolMax: 2,
    });
  });
  afterAll(async () => {
    await db?.destroy();
    await apiDb?.destroy();
    await admin?.end();
    await testDb?.drop();
  });
  beforeEach(async () => {
    clock = Date.parse('2026-12-10T06:00:00Z');
    await admin.query(
      `TRUNCATE bim.source_project, bim.source_item, bim.source_version, bim.source_view, bim.source_level,
                bim.floor_plan, integration.sync_run, integration.cursor RESTART IDENTITY CASCADE`,
    );
    await setting('catalogue.retire_after_misses', 2);
    await setting('bim.source_max_depth', 12);
    await setting('bim.source_budget_share', 0.5);
    tree = new AutodeskShapedTree();
    connector = new SyntheticModelSourceConnector({ fixture: tree.fixture, sourceSystem: SOURCE });
    memory = { budgetRestored: false };
  });

  it('copies projects, folders, files and the versions of tracked files; stores no person; records the run', async () => {
    const t = smallTree();
    tree.addProject('Second project');
    const { status, details } = await run();

    expect(status).toBe('ok');
    expect(details.projects).toMatchObject({
      listed: true,
      complete: true,
      seen: 2,
      inserted: 2,
      retired: 0,
    });
    expect(details.walks).toMatchObject({ due: 2, done: 2, complete: 2, left: 0, inserted: 6 });
    expect(details.versions).toMatchObject({ files: 1, read: 1, inserted: 2, left: 0 });
    expect(details.steps).toEqual([
      { name: 'mark-tracked-test', status: 'ok', read: 0, written: 1 },
    ]);
    expect(await counts()).toEqual({ projects: 2, items: 6, versions: 2, retired: 0, missed: 0 });

    expect(await item(t.tower)).toMatchObject({
      parent: t.models,
      path: 'Project Files/Models/Tower.rvt',
      latest_version_no: 2,
      tracked: true,
    });
    // A file that is not tracked has no version rows: its versions are not asked for.
    expect((await item(t.notes))!.tracked).toBe(false);
    expect(
      await rows(
        `SELECT hub_name, region, name, last_walk_complete, project_id FROM bim.source_project ORDER BY name`,
      ),
    ).toEqual([
      {
        hub_name: 'Synthetic tree hub',
        region: 'EMEA',
        name: 'Second project',
        last_walk_complete: true,
        project_id: null,
      },
      {
        hub_name: 'Synthetic tree hub',
        region: 'EMEA',
        name: 'Synthetic project',
        last_walk_complete: true,
        project_id: null,
      },
    ]);
    // The source sends who saved what; none of it reaches the database.
    expect(JSON.stringify(tree.fixture)).toContain('Synthetic Person');
    expect(JSON.stringify(await catalogue())).not.toMatch(/Synthetic Person|SYNUSER/);

    const runs = await rows<{
      job: string;
      status: string;
      api_calls: number;
      details: unknown;
      items_written: number;
    }>(
      `SELECT job, status, api_calls, items_written, details FROM integration.sync_run WHERE source_system = $1`,
      [SOURCE],
    );
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({
      job: 'bim_source_sync',
      status: 'ok',
      // The synthetic source counts its hub list in no page's `attempts`, so the run counts one call fewer.
      api_calls: connector.calls.length - 1,
      items_written: 11,
    });
    expect(syncRunDetailsSchema.parse(runs[0]!.details)).toEqual(details);
    // The job never makes a model or a model version, and downloads nothing.
    expect(
      (await rows(`SELECT 1 FROM bim.model UNION ALL SELECT 1 FROM bim.model_version`)).length,
    ).toBe(0);
    expect(connector.calls.some((c) => c.endpointClass === 'download')).toBe(false);
  });

  it('two rhythms: a new version is seen at the next run, a new file at the next daily walk or when a walk is asked for', async () => {
    const t = smallTree();
    await run();
    const callsAfterFirst = connector.calls.length;

    tree.addVersion(t.tower, { derivative: true });
    const added = tree.addFile(t.models, 'Annex.rvt');
    nextTick();
    const second = await run();
    // Fifteen minutes later: only the version list of the tracked file was asked. No project list, no folder.
    expect(connector.calls.slice(callsAfterFirst)).toEqual([
      { endpointClass: 'versions', id: t.tower },
    ]);
    expect(second.details.projects.listed).toBe(false);
    expect(second.details.walks.due).toBe(0);
    expect(second.details.versions).toMatchObject({ read: 1, inserted: 1 });
    expect(await item(t.tower)).toMatchObject({ latest_version_no: 3 });
    expect(
      await rows(
        `SELECT version_no, has_derivative, derivative_state FROM bim.source_version ORDER BY version_no`,
      ),
    ).toEqual([
      { version_no: 1, has_derivative: false, derivative_state: null },
      { version_no: 2, has_derivative: false, derivative_state: null },
      { version_no: 3, has_derivative: true, derivative_state: null },
    ]);
    expect(await item(added)).toBeUndefined();

    // A walk that is asked for runs at the next tick, and answers the request.
    await admin.query(`UPDATE bim.source_project SET walk_requested_at = $1`, [new Date(clock)]);
    nextTick();
    const third = await run();
    expect(third.details.projects.listed).toBe(false);
    expect(third.details.walks).toMatchObject({ due: 1, done: 1, complete: 1, inserted: 1 });
    expect(await item(added)).toMatchObject({ parent: t.models, retired: false, tracked: true });
    expect(await rows(`SELECT walk_requested_at FROM bim.source_project`)).toEqual([
      { walk_requested_at: null },
    ]);
    // The new file was marked before the version lists of the same run, so its version is already there.
    expect(third.details.versions).toMatchObject({ files: 2, read: 2, inserted: 1 });

    // The next day the project list and the tree are read again by themselves.
    const another = tree.addFile(t.drawings, 'Plan.pdf');
    nextDay();
    const fourth = await run();
    expect(fourth.details.projects.listed).toBe(true);
    expect(fourth.details.walks).toMatchObject({ due: 1, done: 1, inserted: 1 });
    expect(await item(another)).toMatchObject({ path: 'Project Files/Drawings/Plan.pdf' });
  });

  it('a moved file keeps its row: only the folder above and the path change', async () => {
    const t = smallTree();
    await run();
    const before = (await item(t.tower))!;
    const versionsBefore = await rows(`SELECT id FROM bim.source_version ORDER BY id`);

    tree.move(t.tower, t.drawings);
    nextDay();
    const { details } = await run();
    const after = (await item(t.tower))!;
    expect(after).toEqual({
      ...before,
      parent: t.drawings,
      path: 'Project Files/Drawings/Tower.rvt',
    });
    expect(details.walks).toMatchObject({ inserted: 0, updated: 1, retired: 0 });
    expect(await rows(`SELECT id FROM bim.source_version ORDER BY id`)).toEqual(versionsBefore);
    expect(await counts()).toMatchObject({ items: 5, retired: 0, missed: 0 });
  });

  it('a removed folder is retired with what was in it, only after N complete walks without it; nothing is deleted', async () => {
    const t = smallTree();
    await run();
    tree.remove(t.models);

    nextDay();
    const first = await run();
    // One complete walk without it: counted, not retired.
    expect(first.details.walks).toMatchObject({ complete: 1, retired: 0 });
    for (const id of [t.models, t.tower, t.notes])
      expect(await item(id)).toMatchObject({ missed_reads: 1, retired: false });
    expect(await item(t.drawings)).toMatchObject({ missed_reads: 0, retired: false });

    nextDay();
    const second = await run();
    expect(second.details.walks.retired).toBe(3);
    for (const id of [t.models, t.tower, t.notes])
      expect(await item(id)).toMatchObject({ missed_reads: 2, retired: true });
    expect(await item(t.drawings)).toMatchObject({ missed_reads: 0, retired: false });
    // Retired, never deleted; the versions of the retired file stay as they are and are no longer asked for.
    expect(await counts()).toMatchObject({ items: 5, versions: 2 });
    expect(second.details.versions.files).toBe(0);

    nextDay();
    const third = await run();
    expect(third.details.walks.retired).toBe(0);
    expect(await item(t.tower)).toMatchObject({ missed_reads: 2, retired: true });
  });

  it('a version that is gone is retired after N clean lists without it, and is live again when it is listed again', async () => {
    const t = smallTree();
    await run();
    tree.removeNewestVersion(t.tower);
    const state = () =>
      rows(
        `SELECT version_no, missed_reads, retired_at IS NOT NULL AS retired FROM bim.source_version ORDER BY version_no`,
      );

    nextTick();
    await run();
    expect(await state()).toEqual([
      { version_no: 1, missed_reads: 0, retired: false },
      { version_no: 2, missed_reads: 1, retired: false },
    ]);
    nextTick();
    const second = await run();
    expect(second.details.versions.retired).toBe(1);
    expect((await state())[1]).toEqual({ version_no: 2, missed_reads: 2, retired: true });
    expect(await item(t.tower)).toMatchObject({ latest_version_no: 1 });

    tree.addVersion(t.tower);
    nextTick();
    const third = await run();
    expect(third.details.versions).toMatchObject({ revived: 1, inserted: 0 });
    expect((await state())[1]).toEqual({ version_no: 2, missed_reads: 0, retired: false });
  });

  it('a partial walk retires nothing: a folder that fails, a depth limit, and a run whose time is up', async () => {
    const t = smallTree();
    await run();
    tree.remove(t.tower);
    tree.remove(t.drawings);

    // 1. One folder of the walk fails: nothing is counted as missed, although two rows are gone.
    connector.failOn(t.models, new Error('synthetic source: folder unavailable'));
    nextDay();
    const failed = await run();
    expect(failed.status).toBe('partial');
    expect(codes(failed.details)).toContain('walks_incomplete');
    expect(failed.details.walks).toMatchObject({ due: 1, done: 0, complete: 0, retired: 0 });
    expect(await counts()).toMatchObject({ retired: 0, missed: 0 });
    expect(await rows(`SELECT last_walk_complete FROM bim.source_project`)).toEqual([
      { last_walk_complete: false },
    ]);
    connector.failOn(t.models, undefined);

    // 2. The depth limit cuts the walk: it is not complete, so again nothing is counted.
    await setting('bim.source_max_depth', 1);
    nextDay();
    const shallow = await run();
    expect(shallow.details.walks).toMatchObject({ done: 1, complete: 0, retired: 0 });
    expect(codes(shallow.details)).toContain('walks_incomplete');
    expect(await counts()).toMatchObject({ retired: 0, missed: 0 });
    await setting('bim.source_max_depth', 12);

    // 3. The run's time is up in the middle of the walk: what was read is kept, the walk is not recorded as done,
    //    nothing is counted, and the run records itself as partial.
    const late = tree.addFile(t.topFolderId, 'Late.rvt');
    nextDay();
    const used = connector.calls.length;
    // The synthetic walk holds one page back: the page of the top folder is handed over when the next folder is asked.
    const topFolderHandedOver = (): boolean =>
      connector.calls.slice(used).some((c) => c.endpointClass === 'folders' && c.id === t.models);
    const cut = await run({ ctx: context(topFolderHandedOver) });
    expect(cut.status).toBe('partial');
    expect(cut.details.warnings).toContainEqual({ code: 'time_limit', part: 'walks' });
    expect(cut.details.walks).toMatchObject({ due: 1, done: 0, left: 1 });
    expect(await item(late)).toMatchObject({ retired: false });
    expect(await counts()).toMatchObject({ retired: 0, missed: 0 });
    const [walk] = await rows<{ last_walk_at: Date }>(
      `SELECT last_walk_at FROM bim.source_project`,
    );
    expect(walk!.last_walk_at.getTime()).toBeLessThan(clock);
    expect(await rows(`SELECT status FROM integration.sync_run ORDER BY id DESC LIMIT 1`)).toEqual([
      { status: 'partial' },
    ]);

    // The next run goes on: the walk is still due, completes, and only now are the missing rows counted.
    nextTick();
    const resumed = await run();
    expect(resumed.details.walks).toMatchObject({ due: 1, done: 1, complete: 1, retired: 0 });
    expect(await item(t.tower)).toMatchObject({ missed_reads: 1, retired: false });
    expect(await item(t.drawings)).toMatchObject({ missed_reads: 1, retired: false });
  });

  it('retires only after catalogue.retire_after_misses complete reads in a row; a row that is seen again starts over', async () => {
    await setting('catalogue.retire_after_misses', 3);
    const t = smallTree();
    const other = tree.addProject('Second project');
    await run();

    tree.remove(t.notes);
    tree.removeProject(other.projectId);
    const project = () =>
      rows(
        `SELECT missed_reads, retired_at IS NOT NULL AS retired FROM bim.source_project WHERE external_id = $1`,
        [other.projectId],
      );
    for (const expected of [1, 2]) {
      nextDay();
      const { details } = await run();
      expect(details.walks.retired + details.projects.retired).toBe(0);
      expect(await item(t.notes)).toMatchObject({ missed_reads: expected, retired: false });
      expect(await project()).toEqual([{ missed_reads: expected, retired: false }]);
    }
    // An incomplete walk in between is no miss and does not reset the count.
    connector.failOn(t.drawings, new Error('synthetic source: folder unavailable'));
    nextDay();
    const broken = await run();
    expect(await item(t.notes)).toMatchObject({ missed_reads: 2, retired: false });
    // The project list was complete again, so the missing project reached its third miss there.
    expect(broken.details.projects.retired).toBe(1);
    expect(await project()).toEqual([{ missed_reads: 3, retired: true }]);
    connector.failOn(t.drawings, undefined);

    nextDay();
    const third = await run();
    expect(third.details.walks.retired).toBe(1);
    expect(await item(t.notes)).toMatchObject({ missed_reads: 3, retired: true });
    // A retired project is no longer walked.
    expect(third.details.walks.due).toBe(1);

    // Missed once, then listed again: the count starts over.
    tree.remove(t.tower);
    nextDay();
    await run();
    expect(await item(t.tower)).toMatchObject({ missed_reads: 1, retired: false });
    const back = tree.addFile(t.drawings, 'Tower.rvt');
    await admin.query(`UPDATE bim.source_item SET external_id = $2 WHERE external_id = $1`, [
      t.tower,
      back,
    ]);
    nextDay();
    await run();
    expect(await item(back)).toMatchObject({ missed_reads: 0, retired: false, parent: t.drawings });
  });

  it('fails closed: without a valid catalogue.retire_after_misses no miss is counted; an empty complete list counts for nothing', async () => {
    const t = smallTree();
    await run();
    tree.remove(t.notes);
    await setting('catalogue.retire_after_misses', 'soon');
    nextDay();
    const disabled = await run();
    expect(codes(disabled.details)).toContain('retire_disabled');
    expect(await counts()).toMatchObject({ retired: 0, missed: 0 });

    // The account lost every project: the list is complete and empty. No project is counted as missed.
    await setting('catalogue.retire_after_misses', 1);
    tree.removeProject(t.projectId);
    nextDay();
    const empty = await run();
    expect(empty.details.projects).toMatchObject({
      listed: true,
      complete: true,
      seen: 0,
      retired: 0,
    });
    expect(empty.details.warnings).toContainEqual({
      code: 'empty_read',
      part: 'projects',
      count: 1,
    });
    expect(await rows(`SELECT missed_reads, retired_at FROM bim.source_project`)).toEqual([
      { missed_reads: 0, retired_at: null },
    ]);
  });

  it('the same run twice changes nothing', async () => {
    smallTree();
    tree.addProject('Second project');
    await run();
    const first = await catalogue();
    const walkedAt = await rows(`SELECT last_walk_at FROM bim.source_project ORDER BY external_id`);

    // The same tick again: nothing is due but the version lists, and nothing is written.
    const again = await run();
    expect(again.details).toMatchObject({
      projects: { listed: false, inserted: 0, updated: 0 },
      walks: { due: 0 },
      versions: { read: 1, inserted: 0, updated: 0, retired: 0 },
    });
    expect(await catalogue()).toEqual(first);
    expect(await rows(`SELECT last_walk_at FROM bim.source_project ORDER BY external_id`)).toEqual(
      walkedAt,
    );

    // A day later the whole source is read again and is the same: no row changes, not even updated_at.
    nextDay();
    const full = await run();
    expect(full.status).toBe('ok');
    expect(full.details).toMatchObject({
      projects: { listed: true, seen: 2, inserted: 0, updated: 0, retired: 0, revived: 0 },
      walks: { done: 2, complete: 2, seen: 6, inserted: 0, updated: 0, retired: 0, revived: 0 },
      versions: { read: 1, seen: 2, inserted: 0, updated: 0, retired: 0, revived: 0 },
    });
    expect(await catalogue()).toEqual(first);
    expect(
      (await rows(`SELECT items_written FROM integration.sync_run ORDER BY id DESC LIMIT 1`))[0],
    ).toEqual({ items_written: 0 });
  });

  it('50 projects stay inside the budget of every endpoint class, and the run goes on where the budget stopped it', async () => {
    const budgetOf = () =>
      new RequestBudget<SyntheticModelCallClass>({ classes: LIMITS, share: 1, now: () => clock });
    for (let i = 1; i <= 50; i++) {
      const { topFolderId } = tree.addProject(`Synthetic project ${i}`);
      const models = tree.addFolder(topFolderId, 'Models');
      tree.addFolder(topFolderId, 'Drawings');
      tree.addFile(models, `Building-${i}.rvt`);
    }
    connector = new SyntheticModelSourceConnector({
      fixture: tree.fixture,
      sourceSystem: SOURCE,
      budget: budgetOf(),
    });
    const perClass = () => {
      const out = { projects: 0, folders: 0, versions: 0, download: 0 };
      for (const call of connector.calls) out[call.endpointClass] += 1;
      return out;
    };

    // Run 1. A walk takes 4 folder requests (the top folders, and the contents of three folders), so 50 projects
    // need 200; the share of 0.5 allows 150 a minute. The budget stops the walks; nothing fails.
    const first = await run();
    expect(first.status).toBe('partial');
    expect(first.details.warnings).toContainEqual({ code: 'budget', part: 'walks' });
    const firstCalls = perClass();
    expect(firstCalls.projects).toBeLessThanOrEqual(25);
    expect(firstCalls.folders).toBe(150);
    expect(firstCalls.versions).toBeLessThanOrEqual(400);
    expect(first.details.projects).toMatchObject({
      listed: true,
      complete: true,
      seen: 50,
      inserted: 50,
    });
    expect(first.details.walks).toMatchObject({ due: 50, done: 37, complete: 37, left: 13 });
    // The other parts still ran: the files found so far are tracked and their versions were read.
    expect(first.details.versions).toMatchObject({ files: 37, read: 37, left: 0 });
    expect(connector.budget!.share).toBe(0.5);

    // A restart in the same minute: the new process takes the counts back, so the budget is still used up.
    connector = new SyntheticModelSourceConnector({
      fixture: tree.fixture,
      sourceSystem: SOURCE,
      budget: budgetOf(),
    });
    memory = { budgetRestored: false };
    const restarted = await run();
    expect(restarted.details.warnings).toContainEqual({ code: 'budget', part: 'walks' });
    expect(restarted.details.walks).toMatchObject({ due: 13, done: 0, left: 13 });
    expect(perClass().folders).toBe(0);

    // Run 2, fifteen minutes later: the walks that were left are done. Nothing was retired on the way.
    nextTick();
    const second = await run();
    expect(second.status).toBe('ok');
    expect(second.details.projects.listed).toBe(false);
    expect(second.details.walks).toMatchObject({ due: 13, done: 13, complete: 13, left: 0 });
    expect(perClass().folders).toBe(52);
    expect(second.details.versions).toMatchObject({ files: 50, read: 50 });
    expect(await counts()).toEqual({
      projects: 50,
      items: 200,
      versions: 50,
      retired: 0,
      missed: 0,
    });
    expect(
      await rows(`SELECT count(*)::int AS n FROM bim.source_project WHERE last_walk_complete`),
    ).toEqual([{ n: 50 }]);
    expect(await rows(`SELECT count(*)::int AS n FROM bim.source_item WHERE tracked`)).toEqual([
      { n: 50 },
    ]);
  });

  it('the version poll goes round: a run the budget cuts goes on after the last file it finished', async () => {
    const { topFolderId } = tree.addProject('Synthetic project');
    for (let i = 1; i <= 6; i++) tree.addFile(topFolderId, `Model-${i}.rvt`);
    await run();
    // From now on the source allows 4 version requests a minute (2 at a share of 0.5).
    connector = new SyntheticModelSourceConnector({
      fixture: tree.fixture,
      sourceSystem: SOURCE,
      budget: new RequestBudget<SyntheticModelCallClass>({
        classes: { ...LIMITS, versions: { perMinute: 4 } },
        now: () => clock,
      }),
    });
    const asked: string[] = [];
    for (let tick = 0; tick < 3; tick++) {
      nextTick();
      const from = connector.calls.length;
      const { details } = await run();
      const ids = connector.calls.slice(from).map((c) => c.id);
      expect(ids).toHaveLength(2);
      asked.push(...ids);
      expect(details.versions).toMatchObject({ files: 6, read: 2, left: 4 });
    }
    // Three cut runs asked for six different files: none was asked twice while another waited.
    expect(new Set(asked).size).toBe(6);
  });

  it('steps: mark tracked runs before the version lists, the later steps after them; a failing step does not stop the run', async () => {
    smallTree();
    const order: string[] = [];
    const seen = async (name: string): Promise<void> => {
      const [row] = await rows<{ tracked: number; versions: number }>(
        `SELECT (SELECT count(*)::int FROM bim.source_item WHERE tracked) AS tracked,
                (SELECT count(*)::int FROM bim.source_version) AS versions`,
      );
      order.push(`${name}: tracked ${row!.tracked}, versions ${row!.versions}`);
    };
    const steps: BimSourceSyncSteps = {
      markTracked: {
        name: 'mark-tracked-test',
        run: async (step) => {
          await seen('before');
          return trackRvt.run(step);
        },
      },
      afterVersions: [
        { name: 'broken', run: () => Promise.reject(new Error('synthetic step failure')) },
        {
          name: 'levels-views-test',
          run: async (step) => {
            await seen('after');
            expect(step.sourceSystem).toBe(SOURCE);
            expect(step.startedAt.getTime()).toBe(clock);
            return { read: 2, written: 0 };
          },
        },
      ],
    };
    const { status, details } = await run({ steps });
    // The walk came first (the file exists), the mark before the version lists, the last step after them.
    expect(order).toEqual(['before: tracked 0, versions 0', 'after: tracked 1, versions 2']);
    expect(details.steps).toEqual([
      { name: 'mark-tracked-test', status: 'ok', read: 0, written: 1 },
      { name: 'broken', status: 'failed', read: 0, written: 0 },
      { name: 'levels-views-test', status: 'ok', read: 2, written: 0 },
    ]);
    expect(status).toBe('partial');
    expect(details.warnings).toContainEqual({ code: 'step_failed', step: 'broken' });

    // With no step at all nothing is tracked, so no version is asked for.
    await admin.query(`UPDATE bim.source_item SET tracked = false`);
    const from = connector.calls.length;
    nextTick();
    const bare = await run({ steps: {} });
    expect(bare.details.versions.files).toBe(0);
    expect(connector.calls.length).toBe(from);
  });

  it('grants: the API role cannot run the sync or write a catalogue row', async () => {
    smallTree();
    await expect(run({ database: apiDb })).rejects.toMatchObject({ code: '42501' });
    expect(await counts()).toEqual({ projects: 0, items: 0, versions: 0, retired: 0, missed: 0 });
    await run();
    for (const statement of [
      `UPDATE bim.source_item SET tracked = true`,
      `UPDATE bim.source_item SET retired_at = now()`,
      `UPDATE bim.source_version SET retired_at = now()`,
      `DELETE FROM bim.source_item`,
      `INSERT INTO bim.source_version (source_item_id, external_id, version_no) SELECT id, 'x', 1 FROM bim.source_item LIMIT 1`,
      `DELETE FROM bim.source_project`,
    ]) {
      await expect(sql.raw(statement).execute(apiDb)).rejects.toMatchObject({ code: '42501' });
    }
    // The worker itself cannot delete either.
    await expect(db.deleteFrom('bim.source_item').execute()).rejects.toMatchObject({
      code: '42501',
    });
  });

  it('the job registers only when a model source is configured', () => {
    const registered: string[] = [];
    const scheduler = {
      register: (job: { name: string }) => void registered.push(job.name),
    } as unknown as SchedulerService;
    const metrics = { increment: () => {} } as unknown as Metrics;

    const without = new BimSourceSyncJob(db, metrics, scheduler, null);
    without.onModuleInit();
    expect(without.enabled).toBe(false);
    expect(registered).toEqual([]);

    const withSource = new BimSourceSyncJob(
      db,
      metrics,
      scheduler,
      { connector },
      { markTracked: trackRvt },
    );
    withSource.onModuleInit();
    expect(withSource.enabled).toBe(true);
    expect(registered).toEqual(['bim-source-sync']);

    expect(
      () =>
        new BimSourceSyncJob(
          db,
          metrics,
          scheduler,
          { connector },
          { markTracked: { ...trackRvt, name: 'Not A Code' } },
        ),
    ).toThrow(/step name/);
  });
});
