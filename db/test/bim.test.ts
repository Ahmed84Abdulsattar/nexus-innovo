import { randomBytes } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { applyRoles, migrate } from '../src/admin/migrate.js';
import { createTestDatabase, testDatabaseAdminUrl, type TestDatabase } from '../src/testing.js';

/**
 * Migration 0029_bim, with the delivery and provider_ref checks and the settings of 0031_bim_delivery (P2-37) (P2-05; docs/proposals/phase2/05-architecture.md sections 8.5a and 8.6; ADR 0026): the two
 * tables of the model registry, their checks and indexes, worker-only writes (the API reads), the guard of the sync
 * life cycle, core.building.shape_source_version_id, "retire, never delete", and the down.
 * In Azure a service logs in as a MEMBER of its role, so member logins are tried too.
 */

/** 0029 and every migration after it: the down test reverts them all, so a later migration does not break it. */
const FROM_0029 = readdirSync(fileURLToPath(new URL('../migrations/', import.meta.url)))
  .filter((f) => /^\d{4}_.+\.sql$/.test(f))
  .map((f) => f.replace(/\.sql$/, ''))
  .filter((name) => name >= '0029_bim')
  .sort();

const TABLES = ['bim.model', 'bim.model_version'] as const;
/** Where Autodesk keeps a viewable. Made up. */
const APS = { urn: 'dXJuOlNZTlRIRVRJQy1OT1QtQS1SRUFMLVVSTg', region: 'EMEA' };
const APS_JSON = JSON.stringify(APS);
/** A value `{"$repeat": [text, n]}` of the cases file is the text repeated n times. */
function expandCase(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(expandCase);
  if (value === null || typeof value !== 'object') return value;
  const repeat = (value as { $repeat?: unknown }).$repeat;
  if (Array.isArray(repeat) && Object.keys(value).length === 1) return String(repeat[0]).repeat(Number(repeat[1]));
  return Object.fromEntries(Object.entries(value).map(([key, below]) => [key, expandCase(below)]));
}
/** The provider_ref values the CHECK and the shared schema must both take or both refuse. */
const PROVIDER_REF_CASES = ((): { accepted: unknown[]; refused: unknown[] } => {
  const file = JSON.parse(readFileSync(new URL('./fixtures/provider-ref-cases.json', import.meta.url), 'utf8')) as {
    accepted: unknown[];
    refused: unknown[];
  };
  // Only the top-level values are cases: `[]` is a case, not a list to expand into.
  return { accepted: file.accepted.map(expandCase), refused: file.refused.map(expandCase) };
})();

/** 0031 and every migration after it. */
const FROM_0031 = FROM_0029.filter((name) => name >= '0031_bim_delivery');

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
              has_schema_privilege(r, 'bim', 'USAGE') AS usage,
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
      [TABLES],
    )
  ).rows;

const EXPECTED_GRANTS = [
  { who: 'nexus_api bim.model', usage: true, sel: true, whole_table: false, del: false, insert_cols: '', update_cols: '' },
  { who: 'nexus_api bim.model_version', usage: true, sel: true, whole_table: false, del: false, insert_cols: '', update_cols: '' },
  {
    who: 'nexus_worker bim.model', usage: true, sel: true, whole_table: false, del: false,
    insert_cols: 'id project_id building_id kind name source_system external_id',
    update_cols: 'building_id name retired_at',
  },
  {
    who: 'nexus_worker bim.model_version', usage: true, sel: true, whole_table: false, del: false,
    insert_cols: 'id model_id project_id version_no source_version_id delivery provider_ref',
    update_cols: 'status failure_reason ready_at retired_at',
  },
];

