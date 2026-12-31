import { randomBytes } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { applyRoles, migrate } from '../src/admin/migrate.js';
import { createTestDatabase, testDatabaseAdminUrl, type TestDatabase } from '../src/testing.js';

/**
 * Migration 0028_spatial_phase2 (P2-05; docs/proposals/phase2/05-architecture.md sections 8.5 and 8.5a; ADR 0026): the
 * source system `bim`, names that are unique among live rows only, zone.updated_at, the shape of a building and the
 * elevation source and height of a level (the light 3D blocks on the map), worker-only writes (the API reads), and
 * the down.
 */

/** 0028 and every migration after it: the down test reverts them all, so a later migration does not break it. */
const FROM_0028 = readdirSync(fileURLToPath(new URL('../migrations/', import.meta.url)))
  .filter((f) => /^\d{4}_.+\.sql$/.test(f))
  .map((f) => f.replace(/\.sql$/, ''))
  .filter((name) => name >= '0028_spatial_phase2')
  .sort();

const sqlState = (p: Promise<unknown>): Promise<string | undefined> =>
  p.then(
    () => undefined,
    (e: { code?: string }) => e.code,
  );
const tag = (): string => randomBytes(4).toString('hex');

const SPATIAL = `('core.building'::regclass, 'core.level'::regclass, 'core.zone'::regclass)`;
const SHAPE_COLUMNS = [
  'footprint', 'footprint_source', 'footprint_kind', 'footprint_missing_reason', 'base_elevation_m', 'height_m',
  'shape_updated_at', 'shape_source_version_id', 'elevation_source', 'updated_at',
];

/** The name rules, the columns and the grants of the three spatial tables, as the catalog has them. */
const spatialShape = async (c: pg.Client) => ({
  uniques: (
    await c.query<{ d: string }>(
      `SELECT conrelid::regclass::text || ': ' || pg_get_constraintdef(oid) AS d FROM pg_constraint
        WHERE contype = 'u' AND conrelid IN ${SPATIAL}`,
    )
  ).rows.map((r) => r.d).sort(),
  liveIndexes: (
    await c.query<{ d: string }>(
      `SELECT indexdef AS d FROM pg_indexes WHERE schemaname = 'core' AND indexname LIKE '%\\_live\\_name\\_uq'`,
    )
  ).rows.map((r) => r.d).sort(),
  // The plain indexes for the reads (review M2).
  readIndexes: (
    await c.query<{ d: string }>(
      `SELECT regexp_replace(indexdef, '^CREATE INDEX ', '') AS d FROM pg_indexes WHERE schemaname = 'core' AND indexname = ANY($1)`,
      [['building_live_project_idx', 'level_live_building_idx', 'zone_live_project_level_idx', 'zone_live_level_idx']],
    )
  ).rows.map((r) => r.d).sort(),
  entityTypes: (
    await c.query<{ d: string }>(
      `SELECT pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conname = 'link_todo_entity_type_check'`,
    )
  ).rows[0]!.d,
  bimSource: (await c.query(`SELECT name, enabled FROM core.source_system WHERE code = 'bim'`)).rows,
  // The columns this task added (0028, and shape_source_version_id of 0029), with their types.
  newColumns: (
    await c.query<{ d: string }>(
      `SELECT a.attrelid::regclass::text || '.' || a.attname || ' ' || format_type(a.atttypid, a.atttypmod)
              || CASE WHEN a.attnotnull THEN ' NOT NULL' ELSE '' END
              || coalesce(' DEFAULT ' || pg_get_expr(d.adbin, d.adrelid), '') AS d
         FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
        WHERE a.attrelid IN ${SPATIAL} AND a.attnum > 0 AND NOT a.attisdropped AND a.attname = ANY($1)
        ORDER BY a.attrelid::regclass::text, a.attnum`,
      [SHAPE_COLUMNS],
    )
  ).rows.map((r) => r.d),
  // No person column: nobody draws or changes a spatial row (ADR 0026).
  userLinks: (
    await c.query(`SELECT 1 FROM pg_constraint WHERE conrelid IN ${SPATIAL} AND confrelid = 'access.app_user'::regclass`)
  ).rowCount,
  // Who may write what, column by column (a table-wide grant shows as every column).
  writes: (
    await c.query<{ d: string }>(
      `SELECT r || ' ' || p || ' ' || a.attrelid::regclass::text || ': ' || string_agg(a.attname::text, ' ' ORDER BY a.attnum) AS d
         FROM unnest(ARRAY['nexus_api', 'nexus_worker']) AS r, unnest(ARRAY['INSERT', 'UPDATE']) AS p, pg_attribute a
        WHERE a.attrelid IN ${SPATIAL} AND a.attnum > 0 AND NOT a.attisdropped
          AND has_column_privilege(r, a.attrelid, a.attname, p)
        GROUP BY r, p, a.attrelid`,
    )
  ).rows.map((r) => r.d).sort(),
  wholeTable: (
    await c.query<{ d: string }>(
      `SELECT r || ' ' || p || ' ' || t::text AS d
         FROM unnest(ARRAY['nexus_api', 'nexus_worker']) AS r, unnest(ARRAY['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE']) AS p,
              unnest(ARRAY['core.building', 'core.level', 'core.zone']::regclass[]) AS t
        WHERE has_table_privilege(r, t, p)`,
    )
  ).rows.map((r) => r.d).sort(),
  checks: (
    await c.query<{ d: string }>(
      `SELECT conname::text AS d FROM pg_constraint
        WHERE conrelid IN ${SPATIAL} AND contype IN ('c', 'f')
          AND conname ~ '^(building_(footprint|height|shape|base)|level_(height|elevation))'`,
    )
  ).rows.map((r) => r.d).sort(),
});

