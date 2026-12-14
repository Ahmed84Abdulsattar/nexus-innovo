import { randomBytes, randomUUID } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate } from '../src/admin/migrate.js';
import { createTestDatabase, testDatabaseAdminUrl, type TestDatabase } from '../src/testing.js';

/**
 * Migration 0021_data_issue_reports (DI-02; ADR 0016; Q64, Q95; plan docs/sprints/Q64-data-issue.md):
 * events.data_issue and events.data_issue_read, their CHECKs, the three permissions and their role grants, the three
 * deploy-only settings, the guard's data_issue. prefix, and the grants (worker nothing; API no DELETE and no UPDATE of
 * the report itself). Every app-role case runs as nexus_* itself AND as a login that is only a MEMBER of it (the Azure
 * Entra login pattern).
 */

/** 0021 and every migration after it: the down test reverts them all, so a later migration does not break it. */
const FROM_0021 = readdirSync(fileURLToPath(new URL('../migrations/', import.meta.url)))
  .filter((f) => /^\d{4}_.+\.sql$/.test(f))
  .map((f) => f.replace(/\.sql$/, ''))
  .filter((name) => name >= '0021_data_issue_reports')
  .sort();

const PERMISSIONS = ['data_issue.read', 'data_issue.report', 'data_issue.resolve'];
const SETTINGS: Record<string, number> = {
  'data_issue.max_per_user_per_hour': 10,
  'data_issue.max_per_user_per_day': 30,
  'data_issue.unread_window_days': 30,
};

const sqlState = (p: Promise<unknown>): Promise<string | undefined> =>
  p.then(
    () => undefined,
    (e: { code?: string }) => e.code,
  );

