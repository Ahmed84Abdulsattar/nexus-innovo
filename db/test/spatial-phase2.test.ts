import { randomBytes, randomUUID } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { applyRoles, migrate } from '../src/admin/migrate.js';
import { createTestDatabase, testDatabaseAdminUrl, type TestDatabase } from '../src/testing.js';

/**
 * Migration 0027_spatial_phase2 (P2-05; docs/proposals/phase2/05-architecture.md sections 8.3 and 8.5): the source
 * system `bim`, names that are unique among live rows only, the zone audit columns, the new linking entity types, the
 * grants and the down.
 */

/** 0027 and every migration after it: the down test reverts them all, so a later migration does not break it. */
const FROM_0027 = readdirSync(fileURLToPath(new URL('../migrations/', import.meta.url)))
  .filter((f) => /^\d{4}_.+\.sql$/.test(f))
  .map((f) => f.replace(/\.sql$/, ''))
  .filter((name) => name >= '0027_spatial_phase2')
  .sort();

const sqlState = (p: Promise<unknown>): Promise<string | undefined> =>
  p.then(
    () => undefined,
    (e: { code?: string }) => e.code,
  );
const tag = (): string => randomBytes(4).toString('hex');

/** The name rules and columns of the three spatial tables, as the catalog has them. */
const spatialShape = async (c: pg.Client) => ({
  uniques: (
    await c.query<{ d: string }>(
      `SELECT conrelid::regclass::text || ': ' || pg_get_constraintdef(oid) AS d FROM pg_constraint
        WHERE contype = 'u' AND conrelid IN ('core.building'::regclass, 'core.level'::regclass, 'core.zone'::regclass)
        ORDER BY 1`,
    )
  ).rows.map((r) => r.d),
  liveIndexes: (
    await c.query<{ d: string }>(
      `SELECT indexdef AS d FROM pg_indexes WHERE schemaname = 'core' AND indexname LIKE '%\\_live\\_name\\_uq' ORDER BY 1`,
    )
  ).rows.map((r) => r.d),
  zoneColumns: (
    await c.query<{ c: string }>(
      `SELECT attname::text AS c FROM pg_attribute
        WHERE attrelid = 'core.zone'::regclass AND attnum > 0 AND NOT attisdropped ORDER BY attnum`,
    )
  ).rows.map((r) => r.c),
  entityTypes: (
    await c.query<{ d: string }>(
      `SELECT pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conname = 'link_todo_entity_type_check'`,
    )
  ).rows[0]!.d,
  bimSource: (await c.query(`SELECT name, enabled FROM core.source_system WHERE code = 'bim'`)).rows,
  zoneUpdateColumns: (
    await c.query<{ c: string }>(
      `SELECT attname::text AS c FROM pg_attribute
        WHERE attrelid = 'core.zone'::regclass AND attnum > 0 AND NOT attisdropped
          AND has_column_privilege('nexus_api', attrelid, attname, 'UPDATE') ORDER BY attname`,
    )
  ).rows.map((r) => r.c),
});

