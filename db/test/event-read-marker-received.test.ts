import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate } from '../src/admin/migrate.js';
import { createTestDatabase, testDatabaseAdminUrl, type TestDatabase } from '../src/testing.js';

/**
 * Migration 0018_event_read_marker_received (D21-04h; Q89 answered by Ahmed 2026-12-07): "mark all read" markers are
 * compared with events.event.received_at, so the unread reads get an index on it, on the parent and every partition;
 * and the category filter gets an index (security review L5).
 */

/** 0018 and every migration after it: the down test reverts them all, so a later migration does not break it. */
const FROM_0018 = readdirSync(fileURLToPath(new URL('../migrations/', import.meta.url)))
  .filter((f) => /^\d{4}_.+\.sql$/.test(f))
  .map((f) => f.replace(/\.sql$/, ''))
  .filter((name) => name >= '0018_event_read_marker_received')
  .sort();

describe.skipIf(testDatabaseAdminUrl === undefined)('0018_event_read_marker_received (PostgreSQL)', () => {
  let db: TestDatabase;
  let admin: pg.Client;

  beforeAll(async () => {
    db = await createTestDatabase();
    admin = new pg.Client({ connectionString: db.adminUrl });
    await admin.connect();
  });
  afterAll(async () => {
    await admin?.end();
    await db?.drop();
  });

  it('adds the received_at and category indexes on events.event and on every partition, present and future', async () => {
    await admin.query(`SELECT core.create_range_partitions('events.event', 'month', current_date + 400, 1)`);
    const r = await admin.query(`
      SELECT (SELECT pg_get_indexdef('events.event_received_idx'::regclass)) AS def,
             (SELECT count(*)::int FROM pg_partition_tree('events.event_received_idx'::regclass) WHERE isleaf) AS leaves,
             (SELECT count(*)::int FROM pg_partition_tree('events.event'::regclass) WHERE isleaf) AS partitions`);
    expect(r.rows[0].def).toMatch(/ON ONLY events\.event USING btree \(received_at\)/);
    expect(r.rows[0].leaves).toBe(r.rows[0].partitions);
    expect(r.rows[0].partitions).toBeGreaterThan(1);
    const c = await admin.query(`
      SELECT (SELECT pg_get_indexdef('events.event_category_time_idx'::regclass)) AS def,
             (SELECT count(*)::int FROM pg_partition_tree('events.event_category_time_idx'::regclass) WHERE isleaf) AS leaves`);
    expect(c.rows[0].def).toMatch(/ON ONLY events\.event USING btree \(category, occurred_at, id\)/);
    expect(c.rows[0].leaves).toBe(r.rows[0].partitions);
  });

  it('down removes both indexes; up puts them back', async () => {
    const fresh = await createTestDatabase();
    const c = new pg.Client({ connectionString: fresh.adminUrl });
    const index = async (): Promise<boolean> =>
      (
        await c.query(
          `SELECT to_regclass('events.event_received_idx') IS NOT NULL
                  AND to_regclass('events.event_category_time_idx') IS NOT NULL AS x`,
        )
      ).rows[0].x;
    try {
      await c.connect();
      expect(await index()).toBe(true);
      const down = await migrate({
        url: fresh.adminUrl,
        direction: 'down',
        count: FROM_0018.length,
        confirmDatabase: fresh.name,
      });
      expect([...down.applied].sort()).toEqual(FROM_0018);
      expect(await index()).toBe(false);
      const up = await migrate({ url: fresh.adminUrl, direction: 'up', appEnv: 'local' });
      expect(up.applied).toEqual(FROM_0018);
      expect(await index()).toBe(true);
    } finally {
      await c.end();
      await fresh.drop();
    }
  });
});
