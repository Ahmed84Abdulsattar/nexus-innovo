import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate } from '../src/admin/migrate.js';
import { createTestDatabase, testDatabaseAdminUrl, type TestDatabase } from '../src/testing.js';

/** Migration 0012_asset_source_site (Q67): the asset's own DATOMS site, stored for display. */

/** 0012 and every migration after it: the down test reverts them all, so a later migration does not break it. */
const FROM_0012 = readdirSync(fileURLToPath(new URL('../migrations/', import.meta.url)))
  .filter((f) => /^\d{4}_.+\.sql$/.test(f))
  .map((f) => f.replace(/\.sql$/, ''))
  .filter((name) => name >= '0012_asset_source_site')
  .sort();

const sqlState = async (p: Promise<unknown>): Promise<string | undefined> =>
  p.then(
    () => undefined,
    (e: { code?: string }) => e.code,
  );

describe.skipIf(testDatabaseAdminUrl === undefined)('0012_asset_source_site (PostgreSQL)', () => {
  let db: TestDatabase;
  let admin: pg.Client;

  const columns = async (c: pg.Client): Promise<string[]> =>
    (
      await c.query<{ column_name: string }>(
        `SELECT column_name FROM information_schema.columns
          WHERE table_schema = 'core' AND table_name = 'asset' AND column_name LIKE 'source_site_%'
          ORDER BY column_name`,
      )
    ).rows.map((r) => r.column_name);

  beforeAll(async () => {
    db = await createTestDatabase({ seed: true });
    admin = new pg.Client({ connectionString: db.adminUrl });
    await admin.connect();
  });
  afterAll(async () => {
    await admin?.end();
    await db?.drop();
  });

  it('adds two nullable text columns', async () => {
    expect(await columns(admin)).toEqual(['source_site_id', 'source_site_name']);
    await admin.query(
      `INSERT INTO core.asset (name, source_system, external_id) VALUES ('a', 'datoms', 'q67-null')`,
    );
    const r = await admin.query(
      `SELECT source_site_id, source_site_name FROM core.asset WHERE external_id = 'q67-null'`,
    );
    expect(r.rows[0]).toEqual({ source_site_id: null, source_site_name: null });
  });

  it('checks the lengths like the mapping limits (id 1-128, name 1-512 characters)', async () => {
    const insert = (id: string | null, name: string | null, ext: string) =>
      admin.query(
        `INSERT INTO core.asset (name, source_system, external_id, source_site_id, source_site_name)
         VALUES ('a', 'datoms', $3, $1, $2)`,
        [id, name, ext],
      );
    await insert('x'.repeat(128), 'n'.repeat(512), 'q67-max');
    expect(await sqlState(insert('x'.repeat(129), null, 'q67-long-id'))).toBe('23514');
    expect(await sqlState(insert(null, 'n'.repeat(513), 'q67-long-name'))).toBe('23514');
    expect(await sqlState(insert('', null, 'q67-empty-id'))).toBe('23514');
    expect(await sqlState(insert(null, '', 'q67-empty-name'))).toBe('23514');
  });

  it('the worker writes them; the API reads them but cannot write them', async () => {
    const worker = new pg.Client({ connectionString: db.adminUrl });
    const api = new pg.Client({ connectionString: db.adminUrl });
    await worker.connect();
    await api.connect();
    try {
      await worker.query('SET ROLE nexus_worker');
      await api.query('SET ROLE nexus_api');
      await worker.query(
        `UPDATE core.asset SET source_site_id = '1270', source_site_name = 'GHAFWOODS',
                               make = 'cummins', serial_no = 'SGKP3062', rated_kva = 650, capacity = '20000'
          WHERE external_id = 'q67-null'`,
      );
      const read = await api.query(
        `SELECT source_site_id, source_site_name, rated_kva::text AS rated_kva FROM core.asset WHERE external_id = 'q67-null'`,
      );
      expect(read.rows[0]).toEqual({ source_site_id: '1270', source_site_name: 'GHAFWOODS', rated_kva: '650' });
      expect(
        await sqlState(api.query(`UPDATE core.asset SET source_site_name = 'x' WHERE external_id = 'q67-null'`)),
      ).toBe('42501');
      expect(
        await sqlState(api.query(`UPDATE core.asset SET rated_kva = 1 WHERE external_id = 'q67-null'`)),
      ).toBe('42501');
    } finally {
      await worker.end();
      await api.end();
    }
  });

  it('keeps the 0011 setting write guard intact', async () => {
    const r = await admin.query(
      `SELECT count(*)::int AS n FROM pg_trigger WHERE tgname = 'setting_guard_write' AND NOT tgisinternal`,
    );
    expect(r.rows[0].n).toBe(1);
  });

  it('down removes exactly these columns and up puts them back', async () => {
    const fresh = await createTestDatabase();
    const c = new pg.Client({ connectionString: fresh.adminUrl });
    try {
      await c.connect();
      expect(await columns(c)).toEqual(['source_site_id', 'source_site_name']);
      const down = await migrate({
        url: fresh.adminUrl,
        direction: 'down',
        count: FROM_0012.length,
        confirmDatabase: fresh.name,
      });
      expect([...down.applied].sort()).toEqual(FROM_0012);
      expect(await columns(c)).toEqual([]);
      // The typed nameplate columns of 0001 are untouched.
      const kept = await c.query(
        `SELECT count(*)::int AS n FROM information_schema.columns
          WHERE table_schema = 'core' AND table_name = 'asset'
            AND column_name IN ('make', 'model', 'serial_no', 'rated_kva', 'capacity')`,
      );
      expect(kept.rows[0].n).toBe(5);
      const up = await migrate({ url: fresh.adminUrl, direction: 'up', appEnv: 'local' });
      expect(up.applied).toEqual(FROM_0012);
      expect(await columns(c)).toEqual(['source_site_id', 'source_site_name']);
    } finally {
      await c.end();
      await fresh.drop();
    }
  });
});