describe.skipIf(testDatabaseAdminUrl === undefined)('0027_spatial_phase2 (PostgreSQL)', () => {
  let db: TestDatabase;
  let admin: pg.Client;
  let api: pg.Client;
  let worker: pg.Client;
  let userId: string;

  const as = async (url: string, role: string): Promise<pg.Client> => {
    const c = new pg.Client({ connectionString: url });
    await c.connect();
    await c.query(`SET ROLE "${role}"`);
    return c;
  };
  const one = async (c: pg.Client, sql: string, params: unknown[] = []): Promise<string> =>
    (await c.query<{ id: string }>(sql, params)).rows[0]!.id;
  const project = (c: pg.Client = admin) => one(c, `INSERT INTO core.project (name) VALUES ($1) RETURNING id`, [`P ${tag()}`]);
  const building = (c: pg.Client, projectId: string, name: string) =>
    one(c, `INSERT INTO core.building (project_id, name) VALUES ($1, $2) RETURNING id`, [projectId, name]);
  const level = (c: pg.Client, buildingId: string, name: string) =>
    one(c, `INSERT INTO core.level (building_id, name) VALUES ($1, $2) RETURNING id`, [buildingId, name]);
  const zone = (c: pg.Client, projectId: string, levelId: string | null, name: string) =>
    one(c, `INSERT INTO core.zone (project_id, level_id, name) VALUES ($1, $2, $3) RETURNING id`, [projectId, levelId, name]);

  beforeAll(async () => {
    db = await createTestDatabase();
    admin = new pg.Client({ connectionString: db.adminUrl });
    await admin.connect();
    api = await as(db.adminUrl, 'nexus_api');
    worker = await as(db.adminUrl, 'nexus_worker');
    userId = await one(admin, `INSERT INTO access.app_user (entra_oid, tenant_id) VALUES ($1, $2) RETURNING id`, [randomUUID(), randomUUID()]);
  }, 120_000);
  afterAll(async () => {
    await api?.end();
    await worker?.end();
    await admin?.end();
    await db?.drop();
  });

  it('adds the source system bim, the zone columns, the three partial unique indexes and the entity types', async () => {
    expect(await spatialShape(admin)).toEqual({
      uniques: [
        'core.building: UNIQUE (id, project_id)',
        'core.building: UNIQUE (source_system, external_id)',
        'core.level: UNIQUE (id, building_id)',
        'core.level: UNIQUE (source_system, external_id)',
        'core.zone: UNIQUE (id, project_id)',
        'core.zone: UNIQUE (source_system, external_id)',
      ],
      liveIndexes: [
        'CREATE UNIQUE INDEX building_live_name_uq ON core.building USING btree (project_id, name) WHERE (retired_at IS NULL)',
        'CREATE UNIQUE INDEX level_live_name_uq ON core.level USING btree (building_id, name) WHERE (retired_at IS NULL)',
        'CREATE UNIQUE INDEX zone_live_name_uq ON core.zone USING btree (project_id, level_id, name) NULLS NOT DISTINCT WHERE (retired_at IS NULL)',
      ],
      zoneColumns: [
        'id', 'project_id', 'level_id', 'name', 'kind', 'boundary', 'bim_ref', 'source_system', 'external_id', 'retired_at',
        'created_by', 'updated_by', 'updated_at',
      ],
      entityTypes:
        "CHECK ((entity_type = ANY (ARRAY['site'::text, 'asset'::text, 'asset_type'::text, 'status_value'::text, 'camera'::text, 'material_status'::text, 'bim_source_project'::text])))",
      bimSource: [{ name: 'BIM model registry', enabled: true }],
      zoneUpdateColumns: ['bim_ref', 'boundary', 'kind', 'level_id', 'name', 'retired_at', 'updated_by'],
    });
    const cols = await admin.query(
      `SELECT a.attname::text AS c, format_type(a.atttypid, a.atttypmod) AS t, a.attnotnull AS n, pg_get_expr(d.adbin, d.adrelid) AS d
         FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
        WHERE a.attrelid = 'core.zone'::regclass AND a.attname IN ('created_by', 'updated_by', 'updated_at') ORDER BY a.attnum`,
    );
    expect(cols.rows).toEqual([
      { c: 'created_by', t: 'uuid', n: false, d: null },
      { c: 'updated_by', t: 'uuid', n: false, d: null },
      { c: 'updated_at', t: 'timestamp with time zone', n: true, d: 'now()' },
    ]);
  });

  it('lets a retired zone name be used again, and refuses two live zones with one name on the same level', async () => {
    const p = await project();
    const b = await building(admin, p, 'Tower');
    const l1 = await level(admin, b, 'L01');
    const l2 = await level(admin, b, 'L02');

    const first = await zone(admin, p, l1, 'Room 101');
    expect(await sqlState(zone(admin, p, l1, 'Room 101'))).toBe('23505');
    // Two levels can each have a "Room 101".
    await zone(admin, p, l2, 'Room 101');
    // Site-wide zones (no level) are one group: NULLS NOT DISTINCT.
    const gate = await zone(admin, p, null, 'Gate');
    expect(await sqlState(zone(admin, p, null, 'Gate'))).toBe('23505');
    // Another project has its own names.
    await zone(admin, await project(), null, 'Gate');

    // Retire, never delete: the row stays and its name is free again. Many retired rows may share it.
    await admin.query(`UPDATE core.zone SET retired_at = now() WHERE id = ANY($1)`, [[first, gate]]);
    const second = await zone(admin, p, l1, 'Room 101');
    await zone(admin, p, null, 'Gate');
    await admin.query(`UPDATE core.zone SET retired_at = now() WHERE id = $1`, [second]);
    await zone(admin, p, l1, 'Room 101');
    expect((await admin.query(`SELECT 1 FROM core.zone WHERE project_id = $1 AND name = 'Room 101'`, [p])).rowCount).toBe(4);
    // Bringing a retired row back is refused while a live one holds the name.
    expect(await sqlState(admin.query(`UPDATE core.zone SET retired_at = NULL WHERE id = $1`, [first]))).toBe('23505');
  });

  it('applies the same rule to buildings and levels', async () => {
    const p = await project();
    const b = await building(admin, p, 'Tower');
    expect(await sqlState(building(admin, p, 'Tower'))).toBe('23505');
    const l = await level(admin, b, 'L01');
    expect(await sqlState(level(admin, b, 'L01'))).toBe('23505');

    await admin.query(`UPDATE core.level SET retired_at = now() WHERE id = $1`, [l]);
    await level(admin, b, 'L01');
    await admin.query(`UPDATE core.building SET retired_at = now() WHERE id = $1`, [b]);
    const again = await building(admin, p, 'Tower');
    // A level name is per building.
    await level(admin, again, 'L01');
    expect(await sqlState(admin.query(`UPDATE core.building SET retired_at = NULL WHERE id = $1`, [b]))).toBe('23505');
  });

  it('keeps the source identity unique whatever retired_at says (a synced row is found again, never duplicated)', async () => {
    const p = await project();
    const insert = (name: string) =>
      admin.query(`INSERT INTO core.building (project_id, name, source_system, external_id) VALUES ($1, $2, 'bim', 'model-1')`, [p, name]);
    await insert('Tower');
    await admin.query(`UPDATE core.building SET retired_at = now() WHERE project_id = $1`, [p]);
    expect(await sqlState(insert('Tower 2'))).toBe('23505');
  });

  it('stamps updated_at on every change of a zone and checks that the two users exist', async () => {
    const p = await project();
    const z = await one(admin, `INSERT INTO core.zone (project_id, name, created_by) VALUES ($1, 'Laydown', $2) RETURNING id`, [p, userId]);
    await admin.query(`UPDATE core.zone SET updated_at = '2026-01-01T00:00:00Z' WHERE id = $1`, [z]);
    await admin.query(`UPDATE core.zone SET kind = 'laydown', updated_by = $2 WHERE id = $1`, [z, userId]);
    const { rows } = await admin.query(`SELECT created_by, updated_by, updated_at > now() - interval '1 minute' AS fresh FROM core.zone WHERE id = $1`, [z]);
    expect(rows).toEqual([{ created_by: userId, updated_by: userId, fresh: true }]);
    expect(await sqlState(admin.query(`UPDATE core.zone SET updated_by = $2 WHERE id = $1`, [z, randomUUID()]))).toBe('23503');
    expect(await sqlState(admin.query(`INSERT INTO core.zone (project_id, name, created_by) VALUES ($1, 'X', $2)`, [p, randomUUID()]))).toBe('23503');
  });

  it('grants: the API draws, changes and retires a zone but never rewrites who drew it; the worker only reads', async () => {
    const p = await project();
    const z = await one(api, `INSERT INTO core.zone (project_id, name, kind, created_by) VALUES ($1, 'Gate A', 'gate', $2) RETURNING id`, [p, userId]);
    await api.query(`UPDATE core.zone SET name = 'Gate B', updated_by = $2 WHERE id = $1`, [z, userId]);
    await api.query(`UPDATE core.zone SET retired_at = now(), updated_by = $2 WHERE id = $1`, [z, userId]);
    expect(await sqlState(api.query(`UPDATE core.zone SET created_by = NULL WHERE id = $1`, [z]))).toBe('42501');
    expect(await sqlState(api.query(`UPDATE core.zone SET updated_at = now() WHERE id = $1`, [z]))).toBe('42501');
    expect(await sqlState(api.query(`UPDATE core.zone SET project_id = $2 WHERE id = $1`, [z, p]))).toBe('42501');
    expect(await sqlState(api.query(`DELETE FROM core.zone WHERE id = $1`, [z]))).toBe('42501');
    // The name is free again for the API too.
    await api.query(`INSERT INTO core.zone (project_id, name, created_by) VALUES ($1, 'Gate B', $2)`, [p, userId]);

    expect((await worker.query(`SELECT 1 FROM core.zone WHERE id = $1`, [z])).rowCount).toBe(1);
    expect(await sqlState(worker.query(`INSERT INTO core.zone (project_id, name) VALUES ($1, 'W')`, [p]))).toBe('42501');
    expect(await sqlState(worker.query(`UPDATE core.zone SET updated_by = NULL WHERE id = $1`, [z]))).toBe('42501');
    expect(await sqlState(worker.query(`UPDATE core.building SET retired_at = now()`))).toBe('42501');
    expect(await sqlState(worker.query(`DELETE FROM core.zone WHERE id = $1`, [z]))).toBe('42501');
  });

  it('accepts the three phase 2 linking entity types and still refuses an unknown one', async () => {
    const insert = (entityType: string) =>
      admin.query(`INSERT INTO integration.link_todo (source_system, entity_type, external_id, payload) VALUES ('datoms', $1, $2, '{}')`, [
        entityType,
        tag(),
      ]);
    for (const t of ['site', 'asset', 'asset_type', 'status_value', 'camera', 'material_status', 'bim_source_project']) await insert(t);
    expect(await sqlState(insert('drone'))).toBe('23514');
  });

  it('down refuses while the data needs the new rules and changes nothing; then it reverts, and up brings it all back', async () => {
    const fresh = await createTestDatabase();
    const c = new pg.Client({ connectionString: fresh.adminUrl });
    await c.connect();
    const down = () => migrate({ url: fresh.adminUrl, direction: 'down', count: FROM_0027.length, confirmDatabase: fresh.name });
    try {
      const before = await spatialShape(c);
      const p = await project(c);
      const b = await building(c, p, 'Tower');
      const l1 = await level(c, b, 'L01');
      const l2 = await level(c, b, 'L02');

      // 1. Two zones that share a name under the old rule (one per level).
      const z1 = await zone(c, p, l1, 'Room 101');
      const z2 = await zone(c, p, l2, 'Room 101');
      expect(await sqlState(down())).toBe('23505');
      expect(await spatialShape(c)).toEqual(before);
      await c.query(`UPDATE core.zone SET name = 'Room 201' WHERE id = $1`, [z2]);

      // 2. A retired building and a live one with the same name.
      await c.query(`UPDATE core.building SET retired_at = now() WHERE id = $1`, [b]);
      const b2 = await building(c, p, 'Tower');
      expect(await sqlState(down())).toBe('23505');
      await c.query(`UPDATE core.building SET name = 'Tower (old)' WHERE id = $1`, [b]);

      // 3. A linking item of a new entity type.
      const todo = await one(c, `INSERT INTO integration.link_todo (source_system, entity_type, external_id, payload) VALUES ('datoms', 'camera', 'c1', '{}') RETURNING id`);
      expect(await sqlState(down())).toBe('23514');
      await c.query(`DELETE FROM integration.link_todo WHERE id = $1`, [todo]);

      // 4. A row that names the source system bim: the foreign key keeps it.
      await c.query(`UPDATE core.building SET source_system = 'bim', external_id = 'm1' WHERE id = $1`, [b2]);
      expect(await sqlState(down())).toBe('23503');
      // Every refusal left the whole run undone: 0028 is still there too.
      expect(await spatialShape(c)).toEqual(before);
      expect((await c.query(`SELECT to_regclass('bim.model') IS NOT NULL AS there`)).rows[0]).toEqual({ there: true });
      await c.query(`UPDATE core.building SET source_system = NULL, external_id = NULL WHERE id = $1`, [b2]);

      const reverted = await down();
      expect(reverted.applied).toEqual(FROM_0027);
      expect(await spatialShape(c)).toEqual({
        uniques: [
          'core.building: UNIQUE (id, project_id)',
          'core.building: UNIQUE (project_id, name)',
          'core.building: UNIQUE (source_system, external_id)',
          'core.level: UNIQUE (building_id, name)',
          'core.level: UNIQUE (id, building_id)',
          'core.level: UNIQUE (source_system, external_id)',
          'core.zone: UNIQUE (id, project_id)',
          'core.zone: UNIQUE (project_id, name)',
          'core.zone: UNIQUE (source_system, external_id)',
        ],
        liveIndexes: [],
        zoneColumns: ['id', 'project_id', 'level_id', 'name', 'kind', 'boundary', 'bim_ref', 'source_system', 'external_id', 'retired_at'],
        entityTypes: "CHECK ((entity_type = ANY (ARRAY['site'::text, 'asset'::text, 'asset_type'::text, 'status_value'::text])))",
        bimSource: [],
        zoneUpdateColumns: ['bim_ref', 'boundary', 'kind', 'level_id', 'name', 'retired_at'],
      });
      expect((await c.query(`SELECT 1 FROM pg_trigger WHERE tgname = 'zone_touch'`)).rowCount).toBe(0);
      // The rows are all still there.
      expect((await c.query(`SELECT 1 FROM core.zone WHERE id = ANY($1)`, [[z1, z2]])).rowCount).toBe(2);
      expect(await sqlState(zone(c, p, l2, 'Room 101'))).toBe('23505');

      const up = await migrate({ url: fresh.adminUrl, direction: 'up', appEnv: 'local' });
      expect(up.applied).toEqual(FROM_0027);
      expect(await spatialShape(c)).toEqual(before);
      await zone(c, p, l2, 'Room 101');

      // db/roles.sql is safe to repeat: a second run leaves the same grants.
      await c.query('SET ROLE nexus_migrator');
      await applyRoles(c);
      await applyRoles(c);
      await c.query('RESET ROLE');
      expect(await spatialShape(c)).toEqual(before);
    } finally {
      await c.end();
      await fresh.drop();
    }
  });
});
