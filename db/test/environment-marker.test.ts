import { randomBytes } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { assertMayMigrate, markEnvironment, readEnvironmentMarker } from '../src/admin/environment.js';
import { migrate } from '../src/admin/migrate.js';
import { SEEDS_DIR } from '../src/admin/paths.js';
import { seed } from '../src/admin/seed.js';
import { createTestDatabase, testDatabaseAdminUrl, type TestDatabase } from '../src/testing.js';
import { withDatabaseName } from '../src/urls.js';

/**
 * S8-01 item 1 and review H1/M1: a dev seed trusts the environment marker row in public.nexus_environment
 * (written by db:migrate), not what the seed runner says and not a session setting.
 */
describe.skipIf(testDatabaseAdminUrl === undefined)('database environment marker', () => {
  let db: TestDatabase;
  let admin: pg.Client;
  const devSeeds = readdirSync(SEEDS_DIR).filter((f) => /^dev-.*\.sql$/.test(f));

  const mark = (value: string | null): Promise<unknown> =>
    value === null
      ? admin.query('DELETE FROM public.nexus_environment')
      : admin.query(
          `INSERT INTO public.nexus_environment (environment) VALUES ($1)
           ON CONFLICT (only_row) DO UPDATE SET environment = EXCLUDED.environment`,
          [value],
        );

  beforeAll(async () => {
    db = await createTestDatabase();
    admin = new pg.Client({ connectionString: db.adminUrl });
    await admin.connect();
  });
  afterAll(async () => {
    await admin?.end();
    await db?.drop();
  });

  it('finds the dev seed files', () => {
    expect(devSeeds.sort()).toEqual([
      'dev-datoms-scope.sql',
      'dev-login-roles.sql',
      'dev-roles.sql',
      'dev-sample-projects.sql',
    ]);
  });

  it('is a one-row table that only nexus_migrator writes; the apps may read it', async () => {
    const c = async (role: string, sql: string): Promise<string | undefined> => {
      const k = new pg.Client({ connectionString: db.adminUrl });
      await k.connect();
      try {
        await k.query(`SET ROLE ${role}`);
        await k.query(sql);
        return undefined;
      } catch (e) {
        return (e as { code?: string }).code;
      } finally {
        await k.end();
      }
    };
    for (const role of ['nexus_api', 'nexus_worker']) {
      expect(await c(role, 'SELECT environment FROM public.nexus_environment')).toBeUndefined();
      expect(await c(role, `UPDATE public.nexus_environment SET environment = 'dev'`)).toBe('42501');
      expect(await c(role, `INSERT INTO public.nexus_environment (environment) VALUES ('dev')`)).toBe('42501');
      expect(await c(role, 'DELETE FROM public.nexus_environment')).toBe('42501');
    }
    expect(await c('nexus_migrator', `UPDATE public.nexus_environment SET environment = 'local'`)).toBeUndefined();
    // one row, three values
    expect(
      await c('nexus_migrator', `INSERT INTO public.nexus_environment (only_row, environment) VALUES (false, 'dev')`),
    ).toBe('23514');
    expect(await c('nexus_migrator', `UPDATE public.nexus_environment SET environment = 'staging'`)).toBe('23514');
  });

  it('refuses every dev seed in a prod-marked database, run by the runner with APP_ENV=dev or local', async () => {
    await mark('prod');
    try {
      await expect(seed({ url: db.adminUrl, appEnv: 'dev' })).rejects.toThrow(/marked as prod/);
      await expect(seed({ url: db.adminUrl, appEnv: 'local' })).rejects.toThrow(/marked as prod/);
    } finally {
      await mark('local');
    }
  });

  it.each(['prod'])('refuses every dev seed file run directly when the marker is %j, whatever the session says', async (value) => {
    await mark(value);
    try {
      for (const file of devSeeds) {
        const c = new pg.Client({ connectionString: db.adminUrl });
        await c.connect();
        try {
          await c.query(`SET nexus.environment = 'local'`);
          await c.query(`SET nexus.app_env = 'local'`);
          await expect(c.query(readFileSync(`${SEEDS_DIR}/${file}`, 'utf8'))).rejects.toThrow(/is for APP_ENV=local/);
        } finally {
          await c.end();
        }
      }
    } finally {
      await mark('local');
    }
  });

  it('treats a marker table that nexus_migrator does not own as missing (fails closed)', async () => {
    const fresh = await createTestDatabase();
    const c = new pg.Client({ connectionString: fresh.adminUrl });
    await c.connect();
    try {
      await c.query(`UPDATE public.nexus_environment SET environment = 'dev'`);
      expect(await readEnvironmentMarker(c)).toBe('dev');
      await c.query('ALTER TABLE public.nexus_environment OWNER TO nexus_api');
      expect(await readEnvironmentMarker(c)).toBeNull();
      for (const file of devSeeds) {
        await expect(c.query(readFileSync(`${SEEDS_DIR}/${file}`, 'utf8'))).rejects.toThrow(/marker is unset/);
      }
      await expect(seed({ url: fresh.adminUrl, appEnv: 'dev' })).rejects.toThrow(/no environment marker/);
    } finally {
      await c.end();
      await fresh.drop();
    }
  });

  it('refuses every dev seed file when there is no marker row or no table', async () => {
    await mark(null);
    try {
      for (const file of devSeeds) {
        await expect(admin.query(readFileSync(`${SEEDS_DIR}/${file}`, 'utf8'))).rejects.toThrow(/marker is unset/);
      }
      await expect(seed({ url: db.adminUrl, appEnv: 'local' })).rejects.toThrow(/no environment marker/);
    } finally {
      await mark('local');
    }
    const fresh = await createTestDatabase();
    const c = new pg.Client({ connectionString: fresh.adminUrl });
    await c.connect();
    try {
      await c.query('DROP TABLE public.nexus_environment');
      for (const file of devSeeds) {
        await expect(c.query(readFileSync(`${SEEDS_DIR}/${file}`, 'utf8'))).rejects.toThrow(/marker is unset/);
      }
    } finally {
      await c.end();
      await fresh.drop();
    }
  });

  it('a dump-and-restore style copy keeps the marker (the row is data), so a copy of prod stays prod', async () => {
    await mark('prod');
    const copyName = `nexus_test_copy_${randomBytes(4).toString('hex')}`;
    try {
      // CREATE DATABASE ... TEMPLATE copies table contents like a restore does (it needs no other session on the source).
      const other = new pg.Client({ connectionString: testDatabaseAdminUrl });
      await other.connect();
      try {
        await admin.end();
        await other.query(`CREATE DATABASE "${copyName}" TEMPLATE "${db.name}"`);
        admin = new pg.Client({ connectionString: db.adminUrl });
        await admin.connect();
        const c = new pg.Client({ connectionString: withDatabaseName(testDatabaseAdminUrl!, copyName) });
        await c.connect();
        try {
          expect(await readEnvironmentMarker(c)).toBe('prod');
        } finally {
          await c.end();
        }
        await expect(
          seed({ url: withDatabaseName(testDatabaseAdminUrl!, copyName), appEnv: 'dev' }),
        ).rejects.toThrow(/marked as prod/);
      } finally {
        await other.query(`DROP DATABASE IF EXISTS "${copyName}" WITH (FORCE)`);
        await other.end();
      }
    } finally {
      await mark('local');
    }
  });

  it('skips the seed files it is asked to skip, and refuses a name that is not a seed (P2-25-PREP, Q831)', async () => {
    const local = await seed({ url: db.adminUrl, appEnv: 'local', skip: ['dev-sample-projects.sql'] });
    expect(local.ran).not.toContain('dev-sample-projects.sql');
    expect(local.skipped).toContain('dev-sample-projects.sql');
    expect(local.ran).toContain('dev-login-roles.sql');
    await expect(seed({ url: db.adminUrl, appEnv: 'local', skip: ['nothing.sql'] })).rejects.toThrow(
      /Not a seed file: nothing\.sql/,
    );
  });

  it('accepts the seeds in a dev-marked database, and dev-login-roles only in a local one', async () => {
    await mark('dev');
    try {
      const dev = await seed({ url: db.adminUrl, appEnv: 'dev' });
      expect(dev.ran).toContain('dev-roles.sql');
      await expect(admin.query(readFileSync(`${SEEDS_DIR}/dev-login-roles.sql`, 'utf8'))).rejects.toThrow(
        /APP_ENV=local only/,
      );
    } finally {
      await mark('local');
    }
  });

  describe('migrate up', () => {
    const resetMarker = (c: pg.Client, v: string | null): Promise<unknown> =>
      v === null
        ? c.query('DELETE FROM public.nexus_environment')
        : c.query('UPDATE public.nexus_environment SET environment = $1', [v]);

    it('needs a valid APP_ENV, which it writes as the marker; a different value later is refused', async () => {
      const fresh = await createTestDatabase();
      const c = new pg.Client({ connectionString: fresh.adminUrl });
      await c.connect();
      try {
        await resetMarker(c, null);
        await expect(migrate({ url: fresh.adminUrl, direction: 'up', appEnv: undefined })).rejects.toThrow(/APP_ENV must be/);
        await expect(migrate({ url: fresh.adminUrl, direction: 'up', appEnv: 'staging' })).rejects.toThrow(/APP_ENV must be/);
        // an existing database without a marker, on this machine, APP_ENV=local: claimed without a confirm flag
        await migrate({ url: fresh.adminUrl, direction: 'up', appEnv: 'local' });
        expect(await readEnvironmentMarker(c)).toBe('local');
        await expect(migrate({ url: fresh.adminUrl, direction: 'up', appEnv: 'prod' })).rejects.toThrow(
          /marked as local.*APP_ENV is prod/s,
        );
        await expect(migrate({ url: fresh.adminUrl, direction: 'up', appEnv: 'dev' })).rejects.toThrow(/marked as local/);
      } finally {
        await c.end();
        await fresh.drop();
      }
    });

    it('does not claim an existing, unmarked database as dev or prod unless --confirm-database repeats its name', async () => {
      const fresh = await createTestDatabase();
      const c = new pg.Client({ connectionString: fresh.adminUrl });
      await c.connect();
      try {
        await resetMarker(c, null);
        await expect(migrate({ url: fresh.adminUrl, direction: 'up', appEnv: 'prod' })).rejects.toThrow(
          /already has migrations but no environment marker.*--confirm-database=/s,
        );
        await expect(
          migrate({ url: fresh.adminUrl, direction: 'up', appEnv: 'prod', confirmDatabase: 'some_other_db' }),
        ).rejects.toThrow(/--confirm-database/);
        expect(await readEnvironmentMarker(c)).toBeNull();
        await migrate({ url: fresh.adminUrl, direction: 'up', appEnv: 'prod', confirmDatabase: fresh.name });
        expect(await readEnvironmentMarker(c)).toBe('prod');
      } finally {
        await c.end();
        await fresh.drop();
      }
    });

    it('marks a new, empty database without a confirm flag', async () => {
      const name = `nexus_test_empty_${randomBytes(4).toString('hex')}`;
      await admin.query(`CREATE DATABASE "${name}"`);
      const url = withDatabaseName(testDatabaseAdminUrl!, name);
      try {
        await migrate({ url, direction: 'up', appEnv: 'dev' });
        const c = new pg.Client({ connectionString: url });
        await c.connect();
        try {
          expect(await readEnvironmentMarker(c)).toBe('dev');
        } finally {
          await c.end();
        }
      } finally {
        await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
      }
    });

    it('refuses APP_ENV=local with no marker on a database that is not on this machine (unit, no network)', async () => {
      const stub = {
        query: (sql: string): Promise<{ rows: unknown[] }> =>
          Promise.resolve({ rows: sql.includes('to_regclass') ? [{ t: null }] : [] }),
      } as unknown as pg.Client;
      await expect(assertMayMigrate(stub, { env: 'local', url: 'postgres://u@db.example.com:5432/nexus' })).rejects.toThrow(
        /APP_ENV=local is for a database on this machine/,
      );
      await expect(assertMayMigrate(stub, { env: 'local', url: 'postgres://u@localhost:5432/nexus' })).resolves.toBeNull();
      await expect(assertMayMigrate(stub, { env: 'prod', url: 'postgres://u@db.example.com:5432/nexus' })).resolves.toBeNull();
    });

    it('markEnvironment keeps the first value when two runs race', async () => {
      await mark('prod');
      try {
        await expect(markEnvironment(admin as pg.Client, 'dev')).rejects.toThrow(/marked as prod.*APP_ENV is dev/s);
        await markEnvironment(admin as pg.Client, 'prod');
      } finally {
        await mark('local');
      }
    });
  });
});