describe.skipIf(testDatabaseAdminUrl === undefined)('0021_data_issue_reports (PostgreSQL)', () => {
  let db: TestDatabase;
  let admin: pg.Client;
  const suffix = randomBytes(4).toString('hex');
  const entraApi = `nexus_test_di_api_${suffix}`; // member of nexus_api only, like the Azure login
  const entraWorker = `nexus_test_di_wrk_${suffix}`; // member of nexus_worker only
  const roles = [entraApi, entraWorker];

  const projectA = randomUUID();
  const projectB = randomUUID();
  const asset = randomUUID();
  const reporter = randomUUID();
  const resolver = randomUUID();
  let issueId = '';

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

  /** Inserts a report as the administrator; `patch` overrides columns. */
  const insertIssue = async (patch: Record<string, unknown> = {}): Promise<string> => {
    const row: Record<string, unknown> = {
      project_id: projectA,
      context: 'device_card',
      description: 'Fuel level looks wrong',
      reported_by: reporter,
      ...patch,
    };
    const cols = Object.keys(row);
    const r = await admin.query<{ id: string }>(
      `INSERT INTO events.data_issue (${cols.join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING id`,
      Object.values(row),
    );
    return r.rows[0]!.id;
  };

  beforeAll(async () => {
    db = await createTestDatabase();
    admin = new pg.Client({ connectionString: db.adminUrl });
    await admin.connect();
    await admin.query(`CREATE ROLE "${entraApi}" LOGIN IN ROLE nexus_api`);
    await admin.query(`CREATE ROLE "${entraWorker}" LOGIN IN ROLE nexus_worker`);
    await admin.query(`INSERT INTO core.project (id, name) VALUES ($1, 'DI project A'), ($2, 'DI project B')`, [
      projectA,
      projectB,
    ]);
    await admin.query(
      `INSERT INTO core.asset (id, name, source_system, external_id, project_id) VALUES ($1, 'DG 1', 'datoms', 'di-1', $2)`,
      [asset, projectA],
    );
    await admin.query(
      `INSERT INTO access.app_user (id, entra_oid, tenant_id, display_name) VALUES ($1, $2, $3, 'Reporter'), ($4, $5, $3, 'Resolver')`,
      [reporter, randomUUID(), randomUUID(), resolver, randomUUID()],
    );
    issueId = await insertIssue({ asset_id: asset, parameter_key: 'fuel_level' });
  });

  afterAll(async () => {
    for (const r of roles) await admin?.query(`DROP OWNED BY "${r}"`).catch(() => undefined);
    await admin?.end();
    await db?.drop();
    const cleanup = new pg.Client({ connectionString: testDatabaseAdminUrl });
    await cleanup.connect();
    try {
      for (const r of roles) await cleanup.query(`DROP ROLE IF EXISTS "${r}"`).catch(() => undefined);
    } finally {
      await cleanup.end();
    }
  });

  describe('tables', () => {
    it('stores a report with its defaults: open, reported_at = updated_at = now()', async () => {
      const r = await admin.query(
        `SELECT status, resolved_at, resolved_by, resolution_note FROM events.data_issue WHERE id = $1`,
        [issueId],
      );
      expect(r.rows[0]).toMatchObject({ status: 'open', resolved_at: null, resolved_by: null, resolution_note: null });
      const id = await insertIssue();
      const t = await admin.query(
        `SELECT reported_at <= now() AND reported_at > now() - interval '1 minute' AS recent FROM events.data_issue WHERE id = $1`,
        [id],
      );
      expect(t.rows[0].recent).toBe(true);
    });

    it('is not partitioned and has the three indexes (one partial on open reports)', async () => {
      const r = await admin.query(`SELECT relkind FROM pg_class WHERE oid = 'events.data_issue'::regclass`);
      expect(r.rows[0].relkind).toBe('r');
      const idx = await admin.query<{ name: string; def: string }>(
        `SELECT indexrelid::regclass::text AS name, pg_get_indexdef(indexrelid) AS def
           FROM pg_index WHERE indrelid = 'events.data_issue'::regclass AND NOT indisprimary ORDER BY 1`,
      );
      expect(idx.rows.map((i) => i.name)).toEqual([
        'events.data_issue_open_project_time_idx',
        'events.data_issue_project_time_idx',
        'events.data_issue_reporter_time_idx',
      ]);
      expect(idx.rows[0]!.def).toMatch(/\(project_id, reported_at DESC\) WHERE \(status = 'open'::text\)$/);
      expect(idx.rows[1]!.def).toMatch(/\(project_id, reported_at DESC\)$/);
      expect(idx.rows[2]!.def).toMatch(/\(reported_by, reported_at DESC\)$/);
    });

    it('has no ON DELETE CASCADE: a referenced project, asset or user cannot be deleted under a report', async () => {
      const r = await admin.query<{ confdeltype: string }>(
        `SELECT confdeltype FROM pg_constraint
          WHERE contype = 'f' AND conrelid IN ('events.data_issue'::regclass, 'events.data_issue_read'::regclass)`,
      );
      expect(r.rows.length).toBe(6);
      for (const row of r.rows) expect(row.confdeltype).toBe('a'); // NO ACTION
      // Project B has no asset: only the report holds it.
      await insertIssue({ project_id: projectB });
      expect(await sqlState(admin.query(`DELETE FROM core.project WHERE id = $1`, [projectB]))).toBe('23503');
      expect(await sqlState(admin.query(`DELETE FROM access.app_user WHERE id = $1`, [reporter]))).toBe('23503');
    });

    it('touches updated_at on update', async () => {
      const id = await insertIssue();
      await admin.query(`UPDATE events.data_issue SET updated_at = '2001-01-01' WHERE id = $1`, [id]);
      const r = await admin.query(`SELECT updated_at > now() - interval '1 minute' AS touched FROM events.data_issue WHERE id = $1`, [id]);
      expect(r.rows[0].touched).toBe(true);
    });

    it.each<[string, Record<string, unknown>]>([
      ['empty parameter_key', { asset_id: 'ASSET', parameter_key: '' }],
      ['parameter_key over 128', { asset_id: 'ASSET', parameter_key: 'k'.repeat(129) }],
      ['parameter_key without asset', { parameter_key: 'fuel_level' }],
      ['data_to without data_from', { data_to: '2026-01-01T00:00:00Z' }],
      ['data_to equal to data_from', { data_from: '2026-01-01T00:00:00Z', data_to: '2026-01-01T00:00:00Z' }],
      ['data_to before data_from', { data_from: '2026-01-02T00:00:00Z', data_to: '2026-01-01T00:00:00Z' }],
      ['context with a capital', { context: 'Device_card' }],
      ['context with a space', { context: 'device card' }],
      ['context over 32', { context: 'a'.repeat(33) }],
      ['empty context', { context: '' }],
      ['context with a trailing newline', { context: 'project\n' }],
      ['empty description', { description: '' }],
      ['description over 1,000', { description: 'x'.repeat(1001) }],
      ['unknown status', { status: 'closed' }],
      ['open with resolved_at', { resolved_at: '2026-01-01T00:00:00Z' }],
      ['open with resolved_by', { resolved_by: 'RESOLVER' }],
      ['open with a note', { resolution_note: 'done' }],
      ['resolved without resolved_by', { status: 'resolved', resolved_at: '2026-01-01T00:00:00Z' }],
      ['resolved without resolved_at', { status: 'resolved', resolved_by: 'RESOLVER' }],
      [
        'resolved with an empty note',
        { status: 'resolved', resolved_at: '2026-01-01T00:00:00Z', resolved_by: 'RESOLVER', resolution_note: '' },
      ],
      [
        'resolved with a note over 1,000',
        { status: 'resolved', resolved_at: '2026-01-01T00:00:00Z', resolved_by: 'RESOLVER', resolution_note: 'x'.repeat(1001) },
      ],
    ])('CHECK refuses %s (23514)', async (_name, patch) => {
      const resolved = Object.fromEntries(
        Object.entries(patch).map(([k, v]) => [k, v === 'ASSET' ? asset : v === 'RESOLVER' ? resolver : v]),
      );
      expect(await sqlState(insertIssue(resolved))).toBe('23514');
    });

    it.each<[string, Record<string, unknown>]>([
      ['1,000 code points of emoji', { description: '\u{1F525}'.repeat(1000) }],
      ['128-character key', { asset_id: 'ASSET', parameter_key: 'k'.repeat(128) }],
      ['a reading time only', { data_from: '2026-01-01T00:00:00Z' }],
      ['a range', { data_from: '2026-01-01T00:00:00Z', data_to: '2026-01-01T00:00:01Z' }],
      ['32-character context', { context: 'a_'.repeat(16) }],
      ['resolved without a note', { status: 'resolved', resolved_at: '2026-01-01T00:00:00Z', resolved_by: 'RESOLVER' }],
      [
        'resolved with a note',
        { status: 'resolved', resolved_at: '2026-01-01T00:00:00Z', resolved_by: 'RESOLVER', resolution_note: 'x'.repeat(1000) },
      ],
    ])('CHECK accepts %s', async (_name, patch) => {
      const resolved = Object.fromEntries(
        Object.entries(patch).map(([k, v]) => [k, v === 'ASSET' ? asset : v === 'RESOLVER' ? resolver : v]),
      );
      expect(await sqlState(insertIssue(resolved))).toBeUndefined();
    });

    it('refuses unknown projects, assets and users (23503)', async () => {
      expect(await sqlState(insertIssue({ project_id: randomUUID() }))).toBe('23503');
      expect(await sqlState(insertIssue({ asset_id: randomUUID() }))).toBe('23503');
      expect(await sqlState(insertIssue({ reported_by: randomUUID() }))).toBe('23503');
      expect(
        await sqlState(
          admin.query(`INSERT INTO events.data_issue_read (user_id, data_issue_id) VALUES ($1, $2)`, [reporter, randomUUID()]),
        ),
      ).toBe('23503');
    });
  });

  describe('grants', () => {
    const workerStatements = (id: string): string[] => [
      `SELECT count(*) FROM events.data_issue`,
      `SELECT count(*) FROM events.data_issue_read`,
      `SELECT description FROM events.data_issue WHERE id = '${id}'`,
      `INSERT INTO events.data_issue (project_id, context, description, reported_by) VALUES ('${projectA}', 'project', 'x', '${reporter}')`,
      `UPDATE events.data_issue SET status = 'open' WHERE id = '${id}'`,
      `DELETE FROM events.data_issue WHERE id = '${id}'`,
      `TRUNCATE events.data_issue_read, events.data_issue`,
      `INSERT INTO events.data_issue_read (user_id, data_issue_id) VALUES ('${reporter}', '${id}')`,
      `UPDATE events.data_issue_read SET read_at = now()`,
      `DELETE FROM events.data_issue_read`,
      `TRUNCATE events.data_issue_read`,
    ];

    it.each(['nexus_worker', 'entra worker member'])('%s has no privilege on either table (42501 for every statement)', async (who) => {
      const role = who === 'nexus_worker' ? 'nexus_worker' : entraWorker;
      await as(role, async (c) => {
        for (const sql of workerStatements(issueId)) expect(await sqlState(c.query(sql)), sql).toBe('42501');
      });
      const priv = await admin.query(
        `SELECT has_table_privilege('nexus_worker', t, p) AS has
           FROM unnest(ARRAY['events.data_issue', 'events.data_issue_read']) t,
                unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']) p`,
      );
      expect(priv.rows.every((r) => r.has === false)).toBe(true);
      const cols = await admin.query(
        `SELECT count(*)::int AS n FROM information_schema.column_privileges
          WHERE grantee = 'nexus_worker' AND table_schema = 'events' AND table_name IN ('data_issue', 'data_issue_read')`,
      );
      expect(cols.rows[0].n).toBe(0);
    });

    it.each(['nexus_api', 'entra api member'])('%s reads both tables, inserts a report and a read row', async (who) => {
      const role = who === 'nexus_api' ? 'nexus_api' : entraApi;
      await as(role, async (c) => {
        const r = await c.query<{ id: string; status: string }>(
          `INSERT INTO events.data_issue (project_id, asset_id, parameter_key, data_from, data_to, context, description, reported_by)
           VALUES ($1, $2, 'fuel_level', '2026-01-01T00:00:00Z', '2026-01-02T00:00:00Z', 'explorer', 'Looks wrong', $3)
           RETURNING id, status`,
          [projectA, asset, reporter],
        );
        expect(r.rows[0]!.status).toBe('open');
        await c.query(`INSERT INTO events.data_issue_read (user_id, data_issue_id) VALUES ($1, $2)`, [resolver, r.rows[0]!.id]);
        // Mark-read is idempotent (ON CONFLICT DO NOTHING needs only INSERT and SELECT).
        const again = await c.query(
          `INSERT INTO events.data_issue_read (user_id, data_issue_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
          [resolver, r.rows[0]!.id],
        );
        expect(again.rowCount).toBe(0);
        const read = await c.query(`SELECT count(*)::int AS n FROM events.data_issue_read WHERE data_issue_id = $1`, [
          r.rows[0]!.id,
        ]);
        expect(read.rows[0].n).toBe(1);
      });
    });

    it.each(['nexus_api', 'entra api member'])('%s resolves and reopens (status and resolution columns only)', async (who) => {
      const role = who === 'nexus_api' ? 'nexus_api' : entraApi;
      const id = await insertIssue();
      await as(role, async (c) => {
        await c.query(
          `UPDATE events.data_issue SET status = 'resolved', resolved_at = now(), resolved_by = $2, resolution_note = 'Checked'
            WHERE id = $1`,
          [id, resolver],
        );
        await c.query(
          `UPDATE events.data_issue SET status = 'open', resolved_at = NULL, resolved_by = NULL, resolution_note = NULL, updated_at = now()
            WHERE id = $1`,
          [id],
        );
      });
      const r = await admin.query(`SELECT status, resolved_by FROM events.data_issue WHERE id = $1`, [id]);
      expect(r.rows[0]).toEqual({ status: 'open', resolved_by: null });
    });

    it.each(['nexus_api', 'entra api member'])(
      '%s cannot DELETE, TRUNCATE, or UPDATE the report itself (42501)',
      async (who) => {
        const role = who === 'nexus_api' ? 'nexus_api' : entraApi;
        const refused = [
          `DELETE FROM events.data_issue WHERE id = '${issueId}'`,
          `DELETE FROM events.data_issue_read`,
          `TRUNCATE events.data_issue_read, events.data_issue`,
          `TRUNCATE events.data_issue_read`,
          `UPDATE events.data_issue SET description = 'rewritten' WHERE id = '${issueId}'`,
          `UPDATE events.data_issue SET reported_by = '${resolver}' WHERE id = '${issueId}'`,
          `UPDATE events.data_issue SET reported_at = '2001-01-01' WHERE id = '${issueId}'`,
          `UPDATE events.data_issue SET project_id = '${projectB}' WHERE id = '${issueId}'`,
          `UPDATE events.data_issue SET asset_id = NULL, parameter_key = NULL WHERE id = '${issueId}'`,
          `UPDATE events.data_issue SET parameter_key = 'other' WHERE id = '${issueId}'`,
          `UPDATE events.data_issue SET data_from = now() WHERE id = '${issueId}'`,
          `UPDATE events.data_issue SET data_to = now() WHERE id = '${issueId}'`,
          `UPDATE events.data_issue SET context = 'project' WHERE id = '${issueId}'`,
          `UPDATE events.data_issue SET id = gen_random_uuid() WHERE id = '${issueId}'`,
          `UPDATE events.data_issue_read SET read_at = now()`,
        ];
        await as(role, async (c) => {
          for (const sql of refused) expect(await sqlState(c.query(sql)), sql).toBe('42501');
        });
        const r = await admin.query(`SELECT description, reported_by, project_id FROM events.data_issue WHERE id = $1`, [issueId]);
        expect(r.rows[0]).toEqual({ description: 'Fuel level looks wrong', reported_by: reporter, project_id: projectA });
      },
    );

    it.each(['nexus_api', 'entra api member'])(
      '%s cannot choose id, reported_at, status, the resolution or read_at on insert (42501)',
      async (who) => {
        const role = who === 'nexus_api' ? 'nexus_api' : entraApi;
        const base = `project_id, context, description, reported_by`;
        const vals = `'${projectA}', 'project', 'x', '${reporter}'`;
        const refused = [
          `INSERT INTO events.data_issue (${base}, id) VALUES (${vals}, gen_random_uuid())`,
          `INSERT INTO events.data_issue (${base}, reported_at) VALUES (${vals}, '2001-01-01')`,
          `INSERT INTO events.data_issue (${base}, status, resolved_at, resolved_by) VALUES (${vals}, 'resolved', now(), '${resolver}')`,
          `INSERT INTO events.data_issue (${base}, updated_at) VALUES (${vals}, now())`,
          `INSERT INTO events.data_issue_read (user_id, data_issue_id, read_at) VALUES ('${reporter}', '${issueId}', '2001-01-01')`,
        ];
        await as(role, async (c) => {
          for (const sql of refused) expect(await sqlState(c.query(sql)), sql).toBe('42501');
        });
      },
    );

    it('nexus_api holds exactly the planned privileges', async () => {
      const table = await admin.query<{ t: string; p: string }>(
        `SELECT t, p FROM unnest(ARRAY['events.data_issue', 'events.data_issue_read']) t,
                         unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']) p
          WHERE has_table_privilege('nexus_api', t, p) ORDER BY 1, 2`,
      );
      // has_table_privilege(INSERT/UPDATE) is false with column grants only.
      expect(table.rows).toEqual([
        { t: 'events.data_issue', p: 'SELECT' },
        { t: 'events.data_issue_read', p: 'SELECT' },
      ]);
      const cols = await admin.query<{ table_name: string; privilege_type: string; cols: string }>(
        `SELECT table_name, privilege_type, string_agg(column_name, ',' ORDER BY column_name) AS cols
           FROM information_schema.column_privileges
          WHERE grantee = 'nexus_api' AND table_schema = 'events' AND table_name IN ('data_issue', 'data_issue_read')
            AND privilege_type <> 'SELECT'
          GROUP BY 1, 2 ORDER BY 1, 2`,
      );
      expect(cols.rows).toEqual([
        {
          table_name: 'data_issue',
          privilege_type: 'INSERT',
          cols: 'asset_id,context,data_from,data_to,description,parameter_key,project_id,reported_by',
        },
        { table_name: 'data_issue', privilege_type: 'UPDATE', cols: 'resolution_note,resolved_at,resolved_by,status,updated_at' },
        { table_name: 'data_issue_read', privilege_type: 'INSERT', cols: 'data_issue_id,user_id' },
      ]);
    });

    it('PUBLIC has nothing on either table', async () => {
      const r = await admin.query(
        `SELECT count(*)::int AS n FROM information_schema.table_privileges
          WHERE grantee = 'PUBLIC' AND table_schema = 'events' AND table_name IN ('data_issue', 'data_issue_read')`,
      );
      expect(r.rows[0].n).toBe(0);
    });
  });

  describe('settings guard (0011, extended by 0021)', () => {
    it('seeds the three settings with their defaults', async () => {
      const r = await admin.query<{ key: string; value: number; description: string }>(
        `SELECT key, value, description FROM core.setting WHERE key LIKE 'data\\_issue.%' ORDER BY key`,
      );
      expect(Object.fromEntries(r.rows.map((x) => [x.key, x.value]))).toEqual(SETTINGS);
      for (const row of r.rows) expect(row.description).toMatch(/Deploy-only \(ADR 0016\)/);
    });

    it.each(['nexus_api', 'entra api member'])('refuses %s every write to data_issue.* (42501)', async (who) => {
      const role = who === 'nexus_api' ? 'nexus_api' : entraApi;
      await as(role, async (c) => {
        for (const key of Object.keys(SETTINGS)) {
          for (const value of ['1000', '10', '0']) {
            expect(await sqlState(c.query(`UPDATE core.setting SET value = $2::jsonb WHERE key = $1`, [key, value])), key).toBe(
              '42501',
            );
          }
        }
        for (const key of ['data_issue.new_limit', ' DATA_ISSUE.max_per_user_per_hour ', 'Data_Issue.x']) {
          expect(await sqlState(c.query(`INSERT INTO core.setting (key, value) VALUES ($1, '5')`, [key])), key).toBe('42501');
        }
        // The named branch (not only the allowlist's ELSE) refuses it.
        await expect(
          c.query(`UPDATE core.setting SET value = '1000' WHERE key = 'data_issue.max_per_user_per_hour'`),
        ).rejects.toThrow(/"data_issue.max_per_user_per_hour" is deploy-only: the API role may not write it \(data issue limits, ADR 0016\)/);
      });
      const r = await admin.query(`SELECT value FROM core.setting WHERE key = 'data_issue.max_per_user_per_hour'`);
      expect(r.rows[0].value).toBe(10);
    });

    it('still lets the API write an admin-editable key, and the administrator write data_issue.*', async () => {
      await as(entraApi, (c) => c.query(`UPDATE core.setting SET value = '120' WHERE key = 'display.stale_after_seconds'`));
      await admin.query(`UPDATE core.setting SET value = '12' WHERE key = 'data_issue.max_per_user_per_hour'`);
      await admin.query(`UPDATE core.setting SET value = '10' WHERE key = 'data_issue.max_per_user_per_hour'`);
    });
  });

  describe('permissions', () => {
    it('seeds the three keys with descriptions', async () => {
      const r = await admin.query<{ key: string; description: string }>(
        `SELECT key, description FROM access.permission WHERE key LIKE 'data\\_issue.%' ORDER BY key`,
      );
      expect(r.rows.map((x) => x.key)).toEqual(PERMISSIONS);
      for (const row of r.rows) expect(row.description.length).toBeGreaterThan(10);
    });

    it('grants them per role as the plan says (report: every role; read and resolve: admin, leadership, PM)', async () => {
      const r = await admin.query<{ role_code: string; keys: string[] }>(
        `SELECT role_code, array_agg(permission_key ORDER BY permission_key) AS keys
           FROM access.role_permission WHERE permission_key LIKE 'data\\_issue.%' GROUP BY 1 ORDER BY 1`,
      );
      expect(Object.fromEntries(r.rows.map((x) => [x.role_code, x.keys]))).toEqual({
        admin: PERMISSIONS,
        leadership: PERMISSIONS,
        project_manager: PERMISSIONS,
        site_user: ['data_issue.report'],
        viewer: ['data_issue.report'],
      });
    });

    it('leaves the role totals at admin 18, leadership 10, project_manager 10, site_user 6, viewer 4', async () => {
      const r = await admin.query<{ role_code: string; n: number }>(
        `SELECT role_code, count(*)::int AS n FROM access.role_permission GROUP BY 1 ORDER BY 1`,
      );
      expect(Object.fromEntries(r.rows.map((x) => [x.role_code, x.n]))).toEqual({
        admin: 18,
        leadership: 10,
        project_manager: 10,
        site_user: 6,
        viewer: 4,
      });
      const all = await admin.query(`SELECT count(*)::int AS n FROM access.permission`);
      expect(all.rows[0].n).toBe(18);
    });

    it('the API cannot grant itself one (reference data, 42501)', async () => {
      await as(entraApi, async (c) => {
        expect(
          await sqlState(c.query(`INSERT INTO access.role_permission VALUES ('viewer', 'data_issue.read')`)),
        ).toBe('42501');
        expect(
          await sqlState(c.query(`DELETE FROM access.role_permission WHERE permission_key = 'data_issue.report'`)),
        ).toBe('42501');
      });
    });
  });

  it('down drops the tables, permissions, settings and the guard branch; up puts them back', async () => {
    const fresh = await createTestDatabase();
    const c = new pg.Client({ connectionString: fresh.adminUrl });
    const state = async (): Promise<Record<string, unknown>> =>
      (
        await c.query(`
          SELECT to_regclass('events.data_issue') IS NOT NULL AS issue,
                 to_regclass('events.data_issue_read') IS NOT NULL AS read,
                 (SELECT count(*)::int FROM access.permission WHERE key LIKE 'data\\_issue.%') AS permissions,
                 (SELECT count(*)::int FROM access.role_permission WHERE permission_key LIKE 'data\\_issue.%') AS grants,
                 (SELECT count(*)::int FROM core.setting WHERE key LIKE 'data\\_issue.%') AS settings,
                 (SELECT prosrc LIKE '%data_issue.%' FROM pg_proc WHERE oid = 'core.guard_setting_write'::regproc) AS guard`)
      ).rows[0];
    try {
      await c.connect();
      const up = { issue: true, read: true, permissions: 3, grants: 11, settings: 3, guard: true };
      expect(await state()).toEqual(up);
      const down = await migrate({ url: fresh.adminUrl, direction: 'down', count: FROM_0021.length, confirmDatabase: fresh.name });
      expect([...down.applied].sort()).toEqual(FROM_0021);
      expect(await state()).toEqual({ issue: false, read: false, permissions: 0, grants: 0, settings: 0, guard: false });
      const again = await migrate({ url: fresh.adminUrl, direction: 'up', appEnv: 'local' });
      expect(again.applied).toEqual(FROM_0021);
      expect(await state()).toEqual(up);
      const worker = await c.query(`SELECT has_table_privilege('nexus_worker', 'events.data_issue', 'SELECT') AS has`);
      expect(worker.rows[0].has).toBe(false);
    } finally {
      await c.end();
      await fresh.drop();
    }
  });
});
