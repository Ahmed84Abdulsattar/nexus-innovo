import { randomBytes, randomUUID } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { applyRoles, migrate } from '../src/admin/migrate.js';
import { createTestDatabase, testDatabaseAdminUrl, type TestDatabase } from '../src/testing.js';

/**
 * Migration 0028_bim (P2-05; docs/proposals/phase2/05-architecture.md sections 8.6, 8.11 and 10.1): the four tables
 * of the model registry, their checks and indexes, the settings, the grants of both service roles, the two guard
 * triggers, "retire, never delete", and the down.
 * In Azure a service logs in as a MEMBER of its role, so a member login is tried too.
 */

/** 0028 and every migration after it: the down test reverts them all, so a later migration does not break it. */
const FROM_0028 = readdirSync(fileURLToPath(new URL('../migrations/', import.meta.url)))
  .filter((f) => /^\d{4}_.+\.sql$/.test(f))
  .map((f) => f.replace(/\.sql$/, ''))
  .filter((name) => name >= '0028_bim')
  .sort();

const TABLES = ['bim.model', 'bim.model_version', 'bim.file', 'bim.element_link'] as const;
const SETTINGS = {
  'bim.arcgis_host': 'online',
  'bim.arcgis_token_timeout_ms': 5000,
  'bim.delivery_allowed': ['blob_glb'],
  'bim.draft_expiry_days': 7,
  'bim.max_file_bytes': 524288000,
  'bim.max_files_per_version': 200,
  'bim.max_plan_bytes': 52428800,
  'bim.max_version_bytes': 2147483648,
  'bim.model_ticket_seconds': 600,
  'bim.upload_block_bytes': 8388608,
};
const SHA = 'a'.repeat(64);
const ARCGIS = { host: 'online', itemId: '0'.repeat(32), serviceUrl: 'https://example.invalid/layer', credentialRef: 'arcgis-p1' };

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
  {
    who: 'nexus_api bim.model', usage: true, sel: true, whole_table: false, del: false,
    insert_cols: 'id project_id building_id kind name created_by',
    update_cols: 'building_id name current_version_id retired_at retired_by',
  },
  {
    who: 'nexus_api bim.model_version', usage: true, sel: true, whole_table: false, del: false,
    insert_cols: 'id model_id project_id version_no delivery provider_ref georeference manifest note created_by',
    update_cols: 'status submitted_at published_by published_at retired_by retired_at',
  },
  {
    who: 'nexus_api bim.file', usage: true, sel: true, whole_table: false, del: false,
    insert_cols: 'id model_version_id project_id role relative_path level_ref content_type size_bytes sha256 blob_container blob_path',
    update_cols: 'state blob_container blob_path uploaded_at',
  },
  {
    who: 'nexus_api bim.element_link', usage: true, sel: true, whole_table: false, del: false,
    insert_cols: 'id model_id project_id element_key key_kind category level_id zone_id asset_id first_version_id last_seen_version_id created_by',
    update_cols: 'category level_id zone_id asset_id last_seen_version_id retired_at',
  },
  { who: 'nexus_worker bim.model', usage: true, sel: true, whole_table: false, del: false, insert_cols: '', update_cols: '' },
  {
    who: 'nexus_worker bim.model_version', usage: true, sel: true, whole_table: false, del: false,
    insert_cols: '',
    update_cols: 'status check_report check_claimed_at check_attempts checked_at',
  },
  {
    who: 'nexus_worker bim.file', usage: true, sel: true, whole_table: false, del: false,
    insert_cols: '',
    update_cols: 'state reject_reason blob_container blob_path',
  },
  { who: 'nexus_worker bim.element_link', usage: true, sel: true, whole_table: false, del: false, insert_cols: '', update_cols: '' },
];

