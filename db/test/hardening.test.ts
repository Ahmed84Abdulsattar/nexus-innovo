import { readdirSync, readFileSync } from 'node:fs';
import { deleteGrants } from '@nexus/config/hard-rules/roles-grants';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { assertMayRevert, isLocalHost } from '../src/admin/guards.js';
import { applyRoles, migrate } from '../src/admin/migrate.js';
import { createTestDatabase, testDatabaseAdminUrl, type TestDatabase } from '../src/testing.js';

/** Security review of PR #16: one test per finding. */

/** In CI the database suite must fail, not skip, when the test database is missing (Q71 final review Low-3). */
const IN_CI = process.env['CI'] === 'true' || process.env['GITHUB_ACTIONS'] === 'true';

async function connectAs(url: string, role: string): Promise<pg.Client> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  await client.query(`SET ROLE ${role}`);
  return client;
}
const sqlState = async (p: Promise<unknown>): Promise<string | undefined> =>
  p.then(
    () => undefined,
    (e: { code?: string }) => e.code,
  );

describe('M5 and N4: db:migrate down and redo', () => {
  const remote = 'postgres://nexus@db.example:5432/nexus_prod?sslmode=require';
  const local = 'postgres://nexus@localhost:5432/nexus';
  it('run freely only when APP_ENV=local and the database is on this machine', () => {
    expect(() => assertMayRevert({ appEnv: 'local', url: local })).not.toThrow();
    // APP_ENV=local does not help against a remote server
    expect(() => assertMayRevert({ appEnv: 'local', url: remote })).toThrow(/Refusing to revert/);
    expect(() => assertMayRevert({ appEnv: 'local', url: remote, confirmDatabase: 'nexus_prod' })).not.toThrow();
  });
  it.each(['dev', 'prod', undefined])('need --confirm-database=<name> when APP_ENV is %s', (appEnv) => {
    expect(() => assertMayRevert({ appEnv, url: local })).toThrow(/Refusing to revert/);
    expect(() => assertMayRevert({ appEnv, url: remote })).toThrow(/Refusing to revert/);
    expect(() => assertMayRevert({ appEnv, url: remote, confirmDatabase: 'other' })).toThrow(/Refusing/);
    expect(() => assertMayRevert({ appEnv, url: remote, confirmDatabase: 'nexus_prod' })).not.toThrow();
  });
  it('an empty host counts as local only when PGHOST is unset or local', () => {
    const socket = 'postgres://nexus@/nexus';
    expect(() => assertMayRevert({ appEnv: 'local', url: socket, env: {} })).not.toThrow();
    expect(() => assertMayRevert({ appEnv: 'local', url: socket, env: { PGHOST: '/var/run/postgresql' } })).not.toThrow();
    expect(() => assertMayRevert({ appEnv: 'local', url: socket, env: { PGHOST: 'prod-db.example.com' } })).toThrow(/Refusing/);
  });
  it('is enforced inside migrate() itself, before it connects', async () => {
    await expect(
      migrate({ url: 'postgres://nexus@db.example.invalid:5432/nexus_prod', direction: 'down', appEnv: 'prod' }),
    ).rejects.toThrow(/Refusing to revert/);
    await expect(
      migrate({ url: 'postgres://nexus@db.example.invalid:5432/nexus_prod', direction: 'down', appEnv: 'local' }),
    ).rejects.toThrow(/Refusing to revert/);
  });
});

describe('L1: the local-only seed', () => {
  it.each([
    ['postgres://nexus@localhost:5432/n', true],
    ['postgres://nexus@127.0.0.1:5432/n', true],
    ['postgres://nexus@[::1]:5432/n', true],
    ['postgres://nexus@/n?host=/var/run/postgresql', true],
    ['postgres://nexus@db.example.com:5432/n', false],
    ['postgres://nexus@10.0.0.4:5432/n', false],
    ['postgres://nexus@localhost.evil.example/n', false],
    // M2: pg uses the LAST host= parameter, a host list, and hostaddr overrides the name.
    ['postgres://nexus@localhost/n?host=db.example.com', false],
    ['postgres://nexus@db.example.com/n?host=localhost', true],
    ['postgres://nexus@localhost/n?host=localhost&host=db.example.com', false],
    ['postgres://nexus@/n?host=/var/run/postgresql&host=/tmp', false],
    ['postgres://nexus@localhost,db.example.com/n', false],
    ['postgres://nexus@localhost/n?host=localhost,db.example.com', false],
    ['postgres://nexus@localhost/n?hostaddr=10.0.0.4', false],
    ['postgres://nexus@localhost/n?hostaddr=127.0.0.1', false],
    ['postgres://nexus@%2Fvar%2Frun%2Fpostgresql/n', true],
  ])('%s is local: %s', (url, expected) => {
    expect(isLocalHost(url, {})).toBe(expected);
  });

  it('an empty host follows PGHOST (N4)', () => {
    expect(isLocalHost('postgres://nexus@/n', { PGHOST: 'db.example.com' })).toBe(false);
    expect(isLocalHost('postgres://nexus@/n', { PGHOST: 'localhost' })).toBe(true);
    expect(isLocalHost('postgres://nexus@/n', {})).toBe(true);
    expect(isLocalHost('postgres://nexus@/n', { PGHOST: 'localhost,db.example.com' })).toBe(false);
    expect(isLocalHost('postgres://nexus@/n', { PGHOSTADDR: '10.0.0.4' })).toBe(false);
  });

});

