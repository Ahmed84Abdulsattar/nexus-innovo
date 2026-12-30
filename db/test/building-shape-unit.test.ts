import { randomBytes } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate } from '../src/admin/migrate.js';
import { createTestDatabase, testDatabaseAdminUrl, type TestDatabase } from '../src/testing.js';

/**
 * Migration 0037_building_shape_unit (P2-48b; the P2-48a review note in docs/sprints/P2.md): the shape of a building
 * is one written unit. The time and the version are set together, and an outline or a reason exactly when they are.
 * The up changes no row and refuses while a building breaks the rule; the down drops the check.
 *
 * The number is 0037 for now (P2-50b takes 0036); if it changes at the merge, so does the name below.
 */

/** 0037 and every migration after it: the down test reverts them all, so a later migration does not break it. */
const FROM_0037 = readdirSync(fileURLToPath(new URL('../migrations/', import.meta.url)))
  .filter((f) => /^\d{4}_.+\.sql$/.test(f))
  .map((f) => f.replace(/\.sql$/, ''))
  .filter((name) => name >= '0037_building_shape_unit')
  .sort();

const sqlState = (p: Promise<unknown>): Promise<string | undefined> =>
  p.then(
    () => undefined,
    (e: { code?: string }) => e.code,
  );
const tag = (): string => randomBytes(4).toString('hex');

const POLYGON = '{"type":"Polygon","coordinates":[[[55.1,25.1],[55.2,25.1],[55.2,25.2],[55.1,25.1]]]}';
const OUTLINE = `footprint = '${POLYGON}', footprint_source = 'model', footprint_kind = 'outline', footprint_missing_reason = NULL`;
const REASON = `footprint = NULL, footprint_source = NULL, footprint_kind = NULL, footprint_missing_reason = 'no_georeference'`;
const NOTHING = `footprint = NULL, footprint_source = NULL, footprint_kind = NULL, footprint_missing_reason = NULL`;

