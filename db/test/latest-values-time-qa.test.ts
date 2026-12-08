import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate } from '../src/admin/migrate.js';
import { createTestDatabase, testDatabaseAdminUrl, type TestDatabase } from '../src/testing.js';

/**
 * QA of migration 0019_latest_values_time (Q93, Ahmed 2026-12-07; security review M2/L2 at 3fa903a): the backfill
 * only sets values_ts = ts for rows whose `values` is a non-empty object with a non-null value. Shapes checked here:
 * a reported 0 / false / "" (values), nested values, {}, an all-null object (Q92: no values), and rows whose `values`
 * is not an object at all (an array, a scalar, JSON null), which must neither fail the migration nor get a time.
 * History (`telemetry.packet`) is never read or changed. Down drops only the column; up again gives the same result.
 */
describe.skipIf(testDatabaseAdminUrl === undefined)(
  '0019_latest_values_time backfill (QA, PostgreSQL)',
  { timeout: 180_000 },
  () => {
    let db: TestDatabase;
    let c: pg.Client;
    let later: string[];

    const asset = async (external: string): Promise<string> =>
      (
        await c.query<{ id: string }>(
          `INSERT INTO core.asset (name, source_system, external_id) VALUES ($1, 'datoms', $1) RETURNING id`,
          [external],
        )
      ).rows[0]!.id;
    const down = () =>
      migrate({ url: db.adminUrl, direction: 'down', count: later.length, confirmDatabase: db.name });
    const up = () => migrate({ url: db.adminUrl, direction: 'up', appEnv: 'local' });
    const T = new Date(Date.UTC(2031, 2, 31, 6));

    const SHAPES: [name: string, values: unknown, hasTime: boolean][] = [
      ['zero', { kw: 0, on: false, s: '' }, true],
      ['nested', { obj: { a: 1 }, arr: [1, 2] }, true],
      ['mixed-null', { a: null, kw: 3 }, true],
      ['empty', {}, false],
      ['all-null', { a: null, b: null }, false],
      ['array', [1, 2], false],
      ['empty-array', [], false],
      ['scalar', 5, false],
      ['json-null', null, false],
    ];
    const ids = new Map<string, string>();

    beforeAll(async () => {
      db = await createTestDatabase();
      c = new pg.Client({ connectionString: db.adminUrl });
      await c.connect();
      const applied = await c.query<{ name: string }>('SELECT name FROM public.pgmigrations ORDER BY id');
      const names = applied.rows.map((r) => r.name);
      later = names.slice(names.indexOf('0019_latest_values_time'));
      expect(later[0]).toBe('0019_latest_values_time');
    });
    afterAll(async () => {
      await c?.end();
      await db?.drop();
    });

    const check = async () => {
      const r = await c.query<{ asset_id: string; ts: Date; values_ts: Date | null; values: unknown }>(
        `SELECT asset_id, ts, values_ts, values FROM telemetry.latest_packet WHERE asset_id = ANY($1::uuid[])`,
        [[...ids.values()]],
      );
      const by = new Map(r.rows.map((x) => [x.asset_id, x]));
      for (const [name, values, hasTime] of SHAPES) {
        const row = by.get(ids.get(name)!);
        expect(row?.values, name).toEqual(values);
        expect(row?.ts, name).toEqual(T);
        expect(row?.values_ts, name).toEqual(hasTime ? T : null);
      }
    };

    it('sets values_ts = ts only for a non-empty object with a value; other shapes neither fail nor get a time', async () => {
      expect((await down()).applied.length).toBe(later.length);
      await c.query(`SELECT core.create_range_partitions('telemetry.packet', 'day', DATE '2031-03-30', 2)`);
      for (const [name, values] of SHAPES) {
        const id = await asset(`qa93-${name}`);
        ids.set(name, id);
        await c.query(`INSERT INTO telemetry.latest_packet (asset_id, ts, values) VALUES ($1, $2, $3::jsonb)`, [
          id,
          T,
          JSON.stringify(values),
        ]);
      }
      // History of the emptied asset: no longer used by the migration (3fa903a), and never changed.
      await c.query(`INSERT INTO telemetry.packet (asset_id, ts, values) VALUES ($1, $2, '{"kw": 7}')`, [
        ids.get('empty'),
        new Date(T.getTime() - 3_600_000),
      ]);
      expect((await up()).applied).toEqual(later);
      await check();
      const h = await c.query<{ values: unknown }>(`SELECT values FROM telemetry.packet`);
      expect(h.rows).toEqual([{ values: { kw: 7 } }]);
    });

    it('down drops only the column; up again gives the same rows', async () => {
      await down();
      const col = await c.query(
        `SELECT 1 FROM information_schema.columns
          WHERE table_schema = 'telemetry' AND table_name = 'latest_packet' AND column_name = 'values_ts'`,
      );
      expect(col.rowCount).toBe(0);
      const n = await c.query<{ n: string }>(`SELECT count(*) AS n FROM telemetry.latest_packet`);
      expect(Number(n.rows[0]?.n)).toBe(SHAPES.length);
      await up();
      await check();
    });

    it('grants are unchanged: the service roles keep exactly their privileges on latest_packet', async () => {
      const r = await c.query<{ role: string; priv: string; ok: boolean }>(
        `SELECT r AS role, p AS priv, has_table_privilege(r, 'telemetry.latest_packet', p) AS ok
           FROM unnest(ARRAY['nexus_api', 'nexus_worker']) r,
                unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE']) p
          ORDER BY 1, 2`,
      );
      expect(r.rows.filter((x) => x.ok).map((x) => `${x.role}:${x.priv}`)).toEqual([
        'nexus_api:SELECT',
        'nexus_worker:INSERT',
        'nexus_worker:SELECT',
        'nexus_worker:UPDATE',
      ]);
    });
  },
);
