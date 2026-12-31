import { randomBytes } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate } from '../src/admin/migrate.js';
import { createTestDatabase, testDatabaseAdminUrl, type TestDatabase } from '../src/testing.js';

/**
 * Migration worker_only (P2-52; ADR 0026: the worker writes synced data, the API reads it; and the nits of the P2-05
 * review). The file number is provisional, so the migration is found by its name.
 */
const MIGRATIONS = readdirSync(fileURLToPath(new URL('../migrations/', import.meta.url)))
  .filter((f) => /^\d{4}_.+\.sql$/.test(f))
  .map((f) => f.replace(/\.sql$/, ''))
  .sort();
const WORKER_ONLY = MIGRATIONS.find((name) => /^\d{4}_worker_only$/.test(name))!;
const FROM_WORKER_ONLY = MIGRATIONS.filter((name) => name >= WORKER_ONLY);

const sqlState = (p: Promise<unknown>): Promise<string | undefined> =>
  p.then(
    () => undefined,
    (e: { code?: string }) => e.code,
  );
const failure = (p: Promise<unknown>): Promise<{ code?: string; message?: string } | undefined> =>
  p.then(
    () => undefined,
    (e: { code?: string; message?: string }) => e,
  );
const tag = (): string => randomBytes(4).toString('hex');
const POLYGON = '{"type":"Polygon","coordinates":[[[55.1,25.1],[55.2,25.1],[55.2,25.2],[55.1,25.1]]]}';

/** The tables ADR 0026 names, and every column of them a service role may insert or update. */
const WRITES = `
  SELECT r || ' ' || p || ' ' || t::text || ': ' || string_agg(a.attname::text, ' ' ORDER BY a.attnum) AS d
    FROM unnest(ARRAY['nexus_api', 'nexus_worker']) AS r, unnest(ARRAY['INSERT', 'UPDATE']) AS p,
         unnest(ARRAY['bim.model', 'bim.model_version', 'core.zone', 'core.building', 'core.level', 'core.project_module']::regclass[]) AS t,
         pg_attribute a
   WHERE a.attrelid = t AND a.attnum > 0 AND NOT a.attisdropped AND has_column_privilege(r, t, a.attname, p)
   GROUP BY r, p, t`;

