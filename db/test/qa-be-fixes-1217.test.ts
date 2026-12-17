import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate } from '../src/admin/migrate.js';
import { findServerWide, findServerWideInTypeScript } from '../src/admin/server-wide.js';
import { createTestDatabase, testDatabaseAdminUrl, type TestDatabase } from '../src/testing.js';

/** QA of BE-FIXES-1217: the server-wide guard (Q73) with statements as a person writes them, and migrations 0024, 0025. */
const found = (sql: string): boolean => findServerWide(sql).length > 0;

describe('server-wide guard, statements as people write them (QA, Q73)', () => {
  it.each([
    ['a loop over roles', "DO $$ DECLARE r text; BEGIN FOR r IN SELECT 1 LOOP EXECUTE 'GRANT nexus_api TO ' || quote_ident(r); END LOOP; END $$"],
    ['concat()', "DO $$ DECLARE q text; BEGIN q := concat('CREATE', ' ', 'ROLE', ' x'); EXECUTE q; END $$"],
    ['an exception handler', 'DO $$ BEGIN NULL; EXCEPTION WHEN duplicate_object THEN CREATE ROLE y; END $$'],
    ['CASE in a body', 'DO $$ BEGIN CASE a WHEN 1 THEN DROP ROLE x; END CASE; END $$'],
    ['after a RAISE', "DO $$ BEGIN RAISE NOTICE 'x'; CREATE USER y; END $$"],
    ['one name on each line', 'GRANT\n  nexus_api,\n  nexus_worker\nTO\n  someone'],
    ['GRANTED BY', 'GRANT nexus_api TO x GRANTED BY y'],
    ['membership options', 'GRANT nexus_api TO x WITH INHERIT FALSE, SET TRUE'],
    ['a setting of all roles', "ALTER ROLE ALL SET timezone = 'UTC'"],
    ['a role in one database', 'alter role nexus_api in database nexus set x = 1'],
    ['a database owner', 'ALTER DATABASE nexus OWNER TO x'],
    ['inside a transaction', 'BEGIN; CREATE ROLE x; COMMIT'],
    ['a function in plain quotes', "CREATE FUNCTION p() RETURNS void AS 'CREATE ROLE x' LANGUAGE sql"],
    ['a procedure', 'CREATE PROCEDURE p() LANGUAGE plpgsql AS $$ BEGIN CREATE ROLE x; END $$'],
    ['BEGIN ATOMIC', 'CREATE FUNCTION p() RETURNS void LANGUAGE sql BEGIN ATOMIC GRANT a TO b; END'],
  ])('finds: %s', (_name, sql) => {
    expect(found(sql)).toBe(true);
  });

  it.each([
    ['a trigger', 'CREATE TRIGGER t AFTER UPDATE ON x FOR EACH ROW EXECUTE FUNCTION f()'],
    ['a policy for a role', 'CREATE POLICY p ON t TO nexus_api USING (true)'],
    ['columns with such names', 'CREATE TABLE t (role text, database text); CREATE INDEX i ON t (role); ALTER TABLE t DROP COLUMN role'],
    ['dynamic DDL of one table', "DO $$ BEGIN EXECUTE format('DROP TABLE %I', 'user'); EXECUTE 'GRANT SELECT ON ' || t || ' TO nexus_api'; END $$"],
  ])('does not stop: %s', (_name, sql) => {
    expect(findServerWide(sql, true)).toEqual([]);
  });

  // Found by QA, reported to the orchestrator. `it.fails`: each turns red when the guard is fixed; then drop `.fails`.
  it.fails('finds default privileges of another role with IN SCHEMA written first (PostgreSQL takes both orders)', () => {
    expect(found('ALTER DEFAULT PRIVILEGES IN SCHEMA core FOR ROLE nexus_api GRANT SELECT ON TABLES TO x')).toBe(true);
  });
  it.fails('finds a statement in a template inside a template of a TypeScript seed', () => {
    const seed = "await c.query(`${roles.map((r) => `CREATE ROLE ${r};`).join('')}`);";
    expect(findServerWideInTypeScript(seed)).not.toEqual([]);
  });
  it.fails('finds COMMENT ON ROLE and COMMENT ON DATABASE (shared catalogs)', () => {
    expect(found("COMMENT ON ROLE nexus_api IS 'x'") && found("COMMENT ON DATABASE nexus IS 'x'")).toBe(true);
  });
});

const MIGRATIONS = readdirSync(fileURLToPath(new URL('../migrations/', import.meta.url)))
  .filter((f) => /^\d{4}_.+\.sql$/.test(f))
  .map((f) => f.replace(/\.sql$/, ''))
  .sort();
const FROM_0024 = MIGRATIONS.filter((m) => m >= '0024_');

