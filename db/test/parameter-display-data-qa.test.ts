import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate } from '../src/admin/migrate.js';
import { createTestDatabase, testDatabaseAdminUrl, type TestDatabase } from '../src/testing.js';

/**
 * QA of migration 0017_parameter_display_data (Q72, Q84, Q85; security review M1), on a bare database (no dev seed,
 * like a fresh production database):
 *   - the hints, roles and nameplate rows are there from the migration alone;
 *   - down removes the columns and the table but keeps the dictionary rows it inserted (CLAUDE.md rule 8) and gives the
 *     worker its table-level INSERT back; up puts everything back;
 *   - neither service role can write the new columns or the table, tried with real statements (not only the catalog);
 *   - the worker can still insert a new dictionary row with (source_system, source_type_name, key, data_type), as the
 *     live poll does, and nothing more.
 */

/** 0017 and every migration after it, so a later migration does not break the down test. */
const FROM_0017 = readdirSync(fileURLToPath(new URL('../migrations/', import.meta.url)))
  .filter((f) => /^\d{4}_.+\.sql$/.test(f))
  .map((f) => f.replace(/\.sql$/, ''))
  .filter((name) => name >= '0017_parameter_display_data')
  .sort();

const HINTED = [
  'calculated_idle_hour',
  'fuel_drain_end_time',
  'fuel_drain_start_time',
  'fuel_filling_end_time',
  'fuel_filling_start_time',
];

/** The SQLSTATE of a failed statement, or undefined when it succeeded. */
const sqlState = async (p: Promise<unknown>): Promise<string | undefined> =>
  p.then(
    () => undefined,
    (e: { code?: string }) => e.code,
  );

