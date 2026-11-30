import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDatabase, testDatabaseAdminUrl, type TestDatabase } from '../src/testing.js';

/**
 * S8-01 item 2 (Q53, PR #42 review M1/M2): the database refuses the sensitive core.setting keys to every
 * member of nexus_api. In Azure the API logs in as an Entra principal that is a MEMBER of nexus_api, so the
 * tests use such a member, not only nexus_api itself.
 */
describe.skipIf(testDatabaseAdminUrl === undefined)('core.setting write guard', () => {
  let db: TestDatabase;
  let admin: pg.Client;
  const entra = `nexus_test_entra_${randomBytes(4).toString('hex')}`; // member of nexus_api, like the API's Azure login
  const entraWide = `${entra}_w`; // the same, with table-level UPDATE (to reach the trigger, not the grant)
  const both = `${entra}_b`; // member of nexus_api AND nexus_migrator (an administrator)
  const workerOnly = `${entra}_k`; // member of nexus_worker only

  const GUARDED = [
    'budget.max_share',
    'budget.anything_new',
    'poll.subset_external_ids',
    'poll.interval_seconds',
    'poll.asset_list_interval_seconds',
    'retention.packet_days',
    'retention.something_new',
    'catalogue.retire_after_misses',
    'catalogue.retire_max_fraction',
    'catalogue.retire_new_rule',
    'privacy.location_withheld_category_ids',
    'privacy.new',
    'linking.anything',
    'access.admin_check_recent_days',
    ' Budget.Max_Share ',
    'RETENTION.audit_days',
  ];
  const EDITABLE = [
    'display.stale_after_seconds',
    'display.offline_after_seconds',
    'catalogue.interval_minutes',
    'audit.sign_in_gap_minutes',
  ];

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
  const sqlState = (p: Promise<unknown>): Promise<string | undefined> =>
    p.then(
      () => undefined,
      (e: { code?: string }) => e.code,
    );
  const write = (c: pg.Client, key: string): Promise<unknown> =>
    c.query(
      `INSERT INTO core.setting (key, value) VALUES ($1, '1') ON CONFLICT (key) DO UPDATE SET value = '2'`,
      [key],
    );

  beforeAll(async () => {
    db = await createTestDatabase();
    admin = new pg.Client({ connectionString: db.adminUrl });
    await admin.connect();
    await admin.query(`CREATE ROLE "${entra}" LOGIN IN ROLE nexus_api`);
    await admin.query(`CREATE ROLE "${entraWide}" LOGIN IN ROLE nexus_api`);
    await admin.query(`GRANT UPDATE ON core.setting TO "${entraWide}"`);
    await admin.query(`CREATE ROLE "${both}" LOGIN IN ROLE nexus_api, nexus_migrator`);
    await admin.query(`CREATE ROLE "${workerOnly}" LOGIN IN ROLE nexus_worker`);
  });
  afterAll(async () => {
    for (const r of [entra, entraWide, both, workerOnly]) {
      await admin?.query(`DROP OWNED BY "${r}"`).catch(() => undefined);
    }
    await admin?.end();
    await db?.drop();
    const cleanup = new pg.Client({ connectionString: testDatabaseAdminUrl });
    await cleanup.connect();
    try {
      for (const r of [entra, entraWide, both, workerOnly]) {
        await cleanup.query(`DROP ROLE IF EXISTS "${r}"`).catch(() => undefined);
      }
    } finally {
      await cleanup.end();
    }
  });

  it('seeds display.offline_after_seconds = 86400, drops INTERIM from the stale text, and keeps the energy category from 0010 (Q60)', async () => {
    const r = await admin.query(
      `SELECT key, value, description FROM core.setting WHERE key LIKE 'display.%'`,
    );
    const byKey = Object.fromEntries(r.rows.map((x) => [x.key, x]));
    expect(byKey['display.offline_after_seconds'].value).toBe(86400);
    expect(byKey['display.offline_after_seconds'].description).toMatch(/never a status/);
    expect(byKey['display.stale_after_seconds'].description).not.toMatch(/INTERIM/);
    // Seeded by 0010 from the energy list Ahmed approved (Q60); not admin-editable.
    expect(byKey['display.energy_parameter_category'].value).toBe('energy');
  });

  it.each(['nexus_api', 'entra', 'entraWide'])('refuses every guarded key to %s, insert and update', async (who) => {
    const role = who === 'nexus_api' ? 'nexus_api' : who === 'entra' ? entra : entraWide;
    await as(role, async (c) => {
      for (const key of GUARDED) {
        // INSERT of a new row, and the upsert path that updates an existing one
        expect(await sqlState(c.query(`INSERT INTO core.setting (key, value) VALUES ($1, '1')`, [key])), key).toBe(
          '42501',
        );
      }
      for (const key of [
        'budget.max_share',
        'poll.subset_external_ids',
        'retention.packet_days',
        'catalogue.retire_after_misses',
        'privacy.location_withheld_category_ids',
        'access.admin_check_recent_days',
        'poll.interval_seconds',
      ]) {
        expect(await sqlState(c.query(`UPDATE core.setting SET value = '0.5' WHERE key = $1`, [key])), key).toBe(
          '42501',
        );
      }
    });
    const r = await admin.query(`SELECT value FROM core.setting WHERE key = 'budget.max_share'`);
    expect(r.rows[0].value).toBe(1);
  });

  it('refuses a rename into or out of a guarded key (the trigger looks at the old and the new key)', async () => {
    await as(entraWide, async (c) => {
      expect(
        await sqlState(c.query(`UPDATE core.setting SET key = 'budget.moved' WHERE key = 'audit.sign_in_gap_minutes'`)),
      ).toBe('42501');
      expect(
        await sqlState(c.query(`UPDATE core.setting SET key = 'moved.out' WHERE key = 'budget.max_share'`)),
      ).toBe('42501');
    });
  });

  it('refuses by default: any key that is not on the allowlist, seeded or not (L1)', async () => {
    await as(entra, async (c) => {
      for (const key of ['made.up_key', 'display.timezone', 'archive.enabled', 'rollup.close_grace_intervals', 'display.stale_after_seconds ']) {
        expect(await sqlState(c.query(`INSERT INTO core.setting (key, value) VALUES ($1, '600')`, [key])), key).toBe('42501');
      }
      expect(await sqlState(c.query(`UPDATE core.setting SET value = '"UTC"' WHERE key = 'display.timezone'`))).toBe('42501');
    });
  });

  it('lets a member of nexus_api write the editable keys, with a whole number inside the bounds', async () => {
    const good: Record<string, string> = {
      'display.stale_after_seconds': '600',
      'display.offline_after_seconds': '7200',
      'catalogue.interval_minutes': '30',
      'audit.sign_in_gap_minutes': '45',
    };
    await as(entra, async (c) => {
      for (const key of EDITABLE) {
        await c.query(`INSERT INTO core.setting (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = $2`, [key, good[key]]);
        const r = await c.query(`UPDATE core.setting SET value = $2, updated_at = now() WHERE key = $1`, [key, good[key]]);
        expect(r.rowCount, key).toBe(1);
      }
      // wrong type or out of range: refused with 23514 (check_violation)
      for (const [key, value] of [
        ['display.stale_after_seconds', '"600"'],
        ['display.stale_after_seconds', '59'],
        ['display.stale_after_seconds', '3601'],
        ['display.stale_after_seconds', '600.5'],
        ['display.offline_after_seconds', 'null'],
        ['display.offline_after_seconds', '3599'],
        ['display.offline_after_seconds', '2592001'],
        ['catalogue.interval_minutes', '14'],
        ['catalogue.interval_minutes', 'true'],
        ['audit.sign_in_gap_minutes', '4'],
        ['audit.sign_in_gap_minutes', '[60]'],
      ] as const) {
        expect(await sqlState(c.query(`UPDATE core.setting SET value = $2 WHERE key = $1`, [key, value])), `${key} ${value}`).toBe('23514');
      }
    });
  });

  it('refuses a guarded write that goes through a SECURITY DEFINER wrapper owned by nexus_migrator (L2: session_user)', async () => {
    const fn = `public.test_write_${randomBytes(3).toString('hex')}`;
    await as('nexus_migrator', async (c) => {
      await c.query(
        `CREATE FUNCTION ${fn}(k text, v jsonb) RETURNS void LANGUAGE sql SECURITY DEFINER AS $f$ UPDATE core.setting SET value = v WHERE key = k $f$`,
      );
    });
    await admin.query(`GRANT EXECUTE ON FUNCTION ${fn}(text, jsonb) TO "${entra}"`);
    const url = new URL(db.adminUrl);
    url.username = entra;
    url.password = '';
    const login = new pg.Client({ connectionString: url.toString() });
    await login.connect();
    try {
      // current_user is nexus_migrator inside the wrapper, session_user is the API login
      expect(await sqlState(login.query(`SELECT ${fn}('budget.max_share', '0.5')`))).toBe('42501');
      expect(await sqlState(login.query(`SELECT ${fn}('retention.packet_days', '1')`))).toBe('42501');
      expect(await sqlState(login.query(`SELECT ${fn}('display.stale_after_seconds', '59')`))).toBe('23514');
      // an allowed key and value still goes through
      await login.query(`SELECT ${fn}('display.stale_after_seconds', '900')`);
    } finally {
      await login.end();
      await admin.query(`DROP FUNCTION ${fn}(text, jsonb)`);
    }
    const r = await admin.query(`SELECT value FROM core.setting WHERE key = 'budget.max_share'`);
    expect(r.rows[0].value).toBe(1);
  });

  it('limits UPDATE to value and updated_at (no description, no key) by grant', async () => {
    await as(entra, async (c) => {
      expect(await sqlState(c.query(`UPDATE core.setting SET description = 'x' WHERE key = 'audit.sign_in_gap_minutes'`))).toBe('42501');
      expect(await sqlState(c.query(`UPDATE core.setting SET key = 'x.y' WHERE key = 'audit.sign_in_gap_minutes'`))).toBe('42501');
    });
  });

  it('lets an administrator write guarded keys: nexus_migrator, a member of both roles, and the superuser', async () => {
    await as('nexus_migrator', async (c) => {
      await c.query(`UPDATE core.setting SET value = '1.0' WHERE key = 'budget.max_share'`);
    });
    await as(both, async (c) => {
      await c.query(`UPDATE core.setting SET value = '1.0' WHERE key = 'budget.max_share'`);
      await write(c, 'budget.test_admin');
    });
    await write(admin, 'retention.test_admin');
    await admin.query(`DELETE FROM core.setting WHERE key IN ('budget.test_admin', 'retention.test_admin')`);
  });

  it('does not touch the worker, which is not a member of nexus_api', async () => {
    // The worker has no write grant on core.setting, so it fails on the grant (42501 too) but never in the guard:
    // the message tells them apart.
    await as(workerOnly, async (c) => {
      await expect(c.query(`UPDATE core.setting SET value = '1' WHERE key = 'budget.max_share'`)).rejects.toThrow(
        /permission denied/,
      );
    });
  });

  it('names the key and the reason in the error', async () => {
    await as(entra, async (c) => {
      await expect(c.query(`UPDATE core.setting SET value = '5' WHERE key = 'budget.max_share'`)).rejects.toThrow(
        /"budget.max_share" is deploy-only/,
      );
    });
  });

  it('is installed as a BEFORE INSERT OR UPDATE row trigger on core.setting', async () => {
    const r = await admin.query(
      `SELECT pg_get_triggerdef(oid) AS def FROM pg_trigger WHERE tgrelid = 'core.setting'::regclass AND NOT tgisinternal`,
    );
    expect(r.rows).toHaveLength(1);
    expect(r.rows[0].def).toMatch(/BEFORE INSERT OR UPDATE ON core.setting FOR EACH ROW/);
  });
});
