import { randomBytes } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { applyRoles, migrate } from '../src/admin/migrate.js';
import { createTestDatabase, testDatabaseAdminUrl, type TestDatabase } from '../src/testing.js';

/**
 * Migration 0032_bim_source (P2-28; docs/proposals/phase2/05-architecture.md section 8.6a; ADR 0025 and 0026): the
 * six tables of the source catalogue, their keys and checks, worker-only writes by column (the API reads two tables
 * and the views bim.api_source_item and bim.api_source_view, and writes none), the three guards, "retire, never delete", the settings, and
 * the down.
 * In Azure a service logs in as a MEMBER of its role, so member logins are tried too.
 */

/** 0032 and every migration after it: the down test reverts them all, so a later migration does not break it. */
const FROM_0032 = readdirSync(fileURLToPath(new URL('../migrations/', import.meta.url)))
  .filter((f) => /^\d{4}_.+\.sql$/.test(f))
  .map((f) => f.replace(/\.sql$/, ''))
  .filter((name) => name >= '0032_bim_source')
  .sort();

const TABLES = [
  'bim.source_project',
  'bim.source_item',
  'bim.source_version',
  'bim.source_view',
  'bim.source_level',
  'bim.floor_plan',
] as const;
/** The API's only way to a file row (review M4), and to the sheets and views of such a file (N2). */
const API_VIEW = 'bim.api_source_item';
const API_VIEW_OF_VIEWS = 'bim.api_source_view';
const SETTINGS = [
  'bim.source_budget_share',
  'bim.source_file_types',
  'bim.source_linked_walk_hours',
  'bim.source_max_depth',
  'bim.source_poll_minutes',
  'bim.source_walk_hour_local',
  'job.bim-source-sync.max_run_seconds',
];

const sqlState = (p: Promise<unknown>): Promise<string | undefined> =>
  p.then(
    () => undefined,
    (e: { code?: string }) => e.code,
  );
const tag = (): string => randomBytes(4).toString('hex');

const grants = async (c: pg.Client) =>
  (
    await c.query(
      `SELECT r || ' ' || t AS who,
              has_table_privilege(r, t, 'SELECT') AS sel,
              has_table_privilege(r, t, 'INSERT') OR has_table_privilege(r, t, 'UPDATE') AS whole_table,
              has_table_privilege(r, t, 'DELETE') OR has_table_privilege(r, t, 'TRUNCATE') AS del,
              coalesce((SELECT string_agg(attname::text, ' ' ORDER BY attnum) FROM pg_attribute
                         WHERE attrelid = t::regclass AND attnum > 0 AND NOT attisdropped
                           AND has_column_privilege(r, attrelid, attname, 'INSERT')), '') AS insert_cols,
              coalesce((SELECT string_agg(attname::text, ' ' ORDER BY attnum) FROM pg_attribute
                         WHERE attrelid = t::regclass AND attnum > 0 AND NOT attisdropped
                           AND has_column_privilege(r, attrelid, attname, 'UPDATE')), '') AS update_cols
         FROM unnest(ARRAY['nexus_api', 'nexus_worker']) AS r, unnest($1::text[]) WITH ORDINALITY AS x(t, n)
        ORDER BY r, n`,
      [[...TABLES, API_VIEW, API_VIEW_OF_VIEWS]],
    )
  ).rows;

const none = { whole_table: false, del: false, insert_cols: '', update_cols: '' };
const EXPECTED_GRANTS = [
  { who: 'nexus_api bim.source_project', sel: false, ...none },
  { who: 'nexus_api bim.source_item', sel: false, ...none },
  { who: 'nexus_api bim.source_version', sel: true, ...none },
  { who: 'nexus_api bim.source_view', sel: false, ...none },
  { who: 'nexus_api bim.source_level', sel: false, ...none },
  { who: 'nexus_api bim.floor_plan', sel: true, ...none },
  { who: `nexus_api ${API_VIEW}`, sel: true, ...none },
  { who: `nexus_api ${API_VIEW_OF_VIEWS}`, sel: true, ...none },
  {
    who: 'nexus_worker bim.source_project', sel: true, whole_table: false, del: false,
    // job_number: migration 0035_bim_model_sync (P2-50), the key a source project is linked by.
    insert_cols: 'id source_system external_id hub_external_id hub_name name region job_number',
    update_cols: 'hub_external_id hub_name name region project_id walk_requested_at last_walk_at last_walk_complete walk_started_at last_walk_attempt_at walk_failed_runs missed_reads retired_at job_number job_number_misses',
  },
  {
    who: 'nexus_worker bim.source_item', sel: true, whole_table: false, del: false,
    insert_cols: 'id source_project_id external_id parent_id kind name path file_type latest_version_no',
    // model_sync_failed_at: migration 0035 (P2-50 review L4).
    update_cols: 'parent_id name path file_type latest_version_no tracked walk_seen_at walk_listed_at missed_reads retired_at model_sync_failed_at',
  },
  {
    who: 'nexus_worker bim.source_version', sel: true, whole_table: false, del: false,
    insert_cols: 'id source_item_id external_id version_no source_created_at size_bytes authoring_version has_derivative derivative_state',
    // detail_read_at and plan_view_id (below): migration 0033_bim_source_detail (P2-39), tested below.
    // translate_*: migration 0041_autodesk_oss_source (P2-OSS), tested in autodesk-oss-source.test.ts.
    update_cols: 'version_no source_created_at size_bytes authoring_version has_derivative derivative_state missed_reads retired_at detail_read_at detail_tried_at translate_requested_at translate_checked_at translate_result translate_source_state translate_tries',
  },
  {
    who: 'nexus_worker bim.source_view', sel: true, whole_table: false, del: false,
    insert_cols: 'id source_item_id external_id name kind dimension first_seen_version_id last_seen_version_id',
    update_cols: 'name kind dimension last_seen_version_id retired_at',
  },
  {
    who: 'nexus_worker bim.source_level', sel: true, whole_table: false, del: false,
    insert_cols: 'id source_item_id level_guid name elevation elevation_unit height building_story first_seen_version_id last_seen_version_id plan_view_id',
    update_cols: 'level_guid name elevation elevation_unit height building_story last_seen_version_id retired_at plan_view_id',
  },
  {
    who: 'nexus_worker bim.floor_plan', sel: true, whole_table: false, del: false,
    insert_cols: 'id project_id level_id source_view_id source_item_id',
    update_cols: 'retired_at',
  },
  { who: `nexus_worker ${API_VIEW}`, sel: false, ...none },
  { who: `nexus_worker ${API_VIEW_OF_VIEWS}`, sel: false, ...none },
];

