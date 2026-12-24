import { randomBytes, randomUUID } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { applyRoles, migrate } from '../src/admin/migrate.js';
import { createTestDatabase, testDatabaseAdminUrl, type TestDatabase } from '../src/testing.js';

/**
 * Migration 0027_spatial_phase2 (P2-05; docs/proposals/phase2/05-architecture.md sections 8.3 and 8.5): the source
 * system `bim`, names that are unique among live rows only, the zone audit columns, the shape of a building and the
 * height of a level (the light 3D blocks on the map), the new linking entity types, the grants and the down.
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
       `,
    )
  ).rows.map((r) => r.d).sort(),
  liveIndexes: (
    await c.query<{ d: string }>(
      `SELECT indexdef AS d FROM pg_indexes WHERE schemaname = 'core' AND indexname LIKE '%\\_live\\_name\\_uq'`,
    )
  ).rows.map((r) => r.d).sort(),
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
  // The shape of a building and the height of a level: the columns with their types, and who may update what.
  shapeColumns: (
    await c.query<{ d: string }>(
      `SELECT a.attrelid::regclass::text || '.' || a.attname || ' ' || format_type(a.atttypid, a.atttypmod)
              || CASE WHEN a.attnotnull THEN ' NOT NULL' ELSE '' END
              || coalesce(' DEFAULT ' || pg_get_expr(d.adbin, d.adrelid), '') AS d
         FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
        WHERE a.attrelid IN ('core.building'::regclass, 'core.level'::regclass) AND a.attnum > 0 AND NOT a.attisdropped
          AND a.attname IN ('footprint', 'base_elevation_m', 'height_m', 'footprint_source', 'shape_updated_at', 'shape_updated_by', 'elevation_source')
        ORDER BY a.attrelid::regclass::text, a.attnum`,
    )
  ).rows.map((r) => r.d),
  buildingLevelUpdate: (
    await c.query<{ d: string }>(
      `SELECT r || ' ' || a.attrelid::regclass::text || ': ' || string_agg(a.attname::text, ' ' ORDER BY a.attnum) AS d
         FROM (VALUES ('nexus_worker')) AS x(r), pg_attribute a
        WHERE a.attrelid IN ('core.building'::regclass, 'core.level'::regclass, 'core.zone'::regclass)
          AND a.attnum > 0 AND NOT a.attisdropped
          AND has_column_privilege(r, a.attrelid, a.attname, 'UPDATE')
        GROUP BY r, a.attrelid`,
    )
  ).rows.map((r) => r.d).sort(),
  apiShapeUpdate: (
    await c.query<{ d: string }>(
      `SELECT a.attrelid::regclass::text || ': ' || string_agg(a.attname::text, ' ' ORDER BY a.attnum) AS d
         FROM pg_attribute a
        WHERE a.attrelid IN ('core.building'::regclass, 'core.level'::regclass) AND a.attnum > 0 AND NOT a.attisdropped
          AND has_column_privilege('nexus_api', a.attrelid, a.attname, 'UPDATE')
        GROUP BY a.attrelid`,
    )
  ).rows.map((r) => r.d).sort(),
  shapeChecks: (
    await c.query<{ d: string }>(
      `SELECT conname::text AS d FROM pg_constraint
        WHERE conrelid IN ('core.building'::regclass, 'core.level'::regclass) AND contype IN ('c', 'f')
          AND conname ~ '^(building_(footprint|height|shape)|level_(height|elevation))'`,
    )
  ).rows.map((r) => r.d).sort(),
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
      shapeColumns: [
        'core.building.footprint jsonb',
        'core.building.base_elevation_m numeric(8,2)',
        'core.building.height_m numeric(7,2)',
        'core.building.footprint_source text',
        'core.building.shape_updated_at timestamp with time zone',
        'core.building.shape_updated_by uuid',
        'core.level.height_m numeric(6,2)',
        'core.level.elevation_source text',
      ],
      // The worker's only write to the spatial tables: the shape. Nothing on a zone.
      buildingLevelUpdate: [
        'nexus_worker core.building: footprint base_elevation_m height_m footprint_source shape_updated_at shape_updated_by',
        'nexus_worker core.level: height_m elevation_source',
      ],
      apiShapeUpdate: [
        'core.building: name code bim_ref retired_at footprint base_elevation_m height_m footprint_source shape_updated_at shape_updated_by',
        'core.level: name elevation_m sort_order bim_ref retired_at height_m elevation_source',
      ],
      shapeChecks: [
        'building_footprint_chk',
        'building_footprint_source_chk',
        'building_footprint_source_pair_chk',
        'building_height_chk',
        'building_shape_updated_by_fkey',
        'level_elevation_source_chk',
        'level_elevation_source_pair_chk',
        'level_height_chk',
      ],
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

  it('building shape: an outline of the two types and sane heights, all optional; nothing is filled in by itself', async () => {
    const p = await project();
    const b = await building(admin, p, 'Tower');
    const l = await level(admin, b, 'L01');
    const square = { type: 'Polygon', coordinates: [[[55.1, 25.1], [55.2, 25.1], [55.2, 25.2], [55.1, 25.2], [55.1, 25.1]]] };
    const set = (sql: string, params: unknown[] = []) => sqlState(admin.query(`UPDATE core.building SET ${sql} WHERE id = $1`, [b, ...params]));
    const setLevel = (sql: string) => sqlState(admin.query(`UPDATE core.level SET ${sql} WHERE id = $1`, [l]));

    // Hard rule 1: a new building and a new level have no shape at all. No default, no guess.
    const empty = await admin.query(
      `SELECT b.footprint, b.base_elevation_m, b.height_m, b.footprint_source, b.shape_updated_at, b.shape_updated_by, l.height_m AS level_height
         FROM core.building b JOIN core.level l ON l.building_id = b.id WHERE b.id = $1`,
      [b],
    );
    expect(empty.rows).toEqual([
      { footprint: null, base_elevation_m: null, height_m: null, footprint_source: null, shape_updated_at: null, shape_updated_by: null, level_height: null },
    ]);

    // The footprint: a GeoJSON object of type Polygon or MultiPolygon, with its source, at most 64 KB.
    expect(await set(`footprint = $2`, [JSON.stringify(square)])).toBe('23514'); // no source
    for (const bad of ['[]', '"Polygon"', '{}', '{"type":"Point","coordinates":[55,25]}', '{"type":"polygon"}', '{"type":"GeometryCollection"}', 'null']) {
      expect(await set(`footprint = $2::jsonb, footprint_source = 'drawn'`, [bad]), bad).toBe('23514');
    }
    expect(await set(`footprint = $2, footprint_source = 'guessed'`, [JSON.stringify(square)])).toBe('23514');
    const ring = (points: number) => ({ type: 'Polygon', coordinates: [Array.from({ length: points }, (_, i) => [55 + i / 1e6, 25.123456])] });
    expect(JSON.stringify(ring(4000)).length).toBeGreaterThan(65536);
    expect(await set(`footprint = $2, footprint_source = 'model'`, [JSON.stringify(ring(4000))])).toBe('23514');
    expect(await set(`footprint = $2, footprint_source = 'model'`, [JSON.stringify(ring(2000))])).toBeUndefined();
    expect(await set(`footprint = $2, footprint_source = 'drawn'`, [JSON.stringify({ type: 'MultiPolygon', coordinates: [square.coordinates] })])).toBeUndefined();
    expect(await set(`footprint = $2, footprint_source = 'drawn', shape_updated_at = now(), shape_updated_by = $3`, [JSON.stringify(square), userId])).toBeUndefined();
    expect(await set(`footprint_source = NULL`)).toBe('23514');
    expect(await set(`shape_updated_by = $2`, [randomUUID()])).toBe('23503');
    // An outline with no height is allowed: it is drawn flat.
    expect((await admin.query(`SELECT height_m, base_elevation_m FROM core.building WHERE id = $1`, [b])).rows).toEqual([
      { height_m: null, base_elevation_m: null },
    ]);

    // Heights: above 0, a building at most 1,000 m, a level at most 100 m. The base may be below zero.
    for (const bad of ['0', '-3', '1000.01']) expect(await set(`height_m = ${bad}`), bad).toBe('23514');
    for (const ok of ['0.01', '45.5', '1000']) expect(await set(`height_m = ${ok}`), ok).toBeUndefined();
    expect(await set(`base_elevation_m = -12.5`)).toBeUndefined();
    for (const bad of ['0', '-1', '100.01']) expect(await setLevel(`height_m = ${bad}`), bad).toBe('23514');
    for (const ok of ['0.01', '3.6', '100']) expect(await setLevel(`height_m = ${ok}`), ok).toBeUndefined();
    // A height without an outline is kept too (the outline may come later); the outline can be cleared again.
    expect(await set(`footprint = NULL`)).toBe('23514'); // the source goes with it, both ways (Q480)
    expect(await set(`footprint = NULL, footprint_source = NULL`)).toBeUndefined();
    expect(await set(`footprint_source = 'drawn'`)).toBe('23514'); // a source with no outline

    // A level's elevation and its source come and go together (Q480).
    expect((await admin.query(`SELECT elevation_m, elevation_source FROM core.level WHERE id = $1`, [l])).rows).toEqual([
      { elevation_m: null, elevation_source: null },
    ]);
    expect(await setLevel(`elevation_m = 3.5`)).toBe('23514');
    expect(await setLevel(`elevation_source = 'model'`)).toBe('23514');
    expect(await setLevel(`elevation_m = 3.5, elevation_source = 'survey'`)).toBe('23514');
    expect(await setLevel(`elevation_m = 3.5, elevation_source = 'model'`)).toBeUndefined();
    expect(await setLevel(`elevation_m = -4, elevation_source = 'admin'`)).toBeUndefined();
    expect(await setLevel(`elevation_source = NULL`)).toBe('23514');
    expect(await setLevel(`elevation_m = NULL`)).toBe('23514');
    expect(await setLevel(`elevation_m = NULL, elevation_source = NULL`)).toBeUndefined();
    expect(await sqlState(admin.query(`INSERT INTO core.level (building_id, name, elevation_m) VALUES ($1, 'L02', 7)`, [b]))).toBe('23514');
    expect((await admin.query(`SELECT height_m::text, base_elevation_m::text FROM core.building WHERE id = $1`, [b])).rows).toEqual([
      { height_m: '1000.00', base_elevation_m: '-12.50' },
    ]);
  });

  it('building shape grants: the API and the worker update the shape columns; the worker nothing else', async () => {
    const p = await project();
    const b = await building(admin, p, 'Tower');
    const l = await level(admin, b, 'L01');
    const square = JSON.stringify({ type: 'Polygon', coordinates: [[[55.1, 25.1], [55.2, 25.1], [55.2, 25.2], [55.1, 25.1]]] });

    await api.query(
      `UPDATE core.building SET footprint = $2, footprint_source = 'drawn', base_elevation_m = 4, height_m = 30,
                                shape_updated_at = now(), shape_updated_by = $3 WHERE id = $1`,
      [b, square, userId],
    );
    await api.query(`UPDATE core.level SET height_m = 3.5 WHERE id = $1`, [l]);
    // The source sync replaces it from the model (P2-37): no user.
    await worker.query(
      `UPDATE core.building SET footprint = $2, footprint_source = 'model', base_elevation_m = 4.2, height_m = 31.4,
                                shape_updated_at = now(), shape_updated_by = NULL WHERE id = $1`,
      [b, square],
    );
    await worker.query(`UPDATE core.level SET height_m = 3.6 WHERE id = $1`, [l]);
    // The elevation: the API writes it with its source. The worker may only relabel the source (no UPDATE on elevation_m).
    expect(await sqlState(api.query(`UPDATE core.level SET elevation_m = 7 WHERE id = $1`, [l]))).toBe('23514');
    await api.query(`UPDATE core.level SET elevation_m = 7, elevation_source = 'admin' WHERE id = $1`, [l]);
    await worker.query(`UPDATE core.level SET elevation_source = 'model' WHERE id = $1`, [l]);
    expect(await sqlState(worker.query(`UPDATE core.level SET elevation_source = NULL WHERE id = $1`, [l]))).toBe('23514');
    expect(await sqlState(worker.query(`UPDATE core.level SET elevation_m = 8, elevation_source = 'model' WHERE id = $1`, [l]))).toBe('42501');
    expect((await admin.query(`SELECT elevation_m::text, elevation_source FROM core.level WHERE id = $1`, [l])).rows).toEqual([
      { elevation_m: '7.00', elevation_source: 'model' },
    ]);
    const { rows } = await admin.query(
      `SELECT b.footprint_source, b.height_m::text, b.shape_updated_by, l.height_m::text AS level_height
         FROM core.building b JOIN core.level l ON l.building_id = b.id WHERE b.id = $1`,
      [b],
    );
    expect(rows).toEqual([{ footprint_source: 'model', height_m: '31.40', shape_updated_by: null, level_height: '3.60' }]);
    // The checks hold for both.
    expect(await sqlState(worker.query(`UPDATE core.building SET height_m = 0 WHERE id = $1`, [b]))).toBe('23514');
    expect(await sqlState(api.query(`UPDATE core.building SET footprint_source = NULL WHERE id = $1`, [b]))).toBe('23514');

    // The worker still cannot insert, rename, move or retire a building or a level.
    for (const sql of [
      `INSERT INTO core.building (project_id, name) VALUES ('${p}', 'W')`,
      `INSERT INTO core.level (building_id, name) VALUES ('${b}', 'W')`,
      `UPDATE core.building SET name = 'W'`,
      `UPDATE core.building SET bim_ref = '{}'`,
      `UPDATE core.building SET retired_at = now()`,
      `UPDATE core.building SET source_system = 'bim'`,
      `UPDATE core.level SET elevation_m = 1`,
      `UPDATE core.level SET name = 'W'`,
      `UPDATE core.level SET retired_at = now()`,
      `DELETE FROM core.building`,
      `DELETE FROM core.level`,
    ]) {
      expect(await sqlState(worker.query(sql)), sql).toBe('42501');
    }
    for (const sql of [`UPDATE core.building SET project_id = project_id`, `UPDATE core.building SET created_at = now()`, `DELETE FROM core.building`]) {
      expect(await sqlState(api.query(sql)), sql).toBe('42501');
    }
  });

  it('grants: the API draws, changes and retires a zone but never rewrites who drew it; the worker cannot write a zone', async () => {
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

      // A shape is stored: the down drops it with its columns, and the building and the level stay.
      await c.query(
        `UPDATE core.building SET footprint = '{"type":"Polygon","coordinates":[]}', footprint_source = 'drawn', height_m = 12 WHERE id = $1`,
        [b2],
      );
      await c.query(`UPDATE core.level SET height_m = 3 WHERE id = $1`, [l1]);

      const reverted = await down();
      expect(reverted.applied).toEqual(FROM_0027);
      expect((await c.query(`SELECT 1 FROM core.building WHERE id = $1 UNION ALL SELECT 1 FROM core.level WHERE id = $2`, [b2, l1])).rowCount).toBe(2);
      // A level gets an elevation under the old schema: the up marks it 'admin' (only the admin side could write it).
      await c.query(`UPDATE core.level SET elevation_m = 7 WHERE id = $1`, [l1]);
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
        shapeColumns: [],
        buildingLevelUpdate: [],
        apiShapeUpdate: ['core.building: name code bim_ref retired_at', 'core.level: name elevation_m sort_order bim_ref retired_at'],
        shapeChecks: [],
      });
      expect((await c.query(`SELECT 1 FROM pg_trigger WHERE tgname = 'zone_touch'`)).rowCount).toBe(0);
      // The rows are all still there.
      expect((await c.query(`SELECT 1 FROM core.zone WHERE id = ANY($1)`, [[z1, z2]])).rowCount).toBe(2);
      expect(await sqlState(zone(c, p, l2, 'Room 101'))).toBe('23505');

      const up = await migrate({ url: fresh.adminUrl, direction: 'up', appEnv: 'local' });
      expect(up.applied).toEqual(FROM_0027);
      expect(await spatialShape(c)).toEqual(before);
      await zone(c, p, l2, 'Room 101');
      // The columns are back and empty: the old shape is not guessed back.
      expect((await c.query(`SELECT footprint, height_m FROM core.building WHERE id = $1`, [b2])).rows).toEqual([{ footprint: null, height_m: null }]);
      expect((await c.query(`SELECT id, elevation_m::text, elevation_source, height_m FROM core.level WHERE id = ANY($1) ORDER BY elevation_m NULLS LAST`, [[l1, l2]])).rows).toEqual([
        { id: l1, elevation_m: '7.00', elevation_source: 'admin', height_m: null },
        { id: l2, elevation_m: null, elevation_source: null, height_m: null },
      ]);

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