const AFTER = {
  uniques: [
    'core.building: UNIQUE (id, project_id)',
    'core.building: UNIQUE (source_system, external_id)',
    'core.level: UNIQUE (id, building_id)',
    'core.level: UNIQUE (source_system, external_id)',
    'core.zone: UNIQUE (id, project_id)',
    'core.zone: UNIQUE (source_system, external_id)',
  ],
  liveIndexes: [
    "CREATE UNIQUE INDEX building_live_name_uq ON core.building USING btree (project_id, name) WHERE ((retired_at IS NULL) AND (source_system IS DISTINCT FROM 'bim'::text))",
    "CREATE UNIQUE INDEX level_live_name_uq ON core.level USING btree (building_id, name) WHERE ((retired_at IS NULL) AND (source_system IS DISTINCT FROM 'bim'::text))",
    "CREATE UNIQUE INDEX zone_live_name_uq ON core.zone USING btree (project_id, level_id, name) NULLS NOT DISTINCT WHERE ((retired_at IS NULL) AND (source_system IS DISTINCT FROM 'bim'::text))",
  ],
  readIndexes: [
    'building_live_project_idx ON core.building USING btree (project_id) WHERE (retired_at IS NULL)',
    'level_live_building_idx ON core.level USING btree (building_id) WHERE (retired_at IS NULL)',
    'zone_live_level_idx ON core.zone USING btree (level_id) WHERE (retired_at IS NULL)',
    'zone_live_project_level_idx ON core.zone USING btree (project_id, level_id) WHERE (retired_at IS NULL)',
  ],
  // Not changed: no to-do types for a person to link by hand (ADR 0026).
  entityTypes: "CHECK ((entity_type = ANY (ARRAY['site'::text, 'asset'::text, 'asset_type'::text, 'status_value'::text])))",
  bimSource: [{ name: 'BIM model registry', enabled: true }],
  newColumns: [
    'core.building.footprint jsonb',
    'core.building.footprint_source text',
    'core.building.footprint_kind text',
    'core.building.footprint_missing_reason text',
    'core.building.base_elevation_m numeric(8,2)',
    'core.building.height_m numeric(7,2)',
    'core.building.shape_updated_at timestamp with time zone',
    'core.building.shape_source_version_id uuid',
    'core.level.height_m numeric(6,2)',
    'core.level.elevation_source text',
    'core.zone.updated_at timestamp with time zone NOT NULL DEFAULT now()',
  ],
  userLinks: 0,
  // The worker writes the buildings, levels and zones of a model, with the shape and the elevations. The API writes
  // none of the three tables (review L8). The trigger spatial_source_guard stays as defence in depth.
  writes: [
    'nexus_worker INSERT core.building: id project_id name code bim_ref source_system external_id',
    'nexus_worker INSERT core.level: id building_id name elevation_m sort_order bim_ref source_system external_id height_m elevation_source model_level_guid',
    'nexus_worker INSERT core.zone: id project_id level_id name kind boundary bim_ref source_system external_id',
    'nexus_worker UPDATE core.building: name bim_ref retired_at footprint footprint_source footprint_kind footprint_missing_reason base_elevation_m height_m shape_updated_at shape_source_version_id',
    'nexus_worker UPDATE core.level: name elevation_m sort_order bim_ref retired_at height_m elevation_source model_level_guid',
    'nexus_worker UPDATE core.zone: level_id name kind boundary bim_ref retired_at',
  ],
  wholeTable: [],
  checks: [
    'building_base_elevation_chk',
    'building_footprint_chk',
    'building_footprint_kind_chk',
    'building_footprint_kind_pair_chk',
    'building_footprint_missing_chk',
    'building_footprint_missing_reason_chk',
    'building_footprint_source_chk',
    'building_footprint_source_pair_chk',
    'building_height_chk',
    'building_shape_source_version_fk',
    'building_shape_unit_chk',
    'level_elevation_source_chk',
    'level_elevation_source_pair_chk',
    'level_height_chk',
  ],
};

const POLYGON = '{"type":"Polygon","coordinates":[[[55.1,25.1],[55.2,25.1],[55.2,25.2],[55.1,25.1]]]}';

