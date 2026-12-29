import { randomBytes } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate } from '../src/admin/migrate.js';
import { createTestDatabase, testDatabaseAdminUrl, type TestDatabase } from '../src/testing.js';

/**
 * Migration 0034_zone_boundary (P2-51; P2-31 review N4, Q539): a zone's boundary is NULL or a GeoJSON Polygon or
 * MultiPolygon with exactly "type" and "coordinates", at most 64 KB. The up changes no row and refuses while a
 * boundary of another shape is stored; the down drops the check.
 */

/** 0034 and every migration after it: the down test reverts them all, so a later migration does not break it. */
const FROM_0034 = readdirSync(fileURLToPath(new URL('../migrations/', import.meta.url)))
  .filter((f) => /^\d{4}_.+\.sql$/.test(f))
  .map((f) => f.replace(/\.sql$/, ''))
  .filter((name) => name >= '0034_zone_boundary')
  .sort();

const sqlState = (p: Promise<unknown>): Promise<string | undefined> =>
  p.then(
    () => undefined,
    (e: { code?: string }) => e.code,
  );
const tag = (): string => randomBytes(4).toString('hex');

const RING = [
  [55.1, 25.1],
  [55.2, 25.1],
  [55.2, 25.2],
  [55.1, 25.1],
];
const POLYGON = { type: 'Polygon', coordinates: [RING] };
const MULTI = { type: 'MultiPolygon', coordinates: [[RING], [RING]] };

/** Values the check refuses, each with what is wrong. */
const REFUSED: [what: string, value: unknown][] = [
  ['a text', 'Polygon'],
  ['a number', 7],
  ['an array', [RING]],
  ['an empty object', {}],
  ['a Point', { type: 'Point', coordinates: [55.1, 25.1] }],
  ['a LineString', { type: 'LineString', coordinates: RING }],
  ['a Feature around a polygon', { type: 'Feature', geometry: POLYGON, properties: {} }],
  ['a GeometryCollection', { type: 'GeometryCollection', geometries: [POLYGON] }],
  ['a polygon with a crs member', { ...POLYGON, crs: { type: 'name', properties: { name: 'EPSG:3997' } } }],
  ['a polygon with a bbox member', { ...POLYGON, bbox: [55.1, 25.1, 55.2, 25.2] }],
  ['a polygon with another member', { ...POLYGON, token: 'x' }],
  ['no coordinates', { type: 'Polygon' }],
  ['coordinates that are an object', { type: 'Polygon', coordinates: {} }],
  ['coordinates that are a text', { type: 'Polygon', coordinates: 'x' }],
  ['a type that is not a text', { type: 7, coordinates: [RING] }],
  ['a type in another case', { type: 'polygon', coordinates: [RING] }],
  ['no type', { coordinates: [RING] }],
  [
    'more than 64 KB',
    { type: 'Polygon', coordinates: [Array.from({ length: 6000 }, (_, i) => [55 + i / 1e6, 25.123456])] },
  ],
];