describe.skipIf(testDatabaseAdminUrl === undefined)('0037_building_shape_unit (PostgreSQL)', () => {
  let db: TestDatabase;
  let admin: pg.Client;
  let worker: pg.Client;

  const one = async (c: pg.Client, sql: string, params: unknown[] = []): Promise<string> =>
    (await c.query<{ id: string }>(sql, params)).rows[0]!.id;
  const project = (c: pg.Client) => one(c, `INSERT INTO core.project (name) VALUES ($1) RETURNING id`, [`P ${tag()}`]);
  const building = (c: pg.Client, projectId: string) =>
    one(c, `INSERT INTO core.building (project_id, name, source_system, external_id) VALUES ($1, $2, 'bim', $3) RETURNING id`, [
      projectId,
      `B ${tag()}`,
      `file-${tag()}`,
    ]);
  const version = async (c: pg.Client, projectId: string): Promise<string> => {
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
    worker = new pg.Client({ connectionString: db.adminUrl });
    await worker.connect();
    await worker.query(`SET ROLE "nexus_worker"`);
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
          WHERE conrelid = 'core.building'::regclass AND contype = 'c' AND conname = 'building_shape_unit_chk'`,
      )
    ).rows;
    expect(rows).toEqual([{ conname: 'building_shape_unit_chk', convalidated: true }]);
  });

  it('takes a building never written, a unit with an outline and a unit with a reason, for the administrator and the worker', async () => {
    for (const c of [admin, worker]) {
      const p = await project(admin);
      const b = await building(c, p);
      const v = await version(admin, p);
      const set = (sql: string) => sqlState(c.query(`UPDATE core.building SET ${sql} WHERE id = $1`, [b]));
      const unit = `, shape_updated_at = now(), shape_source_version_id = '${v}'`;
      // Never written: nothing at all, also with no height.
      expect(await set(`${NOTHING}, shape_updated_at = NULL, shape_source_version_id = NULL`)).toBeUndefined();
      expect(await set(`${OUTLINE}, height_m = 12${unit}`)).toBeUndefined();
      expect(await set(`${REASON}${unit}`)).toBeUndefined();
      // The height is not tied in: the worker writes it only in a unit, and a unit with no height is a unit.
      expect(await set(`height_m = NULL`)).toBeUndefined();
    }
  });

  it('refuses what is not one written unit, on insert and on update, for the administrator and the worker', async () => {
    for (const c of [admin, worker]) {
      const p = await project(admin);
      const b = await building(c, p);
      const v = await version(admin, p);
      const set = (sql: string) => sqlState(c.query(`UPDATE core.building SET ${sql} WHERE id = $1`, [b]));
      for (const [what, sql] of [
        ['an outline with no time and no version', OUTLINE],
        ['a reason with no time and no version', REASON],
        ['an outline with a time and no version', `${OUTLINE}, shape_updated_at = now()`],
        ['an outline with a version and no time', `${OUTLINE}, shape_source_version_id = '${v}'`],
        ['a time and a version with no outline and no reason', `${NOTHING}, shape_updated_at = now(), shape_source_version_id = '${v}'`],
        ['a time alone', `shape_updated_at = now()`],
        ['a version alone', `shape_source_version_id = '${v}'`],
      ] as const) {
        expect(await set(sql), what).toBe('23514');
      }
      expect(
        await sqlState(
          c.query(
            `INSERT INTO core.building (project_id, name, source_system, external_id, footprint_missing_reason)
             VALUES ($1, $2, 'bim', $3, 'no_georeference')`,
            [p, `B ${tag()}`, `file-${tag()}`],
          ),
        ),
      ).toBe(c === admin ? '23514' : '42501');
      // Nothing changed.
      expect(
        (await admin.query(`SELECT footprint, footprint_missing_reason, shape_updated_at, shape_source_version_id FROM core.building WHERE id = $1`, [b]))
          .rows,
      ).toEqual([{ footprint: null, footprint_missing_reason: null, shape_updated_at: null, shape_source_version_id: null }]);
    }
  });

  it('down drops the check and changes no row; up refuses while a building is not one written unit, and changes no row', async () => {
    const fresh = await createTestDatabase();
    const c = new pg.Client({ connectionString: fresh.adminUrl });
    await c.connect();
    const down = () => migrate({ url: fresh.adminUrl, direction: 'down', count: FROM_0037.length, confirmDatabase: fresh.name });
    const up = () => migrate({ url: fresh.adminUrl, direction: 'up', appEnv: 'local' });
    const has = async (): Promise<number | null> =>
      (await c.query(`SELECT 1 FROM pg_constraint WHERE conrelid = 'core.building'::regclass AND conname = 'building_shape_unit_chk'`)).rowCount;
    try {
      const p = await project(c);
      const v = await version(c, p);
      const good = await building(c, p);
      await c.query(`UPDATE core.building SET ${OUTLINE}, height_m = 9, shape_updated_at = now(), shape_source_version_id = $2 WHERE id = $1`, [good, v]);
      const shape = async (id: string) =>
        (await c.query(`SELECT footprint IS NOT NULL AS outline, footprint_missing_reason, height_m::text, shape_source_version_id FROM core.building WHERE id = $1`, [id])).rows;
      const goodBefore = await shape(good);
      expect(await has()).toBe(1);

      expect((await down()).applied).toEqual(FROM_0037);
      expect(await has()).toBe(0);
      expect(await shape(good)).toEqual(goodBefore);

      // Without the check a reason with no version can be stored.
      const bad = await building(c, p);
      await c.query(`UPDATE core.building SET ${REASON} WHERE id = $1`, [bad]);
      await expect(up()).rejects.toThrow(/building_shape_unit up: 1 building\(s\)/);
      // Nothing was changed: the row is as it was, and the check is not there.
      expect((await c.query(`SELECT footprint_missing_reason FROM core.building WHERE id = $1`, [bad])).rows).toEqual([
        { footprint_missing_reason: 'no_georeference' },
      ]);
      expect(await has()).toBe(0);

      // An operator puts the row right (it stays), and the up runs.
      await c.query(`UPDATE core.building SET footprint_missing_reason = NULL WHERE id = $1`, [bad]);
      expect((await up()).applied).toEqual(FROM_0037);
      expect(await has()).toBe(1);
      expect(await shape(good)).toEqual(goodBefore);
    } finally {
      await c.end();
      await fresh.drop();
    }
  }, 240_000);
});
