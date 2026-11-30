import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  assertRuntimeDatabase,
  evaluateRuntimeDatabase,
  RuntimeDatabaseError,
  type RuntimeDatabaseFacts,
} from '../src/runtime-guard.js';
import { createTestDatabase, testDatabaseAdminUrl, type TestDatabase } from '../src/testing.js';

/** S8-01 review L3: the API and the worker refuse an administrator login and a database of another environment. */
const facts = (over: Partial<RuntimeDatabaseFacts> = {}): RuntimeDatabaseFacts => ({
  sessionUser: 'nexus_api_app',
  superuser: false,
  migratorMember: false,
  marker: 'prod',
  ...over,
});

describe('evaluateRuntimeDatabase', () => {
  it('accepts an app login on a database of its environment', () => {
    for (const env of ['dev', 'prod'] as const) {
      expect(evaluateRuntimeDatabase(facts({ marker: env }), env)).toEqual({ problems: [], warnings: [] });
    }
    expect(evaluateRuntimeDatabase(facts({ marker: 'local' }), 'local').problems).toEqual([]);
    expect(evaluateRuntimeDatabase(facts({ marker: null }), 'local').problems).toEqual([]);
  });

  it.each(['dev', 'prod'] as const)('refuses a superuser or a nexus_migrator member in %s', (env) => {
    expect(evaluateRuntimeDatabase(facts({ marker: env, superuser: true }), env).problems.join()).toMatch(/superuser/);
    expect(evaluateRuntimeDatabase(facts({ marker: env, migratorMember: true }), env).problems.join()).toMatch(
      /member of nexus_migrator/,
    );
  });

  it('only warns about an administrator login locally (a local .env may use one URL)', () => {
    const r = evaluateRuntimeDatabase(facts({ marker: 'local', superuser: true }), 'local');
    expect(r.problems).toEqual([]);
    expect(r.warnings).toHaveLength(1);
  });

  it('refuses a missing marker in dev and prod, and a mismatch everywhere', () => {
    expect(evaluateRuntimeDatabase(facts({ marker: null }), 'prod').problems.join()).toMatch(/no environment marker/);
    expect(evaluateRuntimeDatabase(facts({ marker: null }), 'dev').problems).toHaveLength(1);
    expect(evaluateRuntimeDatabase(facts({ marker: 'dev' }), 'prod').problems.join()).toMatch(/marked as dev, but APP_ENV is prod/);
    expect(evaluateRuntimeDatabase(facts({ marker: 'prod' }), 'local').problems.join()).toMatch(/marked as prod/);
  });
});

describe.skipIf(testDatabaseAdminUrl === undefined)('assertRuntimeDatabase against PostgreSQL', () => {
  let db: TestDatabase;
  let admin: pg.Client;
  const suffix = randomBytes(4).toString('hex');
  const appLogin = `nexus_test_app_${suffix}`;
  const migLogin = `nexus_test_mig_${suffix}`;
  const urlFor = (user: string | null): string => {
    const u = new URL(db.adminUrl);
    if (user !== null) {
      u.username = user;
      u.password = '';
    }
    return u.toString();
  };
  const setMarker = (v: string | null): Promise<unknown> =>
    v === null
      ? admin.query('DELETE FROM public.nexus_environment')
      : admin.query('UPDATE public.nexus_environment SET environment = $1', [v]);

  beforeAll(async () => {
    db = await createTestDatabase();
    admin = new pg.Client({ connectionString: db.adminUrl });
    await admin.connect();
    await admin.query(`CREATE ROLE "${appLogin}" LOGIN IN ROLE nexus_api`);
    await admin.query(`CREATE ROLE "${migLogin}" LOGIN IN ROLE nexus_api, nexus_migrator`);
  });
  afterAll(async () => {
    await admin?.query(`DROP OWNED BY "${appLogin}", "${migLogin}"`).catch(() => undefined);
    await admin?.end();
    await db?.drop();
    const c = new pg.Client({ connectionString: testDatabaseAdminUrl });
    await c.connect();
    await c.query(`DROP ROLE IF EXISTS "${appLogin}"`).catch(() => undefined);
    await c.query(`DROP ROLE IF EXISTS "${migLogin}"`).catch(() => undefined);
    await c.end();
  });

  it('passes for an app login on a database marked with its APP_ENV', async () => {
    await setMarker('dev');
    await assertRuntimeDatabase({ url: urlFor(appLogin), appEnv: 'dev' });
    await setMarker('local');
    await assertRuntimeDatabase({ url: urlFor(appLogin), appEnv: 'local' });
  });

  it('refuses a superuser and a nexus_migrator member in dev and prod, without printing the URL', async () => {
    await setMarker('prod');
    const err = await assertRuntimeDatabase({ url: urlFor(null), appEnv: 'prod' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RuntimeDatabaseError);
    expect((err as Error).message).toMatch(/superuser/);
    expect((err as Error).message).not.toContain('postgres://');
    await expect(assertRuntimeDatabase({ url: urlFor(migLogin), appEnv: 'prod' })).rejects.toThrow(/nexus_migrator/);
  });

  it('only warns about an administrator login when APP_ENV=local', async () => {
    await setMarker('local');
    const warnings: string[] = [];
    await assertRuntimeDatabase({ url: urlFor(null), appEnv: 'local', warn: (m) => warnings.push(m) });
    expect(warnings).toHaveLength(1);
  });

  it('refuses a marker mismatch, and a missing marker in dev and prod', async () => {
    await setMarker('prod');
    await expect(assertRuntimeDatabase({ url: urlFor(appLogin), appEnv: 'dev' })).rejects.toThrow(/marked as prod, but APP_ENV is dev/);
    await expect(assertRuntimeDatabase({ url: urlFor(appLogin), appEnv: 'local' })).rejects.toThrow(/marked as prod/);
    await setMarker(null);
    await expect(assertRuntimeDatabase({ url: urlFor(appLogin), appEnv: 'prod' })).rejects.toThrow(/no environment marker/);
    await assertRuntimeDatabase({ url: urlFor(appLogin), appEnv: 'local' });
  });
});