describe.skipIf(testDatabaseAdminUrl === undefined)('0034_zone_boundary (PostgreSQL)', () => {
  let db: TestDatabase;
  let admin: pg.Client;
  let worker: pg.Client;
  let project: string;

  const insertZone = (c: pg.Client, boundary: unknown, bim = false): Promise<pg.QueryResult<{ id: string }>> =>
    c.query<{ id: string }>(
      `INSERT INTO core.zone (project_id, name, boundary, source_system, external_id)
       VALUES ($1, $2, $3::jsonb, $4, $5) RETURNING id`,
      [project, `Z ${tag()}`, boundary === null ? null : JSON.stringify(boundary), bim ? 'bim' : null, bim ? `room-${tag()}` : null],
    );

  beforeAll(async () => {
    db = await createTestDatabase();
    admin = new pg.Client({ connectionString: db.adminUrl });
    await admin.connect();
    worker = new pg.Client({ connectionString: db.adminUrl });
    await worker.connect();
    await worker.query(`SET ROLE "nexus_worker"`);
    project = (
      await admin.query<{ id: string }>(`INSERT INTO core.project (name) VALUES ($1) RETURNING id`, [`P ${tag()}`])
    ).rows[0]!.id;
  }, 120_000);

  afterAll(async () => {
    await worker?.end();
    await admin?.end();
    await db?.drop();
  });

  it('the check is there, validated', async () => {
    const rows = (
      await admin.query(
        `SELECT conname, convalidated FROM pg_constraint
          WHERE conrelid = 'core.zone'::regclass AND contype = 'c' AND conname = 'zone_boundary_chk'`,
      )
    ).rows;
    expect(rows).toEqual([{ conname: 'zone_boundary_chk', convalidated: true }]);
  });

  it('the index of a model\'s zones is there, on the rows of the model only', async () => {
    const rows = (await admin.query(`SELECT indexdef FROM pg_indexes WHERE schemaname = 'core' AND indexname = 'zone_bim_model_idx'`)).rows;
    expect(rows).toHaveLength(1);
    expect(rows[0].indexdef).toMatch(/\(bim_ref ->> 'modelId'::text\)+ WHERE \(source_system = 'bim'::text\)$/);
  });

  it('takes no boundary, a Polygon and a MultiPolygon, as stored', async () => {
    for (const boundary of [null, POLYGON, MULTI]) {
      const id = (await insertZone(admin, boundary)).rows[0]!.id;
      const stored = (await admin.query(`SELECT boundary FROM core.zone WHERE id = $1`, [id])).rows[0].boundary;
      expect(stored).toEqual(boundary);
    }
    // 60 KB of a real outline is within the size.
    const large = { type: 'Polygon', coordinates: [Array.from({ length: 2500 }, (_, i) => [55 + i / 1e6, 25.123456])] };
    expect(JSON.stringify(large).length).toBeLessThan(65_536);
    expect(await sqlState(insertZone(admin, large))).toBeUndefined();
  });

  it.each(REFUSED)('refuses %s, on insert and on update, for the administrator and for the worker', async (_what, value) => {
    expect(await sqlState(insertZone(admin, value))).toBe('23514');
    const id = (await insertZone(admin, POLYGON)).rows[0]!.id;
    expect(await sqlState(admin.query(`UPDATE core.zone SET boundary = $2::jsonb WHERE id = $1`, [id, JSON.stringify(value)]))).toBe('23514');
    expect((await admin.query(`SELECT boundary FROM core.zone WHERE id = $1`, [id])).rows[0].boundary).toEqual(POLYGON);
    // The worker writes the zones of the model; the check holds for it too.
    expect(await sqlState(insertZone(worker, value, true))).toBe('23514');
  });

  it('the worker stores a clean boundary on a zone of the model', async () => {
    const id = (await insertZone(worker, MULTI, true)).rows[0]!.id;
    expect(await sqlState(worker.query(`UPDATE core.zone SET boundary = NULL WHERE id = $1`, [id]))).toBeUndefined();
    expect(await sqlState(worker.query(`UPDATE core.zone SET boundary = $2::jsonb WHERE id = $1`, [id, JSON.stringify(POLYGON)]))).toBeUndefined();
  });

  it('down drops the check and changes no row; up refuses while a boundary of another shape is stored, and changes no row', async () => {
    const fresh = await createTestDatabase();
    const c = new pg.Client({ connectionString: fresh.adminUrl });
    await c.connect();
    const down = () => migrate({ url: fresh.adminUrl, direction: 'down', count: FROM_0034.length, confirmDatabase: fresh.name });
    const up = () => migrate({ url: fresh.adminUrl, direction: 'up', appEnv: 'local' });
    const has = async (): Promise<number | null> =>
      (await c.query(`SELECT 1 FROM pg_constraint WHERE conrelid = 'core.zone'::regclass AND conname = 'zone_boundary_chk'`)).rowCount;
    const hasIndex = async (): Promise<number | null> =>
      (await c.query(`SELECT 1 FROM pg_indexes WHERE schemaname = 'core' AND indexname = 'zone_bim_model_idx'`)).rowCount;
    try {
      const p = (await c.query<{ id: string }>(`INSERT INTO core.project (name) VALUES ($1) RETURNING id`, [`P ${tag()}`])).rows[0]!.id;
      const good = (
        await c.query<{ id: string }>(`INSERT INTO core.zone (project_id, name, boundary) VALUES ($1, 'Good', $2::jsonb) RETURNING id`, [p, JSON.stringify(POLYGON)])
      ).rows[0]!.id;
      expect(await has()).toBe(1);

      expect((await down()).applied).toEqual(FROM_0034);
      expect(await has()).toBe(0);
      expect(await hasIndex()).toBe(0);
      expect((await c.query(`SELECT boundary FROM core.zone WHERE id = $1`, [good])).rows[0].boundary).toEqual(POLYGON);

      // Without the check a boundary of another shape can be stored.
      const POINT = { type: 'Point', coordinates: [55.1, 25.1] };
      const bad = (
        await c.query<{ id: string }>(`INSERT INTO core.zone (project_id, name, boundary) VALUES ($1, 'Bad', $2::jsonb) RETURNING id`, [p, JSON.stringify(POINT)])
      ).rows[0]!.id;
      await expect(up()).rejects.toThrow(/zone_boundary up: 1 zone\(s\)/);
      // Nothing was changed: the row is as it was, and the check is not there.
      expect((await c.query(`SELECT boundary FROM core.zone WHERE id = $1`, [bad])).rows[0].boundary).toEqual(POINT);
      expect(await has()).toBe(0);

      // An operator sets it to "no outline" (the row stays), and the up runs.
      await c.query(`UPDATE core.zone SET boundary = NULL WHERE id = $1`, [bad]);
      expect((await up()).applied).toEqual(FROM_0034);
      expect(await has()).toBe(1);
      expect(await hasIndex()).toBe(1);
      expect((await c.query(`SELECT boundary FROM core.zone WHERE id = $1`, [good])).rows[0].boundary).toEqual(POLYGON);
    } finally {
      await c.end();
      await fresh.drop();
    }
  }, 240_000);
});