describe.skipIf(testDatabaseAdminUrl === undefined)('0029_bim (PostgreSQL)', () => {
  let db: TestDatabase;
  let admin: pg.Client;
  let api: pg.Client;
  let worker: pg.Client;
  let entraApi: pg.Client;
  let entraWorker: pg.Client;
  const apiLogin = `nexus_test_bim_api_${tag()}`;
  const workerLogin = `nexus_test_bim_wrk_${tag()}`;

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
  const one = async (c: pg.Client, sql: string, params: unknown[] = []): Promise<string> =>
    (await c.query<{ id: string }>(sql, params)).rows[0]!.id;
  const insert = (c: pg.Client, table: string, row: Record<string, unknown>) => {
    const keys = Object.keys(row);
    return one(
      c,
      `INSERT INTO ${table} (${keys.join(', ')}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING id`,
      Object.values(row),
    );
  };
  const project = (c: pg.Client = admin) => one(c, `INSERT INTO core.project (name) VALUES ($1) RETURNING id`, [`P ${tag()}`]);
  const building = (projectId: string, c: pg.Client = admin) =>
    one(c, `INSERT INTO core.building (project_id, name, source_system, external_id) VALUES ($1, $2, 'bim', $2) RETURNING id`, [
      projectId,
      `B ${tag()}`,
    ]);
  const model = (c: pg.Client, projectId: string, extra: Record<string, unknown> = {}) =>
    insert(c, 'bim.model', { project_id: projectId, kind: 'building', name: `M ${tag()}`, source_system: 'bim', external_id: tag(), ...extra });
  let versionNo = 0;
  const version = (c: pg.Client, modelId: string, projectId: string, extra: Record<string, unknown> = {}) =>
    insert(c, 'bim.model_version', {
      model_id: modelId, project_id: projectId, version_no: ++versionNo, source_version_id: `sv-${tag()}`, delivery: 'aps_viewable', provider_ref: APS_JSON, ...extra,
    });
  const setStatus = (c: pg.Client, versionId: string, status: string, extra = '') =>
    c.query(`UPDATE bim.model_version SET status = $2${extra} WHERE id = $1`, [versionId, status]);
  /** A version put in a status by the administrator (who passes the guard), with the times its checks ask for. */
  const versionIn = async (modelId: string, projectId: string, status: string): Promise<string> => {
    const v = await version(admin, modelId, projectId);
    await admin.query(
      `UPDATE bim.model_version SET status = $2, ready_at = now(), retired_at = CASE WHEN $2 = 'retired' THEN now() END WHERE id = $1`,
      [v, status],
    );
    return v;
  };
  const statusOf = async (versionId: string): Promise<string> =>
    (await admin.query<{ status: string }>(`SELECT status FROM bim.model_version WHERE id = $1`, [versionId])).rows[0]!.status;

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

  it('has the two tables with the columns of the design, no row-level security, and no upload or link table', async () => {
    const { rows } = await admin.query<{ t: string; cols: string; rls: boolean; options: string[] | null }>(
      `SELECT c.oid::regclass::text AS t, c.relrowsecurity AS rls, c.reloptions AS options,
              (SELECT string_agg(a.attname || ' ' || format_type(a.atttypid, a.atttypmod)
                                 || CASE WHEN a.attnotnull THEN ' NOT NULL' ELSE '' END
                                 || coalesce(' DEFAULT ' || pg_get_expr(d.adbin, d.adrelid), ''), E'\\n' ORDER BY a.attnum)
                 FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
                WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped) AS cols
         FROM pg_class c WHERE c.relnamespace = 'bim'::regnamespace AND c.relkind = 'r'
          AND c.relname NOT LIKE 'source\\_%' AND c.relname <> 'floor_plan' ORDER BY 1`,
    );
    const shape = Object.fromEntries(rows.map((r) => [r.t, r.cols.split('\n')]));
    expect(rows.every((r) => !r.rls && r.options === null)).toBe(true);
    const ts = 'timestamp with time zone';
    // Exactly these two: bim.file and bim.element_link are not created (ADR 0026). The source catalogue (bim.source_*
    // and bim.floor_plan, migration 0032) has its own test, db/test/bim-source.test.ts.
    expect(shape).toEqual({
      'bim.model': [
        'id uuid NOT NULL DEFAULT gen_random_uuid()',
        'project_id uuid NOT NULL',
        'building_id uuid',
        'kind text NOT NULL',
        'name text NOT NULL',
        'source_system text NOT NULL',
        'external_id text NOT NULL',
        `retired_at ${ts}`,
        `created_at ${ts} NOT NULL DEFAULT now()`,
        `updated_at ${ts} NOT NULL DEFAULT now()`,
      ],
      'bim.model_version': [
        'id uuid NOT NULL DEFAULT gen_random_uuid()',
        'model_id uuid NOT NULL',
        'project_id uuid NOT NULL',
        'version_no integer NOT NULL',
        'source_version_id text NOT NULL',
        "status text NOT NULL DEFAULT 'syncing'::text",
        'delivery text NOT NULL',
        'provider_ref jsonb',
        'failure_reason text',
        `created_at ${ts} NOT NULL DEFAULT now()`,
        `ready_at ${ts}`,
        `retired_at ${ts}`,
      ],
    });
    // No person column anywhere in the registry. 0029 seeds no setting; 0031 adds exactly two (their test is below);
    // the bim.source_* settings of 0032 have their own test, db/test/bim-source.test.ts.
    expect(
      (await admin.query(`SELECT 1 FROM pg_constraint WHERE connamespace = 'bim'::regnamespace AND confrelid = 'access.app_user'::regclass`)).rowCount,
    ).toBe(0);
    expect((await admin.query(`SELECT 1 FROM core.setting WHERE key LIKE 'bim.%' AND key NOT LIKE 'bim.source\\_%'`)).rowCount).toBe(2);
    expect(
      (
        await admin.query(
          `SELECT proname::text FROM pg_proc WHERE pronamespace = 'bim'::regnamespace AND proname LIKE 'model\\_%' ORDER BY 1`,
        )
      ).rows,
    ).toEqual([{ proname: 'model_guard' }, { proname: 'model_version_guard' }]);
    // The current version is the one 'ready' version: the model keeps no pointer to it (review L1).
    expect(
      (await admin.query(`SELECT conname::text FROM pg_constraint WHERE conrelid = 'bim.model'::regclass AND confrelid = 'bim.model_version'::regclass`)).rows,
    ).toEqual([]);
  });

  it('has the indexes of the design and nothing else', async () => {
    const { rows } = await admin.query<{ d: string }>(
      `SELECT regexp_replace(indexdef, '^CREATE (UNIQUE )?INDEX ', '\\1') AS d FROM pg_indexes
        WHERE schemaname = 'bim' AND tablename IN ('model', 'model_version')`,
    );
    expect(rows.map((r) => r.d).sort()).toEqual(
      [
        'UNIQUE model_building_uq ON bim.model USING btree (building_id) WHERE (building_id IS NOT NULL)',
        'UNIQUE model_id_project_key ON bim.model USING btree (id, project_id)',
        'model_live_project_idx ON bim.model USING btree (project_id) WHERE (retired_at IS NULL)',
        'UNIQUE model_pkey ON bim.model USING btree (id)',
        'UNIQUE model_source_key ON bim.model USING btree (source_system, external_id)',
        "UNIQUE model_version_current_uq ON bim.model_version USING btree (model_id) WHERE (status = 'ready'::text)",
        'UNIQUE model_version_id_project_key ON bim.model_version USING btree (id, project_id)',
        'UNIQUE model_version_model_no_key ON bim.model_version USING btree (model_id, version_no)',
        'UNIQUE model_version_model_source_key ON bim.model_version USING btree (model_id, source_version_id)',
        'UNIQUE model_version_pkey ON bim.model_version USING btree (id)',
        'model_version_project_model_idx ON bim.model_version USING btree (project_id, model_id, version_no DESC)',
        "model_version_syncing_idx ON bim.model_version USING btree (created_at) WHERE (status = 'syncing'::text)",
      ].sort(),
    );
  });

  it('grants the worker exactly its columns and the API nothing but SELECT; nobody may delete or truncate', async () => {
    expect(await grants(admin)).toEqual(EXPECTED_GRANTS);
    const { rows } = await admin.query(
      `SELECT r, has_function_privilege(r, 'bim.model_version_guard()', 'EXECUTE')
                 OR has_function_privilege(r, 'bim.model_guard()', 'EXECUTE') AS x
         FROM unnest(ARRAY['nexus_api', 'nexus_worker', 'public']) AS r ORDER BY r`,
    );
    expect(rows).toEqual([
      { r: 'nexus_api', x: false },
      { r: 'nexus_worker', x: false },
      { r: 'public', x: false },
    ]);
    for (const t of TABLES) {
      for (const c of [api, worker, entraApi, entraWorker]) {
        expect(await sqlState(c.query(`DELETE FROM ${t}`))).toBe('42501');
        expect(await sqlState(c.query(`TRUNCATE ${t} CASCADE`))).toBe('42501');
      }
    }
  });

  it('bim.model: kind, name, the source key, the building of the same project, one model per building', async () => {
    const p = await project();
    const other = await project();
    const b = await building(p);
    const foreign = await building(other);
    expect(await sqlState(model(admin, p, { kind: 'campus' }))).toBe('23514');
    expect(await sqlState(model(admin, p, { name: '' }))).toBe('23514');
    expect(await sqlState(model(admin, p, { name: 'x'.repeat(301) }))).toBe('23514');
    // The source key: always there (review L5), never empty, and one model per source file.
    expect(await sqlState(model(admin, p, { external_id: null }))).toBe('23502');
    expect(await sqlState(model(admin, p, { source_system: null }))).toBe('23502');
    expect(await sqlState(model(admin, p, { external_id: '' }))).toBe('23514');
    expect(await sqlState(model(admin, p, { source_system: 'no-such-source' }))).toBe('23503');
    await model(admin, p, { external_id: 'file-1', name: 'Tower' });
    expect(await sqlState(model(admin, other, { external_id: 'file-1' }))).toBe('23505');
    // Two files of one project may carry the same name: a sync never fails on a name.
    await model(admin, p, { name: 'Tower' });
    // A site model has no building; a building model takes a building of its own project, and a building has one model.
    expect(await sqlState(model(admin, p, { kind: 'site', building_id: b }))).toBe('23514');
    await model(admin, p, { kind: 'site' });
    expect(await sqlState(model(admin, p, { building_id: foreign }))).toBe('23503');
    const m = await model(admin, p, { building_id: b });
    expect(await sqlState(model(admin, p, { building_id: b }))).toBe('23505');
    // updated_at is stamped by the trigger.
    await admin.query(`UPDATE bim.model SET updated_at = '2000-01-01' WHERE id = $1`, [m]);
    await admin.query(`UPDATE bim.model SET name = 'Tower A' WHERE id = $1`, [m]);
    expect((await admin.query(`SELECT updated_at > now() - interval '1 minute' AS fresh FROM bim.model WHERE id = $1`, [m])).rows).toEqual([{ fresh: true }]);
  });

  it('bim.model_version: status, delivery, numbering, the source version, provider_ref, the reason and the times', async () => {
    const p = await project();
    const other = await project();
    const m = await model(admin, p);
    const m2 = await model(admin, p);
    expect(await sqlState(version(admin, m, p, { status: 'draft' }))).toBe('23514');
    expect(await sqlState(version(admin, m, p, { status: 'published' }))).toBe('23514');
    // The Autodesk viewer is the only delivery (0031): the kinds of 0029 are refused.
    for (const delivery of ['none', 'blob_glb', 'arcgis_scene_layer']) {
      expect(await sqlState(version(admin, m, p, { delivery }))).toBe('23514');
      expect(await sqlState(version(admin, m, p, { delivery, provider_ref: null }))).toBe('23514');
    }
    expect(await sqlState(version(admin, m, p, { version_no: 0 }))).toBe('23514');
    expect(await sqlState(version(admin, m, other))).toBe('23503'); // the project is the model's
    expect(await sqlState(version(admin, m, p, { source_version_id: '' }))).toBe('23514');
    expect(await sqlState(version(admin, m, p, { source_version_id: null }))).toBe('23502');
    const v = await version(admin, m, p, { version_no: 900, source_version_id: 'urn:v1' });
    expect(await sqlState(version(admin, m, p, { version_no: 900 }))).toBe('23505');
    expect(await sqlState(version(admin, m, p, { source_version_id: 'urn:v1' }))).toBe('23505'); // never synced twice
    await version(admin, m2, p, { source_version_id: 'urn:v1' }); // per model
    expect(await statusOf(v)).toBe('syncing');

    // provider_ref (0031): required, exactly {"urn", "region"}: the shape of apsProviderRefSchema of @nexus/shared.
    // The values are db/test/fixtures/provider-ref-cases.json, which packages/shared/test/phase2-contract.test.ts
    // runs through that schema: one list, so the CHECK and the schema cannot drift apart.
    expect(PROVIDER_REF_CASES.accepted.length).toBeGreaterThan(3);
    expect(PROVIDER_REF_CASES.refused.length).toBeGreaterThan(20);
    for (const [wanted, refs] of [
      [true, PROVIDER_REF_CASES.accepted],
      [false, PROVIDER_REF_CASES.refused],
    ] as const) {
      for (const ref of refs) {
        const state = await sqlState(version(admin, m, p, { provider_ref: ref === null ? null : JSON.stringify(ref) }));
        expect(state, JSON.stringify(ref).slice(0, 60)).toBe(wanted ? undefined : '23514');
      }
    }
    // Left out altogether is refused too: the column has no default.
    expect(
      await sqlState(
        admin.query(`INSERT INTO bim.model_version (model_id, project_id, version_no, source_version_id, delivery) VALUES ($1, $2, 9001, 'no-ref', 'aps_viewable')`, [m, p]),
      ),
    ).toBe('23514');

    // The reason is a fixed code. The times go with the status.
    expect(await sqlState(admin.query(`UPDATE bim.model_version SET failure_reason = 'Not a code!' WHERE id = $1`, [v]))).toBe('23514');
    // Only a failed version has a reason, or a retired one (review L2).
    expect(await sqlState(admin.query(`UPDATE bim.model_version SET failure_reason = 'viewable_failed' WHERE id = $1`, [v]))).toBe('23514');
    await admin.query(`UPDATE bim.model_version SET status = 'failed', failure_reason = 'viewable_failed' WHERE id = $1`, [v]);
    expect(await sqlState(setStatus(admin, v, 'syncing'))).toBe('23514');
    expect(await sqlState(setStatus(admin, v, 'ready', ', ready_at = now()'))).toBe('23514');
    expect(await sqlState(setStatus(admin, v, 'superseded', ', ready_at = now()'))).toBe('23514');
    await setStatus(admin, v, 'retired', ', retired_at = now()'); // retired from failed keeps its reason
    await setStatus(admin, v, 'failed', ', retired_at = NULL, failure_reason = NULL'); // a failed version may have none
    // retired_at is set exactly when the status is retired.
    expect(await sqlState(setStatus(admin, v, 'retired'))).toBe('23514');
    expect(await sqlState(admin.query(`UPDATE bim.model_version SET retired_at = now() WHERE id = $1`, [v]))).toBe('23514');
    await setStatus(admin, v, 'retired', ', retired_at = now()');
    expect(await sqlState(setStatus(admin, v, 'syncing'))).toBe('23514');
    await setStatus(admin, v, 'syncing', ', retired_at = NULL');
    expect(await sqlState(setStatus(admin, v, 'ready'))).toBe('23514');
    expect(await sqlState(setStatus(admin, v, 'superseded'))).toBe('23514');
    await setStatus(admin, v, 'ready', ', ready_at = now()');
    // One current version per model: the one 'ready' version. The model keeps no pointer to it (review L1).
    const second = await version(admin, m, p);
    expect(await sqlState(setStatus(admin, second, 'ready', ', ready_at = now()'))).toBe('23505');
    expect(
      (await admin.query(`SELECT id FROM bim.model_version WHERE model_id = $1 AND status = 'ready'`, [m])).rows,
    ).toEqual([{ id: v }]);
  });

  it('bim.model: its building is a building of the model, for every session; only the worker writes a model (M4)', async () => {
    const p = await project();
    const bim = await building(p);
    const bim2 = await building(p);
    const manual = await one(admin, `INSERT INTO core.building (project_id, name) VALUES ($1, $2) RETURNING id`, [p, `Manual ${tag()}`]);
    const other = await one(
      admin, `INSERT INTO core.building (project_id, name, source_system, external_id) VALUES ($1, $2, 'datoms', $2) RETURNING id`, [p, `D ${tag()}`],
    );
    // Both ways, at INSERT and at UPDATE, for the administrator, the worker role and a worker login.
    for (const c of [admin, worker, entraWorker]) {
      expect(await sqlState(model(c, p, { building_id: manual }))).toBe('23514');
      expect(await sqlState(model(c, p, { building_id: other }))).toBe('23514');
      const m = await model(c, p);
      expect(await sqlState(c.query(`UPDATE bim.model SET building_id = $2 WHERE id = $1`, [m, manual]))).toBe('23514');
      expect(await sqlState(c.query(`UPDATE bim.model SET building_id = $2 WHERE id = $1`, [m, other]))).toBe('23514');
      await c.query(`UPDATE bim.model SET building_id = NULL, name = 'No building' WHERE id = $1`, [m]);
    }
    const m = await model(worker, p, { building_id: bim });
    await worker.query(`UPDATE bim.model SET building_id = $2 WHERE id = $1`, [m, bim2]);
    await admin.query(`UPDATE bim.model SET building_id = $2 WHERE id = $1`, [m, bim]);
    // The check is made when the building is set: a write that leaves building_id alone is not checked again.
    await admin.query(`UPDATE core.building SET source_system = NULL, external_id = NULL WHERE id = $1`, [bim]);
    await admin.query(`UPDATE bim.model SET name = 'Renamed' WHERE id = $1`, [m]);
    await admin.query(`UPDATE core.building SET source_system = 'bim', external_id = $2 WHERE id = $1`, [bim, tag()]);

    // An API session through a SECURITY DEFINER function owned by the migrator: the guard still refuses it.
    const fn = `bim_model_force_${tag()}`;
    await admin.query(`CREATE FUNCTION public.${fn}(uuid) RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog
                       AS $$ UPDATE bim.model SET name = 'forced' WHERE id = $1 $$`);
    await admin.query(`ALTER FUNCTION public.${fn}(uuid) OWNER TO nexus_migrator`);
    await admin.query(`GRANT EXECUTE ON FUNCTION public.${fn}(uuid) TO nexus_api, nexus_worker`);
    await admin.query(`GRANT USAGE ON SCHEMA public TO nexus_api, nexus_worker`);
    try {
      expect(await sqlState(entraApi.query(`SELECT public.${fn}($1)`, [m]))).toBe('42501');
      expect((await admin.query(`SELECT name FROM bim.model WHERE id = $1`, [m])).rows).toEqual([{ name: 'Renamed' }]);
      await entraWorker.query(`SELECT public.${fn}($1)`, [m]);
      expect((await admin.query(`SELECT name FROM bim.model WHERE id = $1`, [m])).rows).toEqual([{ name: 'forced' }]);
    } finally {
      await admin.query(`REVOKE USAGE ON SCHEMA public FROM nexus_api, nexus_worker`);
      await admin.query(`DROP FUNCTION public.${fn}(uuid)`);
    }
  });

  it('worker: makes a model and a version by its columns only', async () => {
    const p = await project();
    const b = await building(p);
    for (const c of [worker, entraWorker]) {
      const m = await model(c, p);
      expect(await sqlState(model(c, p, { created_at: '2000-01-01' }))).toBe('42501');
      expect(await sqlState(model(c, p, { retired_at: new Date() }))).toBe('42501');
      const v = await version(c, m, p);
      expect(await sqlState(version(c, m, p, { status: 'syncing' }))).toBe('42501'); // never status at INSERT
      expect(await sqlState(version(c, m, p, { created_at: '2000-01-01' }))).toBe('42501');
      expect(await sqlState(version(c, m, p, { ready_at: new Date() }))).toBe('42501');
      expect(await sqlState(version(c, m, p, { failure_reason: 'x' }))).toBe('42501');
      expect(await statusOf(v)).toBe('syncing');
      // What was read from the source, and the identity of a row, never change.
      for (const col of ['source_version_id', 'delivery', 'provider_ref', 'version_no', 'model_id', 'project_id', 'created_at', 'id']) {
        expect(await sqlState(c.query(`UPDATE bim.model_version SET ${col} = ${col} WHERE id = $1`, [v])), col).toBe('42501');
      }
      for (const col of ['project_id', 'kind', 'source_system', 'external_id', 'created_at', 'updated_at', 'id']) {
        expect(await sqlState(c.query(`UPDATE bim.model SET ${col} = ${col} WHERE id = $1`, [m])), col).toBe('42501');
      }
      await c.query(`UPDATE bim.model SET name = 'Renamed in the source' WHERE id = $1`, [m]);
    }
    const m = await model(worker, p);
    await worker.query(`UPDATE bim.model SET building_id = $2 WHERE id = $1`, [m, b]);
  });

  it('API: reads the registry and writes nothing', async () => {
    const p = await project();
    const m = await model(admin, p);
    const v = await version(admin, m, p);
    for (const c of [api, entraApi]) {
      expect((await c.query(`SELECT id FROM bim.model WHERE id = $1`, [m])).rowCount).toBe(1);
      expect((await c.query(`SELECT id FROM bim.model_version WHERE id = $1`, [v])).rowCount).toBe(1);
      expect(await sqlState(model(c, p))).toBe('42501');
      expect(await sqlState(version(c, m, p))).toBe('42501');
      expect(await sqlState(c.query(`UPDATE bim.model SET name = 'x' WHERE id = $1`, [m]))).toBe('42501');
      expect(await sqlState(c.query(`UPDATE bim.model SET retired_at = now() WHERE id = $1`, [m]))).toBe('42501');
      expect(await sqlState(setStatus(c, v, 'ready', ', ready_at = now()'))).toBe('42501');
      expect(await sqlState(setStatus(c, v, 'retired', ', retired_at = now()'))).toBe('42501');
    }
    expect(await statusOf(v)).toBe('syncing');
  });

  it('guard: the life of a version, and every step that is not one', async () => {
    const p = await project();
    const m = await model(worker, p);
    const v1 = await version(worker, m, p);
    // syncing -> ready: the worker makes it the current version.
    await setStatus(worker, v1, 'ready', ', ready_at = now()');
    // A newer version: it fails first, is tried again, then replaces the current one in one transaction.
    const v2 = await version(entraWorker, m, p);
    await setStatus(entraWorker, v2, 'failed', `, failure_reason = 'viewable_not_finished'`);
    // The reason leaves with the failure: a syncing or ready version has none (review L2).
    expect(await sqlState(setStatus(entraWorker, v2, 'syncing'))).toBe('42501');
    await setStatus(entraWorker, v2, 'syncing', ', failure_reason = NULL');
    expect(await sqlState(entraWorker.query(`UPDATE bim.model_version SET failure_reason = 'late' WHERE id = $1`, [v2]))).toBe('42501');
    await entraWorker.query('BEGIN');
    await setStatus(entraWorker, v1, 'superseded');
    await setStatus(entraWorker, v2, 'ready', ', ready_at = now()');
    await entraWorker.query('COMMIT');
    expect([await statusOf(v1), await statusOf(v2)]).toEqual(['superseded', 'ready']);
    // The same status again (writing a column of its own) is not a step.
    await worker.query(`UPDATE bim.model_version SET ready_at = ready_at WHERE id = $1`, [v2]);
    // The newest version is retired at the source: the one before it is current again (Q461). One 'ready' version
    // per model, so the other one goes first, in the same transaction.
    expect(await sqlState(setStatus(worker, v1, 'ready'))).toBe('23505');
    await worker.query('BEGIN');
    await setStatus(worker, v2, 'retired', ', retired_at = now()');
    await setStatus(worker, v1, 'ready', ', ready_at = now()');
    await worker.query('COMMIT');
    expect([await statusOf(v1), await statusOf(v2)]).toEqual(['ready', 'retired']);
    // The file is gone from the source: everything is retired.
    await setStatus(worker, v1, 'retired', ', retired_at = now()');
    // A reason on a retired version: only one that failed keeps it; nothing gets one at, or after, its retirement.
    const v3 = await version(worker, m, p);
    await setStatus(worker, v3, 'failed', `, failure_reason = 'source_gone'`);
    await setStatus(worker, v3, 'retired', ', retired_at = now()');
    expect((await admin.query(`SELECT failure_reason FROM bim.model_version WHERE id = $1`, [v3])).rows).toEqual([{ failure_reason: 'source_gone' }]);
    expect(await sqlState(worker.query(`UPDATE bim.model_version SET failure_reason = 'other' WHERE id = $1`, [v3]))).toBe('42501');
    expect(await sqlState(worker.query(`UPDATE bim.model_version SET failure_reason = 'late' WHERE id = $1`, [v1]))).toBe('42501');
    const v4 = await version(worker, m, p);
    expect(await sqlState(setStatus(worker, v4, 'retired', `, retired_at = now(), failure_reason = 'late'`))).toBe('42501');
    expect(await sqlState(setStatus(worker, v4, 'ready', `, ready_at = now(), failure_reason = 'late'`))).toBe('42501');

    // Every pair of statuses: only the ten steps pass (retired > syncing since migration 0035: a version the source
    // lists again comes back on its own row).
    const all = ['syncing', 'ready', 'failed', 'superseded', 'retired'];
    const steps = new Set([
      'syncing>ready', 'syncing>failed', 'syncing>retired', 'failed>syncing', 'failed>retired',
      'ready>superseded', 'ready>retired', 'superseded>ready', 'superseded>retired', 'retired>syncing',
    ]);
    const passed: string[] = [];
    for (const from of all) {
      for (const to of all.filter((s) => s !== from)) {
        const mm = await model(admin, p);
        const v = await versionIn(mm, p, from);
        const state = await sqlState(setStatus(worker, v, to, `, retired_at = ${to === 'retired' ? 'now()' : 'NULL'}`));
        if (state === undefined) passed.push(`${from}>${to}`);
        else expect(state, `${from}>${to}`).toBe('42501');
        expect(await statusOf(v)).toBe(state === undefined ? to : from);
      }
    }
    expect(new Set(passed)).toEqual(steps);
  });

  it('guard: an API session cannot get around it through a SECURITY DEFINER function; the administrator passes', async () => {
    const p = await project();
    const m = await model(admin, p);
    const v = await version(admin, m, p);
    // A definer function owned by nexus_migrator runs with current_user = nexus_migrator: session_user still decides.
    const fn = `bim_force_${tag()}`;
    await admin.query(`CREATE FUNCTION public.${fn}(uuid) RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog
                       AS $$ UPDATE bim.model_version SET status = 'ready', ready_at = now() WHERE id = $1 $$`);
    await admin.query(`ALTER FUNCTION public.${fn}(uuid) OWNER TO nexus_migrator`);
    await admin.query(`GRANT EXECUTE ON FUNCTION public.${fn}(uuid) TO nexus_api, nexus_worker`);
    await admin.query(`GRANT USAGE ON SCHEMA public TO nexus_api, nexus_worker`);
    try {
      // The step syncing -> ready is a real one, so only the "API never writes" rule can refuse it.
      expect(await sqlState(entraApi.query(`SELECT public.${fn}($1)`, [v]))).toBe('42501');
      expect(await statusOf(v)).toBe('syncing');
      // A worker session through the same function is held to the steps: ready -> ready is fine, retired -> ready is not.
      await entraWorker.query(`SELECT public.${fn}($1)`, [v]);
      expect(await statusOf(v)).toBe('ready');
      await admin.query(`UPDATE bim.model_version SET status = 'retired', retired_at = now() WHERE id = $1`, [v]);
      expect(await sqlState(entraWorker.query(`SELECT public.${fn}($1)`, [v]))).toBe('42501');
    } finally {
      await admin.query(`REVOKE USAGE ON SCHEMA public FROM nexus_api, nexus_worker`);
      await admin.query(`DROP FUNCTION public.${fn}(uuid)`);
    }
    // The administrator (and a migration) passes: a wrong row can still be corrected.
    await admin.query(`UPDATE bim.model_version SET status = 'syncing', retired_at = NULL WHERE id = $1`, [v]);
    expect(await statusOf(v)).toBe('syncing');
  });

  it('core.building.shape_source_version_id: a version of the same project, written by the worker only', async () => {
    const p = await project();
    const other = await project();
    const b = await building(p);
    const v = await version(admin, await model(admin, p), p);
    const foreign = await version(admin, await model(admin, other), other);
    expect(
      (await admin.query(`SELECT format_type(atttypid, atttypmod) AS t, attnotnull FROM pg_attribute
                           WHERE attrelid = 'core.building'::regclass AND attname = 'shape_source_version_id'`)).rows,
    ).toEqual([{ t: 'uuid', attnotnull: false }]);
    // Since 0037 (P2-48b) the version comes with the time and an outline or a reason, as one written unit.
    const unit = `shape_updated_at = now(), footprint_missing_reason = 'no_georeference'`;
    expect(await sqlState(worker.query(`UPDATE core.building SET shape_source_version_id = $2, ${unit} WHERE id = $1`, [b, foreign]))).toBe('23503');
    for (const c of [api, entraApi]) {
      expect(await sqlState(c.query(`UPDATE core.building SET shape_source_version_id = $2 WHERE id = $1`, [b, v]))).toBe('42501');
    }
    await entraWorker.query(`UPDATE core.building SET shape_source_version_id = $2, ${unit} WHERE id = $1`, [b, v]);
    expect((await admin.query(`SELECT shape_source_version_id FROM core.building WHERE id = $1`, [b])).rows).toEqual([{ shape_source_version_id: v }]);
    // A version alone, or a unit with no version, is not one written unit (0037).
    expect(await sqlState(worker.query(`UPDATE core.building SET shape_source_version_id = NULL WHERE id = $1`, [b]))).toBe('23514');
    await worker.query(
      `UPDATE core.building SET shape_source_version_id = NULL, shape_updated_at = NULL, footprint_missing_reason = NULL WHERE id = $1`,
      [b],
    );
  });

  it('retire, never delete: a retired model keeps its rows and its building', async () => {
    const p = await project();
    const b = await building(p);
    const m = await model(worker, p, { building_id: b });
    const v = await version(worker, m, p);
    await setStatus(worker, v, 'retired', ', retired_at = now()');
    await worker.query(`UPDATE bim.model SET retired_at = now() WHERE id = $1`, [m]);
    const again = await model(worker, p);
    const { rows } = await admin.query(
      `SELECT m.retired_at IS NOT NULL AS retired, b.source_system,
              (SELECT count(*)::int FROM bim.model_version WHERE model_id = m.id) AS versions
         FROM bim.model m JOIN core.building b ON b.id = m.building_id WHERE m.id = $1`,
      [m],
    );
    expect(rows).toEqual([{ retired: true, source_system: 'bim', versions: 1 }]);
    // The building still belongs to its (retired) model, so no second model can take it.
    expect(await sqlState(worker.query(`UPDATE bim.model SET building_id = $2 WHERE id = $1`, [again, b]))).toBe('23505');
    for (const c of [api, worker]) {
      expect(await sqlState(c.query(`DELETE FROM bim.model WHERE id = $1`, [m]))).toBe('42501');
      expect(await sqlState(c.query(`DELETE FROM bim.model_version WHERE id = $1`, [v]))).toBe('42501');
    }
  });

  it('down refuses while a model exists, unless nexus.allow_lossy_down = 0029; then it drops the registry and keeps the buildings; up brings it back (M3)', async () => {
    const fresh = await createTestDatabase();
    const c = new pg.Client({ connectionString: fresh.adminUrl });
    await c.connect();
    const down = () => migrate({ url: fresh.adminUrl, direction: 'down', count: FROM_0029.length, confirmDatabase: fresh.name });
    const state = async (b: string) =>
      (
        await c.query(
          `SELECT (SELECT count(*)::int FROM pg_namespace WHERE nspname = 'bim') AS schemas,
                  (SELECT count(*)::int FROM pg_proc WHERE proname IN ('model_version_guard', 'model_guard')) AS functions,
                  (SELECT count(*)::int FROM pg_attribute WHERE attrelid = 'core.building'::regclass AND attname = 'shape_source_version_id' AND NOT attisdropped) AS columns,
                  (SELECT count(*)::int FROM core.building WHERE id = $1 AND source_system = 'bim' AND height_m = 12) AS buildings,
                  (SELECT count(*)::int FROM core.source_system WHERE code = 'bim') AS source`,
          [b],
        )
      ).rows;
    try {
      const p = await project(c);
      const b = await building(p, c);
      const m = await insert(c, 'bim.model', { project_id: p, building_id: b, kind: 'building', name: 'Tower', source_system: 'bim', external_id: 'f1' });
      const v = await insert(c, 'bim.model_version', { model_id: m, project_id: p, version_no: 1, source_version_id: 'v1', delivery: 'aps_viewable', provider_ref: APS_JSON });
      await c.query(
        `UPDATE core.building SET shape_source_version_id = $2, height_m = 12, shape_updated_at = now(),
                footprint_missing_reason = 'no_georeference' WHERE id = $1`,
        [b, v],
      );

      // Lossy: refused while a model exists, with no setting and with another migration's setting. Nothing changes.
      await expect(down()).rejects.toThrow(/would drop every model and model version/);
      await c.query(`ALTER DATABASE "${fresh.name}" SET nexus.allow_lossy_down = '0028'`);
      await expect(down()).rejects.toThrow(/would drop every model and model version/);
      expect(await state(b)).toEqual([{ schemas: 1, functions: 2, columns: 1, buildings: 1, source: 1 }]);
      expect((await c.query(`SELECT 1 FROM bim.model_version WHERE id = $1`, [v])).rowCount).toBe(1);
      await c.query(`ALTER DATABASE "${fresh.name}" SET nexus.allow_lossy_down = '0029'`);
      const reverted = await down();
      expect(reverted.applied).toEqual(FROM_0029);
      await c.query(`ALTER DATABASE "${fresh.name}" RESET nexus.allow_lossy_down`);
      expect(await state(b)).toEqual([{ schemas: 0, functions: 0, columns: 0, buildings: 1, source: 1 }]);
      // The shape's version went with the lossy down, so its time and reason are no longer one written unit: the up
      // of 0037 would refuse them (building_shape_unit_chk). The operator clears them; the row and its height stay.
      await expect(migrate({ url: fresh.adminUrl, direction: 'up', appEnv: 'local' })).rejects.toThrow(/building_shape_unit up: 1 building/);
      await c.query(`UPDATE core.building SET shape_updated_at = NULL, footprint_missing_reason = NULL WHERE id = $1`, [b]);

      const up = await migrate({ url: fresh.adminUrl, direction: 'up', appEnv: 'local' });
      expect(up.applied).toEqual(FROM_0029);
      expect(await grants(c)).toEqual(EXPECTED_GRANTS);
      expect((await c.query(`SELECT 1 FROM bim.model`)).rowCount).toBe(0);
      expect((await c.query(`SELECT shape_source_version_id FROM core.building WHERE id = $1`, [b])).rows).toEqual([{ shape_source_version_id: null }]);
      expect(
        (await c.query(`SELECT 1 FROM pg_trigger WHERE tgname IN ('model_version_guard', 'model_guard', 'model_touch') AND NOT tgisinternal`)).rowCount,
      ).toBe(3);
      expect(await sqlState(c.query(`SET ROLE nexus_worker; UPDATE core.building SET shape_source_version_id = NULL WHERE id = '${b}'; RESET ROLE`))).toBeUndefined();

      // With no model, the down needs no setting: an empty registry loses nothing.
      expect((await down()).applied).toEqual(FROM_0029);
      expect((await migrate({ url: fresh.adminUrl, direction: 'up', appEnv: 'local' })).applied).toEqual(FROM_0029);

      // Idempotent: roles.sql twice more leaves the same grants, and wider grants made by hand are taken back.
      await c.query(`GRANT INSERT, UPDATE, DELETE ON bim.model_version TO nexus_worker`);
      await c.query(`GRANT INSERT, UPDATE ON bim.model TO nexus_api`);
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

  it('0031: the two settings are seeded and deploy-only', async () => {
    // The bim.source_* settings belong to 0032 (db/test/bim-source.test.ts).
    const rows = (await admin.query(`SELECT key, value FROM core.setting WHERE key LIKE 'bim.%' AND key NOT LIKE 'bim.source\\_%' ORDER BY key`)).rows;
    expect(rows).toEqual([
      { key: 'bim.autodesk_token_timeout_ms', value: 5000 },
      { key: 'bim.delivery_allowed', value: ['aps_viewable'] },
    ]);
    // The 0011 guard refuses both to the API role.
    for (const key of ['bim.delivery_allowed', 'bim.autodesk_token_timeout_ms']) {
      expect(await sqlState(api.query(`UPDATE core.setting SET value = '1' WHERE key = $1`, [key]))).toBe('42501');
    }
    expect((await admin.query(`SELECT value FROM core.setting WHERE key = 'bim.delivery_allowed'`)).rows).toEqual([{ value: ['aps_viewable'] }]);
  });

  it('0031: with no aps_viewable version, down leaves the checks of 0029 validated; up validates the new ones', async () => {
    const fresh = await createTestDatabase();
    const c = new pg.Client({ connectionString: fresh.adminUrl });
    await c.connect();
    const checks = async () =>
      (
        await c.query(
          `SELECT conname, convalidated FROM pg_constraint
            WHERE conrelid = 'bim.model_version'::regclass AND conname IN ('model_version_delivery_chk', 'model_version_provider_ref_chk')
            ORDER BY conname`,
        )
      ).rows;
    const validated = [
      { conname: 'model_version_delivery_chk', convalidated: true },
      { conname: 'model_version_provider_ref_chk', convalidated: true },
    ];
    try {
      expect((await migrate({ url: fresh.adminUrl, direction: 'down', count: FROM_0031.length, confirmDatabase: fresh.name })).applied).toEqual(FROM_0031);
      expect(await checks()).toEqual(validated);
      const p = await project(c);
      const m = await insert(c, 'bim.model', { project_id: p, kind: 'site', name: 'Site', source_system: 'bim', external_id: 'f1' });
      // The rules of 0029 again: 'none' passes, the Autodesk viewer does not.
      const old = await insert(c, 'bim.model_version', { model_id: m, project_id: p, version_no: 1, source_version_id: 'v1', delivery: 'none' });
      expect(
        await sqlState(insert(c, 'bim.model_version', { model_id: m, project_id: p, version_no: 2, source_version_id: 'v2', delivery: 'aps_viewable', provider_ref: APS_JSON })),
      ).toBe('23514');
      // That row is a test's: remove it the way the big test corrects one, then up validates the new checks.
      await c.query(`ALTER TABLE bim.model_version DROP CONSTRAINT model_version_delivery_chk, DROP CONSTRAINT model_version_provider_ref_chk`);
      await c.query(`UPDATE bim.model_version SET delivery = 'aps_viewable', provider_ref = $2 WHERE id = $1`, [old, APS_JSON]);
      await c.query(`ALTER TABLE bim.model_version ADD CONSTRAINT model_version_delivery_chk CHECK (true), ADD CONSTRAINT model_version_provider_ref_chk CHECK (true)`);
      expect((await migrate({ url: fresh.adminUrl, direction: 'up', appEnv: 'local' })).applied).toEqual(FROM_0031);
      expect(await checks()).toEqual(validated);
    } finally {
      await c.end();
      await fresh.drop();
    }
  });

  it('0031: down keeps a version that exists and puts the old checks back for new rows; up refuses a version of another delivery, and changes no row', async () => {
    const fresh = await createTestDatabase();
    const c = new pg.Client({ connectionString: fresh.adminUrl });
    await c.connect();
    const down = () => migrate({ url: fresh.adminUrl, direction: 'down', count: FROM_0031.length, confirmDatabase: fresh.name });
    const up = () => migrate({ url: fresh.adminUrl, direction: 'up', appEnv: 'local' });
    const checks = async () =>
      (
        await c.query(
          `SELECT conname, convalidated FROM pg_constraint
            WHERE conrelid = 'bim.model_version'::regclass AND conname IN ('model_version_delivery_chk', 'model_version_provider_ref_chk')
            ORDER BY conname`,
        )
      ).rows;
    const settings = async () => (await c.query(`SELECT count(*)::int AS n FROM core.setting WHERE key LIKE 'bim.%' AND key NOT LIKE 'bim.source\\_%'`)).rows[0].n;
    try {
      const p = await project(c);
      const m = await insert(c, 'bim.model', { project_id: p, kind: 'site', name: 'Site', source_system: 'bim', external_id: 'f1' });
      const kept = await insert(c, 'bim.model_version', { model_id: m, project_id: p, version_no: 1, source_version_id: 'v1', delivery: 'aps_viewable', provider_ref: APS_JSON });
      expect(await checks()).toEqual([
        { conname: 'model_version_delivery_chk', convalidated: true },
        { conname: 'model_version_provider_ref_chk', convalidated: true },
      ]);

      expect((await down()).applied).toEqual(FROM_0031);
      expect(await settings()).toBe(0);
      // The version is still there, unchanged, and the old checks hold for new rows only.
      expect((await c.query(`SELECT delivery, provider_ref FROM bim.model_version WHERE id = $1`, [kept])).rows).toEqual([{ delivery: 'aps_viewable', provider_ref: APS }]);
      expect(await checks()).toEqual([
        { conname: 'model_version_delivery_chk', convalidated: false },
        { conname: 'model_version_provider_ref_chk', convalidated: false },
      ]);
      // The kept version cannot be updated until the up runs again: any UPDATE is checked against the old rules.
      expect(await sqlState(c.query(`UPDATE bim.model_version SET version_no = version_no WHERE id = $1`, [kept]))).toBe('23514');
      expect(
        await sqlState(insert(c, 'bim.model_version', { model_id: m, project_id: p, version_no: 2, source_version_id: 'v2', delivery: 'aps_viewable', provider_ref: APS_JSON })),
      ).toBe('23514');
      const old = await insert(c, 'bim.model_version', { model_id: m, project_id: p, version_no: 3, source_version_id: 'v3', delivery: 'none' });

      // Up refuses while a version of another delivery exists, and nothing changes.
      await expect(up()).rejects.toThrow(/delivery other than aps_viewable/);
      expect(await settings()).toBe(0);
      expect((await c.query(`SELECT delivery FROM bim.model_version WHERE id = $1`, [old])).rows).toEqual([{ delivery: 'none' }]);

      // An administrator corrects the row (a test database: in a real one no such row exists). Then up passes.
      await c.query(`ALTER TABLE bim.model_version DROP CONSTRAINT model_version_delivery_chk, DROP CONSTRAINT model_version_provider_ref_chk`);
      await c.query(`UPDATE bim.model_version SET delivery = 'aps_viewable', provider_ref = $2 WHERE id = $1`, [old, APS_JSON]);
      await c.query(`ALTER TABLE bim.model_version ADD CONSTRAINT model_version_delivery_chk CHECK (true), ADD CONSTRAINT model_version_provider_ref_chk CHECK (true)`);
      await c.query(`INSERT INTO core.setting (key, value, description) VALUES ('bim.autodesk_token_timeout_ms', '8000', 'set by an operator'), ('bim.delivery_allowed', '["blob_glb"]', 'old')`);
      expect((await up()).applied).toEqual(FROM_0031);
      expect(await checks()).toEqual([
        { conname: 'model_version_delivery_chk', convalidated: true },
        { conname: 'model_version_provider_ref_chk', convalidated: true },
      ]);
      expect((await c.query(`SELECT key, value FROM core.setting WHERE key LIKE 'bim.%' AND key NOT LIKE 'bim.source\\_%' ORDER BY key`)).rows).toEqual([
        { key: 'bim.autodesk_token_timeout_ms', value: 8000 },
        { key: 'bim.delivery_allowed', value: ['aps_viewable'] },
      ]);
      expect(await sqlState(insert(c, 'bim.model_version', { model_id: m, project_id: p, version_no: 4, source_version_id: 'v4', delivery: 'none' }))).toBe('23514');
      expect((await c.query(`SELECT count(*)::int AS n FROM bim.model_version`)).rows).toEqual([{ n: 2 }]);
    } finally {
      await c.end();
      await fresh.drop();
    }
  });
});
