import { randomBytes } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate } from '../src/admin/migrate.js';
import { createTestDatabase, testDatabaseAdminUrl, type TestDatabase } from '../src/testing.js';

/**
 * Migration 0016_events_read_api (D21-04a, D21-04b; Q88 answered by Ahmed 2026-12-04): the deploy-only setting
 * events.bell_categories, the 0011 guard refusing it to every member of nexus_api (also an Entra login), and the
 * time index of the event lists.
 */

/** 0016 and every migration after it: the down test reverts them all, so a later migration does not break it. */
const FROM_0016 = readdirSync(fileURLToPath(new URL('../migrations/', import.meta.url)))
  .filter((f) => /^\d{4}_.+\.sql$/.test(f))
  .map((f) => f.replace(/\.sql$/, ''))
  .filter((name) => name >= '0016_events_read_api')
  .sort();

const KEY = 'events.bell_categories';

const sqlState = (p: Promise<unknown>): Promise<string | undefined> =>
  p.then(
    () => undefined,
    (e: { code?: string }) => e.code,
  );

describe.skipIf(testDatabaseAdminUrl === undefined)('0016_events_read_api (PostgreSQL)', () => {
  let db: TestDatabase;
  let admin: pg.Client;
  const entraApi = `nexus_test_bell_${randomBytes(4).toString('hex')}`; // member of nexus_api, like the Azure login

  const as = async <T>(role: string, fn: (c: pg.Client) => Promise<T>): Promise<T> => {
    const c = new pg.Client({ connectionString: db.adminUrl });
    await c.connect();
    try {
      await c.query(`SET ROLE "${role}"`);
      return await fn(c);
    } finally {
      await c.end();
    }
  };

  beforeAll(async () => {
    db = await createTestDatabase();
    admin = new pg.Client({ connectionString: db.adminUrl });
    await admin.connect();
    await admin.query(`CREATE ROLE "${entraApi}" LOGIN IN ROLE nexus_api`);
  });
  afterAll(async () => {
    await admin?.query(`DROP OWNED BY "${entraApi}"`).catch(() => undefined);
    await admin?.end();
    await db?.drop();
    const cleanup = new pg.Client({ connectionString: testDatabaseAdminUrl });
    await cleanup.connect();
    try {
      await cleanup.query(`DROP ROLE IF EXISTS "${entraApi}"`).catch(() => undefined);
    } finally {
      await cleanup.end();
    }
  });

  it('seeds fault, violation and maintenance (Q88)', async () => {
    const r = await admin.query(`SELECT value, description FROM core.setting WHERE key = $1`, [KEY]);
    expect(r.rows[0].value).toEqual(['fault', 'violation', 'maintenance']);
    expect(r.rows[0].description).toMatch(/Q88/);
  });

  it.each(['nexus_api', 'entra'])('the 0011 guard refuses it to %s (update, insert, any value)', async (who) => {
    const role = who === 'nexus_api' ? 'nexus_api' : entraApi;
    await as(role, async (c) => {
      for (const value of ['["activity"]', '["fault","violation","maintenance","activity"]', '[]', '5']) {
        expect(await sqlState(c.query(`UPDATE core.setting SET value = $2::jsonb WHERE key = $1`, [KEY, value])), value).toBe(
          '42501',
        );
      }
      expect(await sqlState(c.query(`INSERT INTO core.setting (key, value) VALUES ($1, '["activity"]')`, [` ${KEY.toUpperCase()} `]))).toBe(
        '42501',
      );
      await expect(c.query(`UPDATE core.setting SET value = '["activity"]' WHERE key = $1`, [KEY])).rejects.toThrow(
        /"events.bell_categories" is deploy-only/,
      );
    });
    const r = await admin.query(`SELECT value FROM core.setting WHERE key = $1`, [KEY]);
    expect(r.rows[0].value).toEqual(['fault', 'violation', 'maintenance']);
  });

  it('adds the time index on events.event and on every partition', async () => {
    const r = await admin.query(`
      SELECT (SELECT pg_get_indexdef('events.event_time_idx'::regclass)) AS def,
             (SELECT count(*)::int FROM pg_partition_tree('events.event_time_idx'::regclass) WHERE isleaf) AS leaves,
             (SELECT count(*)::int FROM pg_partition_tree('events.event'::regclass) WHERE isleaf) AS partitions`);
    expect(r.rows[0].def).toMatch(/ON ONLY events\.event USING btree \(occurred_at, id\)/);
    expect(r.rows[0].leaves).toBe(r.rows[0].partitions);
    expect(r.rows[0].partitions).toBeGreaterThan(0);
  });

  it('down removes the setting and the index; up puts them back', async () => {
    const fresh = await createTestDatabase();
    const c = new pg.Client({ connectionString: fresh.adminUrl });
    const value = async (): Promise<unknown> =>
      (await c.query(`SELECT value FROM core.setting WHERE key = $1`, [KEY])).rows[0]?.value ?? null;
    const index = async (): Promise<boolean> =>
      (await c.query(`SELECT to_regclass('events.event_time_idx') IS NOT NULL AS x`)).rows[0].x;
    try {
      await c.connect();
      expect(await value()).toEqual(['fault', 'violation', 'maintenance']);
      expect(await index()).toBe(true);
      const down = await migrate({
        url: fresh.adminUrl,
        direction: 'down',
        count: FROM_0016.length,
        confirmDatabase: fresh.name,
      });
      expect([...down.applied].sort()).toEqual(FROM_0016);
      expect(await value()).toBeNull();
      expect(await index()).toBe(false);
      const up = await migrate({ url: fresh.adminUrl, direction: 'up', appEnv: 'local' });
      expect(up.applied).toEqual(FROM_0016);
      expect(await value()).toEqual(['fault', 'violation', 'maintenance']);
      expect(await index()).toBe(true);
    } finally {
      await c.end();
      await fresh.drop();
    }
  });
});
