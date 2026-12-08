import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate } from '../src/admin/migrate.js';
import { createTestDatabase, testDatabaseAdminUrl, type TestDatabase } from '../src/testing.js';

/**
 * Migration 0019_latest_values_time (Q93, Ahmed 2026-12-07): `telemetry.latest_packet.values_ts`, the time of the
 * newest reading that had values, and its backfill. Reverts only 0019 and applies it again, so later migrations do
 * not change what it checks (a migration after 0019 is reverted and re-applied with it).
 */
describe.skipIf(testDatabaseAdminUrl === undefined)('0019_latest_values_time (PostgreSQL)', { timeout: 120_000 }, () => {
  let db: TestDatabase;
  let c: pg.Client;
  let later: string[];

  const hasColumn = async (): Promise<boolean> =>
    (
      await c.query(
        `SELECT 1 FROM information_schema.columns
          WHERE table_schema = 'telemetry' AND table_name = 'latest_packet' AND column_name = 'values_ts'`,
      )
    ).rowCount === 1;

  const asset = async (external: string): Promise<string> =>
    (
      await c.query<{ id: string }>(
        `INSERT INTO core.asset (name, source_system, external_id) VALUES ($1, 'datoms', $1) RETURNING id`,
        [external],
      )
    ).rows[0]!.id;

  beforeAll(async () => {
    db = await createTestDatabase();
    c = new pg.Client({ connectionString: db.adminUrl });
    await c.connect();
    const applied = await c.query<{ name: string }>('SELECT name FROM public.pgmigrations ORDER BY id');
    const names = applied.rows.map((r) => r.name);
    later = names.slice(names.indexOf('0019_latest_values_time'));
  });
  afterAll(async () => {
    await c?.end();
    await db?.drop();
  });

  it('adds a nullable timestamptz column', async () => {
    const r = await c.query(
      `SELECT data_type, is_nullable FROM information_schema.columns
        WHERE table_schema = 'telemetry' AND table_name = 'latest_packet' AND column_name = 'values_ts'`,
    );
    expect(r.rows[0]).toEqual({ data_type: 'timestamp with time zone', is_nullable: 'YES' });
  });

  it('nexus_worker may write it and nexus_api may read it with the table grants', async () => {
    const id = await asset('q93-grants');
    await c.query('SET ROLE nexus_worker');
    try {
      await c.query(
        `INSERT INTO telemetry.latest_packet (asset_id, ts, values, values_ts)
         VALUES ($1, now(), '{"v": 1}', now())`,
        [id],
      );
      await c.query(`UPDATE telemetry.latest_packet SET values_ts = NULL WHERE asset_id = $1`, [id]);
      await c.query('SET ROLE nexus_api');
      const r = await c.query(`SELECT values_ts FROM telemetry.latest_packet WHERE asset_id = $1`, [id]);
      expect(r.rows[0]).toEqual({ values_ts: null });
    } finally {
      await c.query('RESET ROLE');
    }
  });

  it('backfills: values -> their own ts; an emptied row -> the newest history row with values; else NULL', async () => {
    // Back to the state before 0019 (and anything after it).
    const down = await migrate({
      url: db.adminUrl,
      direction: 'down',
      count: later.length,
      confirmDatabase: db.name,
    });
    expect([...down.applied].sort()).toEqual([...later].sort());
    expect(await hasColumn()).toBe(false);

    const t = (min: number) => new Date(Date.UTC(2031, 0, 10, 12, min));
    await c.query(`SELECT core.create_range_partitions('telemetry.packet', 'day', DATE '2031-01-10', 1)`);
    const full = await asset('q93-full');
    const emptied = await asset('q93-emptied');
    const never = await asset('q93-never');
    const allNull = await asset('q93-all-null');
    await c.query(
      `INSERT INTO telemetry.latest_packet (asset_id, ts, values) VALUES
         ($1, $5, '{"hz": 50}'), ($2, $6, '{}'), ($3, $6, '{}'), ($4, $6, '{"x": null}')`,
      [full, emptied, never, allNull, t(5), t(9)],
    );
    // History of the emptied asset: two real readings, an old empty one (before Q86) and one newer than its latest.
    await c.query(
      `INSERT INTO telemetry.packet (asset_id, ts, values) VALUES
         ($1, $2, '{"kw": 1}'), ($1, $3, '{"kw": 2, "hz": 49}'), ($1, $4, '{}'), ($1, $5, '{"kw": 9}')`,
      [emptied, t(1), t(3), t(4), t(20)],
    );

    const up = await migrate({ url: db.adminUrl, direction: 'up', appEnv: 'local' });
    expect(up.applied).toEqual(later);
    const rows = await c.query<{ asset_id: string; ts: Date; values_ts: Date | null; values: unknown }>(
      `SELECT asset_id, ts, values_ts, values FROM telemetry.latest_packet WHERE asset_id = ANY($1::uuid[])`,
      [[full, emptied, never, allNull]],
    );
    const by = new Map(rows.rows.map((r) => [r.asset_id, r]));
    expect(by.get(full)).toMatchObject({ ts: t(5), values_ts: t(5), values: { hz: 50 } });
    // `ts` (last seen) is kept; the values and their time come from the newest real history row up to it.
    expect(by.get(emptied)).toMatchObject({ ts: t(9), values_ts: t(3), values: { kw: 2, hz: 49 } });
    expect(by.get(never)).toMatchObject({ ts: t(9), values_ts: null, values: {} });
    expect(by.get(allNull)).toMatchObject({ ts: t(9), values_ts: null, values: { x: null } });
  });
});