describe.skipIf(testDatabaseAdminUrl === undefined)('0028_bim (PostgreSQL)', () => {
  let db: TestDatabase;
  let admin: pg.Client;
  let api: pg.Client;
  let worker: pg.Client;
  let entra: pg.Client;
  let userId: string;
  const entraApi = `nexus_test_bim_${tag()}`;

  const as = async (role: string): Promise<pg.Client> => {
    const c = new pg.Client({ connectionString: db.adminUrl });
    await c.connect();
    await c.query(`SET ROLE "${role}"`);
    return c;
  };
  const one = async (c: pg.Client, sql: string, params: unknown[] = []): Promise<string> =>
    (await c.query<{ id: string }>(sql, params)).rows[0]!.id;
  const project = (c: pg.Client = admin) => one(c, `INSERT INTO core.project (name) VALUES ($1) RETURNING id`, [`P ${tag()}`]);
  const model = (c: pg.Client, projectId: string, extra: Record<string, unknown> = {}) => {
    const row = { project_id: projectId, kind: 'building', name: `M ${tag()}`, created_by: userId, ...extra };
    const keys = Object.keys(row);
    return one(
      c,
      `INSERT INTO bim.model (${keys.join(', ')}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING id`,
      Object.values(row),
    );
  };
  let versionNo = 0;
  const version = (c: pg.Client, modelId: string, projectId: string, extra: Record<string, unknown> = {}) => {
    const row = {
      model_id: modelId, project_id: projectId, version_no: ++versionNo, delivery: 'blob_glb', manifest: '{}', created_by: userId, ...extra,
    };
    const keys = Object.keys(row);
    return one(
      c,
      `INSERT INTO bim.model_version (${keys.join(', ')}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING id`,
      Object.values(row),
    );
  };
  const file = (c: pg.Client, versionId: string, projectId: string, extra: Record<string, unknown> = {}) => {
    const row = {
      model_version_id: versionId, project_id: projectId, role: 'model_3d', relative_path: `levels/${tag()}.glb`,
      content_type: 'model/gltf-binary', size_bytes: 1024, sha256: SHA, ...extra,
    };
    const keys = Object.keys(row);
    return one(
      c,
      `INSERT INTO bim.file (${keys.join(', ')}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING id`,
      Object.values(row),
    );
  };
  const setStatus = (c: pg.Client, versionId: string, status: string, extra = '') =>
    c.query(`UPDATE bim.model_version SET status = $2${extra} WHERE id = $1`, [versionId, status]);
  /** A version put in a status by the administrator (who passes the guard), with the times its checks ask for. */
  const versionIn = async (modelId: string, projectId: string, status: string): Promise<string> => {
    const v = await version(admin, modelId, projectId);
    await admin.query(
      `UPDATE bim.model_version SET status = $2, submitted_at = now(), published_at = now(), retired_at = now() WHERE id = $1`,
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
    await admin.query(`CREATE ROLE "${entraApi}" LOGIN IN ROLE nexus_api`);
    api = await as('nexus_api');
    worker = await as('nexus_worker');
    const url = new URL(db.adminUrl);
    url.username = entraApi;
    url.password = '';
    entra = new pg.Client({ connectionString: url.toString() });
    await entra.connect();
    userId = await one(admin, `INSERT INTO access.app_user (entra_oid, tenant_id) VALUES ($1, $2) RETURNING id`, [randomUUID(), randomUUID()]);
  }, 120_000);
  afterAll(async () => {
    await entra?.end();
    await api?.end();
    await worker?.end();
    await admin?.query(`DROP ROLE IF EXISTS "${entraApi}"`);
    await admin?.end();
    await db?.drop();
  });

  it('has the four tables with the columns of the design, and no row-level security', async () => {
    const { rows } = await admin.query<{ t: string; cols: string; rls: boolean; options: string[] | null }>(
      `SELECT c.oid::regclass::text AS t, c.relrowsecurity AS rls, c.reloptions AS options,
              (SELECT string_agg(a.attname || ' ' || format_type(a.atttypid, a.atttypmod)
                                 || CASE WHEN a.attnotnull THEN ' NOT NULL' ELSE '' END
                                 || coalesce(' DEFAULT ' || pg_get_expr(d.adbin, d.adrelid), ''), E'\\n' ORDER BY a.attnum)
                 FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
                WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped) AS cols
         FROM pg_class c WHERE c.relnamespace = 'bim'::regnamespace AND c.relkind = 'r' ORDER BY 1`,
    );
    const shape = Object.fromEntries(rows.map((r) => [r.t, r.cols.split('\n')]));
    expect(rows.every((r) => !r.rls && r.options === null)).toBe(true);
    const ts = 'timestamp with time zone';
    expect(shape).toEqual({
      'bim.model': [
        'id uuid NOT NULL DEFAULT gen_random_uuid()',
        'project_id uuid NOT NULL',
        'building_id uuid',
        'kind text NOT NULL',
        'name text NOT NULL',
        'current_version_id uuid',
        `retired_at ${ts}`,
        'retired_by uuid',
        'created_by uuid NOT NULL',
        `created_at ${ts} NOT NULL DEFAULT now()`,
        `updated_at ${ts} NOT NULL DEFAULT now()`,
      ],
      'bim.model_version': [
        'id uuid NOT NULL DEFAULT gen_random_uuid()',
        'model_id uuid NOT NULL',
        'project_id uuid NOT NULL',
        'version_no integer NOT NULL',
        "status text NOT NULL DEFAULT 'draft'::text",
        'delivery text NOT NULL',
        'provider_ref jsonb',
        'georeference jsonb',
        'manifest jsonb NOT NULL',
        'check_report jsonb',
        `check_claimed_at ${ts}`,
        'check_attempts integer NOT NULL DEFAULT 0',
        'note text',
        'created_by uuid NOT NULL',
        `created_at ${ts} NOT NULL DEFAULT now()`,
        `submitted_at ${ts}`,
        `checked_at ${ts}`,
        'published_by uuid',
        `published_at ${ts}`,
        'retired_by uuid',
        `retired_at ${ts}`,
      ],
      'bim.file': [
        'id uuid NOT NULL DEFAULT gen_random_uuid()',
        'model_version_id uuid NOT NULL',
        'project_id uuid NOT NULL',
        'role text NOT NULL',
        'relative_path text NOT NULL',
        'level_ref text',
        'content_type text NOT NULL',
        'size_bytes bigint NOT NULL',
        'sha256 text NOT NULL',
        "state text NOT NULL DEFAULT 'pending'::text",
        'reject_reason text',
        'blob_container text',
        'blob_path text',
        `uploaded_at ${ts}`,
        `created_at ${ts} NOT NULL DEFAULT now()`,
      ],
      'bim.element_link': [
        'id uuid NOT NULL DEFAULT gen_random_uuid()',
        'model_id uuid NOT NULL',
        'project_id uuid NOT NULL',
        'element_key text NOT NULL',
        'key_kind text NOT NULL',
        'category text',
        'level_id uuid',
        'zone_id uuid',
        'asset_id uuid',
        'first_version_id uuid',
        'last_seen_version_id uuid',
        `retired_at ${ts}`,
        'created_by uuid NOT NULL',
        `created_at ${ts} NOT NULL DEFAULT now()`,
        `updated_at ${ts} NOT NULL DEFAULT now()`,
      ],
    });
  });

  it('has the indexes of the design and nothing else', async () => {
    const { rows } = await admin.query<{ d: string }>(
      `SELECT regexp_replace(indexdef, '^CREATE (UNIQUE )?INDEX ', '\\1') AS d FROM pg_indexes WHERE schemaname = 'bim' ORDER BY indexname`,
    );
    expect(rows.map((r) => r.d)).toEqual([
      'element_link_asset_idx ON bim.element_link USING btree (asset_id) WHERE (asset_id IS NOT NULL)',
      'UNIQUE element_link_model_key ON bim.element_link USING btree (model_id, key_kind, element_key)',
      'UNIQUE element_link_pkey ON bim.element_link USING btree (id)',
      'element_link_zone_idx ON bim.element_link USING btree (zone_id) WHERE (zone_id IS NOT NULL)',
      'UNIQUE file_pkey ON bim.file USING btree (id)',
      'UNIQUE file_version_path_key ON bim.file USING btree (model_version_id, relative_path)',
      'UNIQUE model_building_uq ON bim.model USING btree (building_id) WHERE (building_id IS NOT NULL)',
      'UNIQUE model_id_project_key ON bim.model USING btree (id, project_id)',
      'UNIQUE model_live_name_uq ON bim.model USING btree (project_id, name) WHERE (retired_at IS NULL)',
      'UNIQUE model_pkey ON bim.model USING btree (id)',
      "model_version_check_queue_idx ON bim.model_version USING btree (status, submitted_at) WHERE (status = ANY (ARRAY['submitted'::text, 'checking'::text]))",
      "model_version_draft_idx ON bim.model_version USING btree (status, created_at) WHERE (status = 'draft'::text)",
      'UNIQUE model_version_id_model_key ON bim.model_version USING btree (id, model_id)',
      'UNIQUE model_version_id_project_key ON bim.model_version USING btree (id, project_id)',
      'UNIQUE model_version_model_no_key ON bim.model_version USING btree (model_id, version_no)',
      'UNIQUE model_version_pkey ON bim.model_version USING btree (id)',
      'model_version_project_model_idx ON bim.model_version USING btree (project_id, model_id, version_no DESC)',
      "UNIQUE model_version_published_uq ON bim.model_version USING btree (model_id) WHERE (status = 'published'::text)",
    ]);
  });

  it('seeds the bim settings, and the API role cannot change one (deploy-only)', async () => {
    const { rows } = await admin.query<{ key: string; value: unknown }>(`SELECT key, value FROM core.setting WHERE key LIKE 'bim.%'`);
    expect(Object.fromEntries(rows.map((r) => [r.key, r.value]))).toEqual(SETTINGS);
    for (const c of [api, entra]) {
      expect(await sqlState(c.query(`UPDATE core.setting SET value = '["none"]' WHERE key = 'bim.delivery_allowed'`))).toBe('42501');
      expect(await sqlState(c.query(`INSERT INTO core.setting (key, value) VALUES ('bim.new_limit', '1')`))).toBe('42501');
    }
    expect(await sqlState(worker.query(`UPDATE core.setting SET value = '1' WHERE key = 'bim.draft_expiry_days'`))).toBe('42501');
  });

  it('grants each role exactly its columns; nobody may delete or truncate', async () => {
    expect(await grants(admin)).toEqual(EXPECTED_GRANTS);
    // Trigger functions need no grant, and nobody can call them directly.
    const { rows } = await admin.query(
      `SELECT p.proname::text AS f, p.prosecdef AS definer, p.proconfig AS config,
              has_function_privilege('nexus_api', p.oid, 'EXECUTE') OR has_function_privilege('nexus_worker', p.oid, 'EXECUTE')
                OR has_function_privilege('public', p.oid, 'EXECUTE') AS callable
         FROM pg_proc p WHERE p.pronamespace = 'bim'::regnamespace ORDER BY 1`,
    );
    expect(rows).toEqual([
      { f: 'file_guard', definer: false, config: ['search_path=pg_catalog, pg_temp'], callable: false },
      { f: 'model_version_guard', definer: false, config: ['search_path=pg_catalog, pg_temp'], callable: false },
    ]);
  });

  it('bim.model: kind, name, the building of the same project, one model per building, live names', async () => {
    const p = await project();
    const other = await project();
    const b = await one(admin, `INSERT INTO core.building (project_id, name) VALUES ($1, 'Tower') RETURNING id`, [p]);

    expect(await sqlState(model(admin, p, { kind: 'bridge' }))).toBe('23514');
    expect(await sqlState(model(admin, p, { name: '' }))).toBe('23514');
    expect(await sqlState(model(admin, p, { name: 'x'.repeat(121) }))).toBe('23514');
    expect(await sqlState(model(admin, p, { kind: 'site', building_id: b }))).toBe('23514');
    expect(await sqlState(model(admin, other, { building_id: b }))).toBe('23503');
    expect(await sqlState(model(admin, randomUUID()))).toBe('23503');
    expect(await sqlState(model(admin, p, { created_by: randomUUID() }))).toBe('23503');
    expect(await sqlState(model(admin, p, { retired_by: userId }))).toBe('23514');

    const m = await model(admin, p, { name: 'Tower A', building_id: b });
    await model(admin, p, { kind: 'site', name: 'Site' });
    expect(await sqlState(model(admin, p, { name: 'Tower A' }))).toBe('23505');
    expect(await sqlState(model(admin, p, { name: 'Tower A2', building_id: b }))).toBe('23505');
    await model(admin, other, { name: 'Tower A' });

    // The current version is a version of this model.
    const m2 = await model(admin, p);
    const v2 = await version(admin, m2, p);
    expect(await sqlState(admin.query(`UPDATE bim.model SET current_version_id = $2 WHERE id = $1`, [m, v2]))).toBe('23503');
    await admin.query(`UPDATE bim.model SET current_version_id = $2 WHERE id = $1`, [m2, v2]);
  });

  it('bim.model_version: status, delivery, numbering, provider_ref, georeference, manifest, note and the times', async () => {
    const p = await project();
    const m = await model(admin, p);
    const v = (extra: Record<string, unknown>) => sqlState(version(admin, m, p, extra));

    expect(await v({ status: 'approved' })).toBe('23514');
    expect(await v({ delivery: 'blob_3dtiles' })).toBe('23514');
    // The Autodesk kind is added by its own migration (P2-37), not here.
    expect(await v({ delivery: 'aps_viewable' })).toBe('23514');
    expect(await v({ version_no: 0 })).toBe('23514');
    expect(await v({ project_id: await project() })).toBe('23503');
    expect(await v({ check_attempts: -1 })).toBe('23514');
    expect(await v({ note: 'x'.repeat(501) })).toBe('23514');
    expect(await v({ manifest: '[]' })).toBe('23514');
    expect(await v({ manifest: JSON.stringify({ pad: 'x'.repeat(1_048_576) }) })).toBe('23514');
    expect(await v({ check_report: '"ok"' })).toBe('23514');

    // provider_ref: a scene layer version has one, with the four keys only; no other version has one.
    const scene = { delivery: 'arcgis_scene_layer' };
    expect(await v(scene)).toBe('23514');
    expect(await v({ ...scene, provider_ref: '"layer"' })).toBe('23514');
    expect(await v({ ...scene, provider_ref: JSON.stringify({ ...ARCGIS, token: 'secret' }) })).toBe('23514');
    expect(await v({ delivery: 'blob_glb', provider_ref: JSON.stringify(ARCGIS) })).toBe('23514');
    expect(await v({ delivery: 'none', provider_ref: JSON.stringify(ARCGIS) })).toBe('23514');
    await version(admin, m, p, { ...scene, provider_ref: JSON.stringify(ARCGIS) });
    // georeference: a GLB version only.
    const geo = JSON.stringify({ anchor: { latitude: 25.1, longitude: 55.2, heightM: 3 }, headingDeg: 0, scale: 1 });
    expect(await v({ ...scene, provider_ref: JSON.stringify(ARCGIS), georeference: geo })).toBe('23514');
    expect(await v({ georeference: '[]' })).toBe('23514');
    await version(admin, m, p, { georeference: geo });
    await version(admin, m, p, { delivery: 'none', note: 'x'.repeat(500) });

    const first = await version(admin, m, p, { version_no: 900 });
    expect(await v({ version_no: 900 })).toBe('23505');

    // A status carries its time.
    expect(await sqlState(setStatus(admin, first, 'submitted'))).toBe('23514');
    await setStatus(admin, first, 'submitted', ', submitted_at = now()');
    await setStatus(admin, first, 'ready');
    expect(await sqlState(setStatus(admin, first, 'published'))).toBe('23514');
    await setStatus(admin, first, 'published', ', published_at = now()');
    expect(await sqlState(setStatus(admin, first, 'retired'))).toBe('23514');

    // One published version per model.
    const second = await versionIn(m, p, 'ready');
    expect(await sqlState(setStatus(admin, second, 'published'))).toBe('23505');
    await setStatus(admin, first, 'superseded');
    await setStatus(admin, second, 'published');
    await setStatus(admin, first, 'retired', ', retired_at = now()');
  });

  it('bim.file: role, path, size, hash, state, reject code and one path per version', async () => {
    const p = await project();
    const m = await model(admin, p);
    const v = await version(admin, m, p);
    const f = (extra: Record<string, unknown>) => sqlState(file(admin, v, p, extra));

    expect(await f({ role: 'original' })).toBe('23514');
    for (const path of ['', '/abs.glb', '../up.glb', 'a/../b.glb', 'a/./b.glb', 'a//b.glb', 'a/', '.', '..', 'a b.glb', 'a\\b.glb', 'é.glb', 'x'.repeat(301)]) {
      expect(await f({ relative_path: path }), path).toBe('23514');
    }
    for (const path of ['shell.glb', 'levels/L02.glb', 'a/b-c_d/e.1.glb', '...glb', 'x'.repeat(300)]) {
      expect(await f({ relative_path: path }), path).toBeUndefined();
    }
    expect(await f({ relative_path: 'shell.glb' })).toBe('23505');
    expect(await f({ size_bytes: 0 })).toBe('23514');
    expect(await f({ sha256: 'A'.repeat(64) })).toBe('23514');
    expect(await f({ sha256: 'a'.repeat(63) })).toBe('23514');
    expect(await f({ content_type: '' })).toBe('23514');
    expect(await f({ state: 'served' })).toBe('23514');
    expect(await f({ reject_reason: 'Bad file: <glTF…>' })).toBe('23514');
    expect(await f({ state: 'rejected', reject_reason: 'too_complex' })).toBeUndefined();
    expect(await f({ project_id: await project() })).toBe('23503');
    expect(await f({ model_version_id: randomUUID() })).toBe('23503');
  });

  it('bim.element_link: key kind, at least one target, the zone of the same project, one row per element', async () => {
    const p = await project();
    const other = await project();
    const m = await model(admin, p);
    const v = await version(admin, m, p);
    const otherVersion = await version(admin, await model(admin, p), p);
    const b = await one(admin, `INSERT INTO core.building (project_id, name) VALUES ($1, 'B') RETURNING id`, [p]);
    const l = await one(admin, `INSERT INTO core.level (building_id, name) VALUES ($1, 'L1') RETURNING id`, [b]);
    const z = await one(admin, `INSERT INTO core.zone (project_id, name) VALUES ($1, 'Z') RETURNING id`, [p]);
    const otherZone = await one(admin, `INSERT INTO core.zone (project_id, name) VALUES ($1, 'Z') RETURNING id`, [other]);
    const asset = await one(admin, `INSERT INTO core.asset (name, source_system, external_id, project_id) VALUES ('a', 'datoms', $2, $1) RETURNING id`, [p, tag()]);
    const link = (extra: Record<string, unknown>) => {
      const row = { model_id: m, project_id: p, element_key: tag(), key_kind: 'ifc_guid', created_by: userId, ...extra };
      const keys = Object.keys(row);
      return admin.query(
        `INSERT INTO bim.element_link (${keys.join(', ')}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING id`,
        Object.values(row),
      );
    };

    expect(await sqlState(link({}))).toBe('23514');
    expect(await sqlState(link({ level_id: l, key_kind: 'name' }))).toBe('23514');
    expect(await sqlState(link({ level_id: l, element_key: '' }))).toBe('23514');
    expect(await sqlState(link({ zone_id: otherZone }))).toBe('23503');
    expect(await sqlState(link({ level_id: l, project_id: other }))).toBe('23503');
    expect(await sqlState(link({ level_id: l, first_version_id: otherVersion }))).toBe('23503');
    expect(await sqlState(link({ level_id: l, last_seen_version_id: otherVersion }))).toBe('23503');

    await link({ level_id: l });
    await link({ zone_id: z });
    const id = (await link({ asset_id: asset, zone_id: z, level_id: l, element_key: 'E1', first_version_id: v, last_seen_version_id: v }))
      .rows[0].id as string;
    expect(await sqlState(link({ asset_id: asset, element_key: 'E1' }))).toBe('23505');
    await link({ asset_id: asset, element_key: 'E1', key_kind: 'revit_unique_id' });

    // An asset may move to another project: its link does not block that (S3-09).
    await admin.query(`UPDATE core.asset SET project_id = $2 WHERE id = $1`, [asset, other]);
    // The element is gone from a new version: the link is retired and stays.
    await admin.query(`UPDATE bim.element_link SET retired_at = now(), updated_at = '2026-01-01T00:00:00Z' WHERE id = $1`, [id]);
    const { rows } = await admin.query(`SELECT retired_at IS NOT NULL AS retired, updated_at > now() - interval '1 minute' AS touched FROM bim.element_link WHERE id = $1`, [id]);
    expect(rows).toEqual([{ retired: true, touched: true }]);
  });

  it('API: makes a model, a draft version and its files, by its columns only', async () => {
    for (const c of [api, entra]) {
      const p = await project();
      const m = await model(c, p);
      // Never a status, a time or a check result of its choice.
      expect(await sqlState(version(c, m, p, { status: 'ready' }))).toBe('42501');
      expect(await sqlState(version(c, m, p, { created_at: '2020-01-01' }))).toBe('42501');
      expect(await sqlState(version(c, m, p, { check_report: '{}' }))).toBe('42501');
      expect(await sqlState(model(c, p, { created_at: '2020-01-01' }))).toBe('42501');
      const v = await version(c, m, p);
      expect(await statusOf(v)).toBe('draft');
      expect(await sqlState(file(c, v, p, { state: 'clean' }))).toBe('42501');
      const f = await file(c, v, p, { blob_container: 'bim-incoming', blob_path: 'x' });

      // What the admin declared never changes after the insert.
      for (const set of [`manifest = '{"a":1}'`, `delivery = 'none'`, `note = 'n'`, `version_no = 99`, `project_id = project_id`, `created_by = created_by`, `check_attempts = 0`, `check_report = '{}'`, `checked_at = now()`]) {
        expect(await sqlState(c.query(`UPDATE bim.model_version SET ${set} WHERE id = $1`, [v])), set).toBe('42501');
      }
      for (const set of [`size_bytes = 1`, `sha256 = '${SHA}'`, `relative_path = 'x.glb'`, `reject_reason = 'x'`, `project_id = project_id`]) {
        expect(await sqlState(c.query(`UPDATE bim.file SET ${set} WHERE id = $1`, [f])), set).toBe('42501');
      }
      for (const set of [`kind = 'site'`, `project_id = project_id`, `created_by = created_by`, `created_at = now()`, `updated_at = now()`]) {
        expect(await sqlState(c.query(`UPDATE bim.model SET ${set} WHERE id = $1`, [m])), set).toBe('42501');
      }
      await c.query(`UPDATE bim.model SET name = $2 WHERE id = $1`, [m, `Renamed ${tag()}`]);
      for (const t of TABLES) {
        expect(await sqlState(c.query(`DELETE FROM ${t}`)), t).toBe('42501');
        expect(await sqlState(c.query(`TRUNCATE ${t} CASCADE`)), t).toBe('42501');
      }
    }
  });

  it('guard: the whole life of a GLB version, each step by the service that owns it', async () => {
    const p = await project();
    const m = await model(api, p);
    const v = await version(api, m, p);
    const f = await file(api, v, p);

    // Draft: the API uploads; only pending -> uploaded. The worker keeps out.
    expect(await sqlState(api.query(`UPDATE bim.file SET state = 'clean' WHERE id = $1`, [f]))).toBe('42501');
    expect(await sqlState(api.query(`UPDATE bim.file SET state = 'rejected' WHERE id = $1`, [f]))).toBe('42501');
    expect(await sqlState(worker.query(`UPDATE bim.file SET state = 'clean' WHERE id = $1`, [f]))).toBe('42501');
    expect(await sqlState(worker.query(`UPDATE bim.model_version SET check_attempts = 1 WHERE id = $1`, [v]))).toBe('42501');
    expect(await sqlState(setStatus(worker, v, 'checking'))).toBe('42501');
    await api.query(`UPDATE bim.file SET state = 'uploaded', uploaded_at = now(), blob_container = 'bim-incoming', blob_path = 'p' WHERE id = $1`, [f]);
    expect(await sqlState(api.query(`UPDATE bim.file SET state = 'pending' WHERE id = $1`, [f]))).toBe('42501');

    // The API cannot skip the check.
    for (const s of ['checking', 'ready', 'failed', 'published', 'superseded', 'retired', 'expired']) {
      expect(await sqlState(setStatus(api, v, s, ', submitted_at = now(), published_at = now(), retired_at = now()')), s).toBe('42501');
    }
    await setStatus(api, v, 'submitted', ', submitted_at = now()');

    // Submitted: nothing changes its files any more, and the API cannot take it back or mark it checked.
    expect(await sqlState(file(api, v, p))).toBe('42501');
    expect(await sqlState(api.query(`UPDATE bim.file SET blob_path = 'other' WHERE id = $1`, [f]))).toBe('42501');
    for (const s of ['draft', 'checking', 'ready', 'failed', 'published', 'expired']) {
      expect(await sqlState(setStatus(api, v, s, ', published_at = now()')), s).toBe('42501');
    }
    // The worker cannot decide before it claimed, and cannot touch a file before either.
    for (const s of ['ready', 'failed', 'published', 'draft', 'expired']) {
      expect(await sqlState(setStatus(worker, v, s)), s).toBe('42501');
    }
    expect(await sqlState(worker.query(`UPDATE bim.file SET state = 'clean' WHERE id = $1`, [f]))).toBe('42501');

    // The claim, one UPDATE ... RETURNING (05 section 11.3); the renewal keeps the status.
    const claimed = await worker.query(
      `UPDATE bim.model_version SET status = 'checking', check_claimed_at = now(), check_attempts = check_attempts + 1
        WHERE id = (SELECT id FROM bim.model_version WHERE status = 'submitted' AND id = $1) RETURNING id, check_attempts`,
      [v],
    );
    expect(claimed.rows).toEqual([{ id: v, check_attempts: 1 }]);
    await worker.query(`UPDATE bim.model_version SET check_claimed_at = now() WHERE id = $1`, [v]);
    // A lost claim goes back to the queue and is claimed again.
    await setStatus(worker, v, 'submitted');
    await setStatus(worker, v, 'checking', ', check_claimed_at = now(), check_attempts = check_attempts + 1');

    // Checking: the worker decides each file, once. The API keeps out.
    expect(await sqlState(api.query(`UPDATE bim.file SET blob_path = 'other' WHERE id = $1`, [f]))).toBe('42501');
    expect(await sqlState(worker.query(`UPDATE bim.file SET state = 'pending' WHERE id = $1`, [f]))).toBe('42501');
    expect(await sqlState(worker.query(`INSERT INTO bim.file (model_version_id, project_id, role, relative_path, content_type, size_bytes, sha256) VALUES ($1, $2, 'model_3d', 'w.glb', 'model/gltf-binary', 1, $3)`, [v, p, SHA]))).toBe('42501');
    expect(await sqlState(worker.query(`UPDATE bim.file SET size_bytes = 1 WHERE id = $1`, [f]))).toBe('42501');
    await worker.query(`UPDATE bim.file SET state = 'clean', blob_container = 'bim-served', blob_path = 'served' WHERE id = $1`, [f]);
    expect(await sqlState(worker.query(`UPDATE bim.file SET state = 'rejected', reject_reason = 'too_large' WHERE id = $1`, [f]))).toBe('42501');
    for (const s of ['published', 'superseded', 'retired', 'draft', 'expired']) {
      expect(await sqlState(setStatus(worker, v, s, ', checked_at = now()')), s).toBe('42501');
    }
    await setStatus(worker, v, 'ready', `, checked_at = now(), check_report = '{"files": 1}'`);

    // Ready: the worker is done with it.
    expect(await sqlState(worker.query(`UPDATE bim.model_version SET check_report = '{}' WHERE id = $1`, [v]))).toBe('42501');
    expect(await sqlState(setStatus(worker, v, 'checking'))).toBe('42501');
    expect(await sqlState(worker.query(`UPDATE bim.file SET blob_path = 'moved' WHERE id = $1`, [f]))).toBe('42501');
    expect(await sqlState(setStatus(api, v, 'superseded'))).toBe('42501');
    expect(await sqlState(setStatus(api, v, 'submitted'))).toBe('42501');

    // Publish, supersede by a second version, revert, retire.
    await api.query('BEGIN');
    await setStatus(api, v, 'published', ', published_at = now(), published_by = $3'.replace('$3', `'${userId}'`));
    await api.query(`UPDATE bim.model SET current_version_id = $2 WHERE id = $1`, [m, v]);
    await api.query('COMMIT');
    const v2 = await versionIn(m, p, 'ready');
    expect(await sqlState(setStatus(api, v2, 'published'))).toBe('23505');
    await api.query('BEGIN');
    await setStatus(api, v, 'superseded');
    await setStatus(api, v2, 'published');
    await api.query(`UPDATE bim.model SET current_version_id = $2 WHERE id = $1`, [m, v2]);
    await api.query('COMMIT');
    expect(await sqlState(setStatus(api, v, 'ready'))).toBe('42501');
    await setStatus(api, v2, 'superseded');
    await setStatus(api, v, 'published');
    await setStatus(api, v2, 'retired', ', retired_at = now()');
    await setStatus(api, v, 'retired', ', retired_at = now()');
    // Retired is the end, for everybody.
    for (const s of ['published', 'ready', 'draft', 'superseded']) {
      expect(await sqlState(setStatus(api, v, s)), s).toBe('42501');
      expect(await sqlState(setStatus(worker, v, s)), s).toBe('42501');
    }
    // Rows and files are kept.
    expect((await admin.query(`SELECT state, blob_container FROM bim.file WHERE id = $1`, [f])).rows).toEqual([{ state: 'clean', blob_container: 'bim-served' }]);
  });

  it('guard: only an admin clears a failed check; a ready version can be dropped unpublished; only the worker expires a draft', async () => {
    const p = await project();
    const m = await model(admin, p);

    const failed = await versionIn(m, p, 'checking');
    const rejectedFile = await file(admin, failed, p, { state: 'uploaded' });
    await worker.query(`UPDATE bim.file SET state = 'rejected', reject_reason = 'unsupported_feature' WHERE id = $1`, [rejectedFile]);
    await setStatus(worker, failed, 'failed', ', checked_at = now()');
    for (const c of [api, worker]) {
      for (const s of ['submitted', 'checking', 'ready', 'draft', 'published', 'superseded', 'expired']) {
        expect(await sqlState(setStatus(c, failed, s)), s).toBe('42501');
      }
    }
    // A failed check is never served and never checked again; an admin clears it (Q451). The worker cannot.
    expect(await sqlState(setStatus(worker, failed, 'retired'))).toBe('42501');
    await setStatus(entra, failed, 'retired', ', retired_at = now()');
    expect(await statusOf(failed)).toBe('retired');
    expect(await sqlState(setStatus(api, failed, 'failed'))).toBe('42501');
    // Its files stay as the check left them.
    expect((await admin.query(`SELECT state, reject_reason FROM bim.file WHERE id = $1`, [rejectedFile])).rows).toEqual([
      { state: 'rejected', reject_reason: 'unsupported_feature' },
    ]);

    const dropped = await versionIn(m, p, 'ready');
    await setStatus(api, dropped, 'retired', ', retired_at = now()');

    // Draft expiry is the worker's maintenance job. The API, by role or as a member login, cannot expire a draft.
    const draft = await version(admin, m, p);
    for (const c of [api, entra]) {
      expect(await sqlState(setStatus(c, draft, 'expired'))).toBe('42501');
    }
    expect(await statusOf(draft)).toBe('draft');
    await setStatus(worker, draft, 'expired');
    expect(await statusOf(draft)).toBe('expired');
    for (const s of ['draft', 'submitted', 'checking', 'retired']) {
      expect(await sqlState(setStatus(api, draft, s, ', submitted_at = now(), retired_at = now()')), s).toBe('42501');
      expect(await sqlState(setStatus(worker, draft, s)), s).toBe('42501');
    }
    // Its files are frozen too.
    expect(await sqlState(file(api, draft, p))).toBe('42501');
  });

  it('guard: a member login is held to the same rules, and a SECURITY DEFINER function does not get a session around them', async () => {
    const p = await project();
    const m = await model(entra, p);
    const v = await version(entra, m, p);
    const f = await file(entra, v, p);
    expect(await sqlState(entra.query(`UPDATE bim.file SET state = 'clean' WHERE id = $1`, [f]))).toBe('42501');
    await entra.query(`UPDATE bim.file SET state = 'uploaded' WHERE id = $1`, [f]);
    expect(await sqlState(setStatus(entra, v, 'ready', ', submitted_at = now()'))).toBe('42501');

    // A definer function owned by nexus_migrator runs with current_user = nexus_migrator: session_user still decides.
    const fn = `bim_force_${tag()}`;
    await admin.query(`CREATE FUNCTION public.${fn}(uuid) RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog
                       AS $$ UPDATE bim.model_version SET status = 'ready', submitted_at = now() WHERE id = $1 $$`);
    await admin.query(`ALTER FUNCTION public.${fn}(uuid) OWNER TO nexus_migrator`);
    await admin.query(`GRANT EXECUTE ON FUNCTION public.${fn}(uuid) TO nexus_api`);
    await admin.query(`GRANT USAGE ON SCHEMA public TO nexus_api`);
    try {
      expect(await sqlState(entra.query(`SELECT public.${fn}($1)`, [v]))).toBe('42501');
      expect(await statusOf(v)).toBe('draft');
    } finally {
      await admin.query(`REVOKE USAGE ON SCHEMA public FROM nexus_api`);
      await admin.query(`DROP FUNCTION public.${fn}(uuid)`);
    }
    // The administrator (and a migration) passes: a wrong row can still be corrected.
    await admin.query(`UPDATE bim.model_version SET status = 'ready', submitted_at = now() WHERE id = $1`, [v]);
    await admin.query(`UPDATE bim.model_version SET status = 'draft' WHERE id = $1`, [v]);
  });

  it('guard: a late upload and a submit cannot pass each other (the file write waits for the version)', async () => {
    const p = await project();
    const m = await model(api, p);
    const v = await version(api, m, p);
    const f = await file(api, v, p);
    const second = await as('nexus_api');
    try {
      await api.query('BEGIN');
      await setStatus(api, v, 'submitted', ', submitted_at = now()');
      // The upload blocks on the version row, then sees the committed status and is refused.
      const late = sqlState(second.query(`UPDATE bim.file SET state = 'uploaded' WHERE id = $1`, [f]));
      await new Promise((resolve) => setTimeout(resolve, 300));
      await api.query('COMMIT');
      expect(await late).toBe('42501');
    } finally {
      await api.query('ROLLBACK').catch(() => undefined);
      await second.end();
    }
    expect((await admin.query(`SELECT state FROM bim.file WHERE id = $1`, [f])).rows).toEqual([{ state: 'pending' }]);
  });

  it('retire, never delete: a retired model keeps its rows and frees its name', async () => {
    const p = await project();
    const b = await one(api, `INSERT INTO core.building (project_id, name, source_system, external_id) VALUES ($1, 'Tower', 'bim', $2) RETURNING id`, [p, tag()]);
    const m = await model(api, p, { name: 'Tower', building_id: b });
    const v = await version(api, m, p);
    await file(api, v, p);
    expect(await sqlState(api.query(`UPDATE bim.model SET retired_by = $2 WHERE id = $1`, [m, userId]))).toBe('23514');
    await api.query(`UPDATE bim.model SET retired_at = now(), retired_by = $2 WHERE id = $1`, [m, userId]);
    await api.query(`UPDATE core.building SET retired_at = now() WHERE id = $1`, [b]);

    // The name is free; the old rows, their source identity and their links are all still there.
    const again = await model(api, p, { name: 'Tower' });
    expect(again).not.toBe(m);
    const { rows } = await admin.query(
      `SELECT m.retired_at IS NOT NULL AS retired, m.retired_by, b.source_system, b.retired_at IS NOT NULL AS building_retired,
              (SELECT count(*)::int FROM bim.model_version WHERE model_id = m.id) AS versions,
              (SELECT count(*)::int FROM bim.file WHERE model_version_id = $2) AS files
         FROM bim.model m JOIN core.building b ON b.id = m.building_id WHERE m.id = $1`,
      [m, v],
    );
    expect(rows).toEqual([{ retired: true, retired_by: userId, source_system: 'bim', building_retired: true, versions: 1, files: 1 }]);
    // The building still belongs to its (retired) model, so no second model can take it.
    expect(await sqlState(api.query(`UPDATE bim.model SET building_id = $2 WHERE id = $1`, [again, b]))).toBe('23505');
    for (const c of [api, worker]) {
      expect(await sqlState(c.query(`DELETE FROM bim.model WHERE id = $1`, [m]))).toBe('42501');
      expect(await sqlState(c.query(`DELETE FROM bim.model_version WHERE id = $1`, [v]))).toBe('42501');
    }
  });

  it('down drops the registry and its settings and keeps the buildings; up brings it back; roles.sql is safe to repeat', async () => {
    const fresh = await createTestDatabase();
    const c = new pg.Client({ connectionString: fresh.adminUrl });
    await c.connect();
    try {
      const user = await one(c, `INSERT INTO access.app_user (entra_oid, tenant_id) VALUES ($1, $2) RETURNING id`, [randomUUID(), randomUUID()]);
      const p = await project(c);
      const b = await one(c, `INSERT INTO core.building (project_id, name, source_system, external_id) VALUES ($1, 'Tower', 'bim', 'm1') RETURNING id`, [p]);
      const m = await one(c, `INSERT INTO bim.model (project_id, building_id, kind, name, created_by) VALUES ($1, $2, 'building', 'Tower', $3) RETURNING id`, [p, b, user]);
      const v = await one(c, `INSERT INTO bim.model_version (model_id, project_id, version_no, delivery, manifest, created_by) VALUES ($1, $2, 1, 'none', '{}', $3) RETURNING id`, [m, p, user]);
      await c.query(`UPDATE bim.model SET current_version_id = $2 WHERE id = $1`, [m, v]);
      // A setting an operator changed is not overwritten by a second up.
      await c.query(`UPDATE core.setting SET value = '14' WHERE key = 'bim.draft_expiry_days'`);

      const reverted = await migrate({ url: fresh.adminUrl, direction: 'down', count: FROM_0028.length, confirmDatabase: fresh.name });
      expect(reverted.applied).toEqual(FROM_0028);
      const gone = await c.query(
        `SELECT (SELECT count(*)::int FROM pg_namespace WHERE nspname = 'bim') AS schemas,
                (SELECT count(*)::int FROM core.setting WHERE key LIKE 'bim.%') AS settings,
                (SELECT count(*)::int FROM pg_proc WHERE proname IN ('model_version_guard', 'file_guard')) AS functions,
                (SELECT count(*)::int FROM core.building WHERE id = $1 AND source_system = 'bim') AS buildings,
                (SELECT count(*)::int FROM core.source_system WHERE code = 'bim') AS source`,
        [b],
      );
      expect(gone.rows).toEqual([{ schemas: 0, settings: 0, functions: 0, buildings: 1, source: 1 }]);

      const up = await migrate({ url: fresh.adminUrl, direction: 'up', appEnv: 'local' });
      expect(up.applied).toEqual(FROM_0028);
      expect(await grants(c)).toEqual(EXPECTED_GRANTS);
      const back = await c.query<{ key: string; value: unknown }>(`SELECT key, value FROM core.setting WHERE key LIKE 'bim.%'`);
      expect(Object.fromEntries(back.rows.map((r) => [r.key, r.value]))).toEqual(SETTINGS);
      expect((await c.query(`SELECT 1 FROM bim.model`)).rowCount).toBe(0);
      expect((await c.query(`SELECT 1 FROM pg_trigger WHERE tgname IN ('model_version_guard', 'file_guard', 'model_touch', 'element_link_touch') AND NOT tgisinternal`)).rowCount).toBe(4);

      // Idempotent: roles.sql twice more leaves the same grants, wider grants made by hand are taken back, and the
      // seeding statement of the migration does not overwrite a changed setting.
      await c.query(`UPDATE core.setting SET value = '14' WHERE key = 'bim.draft_expiry_days'`);
      await c.query(`GRANT INSERT, UPDATE, DELETE ON bim.model_version TO nexus_worker`);
      await c.query(`GRANT UPDATE ON bim.file TO nexus_api`);
      await c.query('SET ROLE nexus_migrator');
      await applyRoles(c);
      await applyRoles(c);
      await c.query('RESET ROLE');
      expect(await grants(c)).toEqual(EXPECTED_GRANTS);
      await c.query(
        `INSERT INTO core.setting (key, value) VALUES ('bim.draft_expiry_days', '7') ON CONFLICT (key) DO NOTHING`,
      );
      expect((await c.query(`SELECT value FROM core.setting WHERE key = 'bim.draft_expiry_days'`)).rows).toEqual([{ value: 14 }]);
    } finally {
      await c.end();
      await fresh.drop();
    }
  });
});
