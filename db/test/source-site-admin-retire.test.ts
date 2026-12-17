import { randomBytes } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate } from '../src/admin/migrate.js';
import { createTestDatabase, testDatabaseAdminUrl, type TestDatabase } from '../src/testing.js';

/**
 * Migration 0023_source_site_admin_retire (D21-06j, Q123): nexus_api may set retired_at on a site record and on its link
 * in force, and nothing else. In Azure the API logs in as a MEMBER of nexus_api, so both are tried.
 */

/** 0023 and every migration after it: the down test reverts them all, so a later migration does not break it. */
const FROM_0023 = readdirSync(fileURLToPath(new URL('../migrations/', import.meta.url)))
  .filter((f) => /^\d{4}_.+\.sql$/.test(f))
  .map((f) => f.replace(/\.sql$/, ''))
  .filter((name) => name >= '0023_source_site_admin_retire')
  .sort();

const sqlState = (p: Promise<unknown>): Promise<string | undefined> =>
  p.then(
    () => undefined,
    (e: { code?: string }) => e.code,
  );

describe.skipIf(testDatabaseAdminUrl === undefined)('0023_source_site_admin_retire (PostgreSQL)', () => {
  let db: TestDatabase;
  let admin: pg.Client;
  const entraApi = `nexus_test_sr_${randomBytes(4).toString('hex')}`;
  const OLD = '2020-01-01T00:00:00Z';

  const connect = async <T>(who: string, fn: (c: pg.Client) => Promise<T>): Promise<T> => {
    const url = new URL(db.adminUrl);
    if (who === 'entra') {
      url.username = entraApi;
      url.password = '';
    }
    const c = new pg.Client({ connectionString: url.toString() });
    await c.connect();
    try {
      if (who !== 'entra') await c.query(`SET ROLE "${who}"`);
      return await fn(c);
    } finally {
      await c.end();
    }
  };
  /** A site record with a worker link of a new project; returns the site id used for both. */
  const site = async (o: { link?: 'active' | 'unlinked' } = {}): Promise<string> => {
    const id = `r-${randomBytes(4).toString('hex')}`;
    await admin.query(
      `INSERT INTO core.source_site (source_system, external_id, name, first_seen_at, last_seen_at) VALUES ('datoms', $1, 'S', now(), now())`,
      [id],
    );
    if (o.link) {
      await admin.query(
        `WITH p AS (INSERT INTO core.project (name) VALUES ($1) RETURNING id)
         INSERT INTO core.project_source (project_id, source_system, external_id, link_method, unlinked_at)
         SELECT id, 'datoms', $1, 'auto_name', CASE WHEN $2 THEN now() END FROM p`,
        [id, o.link === 'unlinked'],
      );
    }
    return id;
  };
  const retiredAt = async (table: string, id: string): Promise<Date | null> =>
    (await admin.query<{ r: Date | null }>(`SELECT retired_at AS r FROM ${table} WHERE external_id = $1`, [id])).rows[0]!.r;
  const set = (c: pg.Client, table: string, value: string, id: string) =>
    c.query(`UPDATE ${table} SET retired_at = ${value} WHERE external_id = $1`, [id]);

  beforeAll(async () => {
    db = await createTestDatabase();
    admin = new pg.Client({ connectionString: db.adminUrl });
    await admin.connect();
    await admin.query(`CREATE ROLE "${entraApi}" LOGIN IN ROLE nexus_api`);
  }, 120_000);
  afterAll(async () => {
    await admin?.query(`DROP ROLE IF EXISTS "${entraApi}"`);
    await admin?.end();
    await db?.drop();
  });

  it('grants the API one column on each table, and no DELETE', async () => {
    const { rows } = await admin.query<{ t: string; cols: string[]; del: boolean }>(
      `SELECT t, has_table_privilege('nexus_api', t, 'DELETE') AS del,
              (SELECT array_agg(attname::text ORDER BY attname) FROM pg_attribute
                WHERE attrelid = t::regclass AND attnum > 0 AND NOT attisdropped
                  AND has_column_privilege('nexus_api', attrelid, attname, 'UPDATE')) AS cols
         FROM unnest(ARRAY['core.project_source', 'core.source_site']) AS t ORDER BY t`,
    );
    expect(rows).toEqual([
      { t: 'core.project_source', del: false, cols: ['feeds_fields', 'retired_at', 'unlink_reason', 'unlinked_at', 'unlinked_by'] },
      { t: 'core.source_site', del: false, cols: ['retired_at'] },
    ]);
  });

  it.each(['nexus_api', 'entra'])('%s retires a record, then its link; both are stamped now(), whatever it sends', async (who) => {
    const id = await site({ link: 'active' });
    await connect(who, async (c) => {
      await set(c, 'core.source_site', `'${OLD}'`, id);
      await set(c, 'core.project_source', `'${OLD}'`, id);
    });
    for (const table of ['core.source_site', 'core.project_source']) {
      expect(Math.abs((await retiredAt(table, id))!.getTime() - Date.now()), table).toBeLessThan(60_000);
    }
  });

  it.each(['nexus_api', 'entra'])('%s never clears or moves a set retired_at (42501)', async (who) => {
    const id = await site({ link: 'active' });
    for (const table of ['core.source_site', 'core.project_source']) await set(admin, table, `'${OLD}'`, id);
    await connect(who, async (c) => {
      for (const table of ['core.source_site', 'core.project_source']) {
        expect(await sqlState(set(c, table, 'NULL', id)), table).toBe('42501');
        expect(await sqlState(set(c, table, 'now()', id)), table).toBe('42501');
      }
    });
    expect((await retiredAt('core.source_site', id))!.toISOString()).toBe(new Date(OLD).toISOString());
  });

  it.each(['nexus_api', 'entra'])('%s retires no link of a live site, of a site without a record, or that is unlinked (42501)', async (who) => {
    const live = await site({ link: 'active' });
    const unlinked = await site({ link: 'unlinked' });
    await set(admin, 'core.source_site', 'now()', unlinked);
    const noRecord = await site({ link: 'active' });
    await admin.query(`DELETE FROM core.source_site WHERE external_id = $1`, [noRecord]);
    await connect(who, async (c) => {
      for (const id of [live, unlinked, noRecord]) {
        expect(await sqlState(set(c, 'core.project_source', 'now()', id))).toBe('42501');
      }
      // The unlink path of the API still works: it never touches retired_at.
      await c.query(`UPDATE core.project_source SET unlinked_at = now(), feeds_fields = false WHERE external_id = $1`, [live]);
    });
  });

  it('leaves the worker as it was: it retires, brings back and moves both', async () => {
    const id = await site({ link: 'active' });
    await connect('nexus_worker', async (c) => {
      for (const table of ['core.project_source', 'core.source_site']) {
        await set(c, table, `'${OLD}'`, id);
        await set(c, table, 'NULL', id);
      }
    });
    expect(await retiredAt('core.source_site', id)).toBeNull();
  });

  it('down takes the grants, the triggers and the function away; up brings them back', async () => {
    const fresh = await createTestDatabase();
    const c = new pg.Client({ connectionString: fresh.adminUrl });
    await c.connect();
    const state = async () =>
      (
        await c.query(
          `SELECT has_column_privilege('nexus_api', 'core.source_site', 'retired_at', 'UPDATE') AS site,
                  has_column_privilege('nexus_api', 'core.project_source', 'retired_at', 'UPDATE') AS link,
                  has_column_privilege('nexus_api', 'core.project_source', 'unlinked_at', 'UPDATE') AS unlink,
                  to_regproc('core.api_site_retire_guard') IS NOT NULL AS fn,
                  (SELECT count(*)::int FROM pg_trigger WHERE tgname LIKE '%_api_retire') AS triggers`,
        )
      ).rows[0] as unknown;
    try {
      const up = { site: true, link: true, unlink: true, fn: true, triggers: 2 };
      expect(await state()).toEqual(up);
      await migrate({ url: fresh.adminUrl, direction: 'down', count: FROM_0023.length, confirmDatabase: fresh.name });
      expect(await state()).toEqual({ site: false, link: false, unlink: true, fn: false, triggers: 0 });
      await migrate({ url: fresh.adminUrl, direction: 'up', appEnv: 'local' });
      expect(await state()).toEqual(up);
    } finally {
      await c.end();
      await fresh.drop();
    }
  }, 120_000);
});
