import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { BOOTSTRAP_ADMIN_GROUP_ENV, parseBootstrapAdminGroupId } from '../src/admin/bootstrap-admin.js';
import { migrate } from '../src/admin/migrate.js';
import { createTestDatabase, testDatabaseAdminUrl, type TestDatabase } from '../src/testing.js';

/** Q340: the migrate job adds the first admin group mapping of a new environment, and nothing else, ever. */

const ADMINS = '1b2c3d4e-0000-4000-8000-123456789abc';
const OTHER = '9f8e7d6c-0000-4000-8000-cba987654321';

describe('NEXUS_BOOTSTRAP_ADMIN_GROUP_ID is validated', () => {
  it('is optional: unset, empty and blank mean "not set"', () => {
    expect(parseBootstrapAdminGroupId(undefined)).toBeUndefined();
    expect(parseBootstrapAdminGroupId('')).toBeUndefined();
    expect(parseBootstrapAdminGroupId('   ')).toBeUndefined();
  });

  it('accepts a GUID and returns it in small letters', () => {
    expect(parseBootstrapAdminGroupId(` ${ADMINS.toUpperCase()} `)).toBe(ADMINS);
  });

  it.each([
    ['a name', 'Nexus-Admins'],
    ['braces', `{${ADMINS}}`],
    ['no dashes', ADMINS.replaceAll('-', '')],
    ['too short', ADMINS.slice(0, -1)],
    ['two ids', `${ADMINS},${OTHER}`],
    ['SQL', `${ADMINS}'; DROP TABLE access.group_role; --`],
    ['all zeros', '00000000-0000-0000-0000-000000000000'],
  ])('refuses %s, without repeating the value', (_name, value) => {
    let message = '';
    try {
      parseBootstrapAdminGroupId(value);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain(BOOTSTRAP_ADMIN_GROUP_ENV);
    expect(message).toContain('Nothing was changed');
    expect(message).not.toContain(value);
  });

  it('a bad value stops migrate before it connects (nothing listens on port 1)', async () => {
    const nowhere = 'postgres://nobody@127.0.0.1:1/nowhere';
    await expect(
      migrate({ url: nowhere, direction: 'up', appEnv: 'local', bootstrapAdminGroupId: 'Nexus-Admins' }),
    ).rejects.toThrow(BOOTSTRAP_ADMIN_GROUP_ENV);
    // `down` does not read it: taking a migration back must not depend on this setting.
    await expect(
      migrate({ url: nowhere, direction: 'down', appEnv: 'local', bootstrapAdminGroupId: 'Nexus-Admins' }),
    ).rejects.toThrow(/ECONNREFUSED/);
  });
});

describe.skipIf(testDatabaseAdminUrl === undefined)('the first admin group mapping', () => {
  let db: TestDatabase;
  let admin: pg.Client;
  let lines: string[];

  const up = (bootstrapAdminGroupId: string | undefined) =>
    migrate({
      url: db.adminUrl,
      direction: 'up',
      appEnv: 'local',
      bootstrapAdminGroupId,
      log: (message) => lines.push(message),
    });
  const mappings = async (): Promise<Array<{ entra_group_id: string; role_code: string }>> =>
    (
      await admin.query<{ entra_group_id: string; role_code: string }>(
        'SELECT entra_group_id::text AS entra_group_id, role_code FROM access.group_role ORDER BY role_code, entra_group_id',
      )
    ).rows;
  const auditRows = async (): Promise<
    Array<{ user_id: string | null; target_type: string; target_id: string; details: Record<string, unknown> }>
  > =>
    (
      await admin.query(
        `SELECT user_id, target_type, target_id, details FROM audit.log
          WHERE action = 'access.group_role_changed' ORDER BY id`,
      )
    ).rows;
  const bootstrapLines = (): string[] => lines.filter((l) => l.startsWith('admin bootstrap: '));

  beforeAll(async () => {
    db = await createTestDatabase();
    admin = new pg.Client({ connectionString: db.adminUrl });
    await admin.connect();
  });
  afterAll(async () => {
    await admin.end();
    await db.drop();
  });
  beforeEach(async () => {
    lines = [];
    await admin.query('DELETE FROM access.group_role');
    await admin.query(`DELETE FROM audit.log WHERE action = 'access.group_role_changed'`);
  });

  it('without the setting nothing is added: a new database has no admin', async () => {
    const result = await up(undefined);
    expect(result.adminBootstrap).toBeUndefined();
    expect(await mappings()).toEqual([]);
    expect(await auditRows()).toEqual([]);
    expect(bootstrapLines()).toEqual([]);
  });

  it('with the setting and no admin mapping: one row, one audit row with bootstrap = true', async () => {
    const result = await up(ADMINS.toUpperCase());
    expect(result.adminBootstrap).toBe('inserted');
    expect(await mappings()).toEqual([{ entra_group_id: ADMINS, role_code: 'admin' }]);
    expect(await auditRows()).toEqual([
      {
        user_id: null,
        target_type: 'group',
        target_id: ADMINS,
        details: {
          change: 'added',
          groupId: ADMINS,
          roleCode: 'admin',
          before: null,
          after: { roleCode: 'admin', groupName: null },
          bootstrap: true,
          source: 'migrate-job',
        },
      },
    ]);
    expect(bootstrapLines()).toHaveLength(1);
    expect(bootstrapLines()[0]).toContain(`group ${ADMINS} is now mapped to "admin"`);
  });

  it('the role is the one that holds admin.users.manage with all projects, and its members become admins', async () => {
    await up(ADMINS);
    const roles = await admin.query<{ role_code: string }>('SELECT r AS role_code FROM access.user_roles($1, $2::uuid[]) AS r', [
      '00000000-0000-4000-8000-000000000001',
      [ADMINS],
    ]);
    expect(roles.rows.map((r) => r.role_code)).toEqual(['admin']);
    const holds = await admin.query(
      `SELECT 1 FROM access.role_permission WHERE role_code = 'admin' AND permission_key = 'admin.users.manage'`,
    );
    expect(holds.rowCount).toBe(1);
  });

  it('tells the API instances: the access cache notification is sent', async () => {
    const listener = new pg.Client({ connectionString: db.adminUrl });
    await listener.connect();
    try {
      const heard: string[] = [];
      listener.on('notification', (n) => heard.push(n.channel));
      await listener.query('LISTEN nexus_access');
      await up(ADMINS);
      await listener.query('SELECT 1');
      expect(heard).toContain('nexus_access');
    } finally {
      await listener.end();
    }
  });

  it('a second run with the same group changes nothing and writes no second audit row', async () => {
    await up(ADMINS);
    lines = [];
    const result = await up(ADMINS);
    expect(result.adminBootstrap).toBe('already_mapped');
    expect(await mappings()).toHaveLength(1);
    expect(await auditRows()).toHaveLength(1);
    expect(bootstrapLines()).toEqual([`admin bootstrap: group ${ADMINS} is already mapped to "admin". Nothing to do.`]);
  });

  it('never replaces or adds to an existing admin mapping: another group id is ignored, and the log says so', async () => {
    await up(ADMINS);
    lines = [];
    const result = await up(OTHER);
    expect(result.adminBootstrap).toBe('skipped_admin_exists');
    expect(await mappings()).toEqual([{ entra_group_id: ADMINS, role_code: 'admin' }]);
    expect(await auditRows()).toHaveLength(1);
    expect(bootstrapLines()).toHaveLength(1);
    expect(bootstrapLines()[0]).toMatch(/IGNORED\. 1 group mapping\(s\) to "admin" already exist/);
    expect(bootstrapLines()[0]).toContain('Nothing was changed');
  });

  it('an admin mapping made in Nexus counts too', async () => {
    await admin.query(`INSERT INTO access.group_role (entra_group_id, role_code, group_name) VALUES ($1, 'admin', 'By hand')`, [
      OTHER,
    ]);
    expect((await up(ADMINS)).adminBootstrap).toBe('skipped_admin_exists');
    expect(await mappings()).toEqual([{ entra_group_id: OTHER, role_code: 'admin' }]);
    expect(await auditRows()).toEqual([]);
  });

  it('never makes a group an admin that already has another role', async () => {
    await admin.query(`INSERT INTO access.group_role (entra_group_id, role_code) VALUES ($1, 'viewer')`, [ADMINS]);
    const result = await up(ADMINS);
    expect(result.adminBootstrap).toBe('skipped_group_mapped');
    expect(await mappings()).toEqual([{ entra_group_id: ADMINS, role_code: 'viewer' }]);
    expect(await auditRows()).toEqual([]);
    expect(bootstrapLines()[0]).toMatch(/IGNORED\. Group .* is already mapped to "viewer"/);
  });

  it('mapping and audit row are one transaction: when the audit row cannot be written, no mapping stays', async () => {
    // A check that refuses exactly this audit row stands in for any failure of the audit write.
    await admin.query(
      `ALTER TABLE audit.log ADD CONSTRAINT test_refuse_bootstrap CHECK (NOT COALESCE((details->>'bootstrap')::boolean, false)) NOT VALID`,
    );
    try {
      await expect(up(ADMINS)).rejects.toThrow(/test_refuse_bootstrap/);
      expect(await mappings()).toEqual([]);
    } finally {
      await admin.query('ALTER TABLE audit.log DROP CONSTRAINT test_refuse_bootstrap');
    }
    // And the next run works.
    expect((await up(ADMINS)).adminBootstrap).toBe('inserted');
  });

  it('reads the setting from the environment when the caller passes nothing (the migrate job)', async () => {
    const before = process.env[BOOTSTRAP_ADMIN_GROUP_ENV];
    process.env[BOOTSTRAP_ADMIN_GROUP_ENV] = ADMINS;
    try {
      const result = await migrate({ url: db.adminUrl, direction: 'up', appEnv: 'local' });
      expect(result.adminBootstrap).toBe('inserted');
    } finally {
      if (before === undefined) delete process.env[BOOTSTRAP_ADMIN_GROUP_ENV];
      else process.env[BOOTSTRAP_ADMIN_GROUP_ENV] = before;
    }
    expect(await mappings()).toEqual([{ entra_group_id: ADMINS, role_code: 'admin' }]);
  });

  it('the API login can read the audit row (GET /v1/admin/audit shows it)', async () => {
    await up(ADMINS);
    await admin.query('SET ROLE nexus_api');
    try {
      const seen = await admin.query(`SELECT details->>'bootstrap' AS b FROM audit.log WHERE target_id = $1`, [ADMINS]);
      expect(seen.rows).toEqual([{ b: 'true' }]);
    } finally {
      await admin.query('RESET ROLE');
    }
  });
});