describe.skipIf(testDatabaseAdminUrl === undefined)('0017_parameter_display_data QA (PostgreSQL)', () => {
  let db: TestDatabase;
  let admin: pg.Client;

  /** Runs `statement` as `role` inside a transaction that is always rolled back; returns its SQLSTATE. */
  const asRole = async (role: string, statement: string, params: unknown[] = []) => {
    await admin.query('BEGIN');
    try {
      await admin.query(`SET LOCAL ROLE ${role}`);
      return await sqlState(admin.query(statement, params));
    } finally {
      await admin.query('ROLLBACK');
    }
  };

  beforeAll(async () => {
    db = await createTestDatabase();
    admin = new pg.Client({ connectionString: db.adminUrl });
    await admin.connect();
  }, 120_000);
  afterAll(async () => {
    await admin?.end();
    await db?.drop();
  });

  it('a bare database (no dev seed) has the hints, the roles and the nameplate list from the migration alone', async () => {
    const hints = await admin.query<{ k: string; f: string }>(
      `SELECT key AS k, display_format AS f FROM telemetry.parameter
        WHERE source_system = 'datoms' AND source_type_name = 'DG Set' AND display_format IS NOT NULL ORDER BY key`,
    );
    expect(hints.rows.map((r) => r.k)).toEqual(HINTED);
    const roles = await admin.query<{ t: string; k: string; r: string }>(
      `SELECT source_type_name AS t, key AS k, energy_role AS r FROM telemetry.parameter
        WHERE energy_role IS NOT NULL ORDER BY 1, 2`,
    );
    expect(roles.rows).toEqual([
      { t: 'AC Sub-Meter', k: 'mt_power', r: 'load' },
      { t: 'DG Set', k: 'mt_power', r: 'load' },
      { t: 'DG Set', k: 'watt', r: 'load' },
      { t: 'Solar Inverter', k: 'inv_power', r: 'generation' },
      { t: 'Solar Inverter', k: 'sol_enrg', r: 'generation' },
    ]);
    const np = await admin.query<{ n: number; kva: number }>(
      `SELECT count(*)::int AS n, count(*) FILTER (WHERE key = 'kva' OR unit ILIKE 'kva')::int AS kva
         FROM core.nameplate_field`,
    );
    expect(np.rows[0]).toEqual({ n: 13, kva: 0 });
  });

  it('nexus_worker: the poll insert works; any other column, an update of a hint or role, or a nameplate write is refused', async () => {
    // The live poll's own statement shape (apps/worker/src/poll/poll-store.ts).
    expect(
      await asRole(
        'nexus_worker',
        `INSERT INTO telemetry.parameter (source_system, source_type_name, key, data_type)
         VALUES ('datoms', 'DG Set', 'qa_new_key', 'number')
         ON CONFLICT ON CONSTRAINT parameter_source_type_key_uq DO NOTHING`,
      ),
    ).toBeUndefined();
    for (const [col, value] of [
      ['display_format', 'unix_seconds'],
      ['energy_role', 'load'],
      ['display_name', 'x'],
      ['unit', 'x'],
      ['category', 'energy'],
      ['is_hidden', 'true'],
    ] as const) {
      expect(
        await asRole(
          'nexus_worker',
          `INSERT INTO telemetry.parameter (source_system, source_type_name, key, data_type, ${col})
           VALUES ('datoms', 'DG Set', 'qa_other_key', 'number', $1)`,
          [value],
        ),
        `INSERT ${col}`,
      ).toBe('42501');
    }
    for (const set of ["display_format = 'unix_seconds'", "energy_role = 'generation'", 'energy_role = NULL']) {
      expect(
        await asRole('nexus_worker', `UPDATE telemetry.parameter SET ${set} WHERE key = 'watt'`),
        set,
      ).toBe('42501');
    }
    // The poll's own update still works.
    expect(
      await asRole('nexus_worker', `UPDATE telemetry.parameter SET last_seen_at = now() WHERE key = 'watt'`),
    ).toBeUndefined();
    for (const stmt of [
      `INSERT INTO core.nameplate_field (source_system, source_type_name, key, unit) VALUES ('datoms', 'X', 'k', 'V')`,
      `UPDATE core.nameplate_field SET unit = 'kVA' WHERE key = 'capacity'`,
      `DELETE FROM core.nameplate_field`,
    ]) {
      expect(await asRole('nexus_worker', stmt), stmt).toBe('42501');
    }
    expect(await asRole('nexus_worker', `SELECT count(*) FROM core.nameplate_field`)).toBeUndefined();
  });

  it('nexus_api: may edit names and units, never a hint, a role or the nameplate list', async () => {
    expect(
      await asRole('nexus_api', `UPDATE telemetry.parameter SET display_name = 'x' WHERE key = 'watt'`),
    ).toBeUndefined();
    for (const set of ["display_format = 'duration_seconds'", "energy_role = 'generation'"]) {
      expect(await asRole('nexus_api', `UPDATE telemetry.parameter SET ${set} WHERE key = 'watt'`), set).toBe(
        '42501',
      );
    }
    expect(
      await asRole(
        'nexus_api',
        `INSERT INTO telemetry.parameter (source_system, source_type_name, key, display_format)
         VALUES ('datoms', 'DG Set', 'qa_api_key', 'unix_seconds')`,
      ),
    ).toBe('42501');
    for (const stmt of [
      `INSERT INTO core.nameplate_field (source_system, source_type_name, key, unit) VALUES ('datoms', 'X', 'k', 'V')`,
      `UPDATE core.nameplate_field SET unit = 'kVA' WHERE key = 'capacity'`,
      `DELETE FROM core.nameplate_field`,
    ]) {
      expect(await asRole('nexus_api', stmt), stmt).toBe('42501');
    }
    expect(await asRole('nexus_api', `SELECT count(*) FROM core.nameplate_field`)).toBeUndefined();
  });

  it('down drops the columns and the table, keeps the inserted rows, restores the worker INSERT; up puts it all back', async () => {
    const fresh = await createTestDatabase();
    const c = new pg.Client({ connectionString: fresh.adminUrl });
    const state = async () => {
      const cols = await c.query<{ column_name: string }>(
        `SELECT column_name FROM information_schema.columns
          WHERE table_schema = 'telemetry' AND table_name = 'parameter'
            AND column_name IN ('display_format', 'energy_role') ORDER BY 1`,
      );
      const table = await c.query<{ t: string | null }>(`SELECT to_regclass('core.nameplate_field')::text AS t`);
      const rows = await c.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM telemetry.parameter
          WHERE source_system = 'datoms' AND source_type_name = 'DG Set' AND key = ANY($1::text[])`,
        [HINTED],
      );
      const insertAll = await c.query<{ ok: boolean }>(
        `SELECT has_table_privilege('nexus_worker', 'telemetry.parameter', 'INSERT') AS ok`,
      );
      const insertName = await c.query<{ ok: boolean }>(
        `SELECT has_column_privilege('nexus_worker', 'telemetry.parameter', 'display_name', 'INSERT') AS ok`,
      );
      return {
        columns: cols.rows.map((r) => r.column_name),
        table: table.rows[0]?.t ?? null,
        hintedRows: rows.rows[0]?.n,
        workerTableInsert: insertAll.rows[0]?.ok,
        workerInsertsName: insertName.rows[0]?.ok,
      };
    };
    try {
      await c.connect();
      const up = {
        columns: ['display_format', 'energy_role'],
        table: 'core.nameplate_field',
        hintedRows: 5,
        workerTableInsert: false,
        workerInsertsName: false,
      };
      expect(await state()).toEqual(up);
      const down = await migrate({
        url: fresh.adminUrl,
        direction: 'down',
        count: FROM_0017.length,
        confirmDatabase: fresh.name,
      });
      expect([...down.applied].sort()).toEqual(FROM_0017);
      expect(await state()).toEqual({
        columns: [],
        table: null,
        hintedRows: 5, // rows are never deleted (rule 8)
        workerTableInsert: true,
        workerInsertsName: true,
      });
      const again = await migrate({ url: fresh.adminUrl, direction: 'up', appEnv: 'local' });
      expect(again.applied).toEqual(FROM_0017);
      expect(await state()).toEqual(up);
      const hints = await c.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM telemetry.parameter WHERE display_format IS NOT NULL`,
      );
      expect(hints.rows[0]?.n).toBe(5);
      const roles = await c.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM telemetry.parameter WHERE energy_role IS NOT NULL`,
      );
      expect(roles.rows[0]?.n).toBe(5);
    } finally {
      await c.end();
      await fresh.drop();
    }
  });
});
