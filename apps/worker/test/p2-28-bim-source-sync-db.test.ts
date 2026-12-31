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
  isTransientSourceError,
  walksBehindHours,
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
  manifest: { perMinute: 300 },
  derivative: { perMinute: 300 },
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
  /** True: the job may tell the connector to wait for budget room (`setBudgetWait`). */
  let waits: boolean;
  /** What a run has left of its time, as `isolatedJob` reports it. */
  let remaining: number;

  const rows = async <T extends pg.QueryResultRow>(sql: string, params: unknown[] = []) =>
    (await admin.query<T>(sql, params)).rows;

  /** The context `isolatedJob` gives a run. `stopWhen`: the run's time is up at the first call after it is true. */
  const context = (stopWhen?: () => boolean): JobRunContext => {
    const controller = new AbortController();
    let timedOut = false;
    return {
      signal: controller.signal,
      deadlineAt: clock + 3_000_000,
      remainingMs: () => remaining,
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
  /**
   * P2-50's `link` step: here, each live source project that feeds nothing gets a Nexus project of its own (or only
   * the projects named). Only a linked project is walked (Q701).
   */
  const linkSome = (externalIds?: string[]): BimSourceSyncStep => ({
    name: 'link-test',
    run: async () => {
      const result = await admin.query(
        `WITH due AS (SELECT id FROM bim.source_project
                       WHERE project_id IS NULL AND retired_at IS NULL
                         AND ($1::text[] IS NULL OR external_id = ANY($1::text[]))),
              made AS (INSERT INTO core.project (name, code)
                       SELECT 'Linked ' || due.id, 'LINK-' || due.id FROM due RETURNING id, code)
         UPDATE bim.source_project sp SET project_id = made.id FROM made WHERE made.code = 'LINK-' || sp.id`,
        [externalIds ?? null],
      );
      return { read: 0, written: result.rowCount ?? 0 };
    },
  });
  const linkAll = linkSome();

  const run = (
    options: { steps?: BimSourceSyncSteps; ctx?: JobRunContext; database?: Database } = {},
  ): Promise<BimSourceSyncOutcome> =>
    runBimSourceSync(
      {
        db: options.database ?? db,
        source: {
          connector,
          ...(connector.budget ? { budget: connector.budget } : {}),
          ...(waits ? { setBudgetWait: (ms: number) => connector.setMaxBudgetWaitMs(ms) } : {}),
        },
        steps: options.steps ?? { link: linkAll, markTracked: trackRvt },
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
      `SELECT to_jsonb(p) - 'last_walk_at' - 'last_walk_attempt_at' - 'updated_at' AS row
         FROM bim.source_project p ORDER BY external_id`,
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
    await setting('bim.source_file_types', ['rvt', 'ifc', 'nwd', 'dwg', 'pdf']);
    waits = false;
    remaining = 3_000_000;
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
      { name: 'link-test', status: 'ok', read: 0, written: 2 },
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
        `SELECT hub_name, region, name, last_walk_complete, project_id IS NOT NULL AS linked
           FROM bim.source_project ORDER BY name`,
      ),
    ).toEqual([
      {
        hub_name: 'Synthetic tree hub',
        region: 'EMEA',
        name: 'Second project',
        last_walk_complete: true,
        linked: true,
      },
      {
        hub_name: 'Synthetic tree hub',
        region: 'EMEA',
        name: 'Synthetic project',
        last_walk_complete: true,
        linked: true,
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
      // 6 items, 2 versions and the tracked mark; 2 projects inserted and 2 linked by the test's link step.
      items_written: 13,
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
    // Retired, never deleted. The versions of the retired file are retired with it, and are no longer asked for.
    expect(await counts()).toMatchObject({ items: 5, versions: 2, retired: 5 });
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
      const out = { projects: 0, folders: 0, versions: 0, download: 0, manifest: 0, derivative: 0 };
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
    // 11 walks of 4 requests, the one the restart cut before its first request (4), and the one run 1 cut after the
    // top folder was read to its end: it asks for the top folders again and then only the two folders left (3).
    expect(perClass().folders).toBe(51);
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
      link: linkAll,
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
        // A step that stops early by itself (the source's budget refused a read): it is recorded as cut (Q705).
        { name: 'cut-test', run: () => Promise.resolve({ read: 1, written: 0, cut: true }) },
      ],
    };
    const { status, details } = await run({ steps });
    // The link first, then the walk (the file exists), the mark before the version lists, the last step after them.
    expect(order).toEqual(['before: tracked 0, versions 0', 'after: tracked 1, versions 2']);
    expect(details.steps).toEqual([
      { name: 'link-test', status: 'ok', read: 0, written: 1 },
      { name: 'mark-tracked-test', status: 'ok', read: 0, written: 1 },
      { name: 'broken', status: 'failed', read: 0, written: 0 },
      { name: 'levels-views-test', status: 'ok', read: 2, written: 0 },
      { name: 'cut-test', status: 'cut', read: 1, written: 0 },
    ]);
    expect(status).toBe('partial');
    expect(details.warnings).toContainEqual({ code: 'step_failed', step: 'broken' });
    expect(details.warnings).toContainEqual({
      code: 'step_cut',
      step: 'cut-test',
      reason: 'budget',
    });
    expect(syncRunDetailsSchema.safeParse(details).success).toBe(true);

    // A cut step alone makes the run partial: one that is cut at every run shows on integration health (Q705).
    nextTick();
    const cutOnly = await run({
      steps: {
        link: linkAll,
        markTracked: trackRvt,
        afterVersions: [
          {
            name: 'cut-test',
            run: () => Promise.resolve({ read: 0, written: 0, cut: true, cutReason: 'time_limit' }),
          },
        ],
      },
    });
    expect(cutOnly.status).toBe('partial');
    expect(cutOnly.details.warnings).toEqual([
      { code: 'step_cut', step: 'cut-test', reason: 'time_limit' },
    ]);

    // With no step at all nothing is tracked, so no version is asked for.
    await admin.query(`UPDATE bim.source_item SET tracked = false`);
    const from = connector.calls.length;
    nextTick();
    const bare = await run({ steps: {} });
    expect(bare.details.versions.files).toBe(0);
    expect(connector.calls.length).toBe(from);
  });

  // ---- the review of P2-28: H1 (a cut walk goes on), M2 (retirement goes down), Q524 ---------------------------

  const tightBudget = (foldersPerMinute: number, sleep?: (ms: number) => void) =>
    new SyntheticModelSourceConnector({
      fixture: tree.fixture,
      sourceSystem: SOURCE,
      budget: new RequestBudget<SyntheticModelCallClass>({
        classes: { ...LIMITS, folders: { perMinute: foldersPerMinute } },
        now: () => clock,
      }),
      now: () => new Date(clock),
      ...(sleep ? { sleep } : {}),
    });
  /** A project with `folders` folders below its top folder, one .pdf in each. */
  const wideProject = (name: string, folders: number) => {
    const { projectId, topFolderId } = tree.addProject(name);
    const made: { folder: string; file: string }[] = [];
    for (let i = 1; i <= folders; i++) {
      const folder = tree.addFolder(topFolderId, `Area ${i}`);
      made.push({ folder, file: tree.addFile(folder, `Sheet-${i}.pdf`) });
    }
    return { projectId, topFolderId, made };
  };
  const walkState = (projectExternalId: string) =>
    rows<{ in_progress: boolean; complete: boolean | null }>(
      `SELECT walk_started_at IS NOT NULL AS in_progress, last_walk_complete AS complete
         FROM bim.source_project WHERE external_id = $1`,
      [projectExternalId],
    );

  it('H1: a walk larger than one run goes on where it was cut, the other projects are walked meanwhile, and it retires only when it is complete', async () => {
    await setting('catalogue.retire_after_misses', 1);
    // 27 folder requests for the big project (top folders, the top folder, 25 folders); 2 for each small one.
    const big = wideProject('Big project', 25);
    const small1 = tree.addProject('Small project 1');
    const small1File = tree.addFile(small1.topFolderId, 'Site.pdf');
    tree.addFile(small1.topFolderId, 'Plan.pdf');
    const small2 = tree.addProject('Small project 2');
    tree.addFile(small2.topFolderId, 'Site.pdf');
    await run();
    expect(await counts()).toMatchObject({ projects: 3, items: 56, retired: 0, missed: 0 });

    // The next day one file is gone from the big project's last folder and one from a small project, and the
    // source allows 20 folder requests a minute: 10 at the share of 0.5. Nothing waits (no `setBudgetWait`).
    const bigFile = big.made[24]!.file;
    tree.remove(bigFile);
    tree.remove(small1File);
    // The big project was worked on longest ago, so it is first in line.
    await admin.query(
      `UPDATE bim.source_project SET last_walk_attempt_at = last_walk_attempt_at - interval '1 hour' WHERE external_id = $1`,
      [big.projectId],
    );
    nextDay();
    connector = tightBudget(20);
    memory = { budgetRestored: false };
    const folderCalls = (from: number): string[] =>
      connector.calls.slice(from).flatMap((c) => (c.endpointClass === 'folders' ? [c.id] : []));

    // Run 1: the big project takes the whole budget and is cut after its first eight folders.
    const first = await run();
    expect(first.status).toBe('partial');
    expect(first.details.warnings).toContainEqual({ code: 'budget', part: 'walks' });
    expect(first.details.walks).toMatchObject({
      due: 3,
      done: 0,
      complete: 0,
      left: 3,
      retired: 0,
    });
    expect(folderCalls(0)).toEqual([
      big.projectId,
      big.topFolderId,
      ...big.made.slice(0, 8).map((m) => m.folder),
    ]);
    expect(await walkState(big.projectId)).toEqual([{ in_progress: true, complete: true }]);
    expect(await counts()).toMatchObject({ retired: 0, missed: 0 });

    // Run 2: the cut project is behind the two others. They are walked first, and the small project's missing
    // file is retired. The big walk GOES ON: it asks for the top folders again and then only for folders 9 to 13.
    nextTick();
    let from = connector.calls.length;
    const second = await run();
    expect(second.details.walks).toMatchObject({
      due: 3,
      done: 2,
      complete: 2,
      left: 1,
      retired: 1,
    });
    const secondCalls = folderCalls(from);
    expect(secondCalls.slice(0, 4).sort()).toEqual(
      [small1.projectId, small1.topFolderId, small2.projectId, small2.topFolderId].sort(),
    );
    expect(secondCalls.slice(4)).toEqual([
      big.projectId,
      ...big.made.slice(8, 13).map((m) => m.folder),
    ]);
    expect(await item(small1File)).toMatchObject({ retired: true });
    // The big walk is not complete yet: its missing file is not even counted.
    expect(await item(bigFile)).toMatchObject({ missed_reads: 0, retired: false });

    // Run 3: only the big project is due. Folders 14 to 22.
    nextTick();
    from = connector.calls.length;
    const third = await run();
    expect(third.status).toBe('partial');
    expect(third.details.walks).toMatchObject({ due: 1, done: 0, left: 1, retired: 0 });
    expect(folderCalls(from)).toEqual([
      big.projectId,
      ...big.made.slice(13, 22).map((m) => m.folder),
    ]);
    expect(await item(bigFile)).toMatchObject({ missed_reads: 0, retired: false });

    // Run 4: the last three folders. Now the walk has read every folder, over four runs, and only now is the
    // missing file counted and retired. No other row of the big project is: they were listed by the earlier runs.
    nextTick();
    from = connector.calls.length;
    const fourth = await run();
    expect(fourth.status).toBe('ok');
    expect(fourth.details.walks).toMatchObject({
      due: 1,
      done: 1,
      complete: 1,
      left: 0,
      retired: 1,
    });
    expect(folderCalls(from)).toEqual([big.projectId, ...big.made.slice(22).map((m) => m.folder)]);
    expect(await item(bigFile)).toMatchObject({ missed_reads: 1, retired: true });
    expect(await walkState(big.projectId)).toEqual([{ in_progress: false, complete: true }]);
    expect(await counts()).toMatchObject({ items: 56, retired: 2, missed: 2 });

    // A fifth run has nothing to walk.
    nextTick();
    expect((await run()).details.walks.due).toBe(0);
  });

  it('H1: the connector waits for budget room, about a minute and never longer than the run has left', async () => {
    const wide = wideProject('Wide project', 12);
    let slept = 0;
    const sleep = (ms: number): void => {
      slept += ms;
      clock += ms;
    };
    // 14 folder requests against 10 a minute. With the wait, one run finishes the walk.
    connector = tightBudget(20, sleep);
    waits = true;
    const started = clock;
    const first = await run();
    expect(first.status).toBe('ok');
    expect(first.details.walks).toMatchObject({ due: 1, done: 1, complete: 1, left: 0 });
    expect(slept).toBeGreaterThan(0);
    expect(slept).toBeLessThanOrEqual(60_000);
    expect(clock - started).toBe(slept);

    // The same walk in a run that has 20 seconds left: room is a minute away, so the connector refuses at once,
    // the walk is cut and kept, and the next run (with time) finishes it.
    tree.addFile(wide.made[11]!.folder, 'Late.pdf');
    nextDay();
    connector = tightBudget(20, sleep);
    memory = { budgetRestored: false };
    remaining = 20_000;
    slept = 0;
    const short = await run();
    expect(short.details.warnings).toContainEqual({ code: 'budget', part: 'walks' });
    expect(short.details.walks).toMatchObject({ due: 1, done: 0, left: 1 });
    expect(slept).toBe(0);
    expect(await walkState(wide.projectId)).toEqual([{ in_progress: true, complete: true }]);

    remaining = 3_000_000;
    nextTick();
    const resumed = await run();
    expect(resumed.status).toBe('ok');
    expect(resumed.details.walks).toMatchObject({ due: 1, done: 1, complete: 1, inserted: 1 });
  });

  it('N1: a folder that was listed and then moved below a finished folder keeps the walk from completing; nothing below it gets a miss', async () => {
    await setting('catalogue.retire_after_misses', 1);
    // Two rows a page, so the folder P is read in two requests and a cut can fall between them.
    tree = new AutodeskShapedTree({ pageSize: 2 });
    connector = new SyntheticModelSourceConnector({ fixture: tree.fixture, sourceSystem: SOURCE });
    const { projectId, topFolderId } = tree.addProject('Moved folder');
    const v = tree.addFolder(topFolderId, 'V');
    tree.addFile(v, 'V.pdf');
    const p = tree.addFolder(topFolderId, 'P');
    const t = tree.addFolder(p, 'T');
    tree.addFile(p, 'P1.pdf');
    tree.addFile(p, 'P2.pdf');
    tree.addFile(p, 'P3.pdf');
    const sub = tree.addFolder(t, 'S');
    const deep = tree.addFile(sub, 'Deep.pdf');
    await run();
    expect(await counts()).toMatchObject({ items: 10, retired: 0, missed: 0 });

    // The next day the walk is cut after the first page of P: V is finished, P is open, and T was listed in P.
    nextDay();
    connector = tightBudget(8);
    memory = { budgetRestored: false };
    const first = await run();
    expect(first.details.warnings).toContainEqual({ code: 'budget', part: 'walks' });
    expect(connector.calls.filter((c) => c.endpointClass === 'folders').map((c) => c.id)).toEqual([
      projectId,
      topFolderId,
      v,
      p,
    ]);
    expect(await walkState(projectId)).toEqual([{ in_progress: true, complete: true }]);

    // Between the runs T moves below V, the folder the walk has already finished. P no longer lists T, and V is
    // not read again: no read of this walk finds T, so S and Deep.pdf are never listed by it.
    tree.move(t, v);
    nextTick();
    const second = await run();
    // The walk ran to its end and is NOT complete: nothing gets a miss, and no walk is in progress.
    expect(second.details.walks).toMatchObject({
      due: 1,
      done: 1,
      complete: 0,
      retired: 0,
      left: 0,
    });
    expect(await walkState(projectId)).toEqual([{ in_progress: false, complete: false }]);
    for (const id of [t, sub, deep])
      expect(await item(id)).toMatchObject({ missed_reads: 0, retired: false });
    expect(await counts()).toMatchObject({ retired: 0, missed: 0 });

    // The next walk starts from the top, finds T below V and is complete. Still nothing is retired.
    nextDay();
    connector = new SyntheticModelSourceConnector({ fixture: tree.fixture, sourceSystem: SOURCE });
    memory = { budgetRestored: false };
    const third = await run();
    expect(third.details.walks).toMatchObject({ due: 1, done: 1, complete: 1, retired: 0 });
    expect(await counts()).toMatchObject({ items: 10, retired: 0, missed: 0 });
    expect(
      await rows(
        `SELECT parent.external_id AS parent FROM bim.source_item i JOIN bim.source_item parent ON parent.id = i.parent_id
          WHERE i.external_id = $1`,
        [t],
      ),
    ).toEqual([{ parent: v }]);
  });

  it('N3: the walk rhythm counts from the finish, so a walk over several runs is not due again when it ends', async () => {
    // 22:50 UTC is ten minutes before the daily slot (03:00 in Dubai). The walk starts now and is cut.
    clock = Date.parse('2026-12-10T22:50:00Z');
    const wide = wideProject('Slow project', 12);
    connector = tightBudget(20);
    const first = await run();
    expect(first.details.walks).toMatchObject({ due: 1, done: 0, left: 1 });
    // 23:05: the slot has passed. The walk goes on and finishes.
    nextTick();
    const second = await run();
    expect(second.details.walks).toMatchObject({ due: 1, done: 1, complete: 1, left: 0 });
    expect(
      await rows(`SELECT last_walk_at FROM bim.source_project WHERE external_id = $1`, [
        wide.projectId,
      ]),
    ).toEqual([{ last_walk_at: new Date(clock) }]);
    // 23:20: it started before the slot and finished after it. It is not due again.
    nextTick();
    expect((await run()).details.walks.due).toBe(0);
    // The same for the rhythm of a linked project: two hours from the finish, not from the start.
    const nexusProject = (
      await rows<{ id: string }>(
        `INSERT INTO core.project (name) VALUES ('N3 project') RETURNING id`,
      )
    )[0]!.id;
    await admin.query(`UPDATE bim.source_project SET project_id = $1`, [nexusProject]);
    clock += 100 * MINUTE;
    expect((await run()).details.walks.due).toBe(0);
    clock += 21 * MINUTE;
    expect((await run()).details.walks.due).toBe(1);
  });

  it('N4: a walk that fails on a passing fault keeps its progress, for at most three failed runs in a row; a permanent error gives it up', async () => {
    const wide = wideProject('Flaky project', 6);
    const failedRuns = async () =>
      (
        await rows<{ n: number }>(
          `SELECT walk_failed_runs AS n FROM bim.source_project WHERE external_id = $1`,
          [wide.projectId],
        )
      )[0]!.n;
    const folderCalls = (from: number): string[] =>
      connector.calls.slice(from).flatMap((c) => (c.endpointClass === 'folders' ? [c.id] : []));
    const timeout = Object.assign(new Error('synthetic: no answer in time'), { code: 'timeout' });
    const fourth = wide.made[3]!.folder;

    // Run 1: the fourth folder does not answer in time. The three before it are kept.
    connector.failOn(fourth, timeout);
    const first = await run();
    expect(first.details.walks).toMatchObject({ due: 1, done: 0, complete: 0 });
    expect(await walkState(wide.projectId)).toEqual([{ in_progress: true, complete: null }]);
    expect(await failedRuns()).toBe(1);

    // Run 2: it answers again. The walk goes on: the top folders, then only the folders that were left.
    connector.failOn(fourth, undefined);
    nextTick();
    let from = connector.calls.length;
    const second = await run();
    expect(second.details.walks).toMatchObject({ due: 1, done: 1, complete: 1 });
    expect(folderCalls(from)).toEqual([wide.projectId, ...wide.made.slice(3).map((m) => m.folder)]);
    expect(await walkState(wide.projectId)).toEqual([{ in_progress: false, complete: true }]);
    expect(await failedRuns()).toBe(0);

    // A fault that does not pass: two failed runs keep the progress, the third gives the walk up.
    connector.failOn(fourth, Object.assign(new Error('synthetic: HTTP 503'), { status: 503 }));
    nextDay();
    await run();
    expect(await failedRuns()).toBe(1);
    nextTick();
    from = connector.calls.length;
    await run();
    // Still the same walk: the folders before the fourth are not asked for again.
    expect(folderCalls(from)).toEqual([wide.projectId, fourth]);
    expect(await failedRuns()).toBe(2);
    expect(await walkState(wide.projectId)).toEqual([{ in_progress: true, complete: true }]);
    nextTick();
    const third = await run();
    expect(third.details.walks).toMatchObject({ due: 1, done: 0, complete: 0 });
    expect(await walkState(wide.projectId)).toEqual([{ in_progress: false, complete: false }]);
    expect(await failedRuns()).toBe(0);
    expect(await counts()).toMatchObject({ retired: 0, missed: 0 });

    // A permanent error (the folder may not be read) gives the walk up at once, and the next walk starts from the top.
    connector.failOn(fourth, Object.assign(new Error('synthetic: HTTP 403'), { status: 403 }));
    nextDay();
    await run();
    expect(await walkState(wide.projectId)).toEqual([{ in_progress: false, complete: false }]);
    expect(await failedRuns()).toBe(0);
    connector.failOn(fourth, undefined);
    nextDay();
    from = connector.calls.length;
    const last = await run();
    expect(last.details.walks).toMatchObject({ due: 1, done: 1, complete: 1 });
    expect(folderCalls(from)).toHaveLength(8);
  });

  it('N4: which errors are passing faults', () => {
    const withProps = (props: Record<string, unknown>) => Object.assign(new Error('x'), props);
    for (const error of [
      withProps({ code: 'timeout' }),
      withProps({ code: 'unreachable' }),
      withProps({ code: 'server', status: 502 }),
      withProps({ status: 500 }),
      withProps({ status: 429 }),
      withProps({ code: 'ECONNRESET' }),
      withProps({ code: 'UND_ERR_SOCKET' }),
      Object.assign(new Error('x'), { name: 'JobCallTimeoutError' }),
    ]) {
      expect(isTransientSourceError(error), JSON.stringify({ ...error, name: error.name })).toBe(
        true,
      );
    }
    for (const error of [
      new Error('x'),
      withProps({ code: 'forbidden', status: 403 }),
      withProps({ code: 'not_found', status: 404 }),
      withProps({ code: 'invalid_answer' }),
      withProps({ code: 'auth', status: 401 }),
      'timeout',
      undefined,
    ]) {
      expect(isTransientSourceError(error)).toBe(false);
    }
  });

  it('M2: a retired file takes its versions, views, levels and floor plan with it; a retired project takes everything; listed again, the walk revives', async () => {
    await setting('catalogue.retire_after_misses', 1);
    const t = smallTree();
    const other = tree.addProject('Second project');
    tree.addFile(other.topFolderId, 'Keep.rvt');
    await run();

    // What P2-39 and P2-50 will write: a 2D view and a level of the model, and the level's floor plan.
    const one = async (sql: string, params: unknown[]): Promise<string> =>
      (await rows<{ id: string }>(sql, params))[0]!.id;
    const nexusProject = await one(
      `INSERT INTO core.project (name) VALUES ('M2 project') RETURNING id`,
      [],
    );
    await admin.query(`UPDATE bim.source_project SET project_id = $1 WHERE external_id = $2`, [
      nexusProject,
      t.projectId,
    ]);
    const building = await one(
      `INSERT INTO core.building (project_id, name, source_system, external_id) VALUES ($1, 'Tower', 'bim', 'm2-b') RETURNING id`,
      [nexusProject],
    );
    const level = await one(
      `INSERT INTO core.level (building_id, name, source_system, external_id) VALUES ($1, 'L01', 'bim', 'm2-l') RETURNING id`,
      [building],
    );
    const tower = (await item(t.tower))!.id;
    const version = await one(
      `SELECT id FROM bim.source_version WHERE source_item_id = $1 AND version_no = 2`,
      [tower],
    );
    const view = await one(
      `INSERT INTO bim.source_view (source_item_id, external_id, name, dimension, first_seen_version_id, last_seen_version_id)
       VALUES ($1, 'g1', 'Level 01', '2d', $2, $2) RETURNING id`,
      [tower, version],
    );
    await admin.query(
      `INSERT INTO bim.source_level (source_item_id, name, first_seen_version_id, last_seen_version_id) VALUES ($1, 'L01', $2, $2)`,
      [tower, version],
    );
    await admin.query(
      `INSERT INTO bim.floor_plan (project_id, level_id, source_view_id, source_item_id) VALUES ($1, $2, $3, $4)`,
      [nexusProject, level, view, tower],
    );
    const live = async () =>
      (
        await rows<Record<string, number>>(
          `SELECT (SELECT count(*)::int FROM bim.source_item WHERE retired_at IS NULL) AS items,
                  (SELECT count(*)::int FROM bim.source_version WHERE retired_at IS NULL) AS versions,
                  (SELECT count(*)::int FROM bim.source_view WHERE retired_at IS NULL) AS views,
                  (SELECT count(*)::int FROM bim.source_level WHERE retired_at IS NULL) AS levels,
                  (SELECT count(*)::int FROM bim.floor_plan WHERE retired_at IS NULL) AS plans,
                  (SELECT count(*)::int FROM bim.source_project WHERE retired_at IS NULL) AS projects`,
        )
      )[0]!;
    // 5 items of the first project and 2 of the second; 2 versions of Tower.rvt and 1 of Keep.rvt.
    expect(await live()).toEqual({
      items: 7,
      versions: 3,
      views: 1,
      levels: 1,
      plans: 1,
      projects: 2,
    });

    // 1. The file is gone: it is retired, and what hangs on it in the same transaction. Nothing is deleted.
    tree.remove(t.tower);
    await admin.query(`UPDATE bim.source_project SET walk_requested_at = now()`);
    nextTick();
    const first = await run();
    expect(first.details.walks.retired).toBe(1);
    expect(await live()).toEqual({
      items: 6,
      versions: 1,
      views: 0,
      levels: 0,
      plans: 0,
      projects: 2,
    });
    expect(
      await rows(
        `SELECT count(*)::int AS n FROM bim.source_version UNION ALL SELECT count(*)::int FROM bim.floor_plan`,
      ),
    ).toEqual([{ n: 3 }, { n: 1 }]);

    // 2. The whole project is gone from the project list: it is retired with every item below it.
    tree.removeProject(t.projectId);
    nextDay();
    const second = await run();
    expect(second.details.projects.retired).toBe(1);
    expect(await live()).toEqual({
      items: 2,
      versions: 1,
      views: 0,
      levels: 0,
      plans: 0,
      projects: 1,
    });

    // 3. Listed again: the project is live at once, its tree is read in the same run and the walk revives what is
    //    there. The file that is still gone, and the view, the level and the plan stay retired: the steps that
    //    read a version (P2-39) and link a level (P2-50) make them again.
    tree.restoreProject(t.projectId);
    nextDay();
    const third = await run();
    expect(third.details.projects.revived).toBe(1);
    expect(third.details.walks.revived).toBe(4);
    expect(await live()).toEqual({
      items: 6,
      versions: 1,
      views: 0,
      levels: 0,
      plans: 0,
      projects: 2,
    });
    expect(await item(t.tower)).toMatchObject({ retired: true });
    expect(await item(t.notes)).toMatchObject({ retired: false, missed_reads: 0 });
  });

  it('a complete walk counts a miss for any file it did not list, whatever its type', async () => {
    await setting('catalogue.retire_after_misses', 1);
    const t = smallTree();
    await run();
    // .pdf is no longer a type the walk keeps: the walk does not list Notes.pdf any more, so it is retired.
    await setting('bim.source_file_types', ['rvt']);
    nextDay();
    const { details } = await run();
    expect(details.walks).toMatchObject({ complete: 1, retired: 1 });
    expect(await item(t.notes)).toMatchObject({ missed_reads: 1, retired: true });
    expect(await item(t.tower)).toMatchObject({ missed_reads: 0, retired: false });
  });

  it('Q524, Q701: only a project that feeds a Nexus project is walked, every bim.source_linked_walk_hours and at least daily; one that is not linked is never walked', async () => {
    const linked = smallTree();
    const unlinked = tree.addProject('Not linked');
    const elsewhere = tree.addFile(unlinked.topFolderId, 'Other.rvt');
    const steps: BimSourceSyncSteps = { link: linkSome([linked.projectId]), markTracked: trackRvt };
    const unlinkedCalls = (from: number) =>
      connector.calls.slice(from).filter((c) => c.id === unlinked.projectId);
    const first = await run({ steps });
    // Both are listed; only the linked one is walked, and the run is complete.
    expect(first.status).toBe('ok');
    expect(first.details.projects).toMatchObject({ listed: true, seen: 2, inserted: 2 });
    expect(first.details.walks).toMatchObject({ due: 1, done: 1, complete: 1, left: 0 });
    expect(unlinkedCalls(0)).toEqual([]);
    expect(await item(elsewhere)).toBeUndefined();
    expect(first.details.versions).toMatchObject({ files: 1, read: 1 });
    const added = tree.addFile(linked.models, 'Annex.pdf');

    // An hour later nothing is due.
    clock += 60 * MINUTE;
    expect((await run({ steps })).details.walks.due).toBe(0);
    // Two hours after the walk: the linked project. The project list is still daily.
    clock += 61 * MINUTE;
    const second = await run({ steps });
    expect(second.details.projects.listed).toBe(false);
    expect(second.details.walks).toMatchObject({ due: 1, done: 1, complete: 1, inserted: 1 });
    expect(await item(added)).toMatchObject({ retired: false });
    // With the setting at 6 hours, two more hours are not enough.
    await setting('bim.source_linked_walk_hours', 6);
    clock += 121 * MINUTE;
    expect((await run({ steps })).details.walks.due).toBe(0);
    await setting('bim.source_linked_walk_hours', 2);
    // The next day: the project list again, and still only the linked project is walked. Even a walk asked for
    // does not walk a project that is not linked.
    await admin.query(
      `UPDATE bim.source_project SET walk_requested_at = $1 WHERE external_id = $2`,
      [new Date(clock), unlinked.projectId],
    );
    nextDay();
    const from = connector.calls.length;
    const daily = await run({ steps });
    expect(daily.details.projects.listed).toBe(true);
    expect(daily.details.walks).toMatchObject({ due: 1, done: 1, complete: 1 });
    expect(unlinkedCalls(from)).toEqual([]);
    expect(await item(elsewhere)).toBeUndefined();

    // Once it is linked, it is walked in the same run.
    nextTick();
    const now = await run({ steps: { link: linkAll, markTracked: trackRvt } });
    expect(now.details.walks).toMatchObject({ due: 1, done: 1, complete: 1 });
    expect(await item(elsewhere)).toMatchObject({ retired: false, tracked: true });
    expect(now.details.versions).toMatchObject({ files: 2, read: 2 });
  });

  it('Q700: the walks get half of the run; a walk longer than that goes on at the next run, and the version lists and the steps still run', async () => {
    // Run 1: a small linked project with a tracked file.
    const t = smallTree();
    await run();
    // Then a project of 80 folders: 82 folder requests, at 10 a minute (20 at a share of 0.5), with the connector
    // waiting for room. That is about 8 minutes; the run has 10, so its walks get 5.
    const big = wideProject('Big project', 80);
    let slept = 0;
    connector = tightBudget(20, (ms) => {
      slept += ms;
      clock += ms;
    });
    memory = { budgetRestored: false };
    waits = true;
    tree.addVersion(t.tower);
    nextDay();
    const runOf = (runMs: number): JobRunContext => {
      const controller = new AbortController();
      const end = clock + runMs;
      return {
        signal: controller.signal,
        deadlineAt: end,
        remainingMs: () => Math.max(0, end - clock),
        timedOut: false,
        call: async (fn) => fn(controller.signal),
      };
    };
    const order: string[] = [];
    const after: BimSourceSyncStep = {
      name: 'after-test',
      run: async () => {
        order.push('after');
        return { read: 0, written: 0 };
      },
    };
    const started = clock;
    const first = await run({
      steps: { link: linkAll, markTracked: trackRvt, afterVersions: [after] },
      ctx: runOf(10 * MINUTE),
    });
    // The walks stopped at about half of the run (the budget gives 10 requests a minute, so the last wait may be
    // refused a minute early), with time left: not cut by the run's time.
    expect(slept).toBeGreaterThan(0);
    expect(clock - started).toBeGreaterThanOrEqual(4 * MINUTE);
    expect(clock - started).toBeLessThan(6 * MINUTE);
    expect(codes(first.details)).not.toContain('time_limit');
    expect(first.details.walks.done).toBe(0);
    expect(first.details.walks.left).toBeGreaterThanOrEqual(1);
    expect(await walkState(big.projectId)).toEqual([{ in_progress: true, complete: null }]);
    // The version list of the tracked file was read, and the steps ran, in the same run.
    expect(first.details.versions).toMatchObject({ files: 1, read: 1, inserted: 1, left: 0 });
    expect(order).toEqual(['after']);
    expect(first.details.steps.map((step) => [step.name, step.status])).toEqual([
      ['link-test', 'ok'],
      ['mark-tracked-test', 'ok'],
      ['after-test', 'ok'],
    ]);

    // The next run goes on with the folders that are left and finishes the walk.
    nextTick();
    const second = await run({
      steps: { link: linkAll, markTracked: trackRvt, afterVersions: [after] },
      ctx: runOf(10 * MINUTE),
    });
    expect(second.details.walks.complete).toBeGreaterThanOrEqual(1);
    expect(await walkState(big.projectId)).toEqual([{ in_progress: false, complete: true }]);
    expect(order).toEqual(['after', 'after']);
  });

  it('Q702: walks_behind shows the age of the oldest linked walk over 24 hours, and the run is partial', async () => {
    const a = smallTree();
    const b = tree.addProject('Second project');
    tree.addFile(b.topFolderId, 'Site.pdf');
    const c = tree.addProject('Never walked');
    tree.addFile(c.topFolderId, 'Plan.pdf');
    const first = await run();
    expect(first.status).toBe('ok');
    expect(codes(first.details)).not.toContain('walks_behind');

    // A's last walk finished 50 hours ago, B's an hour ago, and C (linked) was never walked: C is not counted.
    await admin.query(
      `UPDATE bim.source_project SET last_walk_at = $1, last_walk_attempt_at = $1 WHERE external_id = $2`,
      [new Date(clock - 50 * 60 * MINUTE), a.projectId],
    );
    await admin.query(
      `UPDATE bim.source_project SET last_walk_at = $1, last_walk_attempt_at = $1 WHERE external_id = $2`,
      [new Date(clock - 60 * MINUTE), b.projectId],
    );
    await admin.query(
      `UPDATE bim.source_project SET last_walk_at = NULL, last_walk_complete = NULL WHERE external_id = $1`,
      [c.projectId],
    );
    // A run whose time is up at its first call walks nothing, and still measures the lag.
    nextTick();
    const behind = await run({ ctx: context(() => true) });
    expect(behind.status).toBe('partial');
    expect(behind.details.warnings).toContainEqual({
      code: 'walks_behind',
      oldestWalkHours: 50,
      projects: 1,
    });
    expect(syncRunDetailsSchema.parse(behind.details)).toEqual(behind.details);

    // A run that walks them clears it.
    nextTick();
    const caught = await run();
    expect(caught.details.walks).toMatchObject({ due: 2, done: 2, left: 0 });
    expect(codes(caught.details)).not.toContain('walks_behind');
    expect(caught.status).toBe('ok');
  });

  it('Q702, P2-50c F1: the limit of walks_behind is twice bim.source_linked_walk_hours, at least a day', async () => {
    expect([1, 2, 12, 13, 48, 168].map(walksBehindHours)).toEqual([24, 24, 24, 26, 96, 336]);
    const a = smallTree();
    await setting('bim.source_linked_walk_hours', 48);
    try {
      expect((await run()).status).toBe('ok');
      // At a 48 hour interval a walk of 50 hours ago is on time: not behind, the run is ok.
      const ago = async (hours: number) =>
        admin.query(
          `UPDATE bim.source_project SET last_walk_at = $1, last_walk_attempt_at = $1 WHERE external_id = $2`,
          [new Date(clock - hours * 60 * MINUTE), a.projectId],
        );
      await ago(50);
      nextTick();
      const onTime = await run({ ctx: context(() => true) });
      expect(codes(onTime.details)).not.toContain('walks_behind');
      // Past twice the interval (96 hours) it is behind.
      await ago(100);
      nextTick();
      const behind = await run({ ctx: context(() => true) });
      expect(behind.status).toBe('partial');
      expect(behind.details.warnings).toContainEqual({
        code: 'walks_behind',
        oldestWalkHours: 100,
        projects: 1,
      });
    } finally {
      await setting('bim.source_linked_walk_hours', 2);
    }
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

  it('Q717: core.source_system.enabled is a deploy kill switch; migration 0038 sets the source enabled', async () => {
    expect(await rows(`SELECT enabled FROM core.source_system WHERE code = $1`, [SOURCE])).toEqual([
      { enabled: true },
    ]);
    smallTree();
    const scheduler = { register: () => {} } as unknown as SchedulerService;
    const metrics = { increment: () => {} } as unknown as Metrics;
    const job = new BimSourceSyncJob(
      db,
      metrics,
      scheduler,
      { connector },
      { link: linkAll, markTracked: trackRvt },
    );
    await admin.query(`UPDATE core.source_system SET enabled = false WHERE code = $1`, [SOURCE]);
    try {
      // Switched off: no call, no row, no run record.
      expect(await job.run(context())).toBeNull();
      expect(connector.calls).toEqual([]);
      expect(await counts()).toMatchObject({ projects: 0, items: 0 });
      expect(await rows(`SELECT 1 FROM integration.sync_run`)).toEqual([]);
    } finally {
      await admin.query(`UPDATE core.source_system SET enabled = true WHERE code = $1`, [SOURCE]);
    }
    // Switched on: the run goes ahead.
    const outcome = await job.run(context());
    expect(outcome?.status).toBe('ok');
    expect(connector.calls.length).toBeGreaterThan(0);
    expect((await counts()).projects).toBe(1);
    expect((await counts()).items).toBeGreaterThan(0);
    expect(await rows(`SELECT status FROM integration.sync_run`)).toEqual([{ status: 'ok' }]);
  });

  it('the job registers only when a model source and its steps are configured', () => {
    const registered: string[] = [];
    const scheduler = {
      register: (job: { name: string }) => void registered.push(job.name),
    } as unknown as SchedulerService;
    const metrics = { increment: () => {} } as unknown as Metrics;

    const without = new BimSourceSyncJob(db, metrics, scheduler, null);
    without.onModuleInit();
    expect(without.enabled).toBe(false);
    expect(registered).toEqual([]);
    // A model source with no steps is not registered either (Q706).
    const noSteps = new BimSourceSyncJob(db, metrics, scheduler, { connector }, null);
    noSteps.onModuleInit();
    expect(noSteps.enabled).toBe(false);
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
    expect(
      () =>
        new BimSourceSyncJob(
          db,
          metrics,
          scheduler,
          { connector },
          { link: { ...linkAll, name: 'Not A Code' } },
        ),
    ).toThrow(/step name/);
  });
});
