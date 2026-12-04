import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate } from '../src/admin/migrate.js';
import { createTestDatabase, testDatabaseAdminUrl, type TestDatabase } from '../src/testing.js';

/**
 * Migration 0014_datoms_status_labels (D21-02): the five documented DATOMS status labels as status_map DATA
 * (Q78 (a)), and the asset-state cadence of 60 s (Q54).
 */

/** 0014 and every migration after it: the down test reverts them all, so a later migration does not break it. */
const FROM_0014 = readdirSync(fileURLToPath(new URL('../migrations/', import.meta.url)))
  .filter((f) => /^\d{4}_.+\.sql$/.test(f))
  .map((f) => f.replace(/\.sql$/, ''))
  .filter((name) => name >= '0014_datoms_status_labels')
  .sort();

const SEEDED = [
  { source_value: 'connected', display_status: 'running' },
  { source_value: 'disconnected', display_status: 'unknown' },
  { source_value: 'offline', display_status: 'off' },
  { source_value: 'running', display_status: 'running' },
  { source_value: 'stopped', display_status: 'idle' },
];

const labels = async (c: pg.Client) =>
  (
    await c.query<{ source_value: string; display_status: string }>(
      `SELECT source_value, display_status FROM telemetry.status_map
        WHERE source_system = 'datoms' ORDER BY source_value`,
    )
  ).rows;

const interval = async (c: pg.Client) =>
  (
    await c.query<{ value: unknown; description: string }>(
      `SELECT value, description FROM core.setting WHERE key = 'poll.asset_list_interval_seconds'`,
    )
  ).rows[0];

describe.skipIf(testDatabaseAdminUrl === undefined)('0014_datoms_status_labels (PostgreSQL)', () => {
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

  it('maps the five DATOMS labels to the existing display buckets', async () => {
    expect(await labels(admin)).toEqual(SEEDED);
  });

  it('reads the Asset List every 60 s, and the description no longer says "per IP"', async () => {
    const s = await interval(admin);
    expect(s?.value).toBe(60);
    expect(s?.description).toMatch(/per API key and organisation/);
    expect(s?.description).not.toMatch(/per IP/);
  });

  it('v_asset_live colours a seeded label; an unseeded one stays unknown', async () => {
    const p = await admin.query<{ id: string }>(
      `INSERT INTO core.project (name) VALUES ('Q78 project') RETURNING id`,
    );
    await admin.query(
      `INSERT INTO core.asset (name, source_system, external_id, project_id) VALUES
         ('q78 a', 'datoms', 'q78-a', $1), ('q78 b', 'datoms', 'q78-b', $1)`,
      [p.rows[0]!.id],
    );
    await admin.query(
      `INSERT INTO telemetry.asset_status_current (asset_id, source_value, since, observed_at)
       SELECT id, CASE external_id WHEN 'q78-a' THEN 'stopped' ELSE 'Some New Label' END, now(), now()
         FROM core.asset WHERE external_id IN ('q78-a', 'q78-b')`,
    );
    const r = await admin.query<{ external_id: string; status_display: string }>(
      `SELECT a.external_id, v.status_display FROM core.v_asset_live v JOIN core.asset a ON a.id = v.asset_id
        WHERE a.external_id IN ('q78-a', 'q78-b') ORDER BY 1`,
    );
    expect(r.rows).toEqual([
      { external_id: 'q78-a', status_display: 'idle' },
      { external_id: 'q78-b', status_display: 'unknown' },
    ]);
  });

  it('down and up: closes open to-dos of these labels only, keeps admin mappings and a chosen interval', async () => {
    const fresh = await createTestDatabase();
    const c = new pg.Client({ connectionString: fresh.adminUrl });
    try {
      await c.connect();
      const down = await migrate({
        url: fresh.adminUrl,
        direction: 'down',
        count: FROM_0014.length,
        confirmDatabase: fresh.name,
      });
      expect([...down.applied].sort()).toEqual(FROM_0014);
      expect(await labels(c)).toEqual([]);
      expect((await interval(c))?.value).toBe(300);
      expect((await interval(c))?.description).toMatch(/per IP/);

      // What a database looked like before 0014: open to-dos for labels the worker saw, one admin mapping, and an
      // interval set on purpose.
      await c.query(
        `INSERT INTO integration.link_todo (source_system, entity_type, external_id, payload) VALUES
           ('datoms', 'status_value', 'running', '{"label": "running"}'),
           ('datoms', 'status_value', 'offline', '{"label": "offline"}'),
           ('datoms', 'status_value', 'weird', '{"label": "weird"}')`,
      );
      await c.query(
        `INSERT INTO telemetry.status_map VALUES ('datoms', 'offline', 'maintenance')`,
      );
      await c.query(
        `UPDATE core.setting SET value = '120' WHERE key = 'poll.asset_list_interval_seconds'`,
      );

      const up = await migrate({ url: fresh.adminUrl, direction: 'up', appEnv: 'local' });
      expect(up.applied).toEqual(FROM_0014);
      const todos = await c.query<{ external_id: string; status: string; closed: boolean }>(
        `SELECT external_id, status, resolved_at IS NOT NULL AS closed, resolved_by FROM integration.link_todo
          ORDER BY external_id`,
      );
      expect(todos.rows).toEqual([
        { external_id: 'offline', status: 'linked', closed: true, resolved_by: null },
        { external_id: 'running', status: 'linked', closed: true, resolved_by: null },
        { external_id: 'weird', status: 'open', closed: false, resolved_by: null },
      ]);
      // The admin's mapping wins over the seed.
      expect((await labels(c)).find((l) => l.source_value === 'offline')).toEqual({
        source_value: 'offline',
        display_status: 'maintenance',
      });
      // A value set on purpose is kept; only the old default 300 moved to 60.
      expect((await interval(c))?.value).toBe(120);
    } finally {
      await c.end();
      await fresh.drop();
    }
  });
});