describe.skipIf(testDatabaseAdminUrl === undefined)('0032_bim_source (PostgreSQL)', () => {
  let db: TestDatabase;
  let admin: pg.Client;
  let api: pg.Client;
  let worker: pg.Client;
  let entraApi: pg.Client;
  let entraWorker: pg.Client;
  const apiLogin = `nexus_test_bsrc_api_${tag()}`;
  const workerLogin = `nexus_test_bsrc_wrk_${tag()}`;

  const as = async (role: string): Promise<pg.Client> => {
    const c = new pg.Client({ connectionString: db.adminUrl });
    await c.connect();
    await c.query(`SET ROLE "${role}"`);
    return c;
  };
  const login = async (name: string): Promise<pg.Client> => {
    const url = new URL(db.adminUrl);
    url.username = name;
    url.password = '';
    const c = new pg.Client({ connectionString: url.toString() });
    await c.connect();
    return c;
  };
  const insert = async (c: pg.Client, table: string, row: Record<string, unknown>): Promise<string> => {
    const keys = Object.keys(row);
    const sql = `INSERT INTO ${table} (${keys.join(', ')}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING id`;
    return (await c.query<{ id: string }>(sql, Object.values(row))).rows[0]!.id;
  };
  const sourceProject = (c: pg.Client, extra: Record<string, unknown> = {}) =>
    insert(c, 'bim.source_project', { source_system: 'autodesk_forma', external_id: `p-${tag()}`, hub_external_id: 'hub', name: 'Project', ...extra });
  const item = (c: pg.Client, sourceProjectId: string, kind: 'folder' | 'file', extra: Record<string, unknown> = {}) =>
    insert(c, 'bim.source_item', { source_project_id: sourceProjectId, external_id: `i-${tag()}`, kind, name: 'N', path: 'N', ...extra });
  const version = (c: pg.Client, itemId: string, versionNo = 1) =>
    insert(c, 'bim.source_version', { source_item_id: itemId, external_id: `v-${tag()}`, version_no: versionNo });
  const view = (c: pg.Client, itemId: string, versionId: string, extra: Record<string, unknown> = {}) =>
    insert(c, 'bim.source_view', {
      source_item_id: itemId, external_id: `g-${tag()}`, name: 'Level 01', dimension: '2d',
      first_seen_version_id: versionId, last_seen_version_id: versionId, ...extra,
    });
  /** A Nexus project with one building of the model and one level in it. */
  const level = async (): Promise<{ projectId: string; levelId: string }> => {
    const projectId = (await admin.query<{ id: string }>(`INSERT INTO core.project (name) VALUES ($1) RETURNING id`, [`P ${tag()}`])).rows[0]!.id;
    const buildingId = (
      await admin.query<{ id: string }>(
        `INSERT INTO core.building (project_id, name, source_system, external_id) VALUES ($1, $2, 'bim', $2) RETURNING id`,
        [projectId, `B ${tag()}`],
      )
    ).rows[0]!.id;
    const levelId = (
      await admin.query<{ id: string }>(
        `INSERT INTO core.level (building_id, name, source_system, external_id) VALUES ($1, 'L01', 'bim', $2) RETURNING id`,
        [buildingId, `l-${tag()}`],
      )
    ).rows[0]!.id;
    return { projectId, levelId };
  };
  /** A file with one version and one 2D view, made by the worker. */
  const fileWithView = async (c: pg.Client = worker) => {
    const sp = await sourceProject(c);
    const file = await item(c, sp, 'file', { file_type: 'rvt' });
    const v = await version(c, file);
    return { sp, file, v, view: await view(c, file, v) };
  };

  /** A file with a 2D view in a source project that feeds a Nexus project, and a level of a model in that project. */
  const linkedPlan = async () => {
    const f = await fileWithView();
    const l = await level();
    await worker.query(`UPDATE bim.source_project SET project_id = $2 WHERE id = $1`, [f.sp, l.projectId]);
    return { ...f, ...l, plan: { project_id: l.projectId, level_id: l.levelId, source_view_id: f.view, source_item_id: f.file } };
  };

  beforeAll(async () => {
    db = await createTestDatabase();
    admin = new pg.Client({ connectionString: db.adminUrl });
    await admin.connect();
    await admin.query(`CREATE ROLE "${apiLogin}" LOGIN IN ROLE nexus_api`);
    await admin.query(`CREATE ROLE "${workerLogin}" LOGIN IN ROLE nexus_worker`);
    api = await as('nexus_api');
    worker = await as('nexus_worker');
    entraApi = await login(apiLogin);
    entraWorker = await login(workerLogin);
  }, 120_000);
  afterAll(async () => {
    await entraApi?.end();
    await entraWorker?.end();
    await api?.end();
    await worker?.end();
    await admin?.query(`DROP ROLE IF EXISTS "${apiLogin}"`);
    await admin?.query(`DROP ROLE IF EXISTS "${workerLogin}"`);
    await admin?.end();
    await db?.drop();
  });

  it('gives the worker its columns and the API SELECT on two tables and two views only; nobody deletes', async () => {
    expect(await grants(admin)).toEqual(EXPECTED_GRANTS);
  });

  it('the bim schema holds exactly these tables and these two views; no row-level security; no person column', async () => {
    const relations = (
      await admin.query<{ r: string }>(
        `SELECT c.relkind::text || ' ' || c.relname AS r FROM pg_class c
          WHERE c.relnamespace = 'bim'::regnamespace AND c.relkind IN ('r', 'p', 'v', 'm', 'f') ORDER BY 1`,
      )
    ).rows.map((r) => r.r);
    // bim.model and bim.model_version are the registry of 0029 (db/test/bim.test.ts); the rest is this migration.
    expect(relations).toEqual([
      'r floor_plan',
      'r model',
      'r model_version',
      'r source_item',
      'r source_level',
      'r source_project',
      'r source_version',
      'r source_view',
      'v api_source_item',
      'v api_source_view',
    ]);
    // No row-level security and no policy (the "No RLS" decision): the grants and the view are the whole rule.
    const rls = (
      await admin.query<{ t: string; rls: boolean; forced: boolean; policies: number }>(
        `SELECT c.oid::regclass::text AS t, c.relrowsecurity AS rls, c.relforcerowsecurity AS forced,
                (SELECT count(*)::int FROM pg_policy p WHERE p.polrelid = c.oid) AS policies
           FROM pg_class c WHERE c.oid = ANY($1::regclass[]) ORDER BY 1`,
        [[...TABLES]],
      )
    ).rows;
    expect(rls).toEqual([...TABLES].sort().map((t) => ({ t, rls: false, forced: false, policies: 0 })));
    // No person: no foreign key to a user, and no column that could name one (who uploaded, who changed).
    expect(
      (await admin.query(`SELECT 1 FROM pg_constraint WHERE conrelid = ANY($1::regclass[]) AND confrelid = 'access.app_user'::regclass`, [[...TABLES]])).rowCount,
    ).toBe(0);
    const personLike = (
      await admin.query<{ c: string }>(
        `SELECT attrelid::regclass::text || '.' || attname AS c FROM pg_attribute
          WHERE attrelid = ANY($1::regclass[]) AND attnum > 0 AND NOT attisdropped
            AND attname ~* '((^|_)(user|person|author|owner|email|uploader|creator|modifier)(_|$)|_by$)'`,
        [[...TABLES, API_VIEW, API_VIEW_OF_VIEWS]],
      )
    ).rows;
    expect(personLike).toEqual([]);
    // The view shows a file's key, name, type and newest version, and the Nexus project: no path, no folder.
    const viewColumns = (
      await admin.query<{ c: string }>(`SELECT attname::text AS c FROM pg_attribute WHERE attrelid = $1::regclass AND attnum > 0 ORDER BY attnum`, [API_VIEW])
    ).rows.map((r) => r.c);
    expect(viewColumns).toEqual(['id', 'project_id', 'external_id', 'name', 'file_type', 'latest_version_no', 'retired_at']);
    const viewOfViewsColumns = (
      await admin.query<{ c: string }>(`SELECT attname::text AS c FROM pg_attribute WHERE attrelid = $1::regclass AND attnum > 0 ORDER BY attnum`, [API_VIEW_OF_VIEWS])
    ).rows.map((r) => r.c);
    expect(viewOfViewsColumns).toEqual([
      'id', 'source_item_id', 'project_id', 'external_id', 'name', 'kind', 'dimension', 'last_seen_version_id', 'retired_at',
    ]);
  });

  it('adds the source system (enabled since 0038, Q717) and the seven deploy-only settings', async () => {
    // 0032 added it not enabled; 0038_autodesk_source_enabled enables it (the worker's AUTODESK_* are the gate).
    expect((await admin.query(`SELECT name, enabled FROM core.source_system WHERE code = 'autodesk_forma'`)).rows).toEqual([
      { name: 'Autodesk Forma', enabled: true },
    ]);
    const rows = (await admin.query<{ key: string }>(`SELECT key FROM core.setting WHERE key = ANY($1) ORDER BY key`, [SETTINGS])).rows;
    expect(rows.map((r) => r.key)).toEqual(SETTINGS);
    // Deploy-only: the API role may write none of them (core.guard_setting_write).
    for (const key of SETTINGS) {
      expect(await sqlState(api.query(`UPDATE core.setting SET value = '1' WHERE key = $1`, [key]))).toBe('42501');
    }
  });

  it('the worker fills the catalogue, as the role and as a member login', async () => {
    for (const c of [worker, entraWorker]) {
      const sp = await sourceProject(c, { hub_name: 'Hub', region: 'EMEA' });
      const folder = await item(c, sp, 'folder');
      const file = await item(c, sp, 'file', { parent_id: folder, file_type: 'rvt', latest_version_no: 2 });
      const v = await version(c, file, 2);
      await view(c, file, v);
      await insert(c, 'bim.source_level', {
        source_item_id: file, name: 'Level 01', elevation: '11.482939632545932', first_seen_version_id: v, last_seen_version_id: v,
      });
      expect(await sqlState(c.query(`UPDATE bim.source_item SET tracked = true, missed_reads = 1 WHERE id = $1`, [file]))).toBeUndefined();
      expect(await sqlState(c.query(`UPDATE bim.source_version SET derivative_state = 'success', has_derivative = true WHERE id = $1`, [v]))).toBeUndefined();
      expect(
        await sqlState(c.query(`UPDATE bim.source_project SET last_walk_at = now(), last_walk_complete = true, walk_requested_at = NULL WHERE id = $1`, [sp])),
      ).toBeUndefined();
      // The elevation is stored exactly as reported, and the unit is not guessed.
      expect((await admin.query(`SELECT elevation::text, elevation_unit FROM bim.source_level WHERE source_item_id = $1`, [file])).rows).toEqual([
        { elevation: '11.482939632545932', elevation_unit: null },
      ]);
    }
  });

  it('the worker never deletes, never changes the key of a row and never chooses first_seen_at', async () => {
    const { sp, file, v, view: g } = await fileWithView();
    for (const c of [worker, entraWorker]) {
      for (const table of TABLES) {
        expect(await sqlState(c.query(`DELETE FROM ${table}`))).toBe('42501');
        expect(await sqlState(c.query(`TRUNCATE ${table} CASCADE`))).toBe('42501');
      }
      expect(await sqlState(c.query(`UPDATE bim.source_project SET external_id = 'x' WHERE id = $1`, [sp]))).toBe('42501');
      expect(await sqlState(c.query(`UPDATE bim.source_project SET source_system = 'bim' WHERE id = $1`, [sp]))).toBe('42501');
      expect(await sqlState(c.query(`UPDATE bim.source_project SET first_seen_at = now() WHERE id = $1`, [sp]))).toBe('42501');
      expect(await sqlState(c.query(`UPDATE bim.source_item SET kind = 'folder' WHERE id = $1`, [file]))).toBe('42501');
      expect(await sqlState(c.query(`UPDATE bim.source_item SET source_project_id = $2 WHERE id = $1`, [file, sp]))).toBe('42501');
      expect(await sqlState(c.query(`UPDATE bim.source_version SET external_id = 'x' WHERE id = $1`, [v]))).toBe('42501');
      expect(await sqlState(c.query(`UPDATE bim.source_view SET external_id = 'x' WHERE id = $1`, [g]))).toBe('42501');
      expect(
        await sqlState(c.query(`INSERT INTO bim.source_item (source_project_id, external_id, kind, name, path, tracked) VALUES ($1, 'x', 'file', 'n', 'n', true)`, [sp])),
      ).toBe('42501');
      expect(
        await sqlState(
          c.query(`INSERT INTO bim.source_project (source_system, external_id, hub_external_id, name, first_seen_at) VALUES ('autodesk_forma', 'x', 'h', 'n', now())`),
        ),
      ).toBe('42501');
    }
  });

  it('the API reads two tables and the two views, and writes none (grants)', async () => {
    const { sp, file, v, view: g, projectId, levelId } = await linkedPlan();
    for (const c of [api, entraApi]) {
      for (const table of [API_VIEW, API_VIEW_OF_VIEWS, 'bim.source_version', 'bim.floor_plan']) {
        expect(await sqlState(c.query(`SELECT 1 FROM ${table} LIMIT 1`))).toBeUndefined();
      }
      expect(await sqlState(c.query(`SELECT 1 FROM bim.source_project LIMIT 1`))).toBe('42501');
      expect(await sqlState(c.query(`SELECT 1 FROM bim.source_level LIMIT 1`))).toBe('42501');
      expect(await sqlState(c.query(`SELECT 1 FROM bim.source_item LIMIT 1`))).toBe('42501');
      expect(await sqlState(c.query(`SELECT name FROM bim.source_item LIMIT 1`))).toBe('42501');
      expect(await sqlState(c.query(`SELECT name FROM bim.source_view LIMIT 1`))).toBe('42501');
      for (const table of TABLES) expect(await sqlState(c.query(`DELETE FROM ${table}`))).toBe('42501');
      expect(await sqlState(sourceProject(c))).toBe('42501');
      expect(await sqlState(item(c, sp, 'folder'))).toBe('42501');
      expect(await sqlState(version(c, file))).toBe('42501');
      expect(await sqlState(view(c, file, v))).toBe('42501');
      expect(await sqlState(c.query(`UPDATE bim.source_item SET tracked = true WHERE id = $1`, [file]))).toBe('42501');
      expect(await sqlState(c.query(`UPDATE bim.source_version SET retired_at = now() WHERE id = $1`, [v]))).toBe('42501');
      expect(
        await sqlState(insert(c, 'bim.floor_plan', { project_id: projectId, level_id: levelId, source_view_id: g, source_item_id: file })),
      ).toBe('42501');
    }
  });

  it('the guards refuse an API session even with a grant made by hand; an administrator passes', async () => {
    const { sp, file, v, view: g, projectId, levelId } = await linkedPlan();
    await admin.query(`BEGIN`);
    try {
      await admin.query(`GRANT INSERT, UPDATE ON ${TABLES.join(', ')} TO nexus_api`);
      await admin.query(`GRANT SELECT ON bim.source_project, bim.source_item, bim.source_view, bim.source_level TO nexus_api`);
      await admin.query(`SET LOCAL ROLE nexus_api`);
      const refused = async (work: () => Promise<unknown>): Promise<string | undefined> => {
        await admin.query('SAVEPOINT s');
        const code = await sqlState(work());
        await admin.query('ROLLBACK TO SAVEPOINT s');
        return code;
      };
      expect(await refused(() => sourceProject(admin))).toBe('42501');
      expect(await refused(() => admin.query(`UPDATE bim.source_project SET name = 'x' WHERE id = $1`, [sp]))).toBe('42501');
      expect(await refused(() => item(admin, sp, 'folder'))).toBe('42501');
      expect(await refused(() => admin.query(`UPDATE bim.source_item SET tracked = true WHERE id = $1`, [file]))).toBe('42501');
      expect(await refused(() => version(admin, file))).toBe('42501');
      expect(await refused(() => view(admin, file, v))).toBe('42501');
      expect(
        await refused(() =>
          insert(admin, 'bim.source_level', { source_item_id: file, name: 'L', first_seen_version_id: v, last_seen_version_id: v }),
        ),
      ).toBe('42501');
      expect(
        await refused(() => insert(admin, 'bim.floor_plan', { project_id: projectId, level_id: levelId, source_view_id: g, source_item_id: file })),
      ).toBe('42501');
    } finally {
      await admin.query('ROLLBACK');
    }
    // The administrator (no service role) can still correct a row.
    expect(await sqlState(admin.query(`UPDATE bim.source_item SET name = 'fixed' WHERE id = $1`, [file]))).toBeUndefined();
  });

  it('M4: the API sees a file only when a live floor plan or a live model names it, never the rest of the catalogue', async () => {
    const { sp, file, projectId, plan } = await linkedPlan();
    await worker.query(`UPDATE bim.source_item SET name = 'Tower.rvt' WHERE id = $1`, [file]);
    // In the same source project: a file nothing names. In a source project that feeds no Nexus project: a file.
    const beside = await item(worker, sp, 'file', { name: 'Tender prices.pdf', file_type: 'pdf' });
    const folder = await item(worker, sp, 'folder', { name: 'Commercial' });
    const unlinked = await sourceProject(worker);
    const secret = await item(worker, unlinked, 'file', { name: 'Other client.rvt', file_type: 'rvt', external_id: 'urn:other-client' });
    const seen = async (c: pg.Client) =>
      (await c.query<{ id: string; name: string }>(`SELECT id, name FROM ${API_VIEW} WHERE id = ANY($1) ORDER BY name`, [[file, beside, folder, secret]])).rows;

    for (const c of [api, entraApi]) {
      // Nothing names a file yet: the view is empty for all four, and the table itself is closed.
      expect(await seen(c)).toEqual([]);
      expect(await sqlState(c.query(`SELECT name FROM bim.source_item WHERE id = $1`, [secret]))).toBe('42501');
      expect(await sqlState(c.query(`SELECT name FROM bim.source_project WHERE id = $1`, [unlinked]))).toBe('42501');
    }
    // 1. A live floor plan names the file.
    const planId = await insert(worker, 'bim.floor_plan', plan);
    for (const c of [api, entraApi]) expect(await seen(c)).toEqual([{ id: file, name: 'Tower.rvt' }]);
    expect((await api.query(`SELECT * FROM ${API_VIEW} WHERE id = $1`, [file])).rows).toEqual([
      { id: file, project_id: projectId, external_id: expect.any(String), name: 'Tower.rvt', file_type: 'rvt', latest_version_no: null, retired_at: null },
    ]);
    // A retired plan names nothing.
    await worker.query(`UPDATE bim.floor_plan SET retired_at = now() WHERE id = $1`, [planId]);
    expect(await seen(api)).toEqual([]);

    // 2. A live model of the same Nexus project with the file's source key names it.
    const key = (await admin.query<{ external_id: string }>(`SELECT external_id FROM bim.source_item WHERE id = $1`, [beside])).rows[0]!.external_id;
    const model = await insert(admin, 'bim.model', { project_id: projectId, kind: 'site', name: 'M', source_system: 'autodesk_forma', external_id: key });
    expect(await seen(api)).toEqual([{ id: beside, name: 'Tender prices.pdf' }]);
    await admin.query(`UPDATE bim.model SET retired_at = now() WHERE id = $1`, [model]);
    expect(await seen(api)).toEqual([]);
    // A model of ANOTHER Nexus project with the unlinked file's key does not open it: its source project feeds none.
    await insert(admin, 'bim.model', { project_id: projectId, kind: 'site', name: 'M2', source_system: 'autodesk_forma', external_id: 'urn:other-client' });
    expect(await seen(api)).toEqual([]);
    // The API cannot look behind the view with a function of its own (security_barrier).
    expect((await admin.query<{ o: string[] | null }>(`SELECT reloptions AS o FROM pg_class WHERE oid = $1::regclass`, [API_VIEW])).rows[0]!.o).toEqual([
      'security_barrier=true',
    ]);
  });

  it('N2: the API sees the sheets and views of a shown file only, never the view names of the rest of the catalogue', async () => {
    const { file, v, view: g, projectId, plan } = await linkedPlan();
    await worker.query(`UPDATE bim.source_view SET name = 'A-100 - Level 00 plan', kind = 'sheet' WHERE id = $1`, [g]);
    const g3d = await view(worker, file, v, { name: '{3D}', dimension: '3d' });
    // A file of a project that feeds no Nexus project, with a view whose name says what the project is.
    const hidden = await fileWithView();
    await worker.query(`UPDATE bim.source_view SET name = 'Other client - tender plan' WHERE id = $1`, [hidden.view]);
    const seen = async (c: pg.Client) =>
      (await c.query<{ id: string; name: string }>(`SELECT id, name FROM ${API_VIEW_OF_VIEWS} WHERE id = ANY($1) ORDER BY name COLLATE "C"`, [[g, g3d, hidden.view]])).rows;

    for (const c of [api, entraApi]) {
      // Nothing shows the file yet: none of its views is seen, and the table itself is closed.
      expect(await seen(c)).toEqual([]);
      expect(await sqlState(c.query(`SELECT name FROM bim.source_view WHERE id = $1`, [hidden.view]))).toBe('42501');
      expect(await sqlState(c.query(`SELECT count(*) FROM bim.source_view`))).toBe('42501');
    }
    // A live floor plan names the file: every view of that file is seen (the plan's sheet and the 3D view), with
    // the Nexus project for the API's scope. The other project's view stays hidden.
    const planId = await insert(worker, 'bim.floor_plan', plan);
    for (const c of [api, entraApi]) {
      expect(await seen(c)).toEqual([
        { id: g, name: 'A-100 - Level 00 plan' },
        { id: g3d, name: '{3D}' },
      ]);
    }
    expect((await api.query(`SELECT * FROM ${API_VIEW_OF_VIEWS} WHERE id = $1`, [g])).rows).toEqual([
      {
        id: g, source_item_id: file, project_id: projectId, external_id: expect.any(String), name: 'A-100 - Level 00 plan',
        kind: 'sheet', dimension: '2d', last_seen_version_id: v, retired_at: null,
      },
    ]);
    expect((await api.query(`SELECT 1 FROM ${API_VIEW_OF_VIEWS} WHERE name LIKE 'Other client%'`)).rowCount).toBe(0);
    // The plan is retired: the file is no longer shown, and its views close with it.
    await worker.query(`UPDATE bim.floor_plan SET retired_at = now() WHERE id = $1`, [planId]);
    expect(await seen(api)).toEqual([]);
    expect((await admin.query<{ o: string[] | null }>(`SELECT reloptions AS o FROM pg_class WHERE oid = $1::regclass`, [API_VIEW_OF_VIEWS])).rows[0]!.o).toEqual([
      'security_barrier=true',
    ]);
  });

  it('a folder tree has no cycle, and no chain longer than bim.source_max_depth', async () => {
    const sp = await sourceProject(worker);
    const a = await item(worker, sp, 'folder');
    const b = await item(worker, sp, 'folder', { parent_id: a });
    const c = await item(worker, sp, 'folder', { parent_id: b });
    // a -> b -> c: none of them may go below itself, by the worker or by an administrator.
    expect(await sqlState(worker.query(`UPDATE bim.source_item SET parent_id = $2 WHERE id = $1`, [a, c]))).toBe('23514');
    expect(await sqlState(worker.query(`UPDATE bim.source_item SET parent_id = $2 WHERE id = $1`, [a, b]))).toBe('23514');
    expect(await sqlState(admin.query(`UPDATE bim.source_item SET parent_id = $2 WHERE id = $1`, [a, c]))).toBe('23514');
    // A move that makes no cycle passes, and so does an update that leaves the parent alone.
    expect(await sqlState(worker.query(`UPDATE bim.source_item SET parent_id = $2 WHERE id = $1`, [c, a]))).toBeUndefined();
    expect(await sqlState(worker.query(`UPDATE bim.source_item SET name = 'renamed' WHERE id = $1`, [a]))).toBeUndefined();
    // Bounded: with the depth at 2, an item may have two folders above it and not three.
    await admin.query('BEGIN');
    try {
      await admin.query(`UPDATE core.setting SET value = '2' WHERE key = 'bim.source_max_depth'`);
      const d = await item(admin, sp, 'folder', { parent_id: b });
      expect(await sqlState(item(admin, sp, 'file', { parent_id: b }))).toBeUndefined();
      await admin.query('SAVEPOINT s');
      expect(await sqlState(item(admin, sp, 'file', { parent_id: d }))).toBe('23514');
      await admin.query('ROLLBACK TO SAVEPOINT s');
    } finally {
      await admin.query('ROLLBACK');
    }
  });

  it('keys and checks of the catalogue', async () => {
    const sp = await sourceProject(worker);
    const other = await sourceProject(worker);
    const folder = await item(worker, sp, 'folder', { external_id: 'same' });
    // One row per source key, per source project.
    expect(await sqlState(item(worker, sp, 'file', { external_id: 'same' }))).toBe('23505');
    expect(await sqlState(item(worker, other, 'folder', { external_id: 'same' }))).toBeUndefined();
    const again = (await admin.query<{ external_id: string }>(`SELECT external_id FROM bim.source_project WHERE id = $1`, [sp])).rows[0]!.external_id;
    expect(await sqlState(sourceProject(worker, { external_id: again }))).toBe('23505');
    // The folder above is in the same source project, and is not the item itself.
    expect(await sqlState(item(worker, other, 'file', { parent_id: folder }))).toBe('23503');
    expect(await sqlState(worker.query(`UPDATE bim.source_item SET parent_id = id WHERE id = $1`, [folder]))).toBe('23514');
    // A folder has no file type and no version, and is never tracked.
    expect(await sqlState(item(worker, sp, 'folder', { file_type: 'rvt' }))).toBe('23514');
    expect(await sqlState(item(worker, sp, 'folder', { latest_version_no: 1 }))).toBe('23514');
    expect(await sqlState(worker.query(`UPDATE bim.source_item SET tracked = true WHERE id = $1`, [folder]))).toBe('23514');
    expect(await sqlState(item(worker, sp, 'link' as 'file'))).toBe('23514');
    expect(await sqlState(item(worker, sp, 'file', { name: '' }))).toBe('23514');
    expect(await sqlState(worker.query(`UPDATE bim.source_item SET missed_reads = -1 WHERE id = $1`, [folder]))).toBe('23514');
    // The walk result is a pair.
    expect(await sqlState(worker.query(`UPDATE bim.source_project SET last_walk_at = now() WHERE id = $1`, [sp]))).toBe('23514');
    // An unknown source system is refused.
    expect(await sqlState(sourceProject(worker, { source_system: 'nowhere' }))).toBe('23503');

    const file = await item(worker, sp, 'file');
    const otherFile = await item(worker, sp, 'file');
    const v = await version(worker, file);
    expect(await sqlState(version(worker, file, 0))).toBe('23514');
    const sameVersion = (await admin.query<{ external_id: string }>(`SELECT external_id FROM bim.source_version WHERE id = $1`, [v])).rows[0]!.external_id;
    expect(
      await sqlState(insert(worker, 'bim.source_version', { source_item_id: file, external_id: sameVersion, version_no: 2 })),
    ).toBe('23505');
    // A view and a level name versions of their own file. A view's kind may be unknown, never a third word.
    expect(await sqlState(view(worker, otherFile, v))).toBe('23503');
    expect(await sqlState(view(worker, file, v, { kind: 'plan' }))).toBe('23514');
    expect(await sqlState(view(worker, file, v, { dimension: '4d' }))).toBe('23514');
    expect(await sqlState(view(worker, file, v, { kind: 'sheet' }))).toBeUndefined();
    const levelRow = { source_item_id: file, name: 'Level 01', first_seen_version_id: v, last_seen_version_id: v };
    const first = await insert(worker, 'bim.source_level', levelRow);
    // A NAME is not a key (review M3, Q460): a model may hold two storeys with one name, and a sync never fails on
    // it. Two "Ground Floor" without a guid are two rows; with different guids too. Only a guid is unique.
    expect(await sqlState(insert(worker, 'bim.source_level', levelRow))).toBeUndefined();
    const ground = { ...levelRow, name: 'Ground Floor' };
    const g1 = await insert(worker, 'bim.source_level', ground);
    const g2 = await insert(worker, 'bim.source_level', ground);
    expect(g1).not.toBe(g2);
    expect(await sqlState(insert(worker, 'bim.source_level', { ...ground, level_guid: 'gf-east' }))).toBeUndefined();
    expect(await sqlState(insert(worker, 'bim.source_level', { ...ground, level_guid: 'gf-west' }))).toBeUndefined();
    expect(await sqlState(insert(worker, 'bim.source_level', { ...ground, level_guid: 'gf-west' }))).toBe('23505');
    expect(
      (await admin.query(`SELECT count(*)::int AS n FROM bim.source_level WHERE source_item_id = $1 AND name = 'Ground Floor' AND retired_at IS NULL`, [file])).rows,
    ).toEqual([{ n: 4 }]);
    // The name is still found fast: a plain index on the live rows, not a unique one.
    expect(
      (await admin.query(`SELECT indexname::text AS i, indexdef LIKE 'CREATE UNIQUE%' AS uq FROM pg_indexes WHERE schemaname = 'bim' AND tablename = 'source_level' ORDER BY 1`)).rows,
    ).toEqual([
      { i: 'source_level_live_guid_uq', uq: true },
      { i: 'source_level_live_item_idx', uq: false },
      { i: 'source_level_pkey', uq: true },
      { i: 'source_level_plan_view_idx', uq: false },
    ]);
    expect(first).toBeTruthy();
  });

  it('a level carries its guid inside the model: unique per file and per building among live rows, written by the worker only', async () => {
    const { file, v } = await fileWithView();
    const other = await fileWithView();
    const row = (itemId: string, versionId: string, name: string, guid: string | null) => ({
      source_item_id: itemId, name, level_guid: guid, first_seen_version_id: versionId, last_seen_version_id: versionId,
    });
    // bim.source_level.level_guid: unique among the live levels of one file; the same guid in another file is fine,
    // and so are many levels without one.
    const first = await insert(worker, 'bim.source_level', row(file, v, 'G-L1', 'guid-1'));
    expect(await sqlState(insert(worker, 'bim.source_level', row(file, v, 'G-L1 renamed', 'guid-1')))).toBe('23505');
    expect(await sqlState(insert(worker, 'bim.source_level', row(other.file, other.v, 'G-L1', 'guid-1')))).toBeUndefined();
    expect(await sqlState(insert(worker, 'bim.source_level', row(file, v, 'G-L2', null)))).toBeUndefined();
    expect(await sqlState(insert(worker, 'bim.source_level', row(file, v, 'G-L3', null)))).toBeUndefined();
    expect(await sqlState(insert(worker, 'bim.source_level', row(file, v, 'G-L4', '')))).toBe('23514');
    // A retired level frees its guid; the worker may also fill a guid in later.
    await worker.query(`UPDATE bim.source_level SET retired_at = now() WHERE id = $1`, [first]);
    expect(await sqlState(insert(worker, 'bim.source_level', row(file, v, 'G-L1', 'guid-1')))).toBeUndefined();
    expect(await sqlState(worker.query(`UPDATE bim.source_level SET level_guid = 'guid-2' WHERE source_item_id = $1 AND name = 'G-L2'`, [file]))).toBeUndefined();
    expect(await sqlState(worker.query(`UPDATE bim.source_level SET level_guid = 'guid-1' WHERE source_item_id = $1 AND name = 'G-L3'`, [file]))).toBe('23505');

    // core.level.model_level_guid: the worker writes it on a level of a model's building.
    const building = async (): Promise<string> => {
      const projectId = (await admin.query<{ id: string }>(`INSERT INTO core.project (name) VALUES ($1) RETURNING id`, [`P ${tag()}`])).rows[0]!.id;
      return (
        await admin.query<{ id: string }>(
          `INSERT INTO core.building (project_id, name, source_system, external_id) VALUES ($1, $2, 'bim', $2) RETURNING id`,
          [projectId, `B ${tag()}`],
        )
      ).rows[0]!.id;
    };
    const coreLevel = (c: pg.Client, buildingId: string, name: string, guid: string | null) =>
      insert(c, 'core.level', { building_id: buildingId, name, source_system: 'bim', external_id: `urn:adsk.wipprod:dm.lineage:test:${tag()}`, model_level_guid: guid });
    const b1 = await building();
    const b2 = await building();
    const l1 = await coreLevel(worker, b1, 'Level 1', 'guid-1');
    // Unique per building among live rows; unique only inside one model, so another building may hold the same guid.
    expect(await sqlState(coreLevel(worker, b1, 'Level 1 renamed', 'guid-1'))).toBe('23505');
    expect(await sqlState(coreLevel(worker, b2, 'Level 1', 'guid-1'))).toBeUndefined();
    const l2 = await coreLevel(worker, b1, 'Level 2', null);
    expect(await sqlState(coreLevel(worker, b1, 'Level 3', null))).toBeUndefined();
    expect(await sqlState(coreLevel(worker, b1, 'Level 4', ''))).toBe('23514');
    expect(await sqlState(worker.query(`UPDATE core.level SET model_level_guid = 'guid-1' WHERE id = $1`, [l2]))).toBe('23505');
    expect(await sqlState(worker.query(`UPDATE core.level SET model_level_guid = 'guid-2' WHERE id = $1`, [l2]))).toBeUndefined();
    await worker.query(`UPDATE core.level SET retired_at = now() WHERE id = $1`, [l1]);
    expect(await sqlState(worker.query(`UPDATE core.level SET model_level_guid = 'guid-1' WHERE id = $1`, [l2]))).toBeUndefined();

    // The API reads the guid and never writes it, as the role and as a member login.
    for (const c of [api, entraApi]) {
      expect((await c.query(`SELECT model_level_guid FROM core.level WHERE id = $1`, [l2])).rows).toEqual([{ model_level_guid: 'guid-1' }]);
      expect(await sqlState(c.query(`UPDATE core.level SET model_level_guid = 'x' WHERE id = $1`, [l2]))).toBe('42501');
      expect(await sqlState(coreLevel(c, b2, 'By the API', 'guid-9'))).toBe('42501');
    }
    const columnGrants = (
      await admin.query<{ who: string; p: string }>(
        `SELECT grantee::text AS who, string_agg(privilege_type, ' ' ORDER BY privilege_type) AS p
           FROM information_schema.column_privileges
          WHERE table_schema = 'core' AND table_name = 'level' AND column_name = 'model_level_guid'
            AND grantee IN ('nexus_api', 'nexus_worker') GROUP BY grantee ORDER BY grantee`,
      )
    ).rows;
    expect(columnGrants).toEqual([
      { who: 'nexus_api', p: 'SELECT' },
      { who: 'nexus_worker', p: 'INSERT SELECT UPDATE' },
    ]);
  });

  it('a floor plan is a link: one live link per level, a level of its own project, a view of its own file', async () => {
    const { sp, file, v, projectId, levelId, plan } = await linkedPlan();
    const g2 = await view(worker, file, v);
    const elsewhere = await level();

    // M1, each refused for every session (the worker and the administrator):
    // (a) the view's file is in a source project that feeds ANOTHER Nexus project, or none;
    await worker.query(`UPDATE bim.source_project SET project_id = $2 WHERE id = $1`, [sp, elsewhere.projectId]);
    for (const c of [worker, admin]) expect(await sqlState(insert(c, 'bim.floor_plan', plan))).toBe('23514');
    await worker.query(`UPDATE bim.source_project SET project_id = NULL WHERE id = $1`, [sp]);
    for (const c of [worker, admin]) expect(await sqlState(insert(c, 'bim.floor_plan', plan))).toBe('23514');
    await worker.query(`UPDATE bim.source_project SET project_id = $2 WHERE id = $1`, [sp, projectId]);
    // (b) the view is not a 2D view;
    const g3d = await view(worker, file, v, { dimension: '3d', name: '{3D}' });
    for (const c of [worker, admin]) expect(await sqlState(insert(c, 'bim.floor_plan', { ...plan, source_view_id: g3d }))).toBe('23514');
    // (c) the level is not a level of a model (it came from another source).
    const building = (await admin.query<{ building_id: string }>(`SELECT building_id FROM core.level WHERE id = $1`, [levelId])).rows[0]!.building_id;
    const manual = (
      await admin.query<{ id: string }>(`INSERT INTO core.level (building_id, name, source_system, external_id) VALUES ($1, 'Not of a model', 'datoms', $2) RETURNING id`, [building, `m-${tag()}`])
    ).rows[0]!.id;
    for (const c of [worker, admin]) expect(await sqlState(insert(c, 'bim.floor_plan', { ...plan, level_id: manual }))).toBe('23514');

    // The level belongs to the plan's project (every session, the administrator included).
    expect(await sqlState(insert(worker, 'bim.floor_plan', { ...plan, project_id: elsewhere.projectId }))).toBe('23514');
    expect(await sqlState(insert(admin, 'bim.floor_plan', { ...plan, project_id: elsewhere.projectId }))).toBe('23514');
    // The view belongs to the file the link names.
    const otherFile = (await fileWithView()).file;
    expect(await sqlState(insert(worker, 'bim.floor_plan', { ...plan, source_item_id: otherFile }))).toBe('23503');

    const first = await insert(worker, 'bim.floor_plan', plan);
    expect((await admin.query(`SELECT kind FROM bim.floor_plan WHERE id = $1`, [first])).rows).toEqual([{ kind: 'link' }]);
    // One live link per level.
    expect(await sqlState(insert(worker, 'bim.floor_plan', { ...plan, source_view_id: g2 }))).toBe('23505');
    // A link is retired and made again, never pointed at another view.
    expect(await sqlState(worker.query(`UPDATE bim.floor_plan SET source_view_id = $2 WHERE id = $1`, [first, g2]))).toBe('42501');
    await worker.query('BEGIN');
    await worker.query(`UPDATE bim.floor_plan SET retired_at = now() WHERE id = $1`, [first]);
    await insert(worker, 'bim.floor_plan', { ...plan, source_view_id: g2 });
    await worker.query('COMMIT');
    expect((await admin.query(`SELECT count(*)::int AS n, count(*) FILTER (WHERE retired_at IS NULL)::int AS live FROM bim.floor_plan WHERE level_id = $1`, [levelId])).rows).toEqual([
      { n: 2, live: 1 },
    ]);
    // Nothing is stored or drawn: no file, page, state or render column.
    const columns = (
      await admin.query<{ c: string }>(`SELECT attname::text AS c FROM pg_attribute WHERE attrelid = 'bim.floor_plan'::regclass AND attnum > 0 AND NOT attisdropped ORDER BY attnum`)
    ).rows.map((r) => r.c);
    expect(columns).toEqual(['id', 'project_id', 'level_id', 'kind', 'source_view_id', 'source_item_id', 'retired_at', 'created_at', 'updated_at']);
  });

  it('0033: the worker marks a version as read and ties a level to a view of the SAME file; the API sets neither', async () => {
    const a = await fileWithView();
    const b = await fileWithView();
    // Nothing is read yet, and a level starts with no plan.
    expect((await admin.query(`SELECT detail_read_at FROM bim.source_version WHERE id = $1`, [a.v])).rows).toEqual([{ detail_read_at: null }]);
    const lvl = await insert(worker, 'bim.source_level', {
      source_item_id: a.file, level_guid: 'g-1', name: 'Level 01', first_seen_version_id: a.v, last_seen_version_id: a.v,
    });
    expect((await admin.query(`SELECT plan_view_id FROM bim.source_level WHERE id = $1`, [lvl])).rows).toEqual([{ plan_view_id: null }]);

    for (const c of [worker, entraWorker]) {
      await c.query(`UPDATE bim.source_version SET detail_read_at = now() WHERE id = $1`, [a.v]);
      await c.query(`UPDATE bim.source_level SET plan_view_id = $2 WHERE id = $1`, [lvl, a.view]);
      await c.query(`UPDATE bim.source_version SET detail_read_at = NULL, detail_tried_at = now() WHERE id = $1`, [a.v]);
    }
    // A view of ANOTHER file is never a level's plan (the key carries the file).
    await expect(worker.query(`UPDATE bim.source_level SET plan_view_id = $2 WHERE id = $1`, [lvl, b.view])).rejects.toMatchObject({
      code: '23503',
      constraint: 'source_level_plan_view_fk',
    });
    await expect(
      insert(worker, 'bim.source_level', {
        source_item_id: a.file, level_guid: 'g-2', name: 'Level 02', first_seen_version_id: a.v, last_seen_version_id: a.v, plan_view_id: b.view,
      }),
    ).rejects.toMatchObject({ code: '23503' });
    // With the tie at insert, for the same file.
    await insert(worker, 'bim.source_level', {
      source_item_id: a.file, level_guid: 'g-3', name: 'Level 03', first_seen_version_id: a.v, last_seen_version_id: a.v, plan_view_id: a.view,
    });
    // The API writes neither column, and does not read bim.source_level at all.
    for (const c of [api, entraApi]) {
      await expect(c.query(`UPDATE bim.source_version SET detail_read_at = now() WHERE id = $1`, [a.v])).rejects.toMatchObject({ code: '42501' });
      await expect(c.query(`UPDATE bim.source_version SET detail_tried_at = now() WHERE id = $1`, [a.v])).rejects.toMatchObject({ code: '42501' });
      await expect(c.query(`UPDATE bim.source_level SET plan_view_id = NULL WHERE id = $1`, [lvl])).rejects.toMatchObject({ code: '42501' });
      await expect(c.query(`SELECT plan_view_id FROM bim.source_level`)).rejects.toMatchObject({ code: '42501' });
    }
    // The view cannot be deleted from under the tie, by anybody: rows are retired, never deleted.
    await expect(admin.query(`DELETE FROM bim.source_view WHERE id = $1`, [a.view])).rejects.toMatchObject({ code: '23503' });
  });

  it('0035: the worker writes the job number of a source project (1 to 100 characters); the API does not', async () => {
    const sp = await sourceProject(worker, { job_number: 'JOB-1' });
    for (const c of [worker, entraWorker]) {
      await c.query(`UPDATE bim.source_project SET job_number = 'JOB-2' WHERE id = $1`, [sp]);
      await c.query(`UPDATE bim.source_project SET job_number = NULL WHERE id = $1`, [sp]);
    }
    for (const bad of ['', 'x'.repeat(101)]) {
      await expect(worker.query(`UPDATE bim.source_project SET job_number = $2 WHERE id = $1`, [sp, bad])).rejects.toMatchObject({
        code: '23514',
        constraint: 'source_project_job_number_len_chk',
      });
    }
    for (const c of [api, entraApi]) {
      await expect(c.query(`UPDATE bim.source_project SET job_number = 'x' WHERE id = $1`, [sp])).rejects.toMatchObject({ code: '42501' });
      await expect(c.query(`SELECT job_number FROM bim.source_project`)).rejects.toMatchObject({ code: '42501' });
    }
  });

  it('down refuses while the catalogue holds a project, or a level holds a guid, unless nexus.allow_lossy_down = 0032; up brings it back', async () => {
    const fresh = await createTestDatabase();
    const c = new pg.Client({ connectionString: fresh.adminUrl });
    await c.connect();
    const down = () => migrate({ url: fresh.adminUrl, direction: 'down', count: FROM_0032.length, confirmDatabase: fresh.name });
    const state = async () =>
      (
        await c.query(
          `SELECT (SELECT count(*)::int FROM pg_class k JOIN pg_namespace n ON n.oid = k.relnamespace
                    WHERE n.nspname = 'bim' AND k.relkind = 'r' AND (k.relname LIKE 'source\\_%' OR k.relname = 'floor_plan')) AS tables,
                  (SELECT count(*)::int FROM pg_proc WHERE proname IN ('source_catalogue_guard', 'floor_plan_guard', 'source_item_cycle_guard')) AS functions,
                  (SELECT count(*)::int FROM pg_class WHERE relnamespace = 'bim'::regnamespace AND relkind = 'v') AS views,
                  (SELECT count(*)::int FROM core.setting WHERE key = ANY($1)) AS settings,
                  (SELECT count(*)::int FROM core.source_system WHERE code = 'autodesk_forma') AS source,
                  (SELECT count(*)::int FROM pg_class k JOIN pg_namespace n ON n.oid = k.relnamespace
                    WHERE n.nspname = 'bim' AND k.relname IN ('model', 'model_version')) AS registry,
                  (SELECT count(*)::int FROM pg_attribute WHERE attrelid = 'core.level'::regclass AND attname = 'model_level_guid'
                    AND NOT attisdropped) AS guid`,
          [SETTINGS],
        )
      ).rows;
    try {
      await sourceProject(c);
      await expect(down()).rejects.toThrow(/would drop the whole model source catalogue/);
      await c.query(`ALTER DATABASE "${fresh.name}" SET nexus.allow_lossy_down = '0029'`);
      await expect(down()).rejects.toThrow(/would drop the whole model source catalogue/);
      expect(await state()).toEqual([{ tables: 6, functions: 3, views: 2, settings: 7, source: 1, registry: 2, guid: 1 }]);
      await c.query(`ALTER DATABASE "${fresh.name}" SET nexus.allow_lossy_down = '0032'`);
      expect((await down()).applied).toEqual(FROM_0032);
      await c.query(`ALTER DATABASE "${fresh.name}" RESET nexus.allow_lossy_down`);
      // The registry of 0029 stays.
      expect(await state()).toEqual([{ tables: 0, functions: 0, views: 0, settings: 0, source: 0, registry: 2, guid: 0 }]);

      expect((await migrate({ url: fresh.adminUrl, direction: 'up', appEnv: 'local' })).applied).toEqual(FROM_0032);
      expect(await state()).toEqual([{ tables: 6, functions: 3, views: 2, settings: 7, source: 1, registry: 2, guid: 1 }]);
      expect(await grants(c)).toEqual(EXPECTED_GRANTS);

      // An empty catalogue loses nothing: the down needs no setting. A source system row that a model still names stays.
      const p = (await c.query<{ id: string }>(`INSERT INTO core.project (name) VALUES ('P') RETURNING id`)).rows[0]!.id;
      await c.query(`INSERT INTO bim.model (project_id, kind, name, source_system, external_id) VALUES ($1, 'site', 'M', 'autodesk_forma', 'f1')`, [p]);
      expect((await down()).applied).toEqual(FROM_0032);
      expect(await state()).toEqual([{ tables: 0, functions: 0, views: 0, settings: 0, source: 1, registry: 2, guid: 0 }]);
      expect((await migrate({ url: fresh.adminUrl, direction: 'up', appEnv: 'local' })).applied).toEqual(FROM_0032);

      // An empty catalogue, but a level that holds a guid: the down would lose the guid, so it is refused too.
      const b = (await c.query<{ id: string }>(`INSERT INTO core.building (project_id, name, source_system, external_id) VALUES ($1, 'B', 'bim', 'b1') RETURNING id`, [p])).rows[0]!.id;
      const guidLevel = (
        await c.query<{ id: string }>(
          `INSERT INTO core.level (building_id, name, source_system, external_id, model_level_guid) VALUES ($1, 'L1', 'bim', 'l1', 'guid-1') RETURNING id`,
          [b],
        )
      ).rows[0]!.id;
      expect((await c.query(`SELECT 1 FROM bim.source_project`)).rowCount).toBe(0);
      await expect(down()).rejects.toThrow(/would drop the whole model source catalogue/);
      await c.query(`UPDATE core.level SET model_level_guid = NULL WHERE id = $1`, [guidLevel]);
      expect((await down()).applied).toEqual(FROM_0032);
      expect((await migrate({ url: fresh.adminUrl, direction: 'up', appEnv: 'local' })).applied).toEqual(FROM_0032);

      // Idempotent: roles.sql twice more leaves the same grants, and wider grants made by hand are taken back.
      await c.query(`GRANT INSERT, UPDATE, DELETE ON bim.source_item TO nexus_worker`);
      await c.query(`GRANT SELECT, INSERT, UPDATE ON bim.source_project, bim.source_item, bim.floor_plan TO nexus_api`);
      await c.query(`GRANT SELECT, INSERT, UPDATE ON ${API_VIEW}, ${API_VIEW_OF_VIEWS} TO nexus_worker`);
      await c.query(`GRANT SELECT ON bim.source_view TO nexus_api`);
      await c.query('SET ROLE nexus_migrator');
      await applyRoles(c);
      await applyRoles(c);
      await c.query('RESET ROLE');
      expect(await grants(c)).toEqual(EXPECTED_GRANTS);
    } finally {
      await c.end();
      await fresh.drop();
    }
  });
});