describe.skipIf(testDatabaseAdminUrl === undefined)('worker_only (PostgreSQL)', () => {
  let db: TestDatabase;
  let admin: pg.Client;
  let api: pg.Client;
  let worker: pg.Client;
  let entraApi: pg.Client;
  let entraWorker: pg.Client;
  const apiLogin = `nexus_test_wo_api_${tag()}`;
  const workerLogin = `nexus_test_wo_wrk_${tag()}`;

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
  const project = (c: pg.Client = admin) => one(c, `INSERT INTO core.project (name) VALUES ($1) RETURNING id`, [`P ${tag()}`]);
  const building = (c: pg.Client, projectId: string) =>
    one(c, `INSERT INTO core.building (project_id, name, source_system, external_id) VALUES ($1, $2, 'bim', $2) RETURNING id`, [projectId, `B ${tag()}`]);
  const level = (c: pg.Client, buildingId: string) =>
    one(c, `INSERT INTO core.level (building_id, name, source_system, external_id) VALUES ($1, $2, 'bim', $2) RETURNING id`, [buildingId, `L ${tag()}`]);
  const zone = (c: pg.Client, projectId: string, levelId: string | null) =>
    one(c, `INSERT INTO core.zone (project_id, level_id, name, source_system, external_id) VALUES ($1, $2, $3, 'bim', $3) RETURNING id`, [
      projectId,
      levelId,
      `Z ${tag()}`,
    ]);
  const model = (c: pg.Client, projectId: string) =>
    one(c, `INSERT INTO bim.model (project_id, kind, name, source_system, external_id) VALUES ($1, 'site', 'M', 'bim', $2) RETURNING id`, [projectId, tag()]);
  let versionNo = 0;
  const version = (c: pg.Client, modelId: string, projectId: string) =>
    one(
      c,
      `INSERT INTO bim.model_version (model_id, project_id, version_no, source_version_id, delivery, provider_ref) VALUES ($1, $2, $3, $4, 'aps_viewable', '{"urn":"dXJu","region":"EMEA"}') RETURNING id`,
      [modelId, projectId, ++versionNo, `sv-${tag()}`],
    );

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

  it('grants: the API may insert or update no column of the synced tables; the worker may', async () => {
    const rows = (await admin.query<{ d: string }>(WRITES)).rows.map((r) => r.d).sort();
    // Not one line for nexus_api.
    expect(rows.filter((d) => d.startsWith('nexus_api '))).toEqual([]);
    expect(rows.map((d) => d.split(':')[0])).toEqual([
      'nexus_worker INSERT bim.model',
      'nexus_worker INSERT bim.model_version',
      'nexus_worker INSERT core.building',
      'nexus_worker INSERT core.level',
      'nexus_worker INSERT core.project_module',
      'nexus_worker INSERT core.zone',
      'nexus_worker UPDATE bim.model',
      'nexus_worker UPDATE bim.model_version',
      'nexus_worker UPDATE core.building',
      'nexus_worker UPDATE core.level',
      'nexus_worker UPDATE core.project_module',
      'nexus_worker UPDATE core.zone',
    ]);
    // The API still reads all of them.
    const reads = await admin.query(
      `SELECT bool_and(has_table_privilege('nexus_api', t, 'SELECT')) AS sel,
              bool_or(has_table_privilege('nexus_api', t, 'DELETE') OR has_table_privilege('nexus_api', t, 'TRUNCATE')) AS del
         FROM unnest(ARRAY['bim.model', 'bim.model_version', 'core.zone', 'core.building', 'core.level', 'core.project_module']::regclass[]) AS t`,
    );
    expect(reads.rows).toEqual([{ sel: true, del: false }]);
  });

  it('API: cannot insert or update a model, a version, a zone, a shape column or a module row; the worker can', async () => {
    const p = await project();
    // The worker writes each of them (both as the role and as a login that is a member of it).
    const b = await building(worker, p);
    const l = await level(entraWorker, b);
    const z = await zone(worker, p, l);
    const m = await model(entraWorker, p);
    const v = await version(worker, m, p);
    await worker.query(
      `UPDATE core.building SET footprint = $2, footprint_source = 'model', footprint_kind = 'outline', height_m = 12, base_elevation_m = 1,
              shape_updated_at = now(), shape_source_version_id = $3 WHERE id = $1`,
      [b, POLYGON, v],
    );
    await entraWorker.query(`UPDATE core.level SET elevation_m = 3, elevation_source = 'model', height_m = 3 WHERE id = $1`, [l]);
    await worker.query(`UPDATE core.zone SET kind = 'Office' WHERE id = $1`, [z]);
    await worker.query(`UPDATE bim.model SET name = 'Renamed' WHERE id = $1`, [m]);
    await worker.query(`UPDATE bim.model_version SET status = 'ready', ready_at = now() WHERE id = $1`, [v]);
    await worker.query(
      `INSERT INTO core.project_module (project_id, module_key, source_system, feed_kind, last_data_at) VALUES ($1, 'site_layout', 'bim', 'static', now())`,
      [p],
    );
    await entraWorker.query(`UPDATE core.project_module SET last_data_at = now() WHERE project_id = $1`, [p]);

    for (const c of [api, entraApi]) {
      for (const sql of [
        `INSERT INTO bim.model (project_id, kind, name, source_system, external_id) VALUES ('${p}', 'site', 'M', 'bim', '${tag()}')`,
        `UPDATE bim.model SET name = 'x' WHERE id = '${m}'`,
        `UPDATE bim.model SET retired_at = now() WHERE id = '${m}'`,
        `INSERT INTO bim.model_version (model_id, project_id, version_no, source_version_id, delivery, provider_ref) VALUES ('${m}', '${p}', 999, 'x', 'aps_viewable', '{"urn":"dXJu","region":"EMEA"}')`,
        `UPDATE bim.model_version SET status = 'superseded' WHERE id = '${v}'`,
        `UPDATE bim.model_version SET retired_at = now() WHERE id = '${v}'`,
        `INSERT INTO core.zone (project_id, name) VALUES ('${p}', 'Laydown')`,
        `UPDATE core.zone SET name = 'x' WHERE id = '${z}'`,
        `UPDATE core.zone SET boundary = NULL WHERE id = '${z}'`,
        `UPDATE core.zone SET retired_at = now() WHERE id = '${z}'`,
        `INSERT INTO core.building (project_id, name) VALUES ('${p}', 'Annex')`,
        `UPDATE core.building SET footprint = NULL, footprint_source = NULL, footprint_kind = NULL WHERE id = '${b}'`,
        `UPDATE core.building SET footprint_missing_reason = 'no_georeference' WHERE id = '${b}'`,
        `UPDATE core.building SET height_m = 10 WHERE id = '${b}'`,
        `UPDATE core.building SET base_elevation_m = 2 WHERE id = '${b}'`,
        `UPDATE core.building SET shape_updated_at = now() WHERE id = '${b}'`,
        `UPDATE core.building SET shape_source_version_id = NULL WHERE id = '${b}'`,
        `INSERT INTO core.level (building_id, name) VALUES ('${b}', 'L99')`,
        `UPDATE core.level SET elevation_m = 4, elevation_source = 'model' WHERE id = '${l}'`,
        `UPDATE core.level SET height_m = 4 WHERE id = '${l}'`,
        `INSERT INTO core.project_module (project_id, module_key, source_system, feed_kind) VALUES ('${p}', 'materials', 'datoms', 'static')`,
        `UPDATE core.project_module SET last_data_at = now() WHERE project_id = '${p}'`,
        `UPDATE core.project_module SET retired_at = now() WHERE project_id = '${p}'`,
      ]) {
        expect(await sqlState(c.query(sql)), sql).toBe('42501');
      }
      // It reads every one of them.
      const read = await c.query(
        `SELECT (SELECT count(*)::int FROM bim.model WHERE id = $1) + (SELECT count(*)::int FROM bim.model_version WHERE id = $2)
              + (SELECT count(*)::int FROM core.zone WHERE id = $3) + (SELECT count(*)::int FROM core.building WHERE id = $4 AND height_m = 12)
              + (SELECT count(*)::int FROM core.level WHERE id = $5) + (SELECT count(*)::int FROM core.project_module WHERE project_id = $6) AS n`,
        [m, v, z, b, l, p],
      );
      expect(read.rows).toEqual([{ n: 6 }]);
    }
  });

  it('zone-project rule, the other side: a level or a building cannot move while a zone, live or retired, would be in the wrong project', async () => {
    const p = await project();
    const q = await project();
    const b1 = await building(admin, p);
    const b1b = await building(admin, p);
    const b2 = await building(admin, q);
    const l = await level(admin, b1);
    const z = await zone(admin, p, l);
    const move = (buildingId: string) => sqlState(admin.query(`UPDATE core.level SET building_id = $2 WHERE id = $1`, [l, buildingId]));
    // The level: to a building of another project is refused, for the administrator too; inside the project it passes.
    expect(await move(b2)).toBe('23514');
    expect(await move(b1b)).toBeUndefined();
    expect(await move(b1)).toBeUndefined();
    // A write that leaves building_id alone is not checked.
    expect(await sqlState(admin.query(`UPDATE core.level SET name = 'Renamed', building_id = building_id WHERE id = $1`, [l]))).toBeUndefined();
    // The building: to another project is refused while the zone is live.
    const rehome = (projectId: string) => sqlState(admin.query(`UPDATE core.building SET project_id = $2 WHERE id = $1`, [b1, projectId]));
    expect(await rehome(q)).toBe('23514');
    expect(await rehome(p)).toBeUndefined();
    const refusal = await failure(admin.query(`UPDATE core.building SET project_id = $2 WHERE id = $1`, [b1, q]));
    expect(refusal?.message).toMatch(/a zone on a level of this building, live or retired, is in another project/);
    // A retired zone holds them too (security review L1): the worker can make it live again, and that write does not
    // place the zone, so nothing would check it then.
    await worker.query(`UPDATE core.zone SET retired_at = now() WHERE id = $1`, [z]);
    expect(await move(b2)).toBe('23514');
    expect(await rehome(q)).toBe('23514');
    expect(await move(b1b)).toBeUndefined();
    expect(await move(b1)).toBeUndefined();
    // The un-retire path: the zone is live again, and it is still in the project of its level's building.
    await worker.query(`UPDATE core.zone SET retired_at = NULL WHERE id = $1`, [z]);
    expect(
      (
        await admin.query(
          `SELECT z.retired_at IS NULL AS live, z.project_id = b.project_id AS same_project
             FROM core.zone z JOIN core.level l ON l.id = z.level_id JOIN core.building b ON b.id = l.building_id WHERE z.id = $1`,
          [z],
        )
      ).rows,
    ).toEqual([{ live: true, same_project: true }]);
    // Off the level, the zone holds nothing: the level and the building can move.
    await worker.query(`UPDATE core.zone SET level_id = NULL, retired_at = now() WHERE id = $1`, [z]);
    expect(await move(b2)).toBeUndefined();
    expect(await move(b1)).toBeUndefined();
    expect(await rehome(q)).toBeUndefined();
    expect(await rehome(p)).toBeUndefined();
    // And it cannot come back onto a level of another project, retired or not.
    await admin.query(`UPDATE core.level SET building_id = $2 WHERE id = $1`, [l, b2]);
    expect(await sqlState(worker.query(`UPDATE core.zone SET level_id = $2 WHERE id = $1`, [z, l]))).toBe('23514');
    await admin.query(`UPDATE core.level SET building_id = $2 WHERE id = $1`, [l, b1]);
    // A zone with no level, and a level with no zone, hold nothing.
    await zone(admin, p, null);
    const empty = await level(admin, b1);
    expect(await sqlState(admin.query(`UPDATE core.level SET building_id = $2 WHERE id = $1`, [empty, b2]))).toBeUndefined();
  });

  it('a version retired from failed keeps its failure reason: the worker cannot change or clear it', async () => {
    const p = await project();
    const m = await model(worker, p);
    const set = (c: pg.Client, id: string, sql: string) => sqlState(c.query(`UPDATE bim.model_version SET ${sql} WHERE id = $1`, [id]));
    const reason = async (id: string) =>
      (await admin.query<{ failure_reason: string | null }>(`SELECT failure_reason FROM bim.model_version WHERE id = $1`, [id])).rows[0]!.failure_reason;
    for (const w of [worker, entraWorker]) {
      const v = await version(w, m, p);
      expect(await set(w, v, `status = 'failed', failure_reason = 'viewable_failed'`)).toBeUndefined();
      // At the retirement: not cleared, not changed.
      expect(await set(w, v, `status = 'retired', retired_at = now(), failure_reason = NULL`)).toBe('42501');
      expect(await set(w, v, `status = 'retired', retired_at = now(), failure_reason = 'other'`)).toBe('42501');
      expect(await set(w, v, `status = 'retired', retired_at = now()`)).toBeUndefined();
      // After it: the same.
      expect(await set(w, v, `failure_reason = NULL`)).toBe('42501');
      expect(await set(w, v, `failure_reason = 'other'`)).toBe('42501');
      expect(await set(w, v, `retired_at = now()`)).toBeUndefined();
      expect(await reason(v)).toBe('viewable_failed');
      // A failed version with no reason is retired with none, and gets none afterwards.
      const bare = await version(w, m, p);
      expect(await set(w, bare, `status = 'failed'`)).toBeUndefined();
      expect(await set(w, bare, `status = 'retired', retired_at = now(), failure_reason = 'late'`)).toBe('42501');
      expect(await set(w, bare, `status = 'retired', retired_at = now()`)).toBeUndefined();
      expect(await set(w, bare, `failure_reason = 'late'`)).toBe('42501');
      // Still true: the reason is cleared on failed -> syncing, and nothing else carries one.
      const again = await version(w, m, p);
      expect(await set(w, again, `status = 'failed', failure_reason = 'viewable_failed'`)).toBeUndefined();
      expect(await set(w, again, `status = 'syncing'`)).toBe('42501');
      expect(await set(w, again, `status = 'syncing', failure_reason = NULL`)).toBeUndefined();
      expect(await set(w, again, `status = 'retired', retired_at = now(), failure_reason = 'late'`)).toBe('42501');
    }
    // The administrator can correct a row.
    const v = await version(admin, m, p);
    expect(await set(admin, v, `status = 'retired', retired_at = now(), failure_reason = 'corrected'`)).toBeUndefined();
    expect(await set(admin, v, `failure_reason = NULL`)).toBeUndefined();
  });

  it('the guard says so when the parent building is not found or is not a model building', async () => {
    const p = await project();
    const manual = await one(admin, `INSERT INTO core.building (project_id, name) VALUES ($1, $2) RETURNING id`, [p, `Manual ${tag()}`]);
    const refusal = await failure(level(worker, manual));
    expect(refusal?.code).toBe('42501');
    expect(refusal?.message).toMatch(/level: the parent building was not found or is not a model building/);
    const manualLevel = await one(admin, `INSERT INTO core.level (building_id, name) VALUES ($1, 'G') RETURNING id`, [manual]);
    const zoneRefusal = await failure(zone(worker, p, manualLevel));
    expect(zoneRefusal?.code).toBe('42501');
    expect(zoneRefusal?.message).toMatch(/zone: the parent building was not found or is not a model building/);
  });

  it('up refuses a zone on a level of a building of another project and changes nothing; down and up keep the rows', async () => {
    const fresh = await createTestDatabase();
    const c = new pg.Client({ connectionString: fresh.adminUrl });
    await c.connect();
    const down = () => migrate({ url: fresh.adminUrl, direction: 'down', count: FROM_WORKER_ONLY.length, confirmDatabase: fresh.name });
    const up = () => migrate({ url: fresh.adminUrl, direction: 'up', appEnv: 'local' });
    const shape = async () =>
      (
        await c.query(
          `SELECT (SELECT count(*)::int FROM pg_proc WHERE proname = 'project_module_api_guard') AS module_guard,
                  (SELECT count(*)::int FROM pg_proc WHERE proname = 'zone_parent_project_guard') AS zone_guard,
                  (SELECT count(*)::int FROM pg_trigger WHERE tgname IN ('level_zone_project_guard', 'building_zone_project_guard', 'project_module_api_guard')
                                                            AND NOT tgisinternal) AS triggers,
                  has_column_privilege('nexus_api', 'core.project_module', 'last_data_at', 'INSERT') AS api_insert,
                  has_column_privilege('nexus_api', 'core.project_module', 'last_data_at', 'UPDATE') AS api_update,
                  -- A column grant since 0036 (P2-50b): the worker still writes the module rows.
                  has_column_privilege('nexus_worker', 'core.project_module', 'last_data_at', 'INSERT') AS worker_insert,
                  pg_get_functiondef('core.spatial_source_guard()'::regprocedure) LIKE '%was not found or is not a model building%' AS new_message,
                  pg_get_functiondef('bim.model_version_guard()'::regprocedure) LIKE '%keeps the failure reason it had%' AS keeps_reason`,
        )
      ).rows[0];
    const AFTER = {
      module_guard: 0, zone_guard: 1, triggers: 2, api_insert: false, api_update: false, worker_insert: true, new_message: true, keeps_reason: true,
    };
    const BEFORE = {
      module_guard: 1, zone_guard: 0, triggers: 1, api_insert: true, api_update: true, worker_insert: true, new_message: false, keeps_reason: false,
    };
    try {
      expect(await shape()).toEqual(AFTER);
      const p = await project(c);
      const q = await project(c);
      const b = await building(c, p);
      const l = await level(c, b);
      const good = await zone(c, p, l);
      await c.query(
        `INSERT INTO core.project_module (project_id, module_key, source_system, feed_kind) VALUES ($1, 'site_layout', 'bim', 'static')`,
        [p],
      );

      const reverted = await down();
      expect(reverted.applied).toEqual(FROM_WORKER_ONLY);
      expect(await shape()).toEqual(BEFORE);
      // Under the old state the API feeds its two modules again, and the guard is back.
      expect(
        await sqlState(
          c.query(`SET ROLE nexus_api; INSERT INTO core.project_module (project_id, module_key, source_system, feed_kind)
                   VALUES ('${q}', 'equipment', 'datoms', 'live')`),
        ),
      ).toBe('42501');
      await c.query('RESET ROLE');
      await c.query(
        `SET ROLE nexus_api; INSERT INTO core.project_module (project_id, module_key, source_system, feed_kind)
         VALUES ('${q}', 'materials', 'datoms', 'static'); RESET ROLE`,
      );

      // A zone on a level of a building of another project: only possible with the 0028 guard off (a row older than 0028).
      await c.query(`ALTER TABLE core.zone DISABLE TRIGGER zone_source_guard`);
      const bad = await zone(c, q, l);
      await c.query(`UPDATE core.zone SET retired_at = now() WHERE id = $1`, [bad]); // a retired one counts too
      await c.query(`ALTER TABLE core.zone ENABLE TRIGGER zone_source_guard`);
      const refusal = await failure(up());
      expect(refusal?.code).toBe('23514');
      expect(refusal?.message).toMatch(/1 zone\(s\) are on a level of a building of another project/);
      expect(await shape()).toEqual(BEFORE);

      // Corrected (the zone goes to its level's project), the up passes. Every row is still there.
      await c.query(`UPDATE core.zone SET project_id = $2 WHERE id = $1`, [bad, p]);
      expect((await up()).applied).toEqual(FROM_WORKER_ONLY);
      expect(await shape()).toEqual(AFTER);
      expect((await c.query(`SELECT 1 FROM core.zone WHERE id = ANY($1)`, [[good, bad]])).rowCount).toBe(2);
      expect((await c.query(`SELECT 1 FROM core.project_module WHERE project_id = ANY($1)`, [[p, q]])).rowCount).toBe(2);
      // The row the API wrote stays; the API cannot change it any more.
      expect(
        await sqlState(c.query(`SET ROLE nexus_api; UPDATE core.project_module SET last_data_at = now() WHERE project_id = '${q}'`)),
      ).toBe('42501');
      await c.query('RESET ROLE');
    } finally {
      await c.end();
      await fresh.drop();
    }
  });
});