/**
 * H1: a managed server's administrator is not a superuser (azure_pg_admin). This role stands in for it:
 * NOSUPERUSER, CREATEROLE, CREATEDB, and it owns the database. migrate() and seed() must work as it.
 */
describe.skipIf(testDatabaseAdminUrl === undefined)('migrate and seed as a non-superuser database owner (Azure stand-in)', () => {
  const role = `nexus_test_azadmin_${randomBytes(4).toString('hex')}`;
  const dbName = `nexus_test_az_${randomBytes(4).toString('hex')}`;
  let root: pg.Client;
  const urlAs = (): string => {
    const u = new URL(withDatabaseName(testDatabaseAdminUrl!, dbName));
    u.username = role;
    u.password = '';
    return u.toString();
  };

  beforeAll(async () => {
    root = new pg.Client({ connectionString: testDatabaseAdminUrl });
    await root.connect();
    await root.query(`CREATE ROLE "${role}" LOGIN NOSUPERUSER CREATEROLE CREATEDB`);
    // Roles may already exist in a shared test cluster (created by a superuser): the stand-in needs to be allowed to grant them.
    await root.query(`
      DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nexus_migrator') THEN CREATE ROLE nexus_migrator NOLOGIN; END IF;
      END $$`);
    await root.query(`GRANT nexus_migrator TO "${role}" WITH ADMIN OPTION`);
    await root.query(`CREATE DATABASE "${dbName}" OWNER "${role}"`);
  });
  afterAll(async () => {
    await root?.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
    await root?.query(`DROP ROLE IF EXISTS "${role}"`).catch(() => undefined);
    await root?.end();
  });

  it('is not a superuser', async () => {
    const r = await root.query(`SELECT rolsuper FROM pg_roles WHERE rolname = $1`, [role]);
    expect(r.rows[0].rolsuper).toBe(false);
  });

  it('applies every migration, writes the marker, and seeds dev data', async () => {
    const result = await migrate({ url: urlAs(), direction: 'up', appEnv: 'dev' });
    expect(result.applied.length).toBeGreaterThan(0);
    const c = new pg.Client({ connectionString: urlAs() });
    await c.connect();
    try {
      expect(await readEnvironmentMarker(c)).toBe('dev');
      const owner = await c.query(
        `SELECT pg_get_userbyid(relowner) AS o FROM pg_class WHERE oid = 'public.nexus_environment'::regclass`,
      );
      expect(owner.rows[0].o).toBe('nexus_migrator');
    } finally {
      await c.end();
    }
    // bootstrapRoles takes CREATE on schema public away from PUBLIC (a database upgraded from PostgreSQL 14 still grants it)
    const c2 = new pg.Client({ connectionString: urlAs() });
    await c2.connect();
    try {
      const acl = await c2.query(`SELECT coalesce(nspacl::text, '') AS acl FROM pg_namespace WHERE nspname = 'public'`);
      expect(acl.rows[0].acl).not.toMatch(/(^\{|,)=[A-Za-z]*C/);
    } finally {
      await c2.end();
    }
    expect((await migrate({ url: urlAs(), direction: 'up', appEnv: 'dev' })).applied).toEqual([]);
    const seeded = await seed({ url: urlAs(), appEnv: 'dev' });
    expect(seeded.ran).toEqual(
      expect.arrayContaining(['datoms-parameters.sql', 'dev-roles.sql', 'dev-sample-projects.sql']),
    );
    await expect(seed({ url: urlAs(), appEnv: 'prod' })).rejects.toThrow(/marked as dev/);
  });
});
