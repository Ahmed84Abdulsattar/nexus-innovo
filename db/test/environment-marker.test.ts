import { readFileSync, readdirSync } from 'node:fs';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate } from '../src/admin/migrate.js';
import { SEEDS_DIR } from '../src/admin/paths.js';
import { seed } from '../src/admin/seed.js';
import { createTestDatabase, testDatabaseAdminUrl, type TestDatabase } from '../src/testing.js';

/**
 * Pre-deploy hardening S8-01 item 1: a dev seed trusts the database's own environment marker
 * (ALTER DATABASE ... SET nexus.environment), not what the seed runner says or a session SET.
 */
describe.skipIf(testDatabaseAdminUrl === undefined)('database environment marker', () => {
  let db: TestDatabase;
  let admin: pg.Client;
  const devSeeds = readdirSync(SEEDS_DIR).filter((f) => /^dev-.*\.sql$/.test(f));

  const mark = (value: string | null): Promise<unknown> =>
    admin.query(
      value === null
        ? `ALTER DATABASE "${db.name}" RESET nexus.environment`
        : `ALTER DATABASE "${db.name}" SET nexus.environment = '${value}'`,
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

  it('refuses every dev seed in a prod-marked database, run by the runner with APP_ENV=dev', async () => {
    await mark('prod');
    try {
      await expect(seed({ url: db.adminUrl, appEnv: 'dev' })).rejects.toThrow(/marked nexus.environment = prod/);
      await expect(seed({ url: db.adminUrl, appEnv: 'local' })).rejects.toThrow(/marked nexus.environment = prod/);
    } finally {
      await mark('local');
    }
  });

  it.each(['prod', 'staging', ''])('refuses every dev seed file run directly when the marker is %j, even with a session SET', async (value) => {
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

  it('refuses every dev seed file when no marker is set', async () => {
    await mark(null);
    try {
      for (const file of devSeeds) {
        await expect(admin.query(readFileSync(`${SEEDS_DIR}/${file}`, 'utf8'))).rejects.toThrow(/marker is unset/);
      }
      await expect(seed({ url: db.adminUrl, appEnv: 'local' })).rejects.toThrow(/no environment marker/);
    } finally {
      await mark('local');
    }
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

  it('is written by migrate up from APP_ENV, and a different value is refused', async () => {
    const fresh = await createTestDatabase();
    const c = new pg.Client({ connectionString: fresh.adminUrl });
    await c.connect();
    try {
      await c.query(`ALTER DATABASE "${fresh.name}" RESET nexus.environment`);
      await expect(migrate({ url: fresh.adminUrl, direction: 'up', appEnv: undefined })).rejects.toThrow(/APP_ENV must be/);
      await expect(migrate({ url: fresh.adminUrl, direction: 'up', appEnv: 'staging' })).rejects.toThrow(/APP_ENV must be/);
      await migrate({ url: fresh.adminUrl, direction: 'up', appEnv: 'prod' });
      const marker = await c.query(
        `SELECT s FROM pg_db_role_setting r, unnest(r.setconfig) s WHERE r.setdatabase = (SELECT oid FROM pg_database WHERE datname = current_database()) AND s LIKE 'nexus.environment=%'`,
      );
      expect(marker.rows.map((r) => r.s)).toEqual(['nexus.environment=prod']);
      await expect(migrate({ url: fresh.adminUrl, direction: 'up', appEnv: 'dev' })).rejects.toThrow(/Refusing to change the marker/);
    } finally {
      await c.end();
      await fresh.drop();
    }
  });
});