describe.skipIf(testDatabaseAdminUrl === undefined)('migrations 0024 and 0025 on a database with data (QA)', () => {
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
  const run = (direction: 'up' | 'down', count?: number) =>
    migrate({ url: db.adminUrl, direction, appEnv: 'local', ...(count === undefined ? {} : { count }) });
  const one = async <T>(sql: string, params: unknown[] = []): Promise<T> =>
    Object.values((await admin.query<Record<string, T>>(sql, params)).rows[0]!)[0]!;
  const lateIndexes = () =>
    one<number>(
      `SELECT count(*)::int FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
        WHERE pg_get_indexdef(i.indexrelid) LIKE '%received_at - ts%'`,
    );

  it('PostgreSQL accepts IN SCHEMA before FOR ROLE, and it changes the defaults of that role', async () => {
    await admin.query('BEGIN');
    try {
      await admin.query('ALTER DEFAULT PRIVILEGES IN SCHEMA core FOR ROLE nexus_api GRANT SELECT ON TABLES TO nexus_worker');
      expect(
        await one<number>(`SELECT count(*)::int FROM pg_default_acl WHERE defaclrole = 'nexus_api'::regrole`),
      ).toBe(1);
    } finally {
      await admin.query('ROLLBACK');
    }
  });

  it('goes down and up with data: rows stay, first_seen_at becomes last_seen_at, every partition has the index', async () => {
    await admin.query(
      `WITH a AS (INSERT INTO core.asset (name, source_system, external_id)
                  SELECT 'A ' || n, 'datoms', 'qa-' || n FROM generate_series(1, 200) n RETURNING id),
            p AS (INSERT INTO telemetry.parameter (source_system, source_type_name, key)
                  SELECT 'datoms', 'QA', 'k' || n FROM generate_series(1, 50) n RETURNING id)
       INSERT INTO telemetry.asset_parameter (asset_id, parameter_id, first_seen_at, last_seen_at)
       SELECT a.id, p.id, now() - interval '30 days', now() - interval '2 days' FROM a, p`,
    );
    await admin.query(
      `INSERT INTO telemetry.packet (asset_id, ts, values, received_at)
       SELECT a.id, now() - n * interval '10 minutes', '{"k1": 1}', now() FROM core.asset a, generate_series(1, 5) n
        WHERE a.external_id LIKE 'qa-%'`,
    );
    const before = await one<string>(
      `SELECT md5(string_agg(concat(asset_id, parameter_id, last_seen_at), ',' ORDER BY asset_id, parameter_id)) FROM telemetry.asset_parameter`,
    );
    const partitions = await one<number>(
      `SELECT count(*)::int FROM pg_inherits WHERE inhparent = 'telemetry.packet'::regclass`,
    );
    expect(await lateIndexes()).toBe(partitions + 1);

    for (let round = 0; round < 2; round++) {
      const down = await run('down', FROM_0024.length);
      expect([...down.applied].sort()).toEqual(FROM_0024);
      expect(await lateIndexes()).toBe(0);
      expect(
        await one<number>(
          `SELECT count(*)::int FROM information_schema.columns WHERE table_name = 'asset_parameter' AND column_name = 'first_seen_at'`,
        ),
      ).toBe(0);
      const started = performance.now();
      expect((await run('up')).applied).toEqual(FROM_0024);
      console.info(`[qa 0024/0025] up with 10,000 pairs and 1,000 packets: ${Math.round(performance.now() - started)} ms`);
    }
    expect(await lateIndexes()).toBe(partitions + 1);
    expect(await one<number>('SELECT count(*)::int FROM telemetry.packet')).toBe(1_000);
    expect(
      await one<string>(
        `SELECT md5(string_agg(concat(asset_id, parameter_id, last_seen_at), ',' ORDER BY asset_id, parameter_id)) FROM telemetry.asset_parameter`,
      ),
    ).toBe(before);
    expect(
      await one<number>('SELECT count(*)::int FROM telemetry.asset_parameter WHERE first_seen_at IS DISTINCT FROM last_seen_at'),
    ).toBe(0);
    // The limits of the migrations do not stay on the session, and a new partition gets the index by itself.
    expect(await one<string>('SHOW lock_timeout')).toBe('0');
    await admin.query(`SELECT core.create_range_partitions('telemetry.packet', 'day', current_date + 40, 1)`);
    expect(await lateIndexes()).toBe(partitions + 2);
    // The worker may write the new column, the API only reads it.
    await admin.query('SET ROLE nexus_worker');
    await admin.query(`UPDATE telemetry.asset_parameter SET first_seen_at = now() - interval '1 day'`);
    await admin.query('RESET ROLE');
    await admin.query('SET ROLE nexus_api');
    expect(await one<number>('SELECT count(first_seen_at)::int FROM telemetry.asset_parameter')).toBe(10_000);
    await expect(admin.query('UPDATE telemetry.asset_parameter SET first_seen_at = now()')).rejects.toMatchObject({ code: '42501' });
    await admin.query('RESET ROLE');
  });
});