describe.skipIf(testDatabaseAdminUrl === undefined && !IN_CI)('database hardening (PostgreSQL)', () => {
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

  it('M1: the worker cannot touch per-user read state, in the parent or in any partition', async () => {
    const worker = await connectAs(db.adminUrl, 'nexus_worker');
    try {
      const children = await admin.query<{ n: string }>(
        `SELECT i.inhrelid::regclass::text AS n FROM pg_inherits i WHERE i.inhparent = 'events.event_read'::regclass`,
      );
      expect(children.rowCount).toBeGreaterThan(0);
      const row = `(gen_random_uuid(), gen_random_uuid(), now())`;
      for (const child of children.rows.map((r) => r.n)) {
        expect(
          await sqlState(worker.query(`INSERT INTO ${child} (user_id, event_id, occurred_at) VALUES ${row}`)),
        ).toBe('42501');
        expect(await sqlState(worker.query(`SELECT * FROM ${child}`))).toBe('42501');
      }
      expect(await sqlState(worker.query(`INSERT INTO events.event_read (user_id, event_id, occurred_at) VALUES ${row}`))).toBe('42501');
      expect(await sqlState(worker.query(`SELECT * FROM events.read_marker`))).toBe('42501');
      // Partitions created later by the maintenance function get no grants either.
      await worker.query(`SELECT core.create_range_partitions('events.event_read', 'month', DATE '2031-05-01', 1)`);
      expect(await sqlState(worker.query(`SELECT * FROM events.event_read_p203105`))).toBe('42501');
      // The worker still writes events themselves.
      await worker.query(
        `INSERT INTO events.event (occurred_at, source_system, external_id, title) VALUES (now(), 'datoms', 'e1', 't')`,
      );
    } finally {
      await worker.end();
    }
  });

  it('Q71 L-b: the api has no privilege on the location history, in the parent or any partition, also after a re-run and a new partition', async () => {
    // db:migrate re-applies roles.sql after every run: a second run must not hand the privileges back.
    const migrator = await connectAs(db.adminUrl, 'nexus_migrator');
    try {
      await applyRoles(migrator);
    } finally {
      await migrator.end();
    }
    // A partition the worker's maintenance creates later gets no grants either (no default privileges).
    const worker = await connectAs(db.adminUrl, 'nexus_worker');
    try {
      await worker.query(
        `SELECT core.create_range_partitions('telemetry.asset_location_history', 'month', DATE '2031-07-01', 1)`,
      );
      // The worker still reads the history through the parent.
      await worker.query(`SELECT 1 FROM telemetry.asset_location_history LIMIT 1`);
    } finally {
      await worker.end();
    }
    const tree = await admin.query<{ n: string; leaf: boolean }>(
      `SELECT relid::text AS n, isleaf AS leaf FROM pg_partition_tree('telemetry.asset_location_history'::regclass)`,
    );
    expect(tree.rows.map((r) => r.n)).toContain('telemetry.asset_location_history_p203107');
    expect(tree.rows.filter((r) => r.leaf).length).toBeGreaterThan(1);
    for (const { n: table } of tree.rows) {
      const priv = await admin.query<{ p: string; api: boolean }>(
        `SELECT p, has_table_privilege('nexus_api', $1::regclass, p) AS api
           FROM unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE']) p`,
        [table],
      );
      for (const row of priv.rows) expect(row.api, `${table} ${row.p}`).toBe(false);
      const columns = await admin.query<{ api: boolean }>(
        `SELECT has_any_column_privilege('nexus_api', $1::regclass, 'SELECT') AS api`,
        [table],
      );
      expect(columns.rows[0]?.api, `${table} column SELECT`).toBe(false);
    }
    const workerPriv = await admin.query<{ w: boolean }>(
      `SELECT has_table_privilege('nexus_worker', 'telemetry.asset_location_history', 'SELECT') AS w`,
    );
    expect(workerPriv.rows[0]?.w).toBe(true);
    const api = await connectAs(db.adminUrl, 'nexus_api');
    try {
      expect(await sqlState(api.query(`SELECT * FROM telemetry.asset_location_history`))).toBe('42501');
      expect(
        await sqlState(api.query(`SELECT * FROM telemetry.asset_location_history_p203107`)),
      ).toBe('42501');
      // The current position stays readable (the API filters it with the location rule).
      await api.query(`SELECT 1 FROM telemetry.asset_location_current LIMIT 1`);
    } finally {
      await api.end();
    }
  });

  it('M1: the api still manages read state through the parent', async () => {
    const api = await connectAs(db.adminUrl, 'nexus_api');
    try {
      const u = await admin.query<{ id: string }>(
        `INSERT INTO access.app_user (entra_oid, tenant_id) VALUES (gen_random_uuid(), gen_random_uuid()) RETURNING id`,
      );
      await api.query(
        `INSERT INTO events.event_read (user_id, event_id, occurred_at) VALUES ($1, gen_random_uuid(), now())`,
        [u.rows[0]!.id],
      );
    } finally {
      await api.end();
    }
  });

  describe('M2: dropping partitions cannot destroy history', () => {
    it('keeps 730 days of audit and events, whatever the argument', async () => {
      const worker = await connectAs(db.adminUrl, 'nexus_worker');
      try {
        for (const parent of ['audit.log', 'events.event', 'events.event_read']) {
          await expect(
            worker.query(`SELECT * FROM core.drop_partitions_before('${parent}', now() - interval '100 days')`),
          ).rejects.toThrow(/730 days/);
          await expect(
            worker.query(`SELECT * FROM core.drop_partitions_before('${parent}', now() - interval '729 days')`),
          ).rejects.toThrow(/730 days/);
        }
        // Telemetry has no such floor (retention is a setting: raw packets 90 days).
        await worker.query(`SELECT * FROM core.drop_partitions_before('telemetry.packet', now() - interval '100 days')`);
      } finally {
        await worker.end();
      }
    });

    it('writes an audit row for every dropped partition, from inside the function', async () => {
      const worker = await connectAs(db.adminUrl, 'nexus_worker');
      try {
        // The owner makes the old audit partition (the worker cannot, N1).
        await admin.query(`CREATE TABLE audit.log_p202001 PARTITION OF audit.log FOR VALUES FROM ('2020-01-01') TO ('2020-02-01')`);
        await worker.query(`SELECT core.create_range_partitions('telemetry.packet', 'day', DATE '2020-03-01', 2)`);
        const events = await worker.query(`SELECT * FROM core.drop_partitions_before('audit.log', timestamptz '2021-01-01')`);
        expect(events.rowCount).toBe(1);
        const packets = await worker.query(`SELECT * FROM core.drop_partitions_before('telemetry.packet', timestamptz '2021-01-01')`);
        expect(packets.rowCount).toBe(2);
      } finally {
        await worker.end();
      }
      const rows = await admin.query(
        `SELECT target_id, details FROM audit.log WHERE action = 'maintenance.partition_dropped' ORDER BY target_id`,
      );
      expect(rows.rows.map((r) => r.target_id)).toEqual([
        'audit.log_p202001',
        'telemetry.packet_p20200301',
        'telemetry.packet_p20200302',
      ]);
      expect(rows.rows[0].details).toMatchObject({ parent: 'audit.log', caller: expect.any(String) });
    });
  });

  describe('M3: functions', () => {
    it('every SECURITY DEFINER function pins its search_path', async () => {
      const r = await admin.query<{ f: string; config: string[] | null }>(`
        SELECT p.oid::regprocedure::text AS f, p.proconfig AS config FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname IN ('core','access','telemetry','events','integration','audit') AND p.prosecdef`);
      expect(r.rowCount).toBeGreaterThan(0);
      for (const row of r.rows) {
        expect(row.config?.some((c) => c.startsWith('search_path=')), row.f).toBe(true);
      }
    });

    it('the SECURITY DEFINER functions are exactly the allow-list, in every schema that is not a system one', async () => {
      // A definer function runs with its owner's rights, so it can get a service session around the column grants
      // (and around a table with no guard trigger, such as core.project_module since P2-52). Trigger functions are
      // counted too. A new one is added here on purpose, after a security review, or this test fails.
      const r = await admin.query<{ f: string }>(`
        SELECT p.oid::regprocedure::text AS f FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE p.prosecdef AND n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg\\_%'
        ORDER BY 1`);
      expect(r.rows.map((x) => x.f)).toEqual([
        'core.analyze_event_parents()',
        'core.asset_project_period_track()',
        'core.create_range_partitions(text,text,date,integer)',
        'core.drop_partitions_before(text,timestamp with time zone)',
      ]);
    });

    it('no function of the Nexus schemas is executable by PUBLIC, and the api has only the two lookups and the name key', async () => {
      const r = await admin.query<{ f: string; public_x: boolean; api_x: boolean; definer: boolean }>(`
        SELECT p.oid::regprocedure::text AS f,
               has_function_privilege('public', p.oid, 'EXECUTE') AS public_x,
               has_function_privilege('nexus_api', p.oid, 'EXECUTE') AS api_x,
               p.prosecdef AS definer
        FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname IN ('core','access','telemetry','events','integration','audit')`);
      expect(r.rowCount).toBeGreaterThan(5);
      expect(r.rows.filter((x) => x.public_x).map((x) => x.f)).toEqual([]);
      expect(r.rows.filter((x) => x.api_x).map((x) => x.f).sort()).toEqual([
        'access.user_project_ids(uuid,uuid[])',
        'access.user_roles(uuid,uuid[])',
        'core.asset_project_at(uuid,timestamp with time zone)',
        'core.normalise_name(text)',
      ]);
      expect(r.rows.filter((x) => x.definer && x.api_x)).toEqual([]);
    });

    it('a new SECURITY DEFINER function is executable by nobody until it is granted', async () => {
      const owner = await connectAs(db.adminUrl, 'nexus_migrator');
      try {
        await owner.query(`CREATE FUNCTION core.future_definer() RETURNS int LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog AS $$ SELECT 1 $$`);
        const api = await connectAs(db.adminUrl, 'nexus_api');
        try {
          expect(await sqlState(api.query('SELECT core.future_definer()'))).toBe('42501');
        } finally {
          await api.end();
        }
        await owner.query('DROP FUNCTION core.future_definer()');
      } finally {
        await owner.end();
      }
    });
  });

  describe('L2: refresh_rollup_combine', () => {
    it('is SECURITY INVOKER, takes only the two allowed table pairs, and is not callable by the api', async () => {
      const worker = await connectAs(db.adminUrl, 'nexus_worker');
      const api = await connectAs(db.adminUrl, 'nexus_api');
      try {
        const call = (src: string, dst: string): string =>
          src === 'telemetry.rollup_1h'
            ? `SELECT telemetry.refresh_rollup_combine('${src}', '${dst}', '1 day', now() - interval '1 day', now(), 'Asia/Dubai')`
            : `SELECT telemetry.refresh_rollup_combine('${src}', '${dst}', '1 hour', now() - interval '1 day', now())`;
        await worker.query(call('telemetry.rollup_5m', 'telemetry.rollup_1h'));
        await worker.query(call('telemetry.rollup_1h', 'telemetry.rollup_1d'));
        for (const [s, d] of [
          ['telemetry.rollup_5m', 'telemetry.rollup_5m'],
          ['telemetry.rollup_1d', 'telemetry.rollup_1h'],
          ['core.asset', 'telemetry.rollup_1h'],
          ['telemetry.rollup_5m', 'core.project'],
        ] as const) {
          await expect(worker.query(call(s, d)), `${s} -> ${d}`).rejects.toThrow(/only rollup_5m to rollup_1h/);
        }
        expect(await sqlState(api.query(call('telemetry.rollup_5m', 'telemetry.rollup_1h')))).toBe('42501');
        const definer = await admin.query(`SELECT prosecdef FROM pg_proc WHERE proname IN ('refresh_rollup_5m','refresh_rollup_combine')`);
        expect(definer.rows.every((r) => r.prosecdef === false)).toBe(true);
      } finally {
        await worker.end();
        await api.end();
      }
    });
  });

  it('L5: PUBLIC cannot connect to the database or create temp tables', async () => {
    const r = await admin.query<{ n: number }>(`
      SELECT count(*)::int AS n FROM pg_database d, aclexplode(d.datacl) a
      WHERE d.datname = current_database() AND a.grantee = 0 AND a.privilege_type IN ('CONNECT','TEMPORARY')`);
    expect(r.rows[0]!.n).toBe(0);
    for (const role of ['nexus_api', 'nexus_worker', 'nexus_migrator']) {
      const c = await admin.query(`SELECT has_database_privilege($1, current_database(), 'CONNECT') AS ok`, [role]);
      expect(c.rows[0].ok, role).toBe(true);
    }
  });

  it('L6: the api cannot rewrite source identity, seen-at columns or link history of projects and spatial rows', async () => {
    const p = await admin.query<{ id: string }>(
      `INSERT INTO core.project (name) VALUES ('P') RETURNING id`,
    );
    const link = await admin.query<{ id: string }>(
      `INSERT INTO core.project_source (project_id, source_system, external_id, link_method) VALUES ($1,'datoms','x1','created') RETURNING id`,
      [p.rows[0]!.id],
    );
    const b = await admin.query<{ id: string }>(
      `INSERT INTO core.building (project_id, name) VALUES ($1,'B') RETURNING id`, [p.rows[0]!.id]);
    const api = await connectAs(db.adminUrl, 'nexus_api');
    try {
      await api.query(`UPDATE core.project SET name = 'Renamed', client_name = 'C', state = 'active', retired_at = now() WHERE id = $1`, [p.rows[0]!.id]);
      for (const col of ["created_at = now()", "id = gen_random_uuid()"]) {
        expect(await sqlState(api.query(`UPDATE core.project SET ${col} WHERE id = $1`, [p.rows[0]!.id])), col).toBe('42501');
      }
      // Links: only feeds_fields and the unlink columns can change; never delete (ADR 0012).
      for (const col of ["external_id = 'y'", "source_system = 'datoms'", "project_id = project_id", "link_method = 'admin'", "linked_at = now()", "linked_by = NULL", "last_seen_at = now()", "first_seen_at = now()", "retired_at = now()", "source_payload = '{}'", "source_name = 'n'"]) {
        expect(await sqlState(api.query(`UPDATE core.project_source SET ${col} WHERE id = $1`, [link.rows[0]!.id])), col).toBe('42501');
      }
      await api.query(`UPDATE core.project_source SET feeds_fields = false, unlinked_at = now(), unlink_reason = 'r' WHERE id = $1`, [link.rows[0]!.id]);
      expect(await sqlState(api.query(`DELETE FROM core.project_source WHERE id = $1`, [link.rows[0]!.id]))).toBe('42501');
      // Buildings are synced from the model by the worker; the API only reads them (migration 0028, ADR 0026).
      expect(await sqlState(api.query(`UPDATE core.building SET name = 'B2', bim_ref = '{}' WHERE id = $1`, [b.rows[0]!.id]))).toBe('42501');
      expect(await sqlState(api.query(`UPDATE core.building SET external_id = 'q' WHERE id = $1`, [b.rows[0]!.id]))).toBe('42501');
      expect(await sqlState(api.query(`UPDATE core.building SET project_id = project_id WHERE id = $1`, [b.rows[0]!.id]))).toBe('42501');
      // Admin-created rows can still be inserted.
      await api.query(`INSERT INTO core.project (name) VALUES ('Admin P')`);
    } finally {
      await api.end();
    }
  });

  it('L7: the worker has no DELETE except on sync_run, and no access to users or the audit log', async () => {
    const worker = await connectAs(db.adminUrl, 'nexus_worker');
    try {
      await worker.query(`DELETE FROM integration.sync_run WHERE false`);
      for (const t of ['telemetry.latest_packet', 'telemetry.packet', 'core.asset', 'core.project', 'integration.cursor', 'events.event']) {
        expect(await sqlState(worker.query(`DELETE FROM ${t} WHERE false`)), t).toBe('42501');
      }
      for (const t of ['access.app_user', 'access.user_role', 'audit.log']) {
        expect(await sqlState(worker.query(`SELECT 1 FROM ${t} LIMIT 1`)), t).toBe('42501');
      }
      expect(await sqlState(worker.query(`INSERT INTO telemetry.status_map VALUES ('datoms','x','off')`))).toBe('42501');
      await worker.query(`SELECT 1 FROM core.project LIMIT 1`);
    } finally {
      await worker.end();
    }
  });

  it('N1: the worker cannot move events between partitions, nor create an old protected partition', async () => {
    const worker = await connectAs(db.adminUrl, 'nexus_worker');
    try {
      await worker.query(
        `INSERT INTO events.event (occurred_at, source_system, external_id, title) VALUES (now(), 'datoms', 'n1', 't')`,
      );
      for (const col of ["occurred_at = now() - interval '800 days'", "id = gen_random_uuid()", "source_system = 'x'", "external_id = 'y'", 'received_at = now()']) {
        expect(await sqlState(worker.query(`UPDATE events.event SET ${col} WHERE external_id = 'n1'`)), col).toBe('42501');
      }
      // Events never change (ADR 0015, migration 0015): the worker may only fill the two links.
      for (const col of ["title = 'changed'", "severity = 'high'", 'cleared_at = now()', "payload = '{}'"]) {
        expect(await sqlState(worker.query(`UPDATE events.event SET ${col} WHERE external_id = 'n1'`)), col).toBe('42501');
      }
      await worker.query(`UPDATE events.event SET asset_id = gen_random_uuid() WHERE external_id = 'n1'`);
      for (const [parent, step] of [['events.event', 'month'], ['events.event_read', 'month'], ['audit.log', 'month']] as const) {
        await expect(
          worker.query(`SELECT core.create_range_partitions('${parent}', '${step}', DATE '2020-01-01', 1)`),
        ).rejects.toThrow(/730 days/);
        await expect(
          worker.query(`SELECT core.create_range_partitions('${parent}', '${step}', (now() - interval '740 days')::date, 1)`),
        ).rejects.toThrow(/730 days/);
      }
      // Unprotected tables and recent partitions are still fine.
      await worker.query(`SELECT core.create_range_partitions('telemetry.packet', 'day', DATE '2020-06-01', 1)`);
      await worker.query(`SELECT core.create_range_partitions('events.event', 'month', (now() - interval '700 days')::date, 1)`);
    } finally {
      await worker.end();
    }
  });

  it('N7: the partition functions run with UTC and ISO dates whatever the caller sets', async () => {
    const r = await admin.query<{ f: string; config: string[] }>(
      `SELECT proname AS f, proconfig AS config FROM pg_proc WHERE proname IN ('create_range_partitions','drop_partitions_before')`,
    );
    expect(r.rowCount).toBe(2);
    for (const row of r.rows) {
      expect(row.config, row.f).toEqual(expect.arrayContaining(['TimeZone=UTC', 'DateStyle=ISO']));
    }
  });

  it('N6: the worker has exactly the expected privileges on every table', async () => {
    const r = await admin.query<{ rel: string; priv: string }>(`
      SELECT n.nspname || '.' || c.relname AS rel, p.priv
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      CROSS JOIN (VALUES ('SELECT'), ('INSERT'), ('UPDATE'), ('DELETE'), ('TRUNCATE')) p(priv)
      WHERE n.nspname IN ('core','access','telemetry','events','integration','audit')
        AND c.relkind IN ('r','p') AND NOT c.relispartition
        AND has_table_privilege('nexus_worker', c.oid, p.priv)
      ORDER BY 1, 2`);
    const got = new Map<string, string[]>();
    for (const row of r.rows) got.set(row.rel, [...(got.get(row.rel) ?? []), row.priv]);
    const rw = ['INSERT', 'SELECT', 'UPDATE'];
    const telemetryTables = ['asset_location_current','asset_location_history','asset_parameter','asset_status_current','asset_status_history','latest_packet','packet','parameter','rollup_1d','rollup_1h','rollup_5m'];
    const expected = new Map<string, string[]>([
      ['core.asset', rw], ['core.asset_type', rw], ['core.project', ['SELECT']], ['core.project_source', ['SELECT']], ['core.asset_project_period', ['SELECT']],
      ['core.building', ['SELECT']], ['core.district', ['SELECT']], ['core.feature_flag', ['SELECT']],
      ['core.level', ['SELECT']], ['core.setting', ['SELECT']], ['core.source_system', ['SELECT']], ['core.zone', ['SELECT']],
      ['core.nameplate_field', ['SELECT']], // reference data (0017, Q85), read-only like every core table
      ['core.source_site', ['SELECT']], // INSERT and UPDATE are column-level, checked in source-sites.test.ts (0020)
      ['core.project_module', ['SELECT']], // INSERT and UPDATE are column-level since 0036 (P2-50b), checked below and in project-module.test.ts; no DELETE
      ...telemetryTables.map((t): [string, string[]] => ['telemetry.' + t, t === 'parameter' ? ['SELECT'] : rw]), // parameter: INSERT and UPDATE are column-level, checked below (0017 review M1)
      ['telemetry.status_map', ['SELECT']],
      ['events.event', ['INSERT', 'SELECT']],        // UPDATE is column-level, checked below
      ['integration.api_call', ['INSERT', 'SELECT']], // append-only for the worker (S3-03 review L8)
       ['integration.cursor', rw], ['integration.link_todo', ['SELECT']],
      ['integration.sync_run', ['DELETE', 'INSERT', 'SELECT', 'UPDATE']],
    ]);
    expect(Object.fromEntries([...got].sort())).toEqual(Object.fromEntries([...expected].sort()));
    const cols = await admin.query<{ a: string }>(`
      SELECT attname AS a FROM pg_attribute WHERE attrelid = 'events.event'::regclass AND attnum > 0 AND NOT attisdropped
        AND has_column_privilege('nexus_worker', 'events.event', attname, 'UPDATE') ORDER BY 1`);
    expect(cols.rows.map((x) => x.a)).toEqual(['asset_id', 'project_id']); // ADR 0015: events never change, links fill once
    const param = await admin.query<{ a: string }>(`
      SELECT attname AS a FROM pg_attribute WHERE attrelid = 'telemetry.parameter'::regclass AND attnum > 0 AND NOT attisdropped
        AND has_column_privilege('nexus_worker', 'telemetry.parameter', attname, 'UPDATE') ORDER BY 1`);
    expect(param.rows.map((x) => x.a)).toEqual(['data_type', 'last_seen_at']);
    // 0017 security review M1: a new dictionary row carries only its identity and data type.
    const paramInsert = await admin.query<{ a: string }>(`
      SELECT attname AS a FROM pg_attribute WHERE attrelid = 'telemetry.parameter'::regclass AND attnum > 0 AND NOT attisdropped
        AND has_column_privilege('nexus_worker', 'telemetry.parameter', attname, 'INSERT') ORDER BY 1`);
    expect(paramInsert.rows.map((x) => x.a)).toEqual(['data_type', 'key', 'source_system', 'source_type_name']);
    // S3-02 review (L4): the linking writes only these columns; D21-06 (0020) adds the site's position and type, and an
    // UPDATE of the source-owned position and type and of retired_at (the owner trigger guards each one).
    const projectInsert = await admin.query<{ a: string }>(`
      SELECT attname AS a FROM pg_attribute WHERE attrelid = 'core.project'::regclass AND attnum > 0 AND NOT attisdropped
        AND has_column_privilege('nexus_worker', 'core.project', attname, 'INSERT') ORDER BY 1`);
    expect(projectInsert.rows.map((x) => x.a)).toEqual(['latitude', 'longitude', 'name', 'project_type']);
    const projectUpdate = await admin.query<{ a: string }>(`
      SELECT attname AS a FROM pg_attribute WHERE attrelid = 'core.project'::regclass AND attnum > 0 AND NOT attisdropped
        AND has_column_privilege('nexus_worker', 'core.project', attname, 'UPDATE') ORDER BY 1`);
    expect(projectUpdate.rows.map((x) => x.a)).toEqual(['latitude', 'longitude', 'project_type', 'retired_at']);
    const todoInsert = await admin.query<{ a: string }>(`
       SELECT attname AS a FROM pg_attribute WHERE attrelid = 'integration.link_todo'::regclass AND attnum > 0 AND NOT attisdropped
         AND has_column_privilege('nexus_worker', 'integration.link_todo', attname, 'INSERT') ORDER BY 1`);
    expect(todoInsert.rows.map((x) => x.a)).toEqual(['entity_type', 'external_id', 'payload', 'source_system', 'suggested_project_id']);
    const todoUpdate = await admin.query<{ a: string }>(`
      SELECT attname AS a FROM pg_attribute WHERE attrelid = 'integration.link_todo'::regclass AND attnum > 0 AND NOT attisdropped
        AND has_column_privilege('nexus_worker', 'integration.link_todo', attname, 'UPDATE') ORDER BY 1`);
    expect(todoUpdate.rows.map((x) => x.a)).toEqual(['payload', 'resolved_at', 'resolved_by', 'status', 'suggested_project_id']);
    // 0036 (P2-50b): the module rows, the columns the freshness step and the model sync write. Never connected_at,
    // and never the key or feed_kind after the insert.
    const moduleCols = async (priv: string) =>
      (
        await admin.query<{ a: string }>(
          `SELECT attname AS a FROM pg_attribute WHERE attrelid = 'core.project_module'::regclass AND attnum > 0 AND NOT attisdropped
             AND has_column_privilege('nexus_worker', 'core.project_module', attname, $1) ORDER BY 1`,
          [priv],
        )
      ).rows.map((x) => x.a);
    expect(await moduleCols('INSERT')).toEqual([
      'feed_kind', 'last_checked_at', 'last_data_at', 'module_key', 'poll_interval_seconds', 'project_id', 'source_system',
    ]);
    expect(await moduleCols('UPDATE')).toEqual(['last_checked_at', 'last_data_at', 'poll_interval_seconds', 'retired_at']);
  });

  it('L4: unlinked assets are not in the equipment views', async () => {
    await admin.query(`INSERT INTO core.asset (name, source_system, external_id) VALUES ('orphan','datoms','orph')`);
    const v = await admin.query(`SELECT 1 FROM core.v_asset_live WHERE name = 'orphan'`);
    expect(v.rowCount).toBe(0);
    const t = await admin.query(`SELECT 1 FROM core.asset WHERE name = 'orphan'`);
    expect(t.rowCount).toBe(1);
  });

  it('I2: TRUNCATE of an access table is announced to everybody', async () => {
    const listener = new pg.Client({ connectionString: db.adminUrl });
    await listener.connect();
    const got: string[] = [];
    listener.on('notification', (m) => got.push(m.payload ?? ''));
    await listener.query('LISTEN nexus_access');
    await admin.query('TRUNCATE access.user_role');
    await new Promise((r) => setTimeout(r, 200));
    await listener.end();
    expect(got).toEqual(['{"scope":"all"}']);
  });

  it('the sign-in audit gap is a setting with a default of 60 minutes', async () => {
    const r = await admin.query(`SELECT value FROM core.setting WHERE key = 'audit.sign_in_gap_minutes'`);
    expect(r.rows[0].value).toBe(60);
  });

  /**
   * P2-26: hard rules 8 and 9 on the whole migrated catalogue, so a table a later migration adds is covered the day it
   * is added (review M2 and L4). One list of what may lose rows: the DELETE and TRUNCATE grants of `db/roles.sql`, read
   * by `@nexus/config/hard-rules/roles-grants` (the source text guard of `packages/config` reads the same list). Every
   * other table holds synced rows or history, and no service role can remove its rows (Q743). Apart from partition
   * retention: `core.drop_partitions_before` drops whole old partitions as their owner (docs/06 section 14a).
   */
  describe('P2-26: hard rules 8 and 9 on the whole catalogue', () => {
    const GRANTS = deleteGrants(readFileSync(new URL('../roles.sql', import.meta.url), 'utf8'));
    const SERVICE_ROLES = ['nexus_api', 'nexus_worker'];
    const key = (g: { role: string; privilege: string; table: string }): string => `${g.role} ${g.privilege} ${g.table}`;
    /** Every schema but the catalogue's own. */
    const USER_SCHEMAS = `n.nspname NOT LIKE 'pg\\_%' AND n.nspname <> 'information_schema'`;
    /** SECURITY DEFINER functions that may remove rows of a table not on the list, and why (docs/06 section 14a). */
    const DEFINER_EXCEPTIONS: Record<string, string> = {
      'core.drop_partitions_before': 'partition retention: drops partitions older than the retention, never younger than 730 days for audit and events',
    };

    it('rule 8: the service roles can DELETE or TRUNCATE exactly what db/roles.sql grants, in every schema', async () => {
      expect(GRANTS.length).toBeGreaterThan(0);
      for (const g of GRANTS) expect(SERVICE_ROLES, key(g)).toContain(g.role);
      const found = await admin.query<{ role: string; privilege: string; table: string }>(
        `SELECT r AS role, p AS privilege, format('%I.%I', n.nspname, c.relname) AS "table"
           FROM pg_class c
           JOIN pg_namespace n ON n.oid = c.relnamespace
          CROSS JOIN unnest($1::text[]) AS r
          CROSS JOIN unnest(ARRAY['DELETE', 'TRUNCATE']) AS p
          WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f') AND ${USER_SCHEMAS} AND has_table_privilege(r, c.oid, p)`,
        [SERVICE_ROLES],
      );
      expect(found.rows.map(key).sort()).toEqual(GRANTS.map(key).sort());
    });

    it('rule 8: no table a role may remove rows of carries a source key (source_system and external_id)', async () => {
      const keyed = await admin.query<{ t: string }>(
        `SELECT format('%I.%I', n.nspname, c.relname) AS t
           FROM pg_class c
           JOIN pg_namespace n ON n.oid = c.relnamespace
           JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
          WHERE c.relkind IN ('r', 'p') AND ${USER_SCHEMAS} AND a.attname IN ('source_system', 'external_id')
          GROUP BY 1
         HAVING count(*) = 2`,
      );
      const synced = keyed.rows.map((r) => r.t);
      // The check is not empty: the synced tables of phase 1 and of phase 2 are found.
      expect(synced).toEqual(
        expect.arrayContaining(['core.asset', 'core.building', 'core.level', 'core.zone', 'bim.model', 'bim.source_project']),
      );
      expect(synced.filter((t) => GRANTS.some((g) => g.table === t))).toEqual([]);
    });

    it('rule 8: no SECURITY DEFINER function removes rows of a table off the list, but partition retention (L4)', async () => {
      const definers = await admin.query<{ fn: string; src: string }>(
        `SELECT format('%I.%I', n.nspname, p.proname) AS fn, p.prosrc AS src
           FROM pg_proc p
           JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE p.prosecdef AND ${USER_SCHEMAS}`,
      );
      expect(definers.rows.map((r) => r.fn)).toEqual(expect.arrayContaining(Object.keys(DEFINER_EXCEPTIONS)));
      const allowed = new Set(GRANTS.map((g) => g.table));
      const wrong: string[] = [];
      for (const { fn, src } of definers.rows) {
        const removes = [
          ...src.matchAll(/\b(?:DELETE\s+FROM|TRUNCATE(?:\s+TABLE)?)\s+(?:ONLY\s+)?([\w."]+|%[sIL])?/gi),
          ...src.matchAll(/\bMERGE\s+INTO\s+(?:ONLY\s+)?([\w."]+|%[sIL])?[^;]*?\bTHEN\s+DELETE\b/gi),
          ...src.matchAll(/\b(DROP\s+TABLE)\b/gi),
        ];
        for (const m of removes) {
          const target = m[0].toUpperCase().startsWith('DROP') ? 'DROP TABLE' : (m[1] ?? '?').replace(/"/g, '');
          if (target === 'DROP TABLE' || !allowed.has(target)) {
            if (!(fn in DEFINER_EXCEPTIONS)) wrong.push(`${fn}: ${m[0].trim()}`);
          }
        }
      }
      expect(wrong).toEqual([]);
      // The exception is what it says: the retention function drops partitions and deletes no rows.
      const retention = definers.rows.find((r) => r.fn === 'core.drop_partitions_before')!.src;
      expect(retention).toMatch(/DROP TABLE/);
      expect(retention).not.toMatch(/\bDELETE\s+FROM\b|\bTRUNCATE\b/i);
    });

    it('P2-26 acceptance: no column of a phase 2 table can name a person, and none points at a user', async () => {
      // The phase 2 tables, read from the migrations of phase 2 (0026, P2-02, and later; the Up part of each): every
      // table, view or materialised view one creates, and every table one alters in any way. The whole of each is
      // checked. A source sends who made or changed a file (`createUserName` …); Nexus keeps none of it (ADR 0026,
      // docs/06). Read from the files because the catalogue does not record which migration made a table.
      // The direction is broad on purpose: a phase 1 table a phase 2 migration touches is checked whole, its old
      // columns too, so the list can only be too wide, never too narrow.
      const migrations = new URL('../migrations/', import.meta.url);
      const phase2 = new Set<string>();
      const dynamic: string[] = [];
      const PART = String.raw`(?:"[^"]+"|[a-z_][a-z0-9_]*)`;
      const made = new RegExp(
        String.raw`\b(?:CREATE\s+(?:OR\s+REPLACE\s+)?(?:MATERIALIZED\s+|UNLOGGED\s+)?(?:TABLE|VIEW)(?:\s+IF\s+NOT\s+EXISTS)?|ALTER\s+TABLE(?:\s+IF\s+EXISTS)?(?:\s+ONLY)?)\s+(${PART})\s*\.\s*(${PART})`,
        'gi',
      );
      /** A part as the catalogue names it: a quoted part as written, any other in lower case. */
      const part = (p: string): string => (p.startsWith('"') ? p.slice(1, -1) : p.toLowerCase());
      for (const file of readdirSync(migrations).filter((f) => /^\d{4}_.*\.sql$/.test(f) && Number(f.slice(0, 4)) >= 26)) {
        const up = readFileSync(new URL(file, migrations), 'utf8').split(/^-- Down Migration/m)[0]!.replace(/--[^\n]*/g, '');
        for (const m of up.matchAll(made)) phase2.add(`${part(m[1]!)}.${part(m[2]!)}`);
        // A table made or changed from a string (`EXECUTE format('CREATE TABLE …')`) cannot be read here: fail closed.
        for (const m of up.matchAll(/\bEXECUTE\s+(?:format\s*\(\s*)?(?:'|\$\w*\$)[^;]*?\b(?:CREATE|ALTER)\b[^;]*?\b(?:TABLE|VIEW)\b/gi)) {
          dynamic.push(`${file}: ${m[0].slice(0, 60)}`);
        }
      }
      expect(dynamic, 'a phase 2 migration makes or changes a table from a string: name it here').toEqual([]);
      // The derivation is not empty: the bim schema, the module rows and the spatial tables the model sync fills.
      expect([...phase2]).toEqual(
        expect.arrayContaining(['bim.model', 'bim.source_item', 'core.project_module', 'core.building', 'core.level', 'core.zone']),
      );
      expect(phase2.size).toBeGreaterThanOrEqual(12);
      const PHASE2 = `n.nspname || '.' || c.relname = ANY ($1::text[])`;
      const tables = [[...phase2]];
      const personLike = await admin.query<{ c: string }>(
        `SELECT format('%I.%I.%I', n.nspname, c.relname, a.attname) AS c
           FROM pg_attribute a
           JOIN pg_class c ON c.oid = a.attrelid
           JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE a.attnum > 0 AND NOT a.attisdropped AND c.relkind IN ('r', 'p', 'v', 'm') AND ${PHASE2}
            AND a.attname ~* '(^|_)(user|person|author|owner|email|uploader|creator|modifier|by)(_|$)'
          ORDER BY 1`,
        tables,
      );
      expect(personLike.rows.map((r) => r.c)).toEqual([]);
      const toUser = await admin.query<{ c: string }>(
        `SELECT con.conname AS c
           FROM pg_constraint con
           JOIN pg_class c ON c.oid = con.conrelid
           JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE con.contype = 'f' AND con.confrelid = 'access.app_user'::regclass AND ${PHASE2}`,
        tables,
      );
      expect(toUser.rows.map((r) => r.c)).toEqual([]);
      // The check reads real relations: every name the migrations gave is one the database has.
      const count = await admin.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE c.relkind IN ('r', 'p', 'v', 'm') AND ${PHASE2}`,
        tables,
      );
      expect(count.rows[0]!.n).toBe(phase2.size);
    });

    it('rule 9: no column of any schema is a timestamp without time zone, or an array of one', async () => {
      const columns = await admin.query<{ c: string }>(
        `SELECT format('%I.%I.%I', n.nspname, c.relname, a.attname) AS c
           FROM pg_attribute a
           JOIN pg_class c ON c.oid = a.attrelid
           JOIN pg_namespace n ON n.oid = c.relnamespace
           JOIN pg_type t ON t.oid = a.atttypid
          WHERE a.attnum > 0 AND NOT a.attisdropped AND c.relkind IN ('r', 'p', 'v', 'm', 'f') AND ${USER_SCHEMAS}
            AND t.typname IN ('timestamp', '_timestamp')
            -- The migration tool's own table (node-pg-migrate's run log), not Nexus data: the one exception.
            AND format('%I.%I.%I', n.nspname, c.relname, a.attname) <> 'public.pgmigrations.run_on'
          ORDER BY 1`,
      );
      expect(columns.rows.map((r) => r.c)).toEqual([]);
      // The check reads real columns: there are time columns, all of them with the time zone.
      const tz = await admin.query<{ n: number }>(
        `SELECT count(*)::int AS n
           FROM pg_attribute a
           JOIN pg_class c ON c.oid = a.attrelid
           JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE a.attnum > 0 AND NOT a.attisdropped AND c.relkind IN ('r', 'p') AND ${USER_SCHEMAS}
            AND a.atttypid = 'timestamptz'::regtype`,
      );
      expect(tz.rows[0]!.n).toBeGreaterThan(20);
    });
  });
});