describe.skipIf(testDatabaseAdminUrl === undefined)('0028_spatial_phase2 (PostgreSQL)', () => {
  let db: TestDatabase;
  let admin: pg.Client;
  let api: pg.Client;
  let worker: pg.Client;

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
  /**
   * A model version of the project (0029), for a written shape: since 0037 (P2-48b) an outline or a reason is stored
   * only with the time and the version it was read from (`building_shape_unit_chk`).
   */
  const modelVersion = async (c: pg.Client, projectId: string): Promise<string> => {
    const m = await one(
      c,
      `INSERT INTO bim.model (project_id, kind, name, source_system, external_id) VALUES ($1, 'building', 'M', 'bim', $2) RETURNING id`,
      [projectId, `model-${tag()}`],
    );
    return one(
      c,
      `INSERT INTO bim.model_version (model_id, project_id, version_no, source_version_id, delivery, provider_ref)
       VALUES ($1, $2, 1, $3, 'aps_viewable', '{"urn":"dXJu","region":"EMEA"}') RETURNING id`,
      [m, projectId, `v-${tag()}`],
    );
  };

  beforeAll(async () => {
    db = await createTestDatabase();
    admin = new pg.Client({ connectionString: db.adminUrl });
    await admin.connect();
    api = await as(db.adminUrl, 'nexus_api');
    worker = await as(db.adminUrl, 'nexus_worker');
  }, 120_000);
  afterAll(async () => {
    await api?.end();
    await worker?.end();
    await admin?.end();
    await db?.drop();
  });

  it('adds the source system bim, the partial unique indexes, the new columns and the worker-only grants', async () => {
    expect(await spatialShape(admin)).toEqual(AFTER);
    expect(
      (await admin.query(`SELECT tgrelid::regclass::text || ' ' || tgname AS d FROM pg_trigger
                           WHERE tgrelid IN ${SPATIAL} AND NOT tgisinternal ORDER BY 1`)).rows.map((r) => r.d),
    ).toEqual([
      'core.building building_source_guard',
      'core.building building_zone_project_guard',
      'core.level level_source_guard',
      'core.level level_zone_project_guard',
      'core.zone zone_source_guard',
      'core.zone zone_touch',
    ]);
    expect(
      (await admin.query(`SELECT has_function_privilege(r, 'core.spatial_source_guard()', 'EXECUTE') AS x
                            FROM unnest(ARRAY['nexus_api', 'nexus_worker', 'public']) AS r`)).rows.every((r) => r.x === false),
    ).toBe(true);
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

  it('building shape: the outline with its source and kind, the reason when there is none, sane heights; all optional', async () => {
    const p = await project();
    const b = await building(admin, p, 'Tower');
    const set = (sql: string) => sqlState(admin.query(`UPDATE core.building SET ${sql} WHERE id = $1`, [b]));
    // Nothing is filled in by itself.
    expect(
      (await admin.query(
        `SELECT footprint, footprint_source, footprint_kind, footprint_missing_reason, base_elevation_m, height_m, shape_updated_at
           FROM core.building WHERE id = $1`,
        [b],
      )).rows,
    ).toEqual([
      { footprint: null, footprint_source: null, footprint_kind: null, footprint_missing_reason: null, base_elevation_m: null, height_m: null, shape_updated_at: null },
    ]);

    // A written unit carries the time and the version it was read from (0037); these checks are 0028's.
    const v = await modelVersion(admin, p);
    const unit = `, shape_updated_at = now(), shape_source_version_id = '${v}'`;
    const full = (fp: string) => `footprint = '${fp}', footprint_source = 'model', footprint_kind = 'outline'${unit}`;
    // The outline is an object of one of the two types, at most 64 KB.
    for (const bad of ['[]', '"Polygon"', '{}', '{"type":"Point","coordinates":[55,25]}', '{"type":"polygon"}', '{"type":null}']) {
      expect(await set(full(bad)), bad).toBe('23514');
    }
    expect(await set(full(JSON.stringify({ type: 'Polygon', coordinates: [], pad: 'x'.repeat(66000) })))).toBe('23514');
    expect(await set(full('{"type":"MultiPolygon","coordinates":[]}'))).toBeUndefined();
    expect(await set(full(POLYGON))).toBeUndefined();

    // The source and the kind come and go with the outline, both ways. 'model' is the only source.
    expect(await set(`footprint_source = 'drawn'`)).toBe('23514');
    expect(await set(`footprint_kind = 'sketch'`)).toBe('23514');
    expect(await set(`footprint_kind = 'bounding_box'`)).toBeUndefined();
    expect(await set(`footprint_source = NULL`)).toBe('23514');
    expect(await set(`footprint_kind = NULL`)).toBe('23514');
    expect(await set(`footprint = NULL`)).toBe('23514');
    expect(await set(`footprint = NULL, footprint_source = NULL`)).toBe('23514');
    // A reason only when there is no outline, and only one of the five (no_project_point since 0040, Q767). "Not read yet" is never stored: it is what
    // the API says for no outline and no reason (review L7).
    expect(await set(`footprint_missing_reason = 'no_georeference'`)).toBe('23514');
    expect(await set(`footprint = NULL, footprint_source = NULL, footprint_kind = NULL, footprint_missing_reason = 'because'`)).toBe('23514');
    expect(await set(`footprint = NULL, footprint_source = NULL, footprint_kind = NULL, footprint_missing_reason = 'not_read_yet'`)).toBe('23514');
    for (const reason of ['no_georeference', 'outline_not_readable', 'geometry_invalid', 'too_far_from_project', 'no_project_point']) {
      expect(await set(`footprint = NULL, footprint_source = NULL, footprint_kind = NULL, footprint_missing_reason = '${reason}'`), reason).toBeUndefined();
    }
    expect(await set(`footprint_source = 'model'`)).toBe('23514'); // a source with no outline
    expect(await set(`footprint_kind = 'outline'`)).toBe('23514');
    // No outline and no reason: nothing looked yet, so no time and no version either (0037).
    expect(await set(`footprint_missing_reason = NULL, shape_updated_at = NULL, shape_source_version_id = NULL`)).toBeUndefined();

    // The height is a size: above 0, at most 1,000 m. The base may be below zero.
    for (const bad of ['0', '-3', '1000.01']) expect(await set(`height_m = ${bad}`), bad).toBe('23514');
    expect(await set(`height_m = 1000, base_elevation_m = -12.5`)).toBeUndefined();
    expect(await set(`height_m = 0.01`)).toBeUndefined();
    // The base is from -1,000 to 10,000 m (review L7).
    for (const bad of ['-1000.01', '10000.01']) expect(await set(`base_elevation_m = ${bad}`), bad).toBe('23514');
    for (const good of ['-1000', '10000', '0', 'NULL']) expect(await set(`base_elevation_m = ${good}`), good).toBeUndefined();
  });

  it('level: the elevation and its source come and go together; the height is above 0 and at most 100 m', async () => {
    const p = await project();
    const b = await building(admin, p, 'Tower');
    const l = await level(admin, b, 'L01');
    const set = (sql: string) => sqlState(admin.query(`UPDATE core.level SET ${sql} WHERE id = $1`, [l]));
    expect((await admin.query(`SELECT elevation_m, elevation_source, height_m FROM core.level WHERE id = $1`, [l])).rows).toEqual([
      { elevation_m: null, elevation_source: null, height_m: null },
    ]);
    expect(await set(`elevation_m = 3.5`)).toBe('23514');
    expect(await set(`elevation_source = 'model'`)).toBe('23514');
    expect(await set(`elevation_m = 3.5, elevation_source = 'admin'`)).toBe('23514');
    expect(await set(`elevation_m = 3.5, elevation_source = 'model'`)).toBeUndefined();
    expect(await set(`elevation_m = -4, elevation_source = 'legacy'`)).toBeUndefined();
    expect(await set(`elevation_source = NULL`)).toBe('23514');
    expect(await set(`elevation_m = NULL`)).toBe('23514');
    expect(await set(`elevation_m = NULL, elevation_source = NULL`)).toBeUndefined();
    expect(await sqlState(admin.query(`INSERT INTO core.level (building_id, name, elevation_m) VALUES ($1, 'L02', 7)`, [b]))).toBe('23514');
    for (const bad of ['0', '-1', '100.01']) expect(await set(`height_m = ${bad}`), bad).toBe('23514');
    expect(await set(`height_m = 100`)).toBeUndefined();
  });

  it('worker: upserts the buildings and levels of a model, fills the shape and the elevations, and retires what is gone', async () => {
    const p = await project();
    const b = await one(
      worker,
      `INSERT INTO core.building (project_id, name, code, bim_ref, source_system, external_id)
       VALUES ($1, 'Tower', 'T1', '{"modelId":"m1"}', 'bim', $2) RETURNING id`,
      [p, `m-${tag()}`],
    );
    // An upsert by the source key, with the elevation and its source in the same statement.
    const key = `m1:${tag()}`;
    const upsert = (name: string, elevation: number) =>
      one(
        worker,
        `INSERT INTO core.level (building_id, name, elevation_m, elevation_source, sort_order, source_system, external_id)
         VALUES ($1, $2, $3, 'model', 1, 'bim', $4)
         ON CONFLICT (source_system, external_id) DO UPDATE SET name = EXCLUDED.name, elevation_m = EXCLUDED.elevation_m,
           elevation_source = EXCLUDED.elevation_source, sort_order = EXCLUDED.sort_order
         RETURNING id`,
        [b, name, elevation, key],
      );
    const l = await upsert('L01', 3.5);
    expect(await upsert('Level 01', 3.6)).toBe(l);
    await worker.query(
      `UPDATE core.building SET name = 'Tower A', footprint = $2, footprint_source = 'model', footprint_kind = 'outline',
              footprint_missing_reason = NULL, base_elevation_m = 2, height_m = 40.5, shape_updated_at = now(),
              shape_source_version_id = $3 WHERE id = $1`,
      [b, POLYGON, await modelVersion(admin, p)],
    );
    await worker.query(`UPDATE core.level SET height_m = 3.6 WHERE id = $1`, [l]);
    // The checks hold for the worker too.
    expect(await sqlState(worker.query(`UPDATE core.level SET elevation_m = NULL WHERE id = $1`, [l]))).toBe('23514');
    // An outline that a newer version no longer gives: set to null on the live row, with the reason. Never a delete.
    await worker.query(
      `UPDATE core.building SET footprint = NULL, footprint_source = NULL, footprint_kind = NULL, footprint_missing_reason = 'outline_not_readable' WHERE id = $1`,
      [b],
    );
    expect(
      (await admin.query(`SELECT name, height_m::text, footprint_missing_reason, retired_at FROM core.building WHERE id = $1`, [b])).rows,
    ).toEqual([{ name: 'Tower A', height_m: '40.50', footprint_missing_reason: 'outline_not_readable', retired_at: null }]);
    expect((await admin.query(`SELECT name, elevation_m::text, elevation_source FROM core.level WHERE id = $1`, [l])).rows).toEqual([
      { name: 'Level 01', elevation_m: '3.60', elevation_source: 'model' },
    ]);

    // Never the identity, the source key or the times of a row; never a delete.
    for (const col of ['code', 'project_id', 'source_system', 'external_id', 'created_at', 'id']) {
      expect(await sqlState(worker.query(`UPDATE core.building SET ${col} = ${col} WHERE id = $1`, [b])), col).toBe('42501');
    }
    for (const col of ['building_id', 'source_system', 'external_id', 'id']) {
      expect(await sqlState(worker.query(`UPDATE core.level SET ${col} = ${col} WHERE id = $1`, [l])), col).toBe('42501');
    }
    expect(
      await sqlState(worker.query(`INSERT INTO core.building (project_id, name, source_system, external_id, created_at) VALUES ($1, 'X', 'bim', 'x', now())`, [p])),
    ).toBe('42501');
    expect(
      await sqlState(worker.query(`INSERT INTO core.building (project_id, name, source_system, external_id, height_m) VALUES ($1, 'X', 'bim', 'x', 3)`, [p])),
    ).toBe('42501');
    // A level and a building that are gone from the model are retired.
    await worker.query(`UPDATE core.level SET retired_at = now() WHERE id = $1`, [l]);
    await worker.query(`UPDATE core.building SET retired_at = now() WHERE id = $1`, [b]);
    expect(await sqlState(worker.query(`DELETE FROM core.building WHERE id = $1`, [b]))).toBe('42501');
    expect(await sqlState(worker.query(`DELETE FROM core.level WHERE id = $1`, [l]))).toBe('42501');
  });

  it('rows of the model may share a name, as the model has them; other rows keep the live-name rule (Q460)', async () => {
    const p = await project();
    const bim = (table: string, cols: string, values: string, params: unknown[]) =>
      one(worker, `INSERT INTO core.${table} (${cols}, source_system, external_id) VALUES (${values}, 'bim', '${tag()}') RETURNING id`, params);
    // Two model files with one name, two levels with one name, two rooms with one name on one level.
    const b = await bim('building', 'project_id, name', `$1, 'Tower'`, [p]);
    await bim('building', 'project_id, name', `$1, 'Tower'`, [p]);
    const l = await bim('level', 'building_id, name', `$1, 'L01'`, [b]);
    await bim('level', 'building_id, name', `$1, 'L01'`, [b]);
    await bim('zone', 'project_id, level_id, name', `$1, $2, 'Corridor'`, [p, l]);
    await bim('zone', 'project_id, level_id, name', `$1, $2, 'Corridor'`, [p, l]);
    await bim('zone', 'project_id, name', `$1, 'Yard'`, [p]);
    await bim('zone', 'project_id, name', `$1, 'Yard'`, [p]);
    // A row that is not from the model may carry the same name once, and only once.
    await building(admin, p, 'Tower');
    expect(await sqlState(building(admin, p, 'Tower'))).toBe('23505');
    await level(admin, b, 'L01');
    expect(await sqlState(level(admin, b, 'L01'))).toBe('23505');
    await zone(admin, p, l, 'Corridor');
    expect(await sqlState(zone(admin, p, l, 'Corridor'))).toBe('23505');
    expect(await sqlState(admin.query(`INSERT INTO core.zone (project_id, level_id, name, source_system, external_id) VALUES ($1, $2, 'Corridor', 'datoms', $3)`, [p, l, tag()]))).toBe('23505');
    // The source key is still the identity of a model row.
    const key = tag();
    await worker.query(`INSERT INTO core.zone (project_id, name, source_system, external_id) VALUES ($1, 'A', 'bim', $2)`, [p, key]);
    expect(await sqlState(worker.query(`INSERT INTO core.zone (project_id, name, source_system, external_id) VALUES ($1, 'B', 'bim', $2)`, [p, key]))).toBe('23505');
  });

  it('guard: the worker writes only rows of the model, the API never writes one; a member login and a definer function do not get around it', async () => {
    const p = await project();
    const manual = await building(admin, p, 'Site office');
    const manualLevel = await level(admin, manual, 'G');
    const manualZone = await zone(admin, p, null, 'Laydown');
    const model = await one(admin, `INSERT INTO core.building (project_id, name, source_system, external_id) VALUES ($1, 'Tower', 'bim', $2) RETURNING id`, [p, tag()]);
    const modelLevel = await one(admin, `INSERT INTO core.level (building_id, name, source_system, external_id) VALUES ($1, 'L01', 'bim', $2) RETURNING id`, [model, tag()]);
    const modelZone = await one(admin, `INSERT INTO core.zone (project_id, name, source_system, external_id) VALUES ($1, 'Room', 'bim', $2) RETURNING id`, [p, tag()]);
    const other = await one(admin, `INSERT INTO core.building (project_id, name, source_system, external_id) VALUES ($1, 'Plant', 'datoms', $2) RETURNING id`, [p, tag()]);
    const wLogin = `nexus_test_sp_wrk_${tag()}`;
    const aLogin = `nexus_test_sp_api_${tag()}`;
    await admin.query(`CREATE ROLE "${wLogin}" LOGIN IN ROLE nexus_worker`);
    await admin.query(`CREATE ROLE "${aLogin}" LOGIN IN ROLE nexus_api`);
    const login = async (name: string): Promise<pg.Client> => {
      const url = new URL(db.adminUrl);
      url.username = name;
      url.password = '';
      const c = new pg.Client({ connectionString: url.toString() });
      await c.connect();
      return c;
    };
    const entraWorker = await login(wLogin);
    const entraApi = await login(aLogin);
    const fn = `spatial_force_${tag()}`;
    try {
      for (const w of [worker, entraWorker]) {
        // Not a row of the model: no insert, no update, no retire.
        expect(await sqlState(w.query(`INSERT INTO core.building (project_id, name) VALUES ($1, 'X')`, [p]))).toBe('42501');
        expect(await sqlState(w.query(`INSERT INTO core.building (project_id, name, source_system, external_id) VALUES ($1, 'X', 'datoms', $2)`, [p, tag()]))).toBe('42501');
        expect(await sqlState(w.query(`INSERT INTO core.level (building_id, name) VALUES ($1, 'X')`, [model]))).toBe('42501');
        expect(await sqlState(w.query(`INSERT INTO core.zone (project_id, name) VALUES ($1, 'X')`, [p]))).toBe('42501');
        for (const [table, id] of [['building', manual], ['building', other], ['level', manualLevel], ['zone', manualZone]] as const) {
          expect(await sqlState(w.query(`UPDATE core.${table} SET name = 'x' WHERE id = $1`, [id])), table).toBe('42501');
          expect(await sqlState(w.query(`UPDATE core.${table} SET retired_at = now() WHERE id = $1`, [id])), table).toBe('42501');
        }
        expect(await sqlState(w.query(`UPDATE core.building SET height_m = 10 WHERE id = $1`, [manual]))).toBe('42501');
        expect(await sqlState(w.query(`UPDATE core.level SET elevation_m = 1, elevation_source = 'model' WHERE id = $1`, [manualLevel]))).toBe('42501');
        // Its own rows pass.
        await w.query(`UPDATE core.building SET height_m = 10 WHERE id = $1`, [model]);
        await w.query(`UPDATE core.level SET sort_order = 2 WHERE id = $1`, [modelLevel]);
        await w.query(`UPDATE core.zone SET kind = 'Office' WHERE id = $1`, [modelZone]);
      }
      for (const a of [api, entraApi]) {
        // A row of the model: no insert, no update, no retire.
        expect(await sqlState(a.query(`INSERT INTO core.building (project_id, name, source_system, external_id) VALUES ($1, 'X', 'bim', $2)`, [p, tag()]))).toBe('42501');
        expect(await sqlState(a.query(`INSERT INTO core.level (building_id, name, source_system, external_id) VALUES ($1, 'X', 'bim', $2)`, [manual, tag()]))).toBe('42501');
        for (const [table, id] of [['building', model], ['level', modelLevel]] as const) {
          expect(await sqlState(a.query(`UPDATE core.${table} SET name = 'x' WHERE id = $1`, [id])), table).toBe('42501');
          expect(await sqlState(a.query(`UPDATE core.${table} SET bim_ref = '{}' WHERE id = $1`, [id])), table).toBe('42501');
          expect(await sqlState(a.query(`UPDATE core.${table} SET retired_at = now() WHERE id = $1`, [id])), table).toBe('42501');
        }
        // It has no write grant at all on a building or a level, whatever the row (review L8).
        expect(await sqlState(a.query(`UPDATE core.building SET name = 'Site office 2' WHERE id = $1`, [manual]))).toBe('42501');
        expect(await sqlState(a.query(`UPDATE core.building SET bim_ref = '{}' WHERE id = $1`, [other]))).toBe('42501');
        expect(await sqlState(a.query(`UPDATE core.level SET name = 'Ground' WHERE id = $1`, [manualLevel]))).toBe('42501');
        expect(await sqlState(a.query(`UPDATE core.level SET retired_at = now() WHERE id = $1`, [manualLevel]))).toBe('42501');
        expect(await sqlState(a.query(`INSERT INTO core.building (project_id, name) VALUES ($1, $2)`, [p, tag()]))).toBe('42501');
        expect(await sqlState(a.query(`INSERT INTO core.level (building_id, name) VALUES ($1, $2)`, [manual, tag()]))).toBe('42501');
      }

      // A definer function owned by nexus_migrator runs with current_user = nexus_migrator, which holds every
      // privilege: session_user still decides, in both directions.
      await admin.query(`CREATE FUNCTION public.${fn}(uuid, uuid, uuid) RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog AS $$
                           UPDATE core.building SET name = 'forced' WHERE id = $1;
                           UPDATE core.level SET name = 'forced' WHERE id = $2;
                           UPDATE core.zone SET name = 'forced' WHERE id = $3 $$`);
      await admin.query(`ALTER FUNCTION public.${fn}(uuid, uuid, uuid) OWNER TO nexus_migrator`);
      await admin.query(`GRANT EXECUTE ON FUNCTION public.${fn}(uuid, uuid, uuid) TO nexus_api, nexus_worker`);
      await admin.query(`GRANT USAGE ON SCHEMA public TO nexus_api, nexus_worker`);
      const none = '00000000-0000-4000-8000-000000000000';
      for (const [b, l, z] of [[model, none, none], [none, modelLevel, none], [none, none, modelZone]]) {
        expect(await sqlState(entraApi.query(`SELECT public.${fn}($1, $2, $3)`, [b, l, z]))).toBe('42501');
      }
      for (const [b, l, z] of [[manual, none, none], [none, manualLevel, none], [none, none, manualZone]]) {
        expect(await sqlState(entraWorker.query(`SELECT public.${fn}($1, $2, $3)`, [b, l, z]))).toBe('42501');
      }
      const names = await admin.query(
        `SELECT name FROM core.building WHERE id = ANY($1) UNION ALL SELECT name FROM core.level WHERE id = ANY($1)
         UNION ALL SELECT name FROM core.zone WHERE id = ANY($1)`,
        [[model, modelLevel, modelZone, manual, manualLevel, manualZone]],
      );
      expect(names.rows.some((r) => r.name === 'forced')).toBe(false);
      // Each session through the same function on its own side passes, and so does the administrator on any row.
      await entraWorker.query(`SELECT public.${fn}($1, $2, $3)`, [model, modelLevel, modelZone]);
      await entraApi.query(`SELECT public.${fn}($1, $2, $3)`, [manual, manualLevel, manualZone]);
      await admin.query(`UPDATE core.building SET name = 'Tower' WHERE id = $1`, [model]);
      await admin.query(`UPDATE core.zone SET source_system = 'bim', external_id = $2 WHERE id = $1`, [manualZone, tag()]);

      // ---- The parent counts too (review M1). ----
      const q = await project();
      const foreignModel = await one(admin, `INSERT INTO core.building (project_id, name, source_system, external_id) VALUES ($1, 'Far', 'bim', $2) RETURNING id`, [q, tag()]);
      const foreignLevel = await one(admin, `INSERT INTO core.level (building_id, name, source_system, external_id) VALUES ($1, 'L01', 'bim', $2) RETURNING id`, [foreignModel, tag()]);
      const bimLevel = (c: pg.Client, buildingId: string) =>
        c.query(`INSERT INTO core.level (building_id, name, source_system, external_id) VALUES ($1, 'L', 'bim', $2)`, [buildingId, tag()]);
      const bimZone = (c: pg.Client, projectId: string, levelId: string | null) =>
        c.query(`INSERT INTO core.zone (project_id, level_id, name, source_system, external_id) VALUES ($1, $2, 'Z', 'bim', $3)`, [projectId, levelId, tag()]);
      // Definer functions (owned by the migrator) for the writes a role has no grant for: they show the guard itself.
      await admin.query(`CREATE FUNCTION public.${fn}_lvl(uuid, text, uuid) RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog AS $$
                           INSERT INTO core.level (building_id, name, source_system, external_id)
                           VALUES ($1, 'via definer', $2, CASE WHEN $2 IS NULL THEN NULL ELSE gen_random_uuid()::text END);
                           UPDATE core.level SET building_id = $1 WHERE id = $3 $$`);
      await admin.query(`CREATE FUNCTION public.${fn}_zone(uuid, uuid, text, uuid) RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog AS $$
                           INSERT INTO core.zone (project_id, level_id, name, source_system, external_id)
                           VALUES ($1, $2, 'via definer ' || gen_random_uuid()::text, $3, CASE WHEN $3 IS NULL THEN NULL ELSE gen_random_uuid()::text END);
                           UPDATE core.zone SET level_id = $2 WHERE id = $4 $$`);
      for (const sig of [`${fn}_lvl(uuid, text, uuid)`, `${fn}_zone(uuid, uuid, text, uuid)`]) {
        await admin.query(`ALTER FUNCTION public.${sig} OWNER TO nexus_migrator`);
        await admin.query(`GRANT EXECUTE ON FUNCTION public.${sig} TO nexus_api, nexus_worker`);
      }
      const lvl = (c: pg.Client, buildingId: string, source: string | null, move: string = none) =>
        sqlState(c.query(`SELECT public.${fn}_lvl($1, $2, $3)`, [buildingId, source, move]));
      const zn = (c: pg.Client, projectId: string, levelId: string | null, source: string | null, move: string = none) =>
        sqlState(c.query(`SELECT public.${fn}_zone($1, $2, $3, $4)`, [projectId, levelId, source, move]));

      for (const w of [worker, entraWorker]) {
        // Level: the worker places one only in a building of the model.
        expect(await sqlState(bimLevel(w, manual))).toBe('42501');
        expect(await sqlState(bimLevel(w, other))).toBe('42501');
        expect(await sqlState(bimLevel(w, model))).toBeUndefined();
        // Zone: on a level of a building of the model, in the zone's own project; or on no level.
        expect(await sqlState(bimZone(w, p, manualLevel))).toBe('42501');
        expect(await sqlState(bimZone(w, p, foreignLevel))).toBe('23514');
        expect(await sqlState(bimZone(w, p, modelLevel))).toBeUndefined();
        expect(await sqlState(bimZone(w, p, null))).toBeUndefined();
        // Moving a zone (the worker's own column level_id) is checked the same way.
        expect(await sqlState(w.query(`UPDATE core.zone SET level_id = $2 WHERE id = $1`, [modelZone, manualLevel]))).toBe('42501');
        expect(await sqlState(w.query(`UPDATE core.zone SET level_id = $2 WHERE id = $1`, [modelZone, foreignLevel]))).toBe('23514');
        expect(await sqlState(w.query(`UPDATE core.zone SET level_id = $2 WHERE id = $1`, [modelZone, modelLevel]))).toBeUndefined();
        expect(await sqlState(w.query(`UPDATE core.zone SET level_id = NULL WHERE id = $1`, [modelZone]))).toBeUndefined();
      }
      // Moving a level: the worker has no grant on building_id, so through the definer function. Both ways.
      expect(await sqlState(entraWorker.query(`UPDATE core.level SET building_id = $2 WHERE id = $1`, [modelLevel, model]))).toBe('42501');
      expect(await lvl(entraWorker, manual, 'bim')).toBe('42501');
      expect(await lvl(entraWorker, model, 'bim', modelLevel)).toBeUndefined(); // the same building: not a move
      const model2 = await one(admin, `INSERT INTO core.building (project_id, name, source_system, external_id) VALUES ($1, 'Tower 2', 'bim', $2) RETURNING id`, [p, tag()]);
      const moving = await one(admin, `INSERT INTO core.level (building_id, name, source_system, external_id) VALUES ($1, 'Moving', 'bim', $2) RETURNING id`, [model, tag()]);
      expect(await lvl(entraWorker, model2, 'bim', moving)).toBeUndefined();
      expect(await lvl(entraWorker, model, 'bim', manualLevel)).toBe('42501'); // not its row
      const mv = `spatial_move_${tag()}`;
      await admin.query(`CREATE FUNCTION public.${mv}(uuid, uuid) RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog
                         AS $$ UPDATE core.level SET building_id = $2 WHERE id = $1 $$`);
      await admin.query(`ALTER FUNCTION public.${mv}(uuid, uuid) OWNER TO nexus_migrator`);
      await admin.query(`GRANT EXECUTE ON FUNCTION public.${mv}(uuid, uuid) TO nexus_api, nexus_worker`);
      try {
        const move = (c: pg.Client, levelId: string, buildingId: string) => sqlState(c.query(`SELECT public.${mv}($1, $2)`, [levelId, buildingId]));
        expect(await move(entraWorker, moving, manual)).toBe('42501'); // out of the model
        expect(await move(entraWorker, moving, other)).toBe('42501');
        expect(await move(entraWorker, moving, model)).toBeUndefined();
        // The API: a level that is not from the model never goes into a building of the model; elsewhere it passes.
        expect(await move(entraApi, manualLevel, model)).toBe('42501');
        expect(await move(entraApi, manualLevel, other)).toBeUndefined();
        expect(await move(entraApi, manualLevel, manual)).toBeUndefined();
        // The administrator passes both.
        expect(await move(admin, manualLevel, model)).toBeUndefined();
        expect(await move(admin, manualLevel, manual)).toBeUndefined();
      } finally {
        await admin.query(`DROP FUNCTION public.${mv}(uuid, uuid)`);
      }
      // The API, at INSERT (through the definer function: it has no grant).
      expect(await lvl(entraApi, model, null)).toBe('42501');
      expect(await lvl(entraApi, manual, null)).toBeUndefined();
      const plainZone = await zone(admin, p, null, `Plain ${tag()}`);
      expect(await zn(entraApi, p, modelLevel, null)).toBe('42501');
      expect(await zn(entraApi, p, manualLevel, null, plainZone)).toBeUndefined();
      expect(await zn(entraApi, p, foreignLevel, null)).toBe('23514');
      expect(await zn(entraWorker, p, manualLevel, 'bim')).toBe('42501');
      expect(await zn(entraWorker, p, modelLevel, 'bim', modelZone)).toBeUndefined();
      // For every session, the administrator too: a zone and its level are in one project (Q456). Both ways.
      expect(await sqlState(zone(admin, p, foreignLevel, `Z ${tag()}`))).toBe('23514');
      expect(await sqlState(zone(admin, q, foreignLevel, `Z ${tag()}`))).toBeUndefined();
      expect(await sqlState(admin.query(`UPDATE core.zone SET level_id = $2 WHERE id = $1`, [plainZone, foreignLevel]))).toBe('23514');
      expect(await sqlState(admin.query(`UPDATE core.zone SET level_id = $2 WHERE id = $1`, [plainZone, manualLevel]))).toBeUndefined();
      expect(await sqlState(admin.query(`UPDATE core.zone SET project_id = $2 WHERE id = $1`, [plainZone, q]))).toBe('23514');
      // A parent made by the same statement is seen by the trigger, so the rule holds there too.
      const both = `WITH b AS (INSERT INTO core.building (project_id, name, source_system, external_id) VALUES ($1, 'Same statement', 'bim', $2) RETURNING id)
                    INSERT INTO core.level (building_id, name, source_system, external_id) SELECT id, 'L', 'bim', $3 FROM b`;
      expect(await sqlState(worker.query(both, [p, tag(), tag()]))).toBeUndefined();
      expect(await sqlState(admin.query(both, [p, tag(), tag()]))).toBeUndefined();

      // ---- The worker never writes the source 'legacy' (review L4). ----
      const lv = await one(admin, `INSERT INTO core.level (building_id, name, elevation_m, elevation_source, source_system, external_id)
                                   VALUES ($1, 'Old', 3, 'legacy', 'bim', $2) RETURNING id`, [model, tag()]);
      for (const w of [worker, entraWorker]) {
        expect(await sqlState(w.query(`INSERT INTO core.level (building_id, name, elevation_m, elevation_source, source_system, external_id)
                                       VALUES ($1, 'New', 3, 'legacy', 'bim', $2)`, [model, tag()]))).toBe('42501');
        expect(await sqlState(w.query(`UPDATE core.level SET elevation_m = 4, elevation_source = 'legacy' WHERE id = $1`, [modelLevel]))).toBe('42501');
        // A level that is 'legacy' already is still the worker's to rename; the model's value then replaces it.
        expect(await sqlState(w.query(`UPDATE core.level SET name = 'Old level' WHERE id = $1`, [lv]))).toBeUndefined();
      }
      expect(await sqlState(worker.query(`UPDATE core.level SET elevation_m = 3.2, elevation_source = 'model' WHERE id = $1`, [lv]))).toBeUndefined();
      expect(await sqlState(worker.query(`UPDATE core.level SET elevation_source = 'legacy' WHERE id = $1`, [lv]))).toBe('42501');
      expect(await sqlState(admin.query(`UPDATE core.level SET elevation_source = 'legacy' WHERE id = $1`, [lv]))).toBeUndefined();
    } finally {
      await admin.query(`REVOKE USAGE ON SCHEMA public FROM nexus_api, nexus_worker`);
      await admin.query(`DROP FUNCTION IF EXISTS public.${fn}(uuid, uuid, uuid)`);
      await admin.query(`DROP FUNCTION IF EXISTS public.${fn}_lvl(uuid, text, uuid)`);
      await admin.query(`DROP FUNCTION IF EXISTS public.${fn}_zone(uuid, uuid, text, uuid)`);
      await entraWorker.end();
      await entraApi.end();
      await admin.query(`DROP ROLE "${wLogin}"`);
      await admin.query(`DROP ROLE "${aLogin}"`);
    }
  });

  it('API: reads buildings and levels and writes nothing on them, at INSERT or at UPDATE (L8)', async () => {
    const p = await project();
    const b = await building(admin, p, 'Tower');
    const l = await level(admin, b, 'L01');
    expect((await api.query(`SELECT name FROM core.building WHERE id = $1 UNION ALL SELECT name FROM core.level WHERE id = $2`, [b, l])).rowCount).toBe(2);
    for (const sql of [
      `footprint = '${POLYGON}', footprint_source = 'model', footprint_kind = 'outline'`,
      `footprint_missing_reason = 'no_georeference'`,
      `base_elevation_m = 1`,
      `height_m = 10`,
      `shape_updated_at = now()`,
      `name = 'Tower 2'`,
      `code = 'T'`,
      `bim_ref = '{}'`,
      `retired_at = now()`,
    ]) {
      expect(await sqlState(api.query(`UPDATE core.building SET ${sql} WHERE id = $1`, [b])), sql).toBe('42501');
    }
    for (const sql of [`elevation_m = 3, elevation_source = 'model'`, `elevation_source = NULL`, `height_m = 3`, `name = 'G'`, `sort_order = 2`, `retired_at = now()`]) {
      expect(await sqlState(api.query(`UPDATE core.level SET ${sql} WHERE id = $1`, [l])), sql).toBe('42501');
    }
    expect(await sqlState(api.query(`INSERT INTO core.building (project_id, name, height_m) VALUES ($1, 'Annex', 10)`, [p]))).toBe('42501');
    expect(await sqlState(api.query(`INSERT INTO core.building (project_id, name, code) VALUES ($1, 'Annex', 'AX')`, [p]))).toBe('42501');
    expect(
      await sqlState(api.query(`INSERT INTO core.level (building_id, name, elevation_m, elevation_source) VALUES ($1, 'L02', 3, 'model')`, [b])),
    ).toBe('42501');
    expect(await sqlState(api.query(`INSERT INTO core.level (building_id, name, sort_order) VALUES ($1, 'L02', 2)`, [b]))).toBe('42501');
    for (const t of ['core.building', 'core.level']) {
      expect(await sqlState(api.query(`DELETE FROM ${t}`))).toBe('42501');
    }
  });

  it('reads use the plain partial indexes, on a few thousand rows (M2)', async () => {
    const t = tag();
    const projects = (
      await admin.query<{ id: string }>(`INSERT INTO core.project (name) SELECT 'Plan ' || $1 || ' ' || g FROM generate_series(1, 40) g RETURNING id`, [t])
    ).rows.map((r) => r.id);
    await admin.query(
      `INSERT INTO core.building (project_id, name, source_system, external_id)
       SELECT p, 'B' || g, 'bim', gen_random_uuid()::text FROM unnest($1::uuid[]) p, generate_series(1, 100) g`,
      [projects],
    );
    await admin.query(
      `INSERT INTO core.level (building_id, name, source_system, external_id)
       SELECT id, 'L01', 'bim', gen_random_uuid()::text FROM core.building WHERE project_id = ANY($1)`,
      [projects],
    );
    await admin.query(
      `INSERT INTO core.zone (project_id, level_id, name, source_system, external_id)
       SELECT b.project_id, l.id, 'Room', 'bim', gen_random_uuid()::text
         FROM core.level l JOIN core.building b ON b.id = l.building_id WHERE b.project_id = ANY($1)`,
      [projects],
    );
    await admin.query(`ANALYZE core.building, core.level, core.zone`);
    const pick = (
      await admin.query<{ project_id: string; building_id: string; level_id: string }>(
        `SELECT b.project_id, b.id AS building_id, l.id AS level_id FROM core.building b JOIN core.level l ON l.building_id = b.id
          WHERE b.project_id = $1 LIMIT 1`,
        [projects[7]],
      )
    ).rows[0]!;
    expect((await admin.query(`SELECT 1 FROM core.zone WHERE project_id = ANY($1)`, [projects])).rowCount).toBe(4000);
    // The literal values are in the text, so the planner sees them (a parameter could get a generic plan).
    const plan = async (sql: string): Promise<string> =>
      (await admin.query<{ 'QUERY PLAN': string }>(`EXPLAIN ${sql}`)).rows.map((r) => r['QUERY PLAN']).join('\n');
    expect(await plan(`SELECT * FROM core.building WHERE project_id = '${pick.project_id}' AND retired_at IS NULL`)).toMatch(/building_live_project_idx/);
    expect(await plan(`SELECT * FROM core.level WHERE building_id = '${pick.building_id}' AND retired_at IS NULL`)).toMatch(/level_live_building_idx/);
    expect(await plan(`SELECT * FROM core.zone WHERE project_id = '${pick.project_id}' AND retired_at IS NULL`)).toMatch(/zone_live_project_level_idx/);
    expect(await plan(`SELECT * FROM core.zone WHERE level_id = '${pick.level_id}' AND retired_at IS NULL`)).toMatch(/zone_live_level_idx/);
    expect(
      await plan(`SELECT * FROM core.zone WHERE project_id = '${pick.project_id}' AND level_id = '${pick.level_id}' AND retired_at IS NULL`),
    ).toMatch(/zone_live_(project_level|level)_idx/);
  });

  it('zones: the worker syncs them by its columns and retires them; the API only reads', async () => {
    const p = await project();
    const b = await one(admin, `INSERT INTO core.building (project_id, name, source_system, external_id) VALUES ($1, 'Tower', 'bim', $2) RETURNING id`, [p, tag()]);
    const l = await one(admin, `INSERT INTO core.level (building_id, name, source_system, external_id) VALUES ($1, 'L01', 'bim', $2) RETURNING id`, [b, tag()]);
    const z = await one(
      worker,
      `INSERT INTO core.zone (project_id, level_id, name, kind, boundary, bim_ref, source_system, external_id)
       VALUES ($1, $2, 'Room 101', 'Office', $3, '{"number":"101"}', 'bim', $4) RETURNING id`,
      [p, l, POLYGON, `m1:${tag()}`],
    );
    // updated_at is stamped by the trigger; the worker cannot choose it, nor created rows' times or identity.
    await admin.query(`UPDATE core.zone SET updated_at = '2026-01-01T00:00:00Z' WHERE id = $1`, [z]);
    await worker.query(`UPDATE core.zone SET name = 'Room 101A', kind = 'Meeting', level_id = NULL, boundary = NULL WHERE id = $1`, [z]);
    expect((await admin.query(`SELECT name, updated_at > now() - interval '1 minute' AS fresh FROM core.zone WHERE id = $1`, [z])).rows).toEqual([
      { name: 'Room 101A', fresh: true },
    ]);
    for (const col of ['updated_at', 'project_id', 'source_system', 'external_id', 'id']) {
      expect(await sqlState(worker.query(`UPDATE core.zone SET ${col} = ${col} WHERE id = $1`, [z])), col).toBe('42501');
    }
    expect(await sqlState(worker.query(`INSERT INTO core.zone (project_id, name, updated_at) VALUES ($1, 'X', now())`, [p]))).toBe('42501');
    expect(await sqlState(worker.query(`INSERT INTO core.zone (project_id, name, retired_at) VALUES ($1, 'X', now())`, [p]))).toBe('42501');
    expect(await sqlState(worker.query(`INSERT INTO core.zone (project_id, name) VALUES ($1, 'No source key')`, [p]))).toBe('42501');
    // A zone that is gone from the model is retired, never deleted.
    await worker.query(`UPDATE core.zone SET retired_at = now() WHERE id = $1`, [z]);
    expect(await sqlState(worker.query(`DELETE FROM core.zone WHERE id = $1`, [z]))).toBe('42501');
    expect(await sqlState(worker.query(`TRUNCATE core.zone CASCADE`))).toBe('42501');

    expect((await api.query(`SELECT name FROM core.zone WHERE id = $1`, [z])).rows).toEqual([{ name: 'Room 101A' }]);
    expect(await sqlState(zone(api, p, null, 'Laydown'))).toBe('42501');
    for (const sql of [`name = 'x'`, `boundary = NULL`, `retired_at = NULL`, `kind = 'x'`, `level_id = NULL`, `bim_ref = NULL`]) {
      expect(await sqlState(api.query(`UPDATE core.zone SET ${sql} WHERE id = $1`, [z])), sql).toBe('42501');
    }
    expect(await sqlState(api.query(`DELETE FROM core.zone WHERE id = $1`, [z]))).toBe('42501');
  });

  it('leaves the linking entity types as they were', async () => {
    const insert = (entityType: string) =>
      admin.query(`INSERT INTO integration.link_todo (source_system, entity_type, external_id, payload) VALUES ('datoms', $1, $2, '{}')`, [
        entityType,
        tag(),
      ]);
    for (const t of ['site', 'asset', 'asset_type', 'status_value']) await insert(t);
    for (const t of ['camera', 'material_status', 'bim_source_project']) expect(await sqlState(insert(t)), t).toBe('23514');
  });

  it('down refuses while the data needs the new rules and changes nothing; then it reverts, and up brings it all back', async () => {
    const fresh = await createTestDatabase();
    const c = new pg.Client({ connectionString: fresh.adminUrl });
    await c.connect();
    const down = () => migrate({ url: fresh.adminUrl, direction: 'down', count: FROM_0028.length, confirmDatabase: fresh.name });
    try {
      const before = await spatialShape(c);
      expect(before).toEqual(AFTER);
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

      // 3. Two live rows of the model with one name, which the old constraints would refuse.
      await c.query(`UPDATE core.building SET source_system = 'bim', external_id = 'm1' WHERE id = $1`, [b2]);
      const twin = await one(c, `INSERT INTO core.building (project_id, name, source_system, external_id) VALUES ($1, 'Tower', 'bim', 'm2') RETURNING id`, [p]);
      expect(await sqlState(down())).toBe('23505');
      expect(await spatialShape(c)).toEqual(before);
      await c.query(`UPDATE core.building SET name = 'Tower 2', source_system = NULL, external_id = NULL WHERE id = $1`, [twin]);

      // 4. A row of a model (source system bim): refused with a message of its own.
      const refusal = (await down().then(
        () => undefined,
        (e: unknown) => e,
      )) as { code?: string; message?: string } | undefined;
      expect(refusal?.code).toBe('23503');
      expect(refusal?.message).toMatch(/buildings, levels or zones of a model exist/);
      // Every refusal left the whole run undone: 0029 is still there too.
      expect(await spatialShape(c)).toEqual(before);
      expect((await c.query(`SELECT to_regclass('bim.model') IS NOT NULL AS there`)).rows[0]).toEqual({ there: true });
      await c.query(`UPDATE core.building SET source_system = NULL, external_id = NULL WHERE id = $1`, [b2]);

      // A shape is stored: the down drops it with its columns, and the building and the level stay. Since 0037 a
      // shape is stored with the model version it was read from, so a model exists and the down of 0029 is lossy:
      // it is accepted here, as in bim.test.ts.
      await c.query(
        `UPDATE core.building SET footprint = $2, footprint_source = 'model', footprint_kind = 'bounding_box', height_m = 12,
                shape_updated_at = now(), shape_source_version_id = $3 WHERE id = $1`,
        [b2, POLYGON, await modelVersion(c, p)],
      );
      await c.query(`UPDATE core.level SET height_m = 3, elevation_m = 4, elevation_source = 'model' WHERE id = $1`, [l2]);

      await c.query(`ALTER DATABASE "${fresh.name}" SET nexus.allow_lossy_down = '0029'`);
      const reverted = await down();
      await c.query(`ALTER DATABASE "${fresh.name}" RESET nexus.allow_lossy_down`);
      expect(reverted.applied).toEqual(FROM_0028);
      expect((await c.query(`SELECT 1 FROM core.building WHERE id = $1 UNION ALL SELECT 1 FROM core.level WHERE id = $2`, [b2, l1])).rowCount).toBe(2);
      // The elevation itself stays. A level also gets one under the old schema: the up marks both 'legacy'.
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
        readIndexes: [],
        entityTypes: AFTER.entityTypes,
        bimSource: [],
        newColumns: [],
        userLinks: 0,
        // The API has its phase 1 grants back; the worker has none.
        writes: [
          'nexus_api INSERT core.building: id project_id name code bim_ref source_system external_id retired_at created_at',
          'nexus_api INSERT core.level: id building_id name elevation_m sort_order bim_ref source_system external_id retired_at',
          'nexus_api INSERT core.zone: id project_id level_id name kind boundary bim_ref source_system external_id retired_at',
          'nexus_api UPDATE core.building: name code bim_ref retired_at',
          'nexus_api UPDATE core.level: name elevation_m sort_order bim_ref retired_at',
          'nexus_api UPDATE core.zone: level_id name kind boundary bim_ref retired_at',
        ],
        wholeTable: ['nexus_api INSERT core.building', 'nexus_api INSERT core.level', 'nexus_api INSERT core.zone'],
        checks: [],
      });
      expect((await c.query(`SELECT 1 FROM pg_trigger WHERE tgname = 'zone_touch'`)).rowCount).toBe(0);
      // The rows are all still there.
      expect((await c.query(`SELECT 1 FROM core.zone WHERE id = ANY($1)`, [[z1, z2]])).rowCount).toBe(2);
      expect(await sqlState(zone(c, p, l2, 'Room 101'))).toBe('23505');

      const up = await migrate({ url: fresh.adminUrl, direction: 'up', appEnv: 'local' });
      expect(up.applied).toEqual(FROM_0028);
      expect(await spatialShape(c)).toEqual(before);
      await zone(c, p, l2, 'Room 101');
      // The columns are back and empty: the old shape is not guessed back. The backfill: an elevation that exists is 'legacy'.
      expect((await c.query(`SELECT footprint, footprint_kind, height_m FROM core.building WHERE id = $1`, [b2])).rows).toEqual([
        { footprint: null, footprint_kind: null, height_m: null },
      ]);
      expect(
        (await c.query(`SELECT id, elevation_m::text, elevation_source, height_m FROM core.level WHERE building_id = $1 ORDER BY elevation_m`, [b])).rows,
      ).toEqual([
        { id: l2, elevation_m: '4.00', elevation_source: 'legacy', height_m: null },
        { id: l1, elevation_m: '7.00', elevation_source: 'legacy', height_m: null },
      ]);
      const l3 = await level(c, b2, 'L01');
      expect((await c.query(`SELECT elevation_source FROM core.level WHERE id = $1`, [l3])).rows).toEqual([{ elevation_source: null }]);

      // db/roles.sql is safe to repeat: a second run leaves the same grants, and takes a wider grant made by hand back.
      await c.query(`GRANT INSERT, UPDATE ON core.zone TO nexus_api`);
      await c.query(`GRANT INSERT ON core.building, core.level TO nexus_api`);
      await c.query(`GRANT UPDATE (elevation_m) ON core.level TO nexus_api`);
      await c.query(`GRANT UPDATE (name, code, bim_ref, retired_at) ON core.building TO nexus_api`);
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
