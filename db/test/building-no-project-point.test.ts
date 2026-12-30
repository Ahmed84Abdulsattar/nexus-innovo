import { randomBytes } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate } from '../src/admin/migrate.js';
import { createTestDatabase, testDatabaseAdminUrl, type TestDatabase } from '../src/testing.js';

/**
 * Migration 0040_building_no_project_point (P2-48c review M1, Q767): `core.building.footprint_missing_reason` may
 * also be `no_project_point`. The up changes no row; the down refuses while a building stores the new reason.
 *
 * The number is 0040 for now; if it changes at the merge, so does the name below.
 */

const FROM_0040 = readdirSync(fileURLToPath(new URL('../migrations/', import.meta.url)))
  .filter((f) => /^\d{4}_.+\.sql$/.test(f))
  .map((f) => f.replace(/\.sql$/, ''))
  .filter((name) => name >= '0040_building_no_project_point')
  .sort();

const sqlState = (p: Promise<unknown>): Promise<string | undefined> =>
  p.then(
    () => undefined,
    (e: { code?: string }) => e.code,
  );
const tag = (): string => randomBytes(4).toString('hex');
const REASON = (reason: string): string =>
  `footprint = NULL, footprint_source = NULL, footprint_kind = NULL, footprint_missing_reason = '${reason}', shape_updated_at = now()`;

describe.skipIf(testDatabaseAdminUrl === undefined)('0040_building_no_project_point (PostgreSQL)', () => {
  let db: TestDatabase;
  let admin: pg.Client;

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
  const setReason = (c: pg.Client, id: string, v: string, reason: string) =>
    sqlState(c.query(`UPDATE core.building SET ${REASON(reason)}, shape_source_version_id = $2 WHERE id = $1`, [id, v]));

  beforeAll(async () => {
    db = await createTestDatabase();
    admin = new pg.Client({ connectionString: db.adminUrl });
    await admin.connect();
  }, 120_000);

  afterAll(async () => {
    await admin?.end();
    await db?.drop();
  });

  it('takes no_project_point, for the administrator and the worker; a word not on the list is still refused', async () => {
    const worker = new pg.Client({ connectionString: db.adminUrl });
    await worker.connect();
    try {
      await worker.query(`SET ROLE "nexus_worker"`);
      for (const c of [admin, worker]) {
        const p = await project(admin);
        const b = await building(admin, p);
        const v = await version(admin, p);
        expect(await setReason(c, b, v, 'no_project_point')).toBeUndefined();
        expect(await setReason(c, b, v, 'too_far_from_project')).toBeUndefined();
        expect(await setReason(c, b, v, 'no_project')).toBe('23514');
        expect(await setReason(c, b, v, 'not_read_yet')).toBe('23514');
      }
    } finally {
      await worker.end();
    }
  });

  it('down refuses while a building stores no_project_point and changes no row; cleared, down and up run', async () => {
    const fresh = await createTestDatabase();
    const c = new pg.Client({ connectionString: fresh.adminUrl });
    await c.connect();
    const down = () => migrate({ url: fresh.adminUrl, direction: 'down', count: FROM_0040.length, confirmDatabase: fresh.name });
    const up = () => migrate({ url: fresh.adminUrl, direction: 'up', appEnv: 'local' });
    try {
      const p = await project(c);
      const v = await version(c, p);
      const b = await building(c, p);
      expect(await setReason(c, b, v, 'no_project_point')).toBeUndefined();
      // node-pg-migrate rolls back and rethrows the driver's own error, so its SQLSTATE comes through.
      await expect(down()).rejects.toMatchObject({
        code: '55000',
        message: expect.stringMatching(/building_no_project_point down: 1 building\(s\)/),
      });
      expect((await c.query(`SELECT footprint_missing_reason FROM core.building WHERE id = $1`, [b])).rows).toEqual([
        { footprint_missing_reason: 'no_project_point' },
      ]);

      // The operator clears the reason (the row stays), and the down runs: the old check refuses the word again.
      await c.query(`UPDATE core.building SET footprint_missing_reason = 'outline_not_readable' WHERE id = $1`, [b]);
      expect((await down()).applied).toEqual(FROM_0040);
      expect(await setReason(c, b, v, 'no_project_point')).toBe('23514');
      expect(await setReason(c, b, v, 'too_far_from_project')).toBeUndefined();

      expect((await up()).applied).toEqual(FROM_0040);
      expect(await setReason(c, b, v, 'no_project_point')).toBeUndefined();
    } finally {
      await c.end();
      await fresh.drop();
    }
  }, 240_000);
});
