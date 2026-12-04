// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest';
import { assertE2eDatabaseUrl, e2eDatabaseName, e2eDatabaseUrl } from '../e2e-api/db';

// The guard of the real-API e2e run (e2e-api/db.ts): the run creates, seeds and drops its database, so the guard is
// the only thing between a typo in a URL and a dropped `nexus` database.
describe('e2e-api database guard', () => {
  afterEach(() => {
    delete process.env['E2E_DATABASE_ADMIN_URL'];
  });

  it.each([
    'postgres://nexus@localhost:5432/nexus_e2e_api',
    'postgres://nexus@localhost:5432/nexus_e2e_api_3300',
    'postgresql://nexus@127.0.0.1:5432/nexus_e2e_api_run1',
    `postgres://nexus@localhost:5432/nexus_e2e_api_${'a'.repeat(32)}`,
  ])('accepts %s', (url) => {
    expect(() => assertE2eDatabaseUrl(url)).not.toThrow();
  });

  it.each([
    ['the developer database', 'postgres://nexus@localhost:5432/nexus'],
    ['the preview database', 'postgres://nexus@localhost:5432/nexus_preview'],
    ['the server database', 'postgres://nexus@localhost:5432/postgres'],
    ['another database', 'postgres://nexus@localhost:5432/other'],
    ['no database', 'postgres://nexus@localhost:5432/'],
    ['a prefix match', 'postgres://nexus@localhost:5432/nexus_e2e_api_1x/extra'],
    ['an upper-case suffix', 'postgres://nexus@localhost:5432/nexus_e2e_api_ABC'],
    ['an empty suffix', 'postgres://nexus@localhost:5432/nexus_e2e_api_'],
    ['a long suffix', `postgres://nexus@localhost:5432/nexus_e2e_api_${'a'.repeat(33)}`],
    ['an encoded name', 'postgres://nexus@localhost:5432/nexus_e2e_api_%6e'],
    ['a remote host', 'postgres://nexus@db.example.com:5432/nexus_e2e_api_1'],
    ['a host override', 'postgres://nexus@localhost:5432/nexus_e2e_api_1?host=db.example.com'],
    ['an empty query', 'postgres://nexus@localhost:5432/nexus_e2e_api_1?x='],
    ['a fragment', 'postgres://nexus@localhost:5432/nexus_e2e_api_1#nexus'],
    ['another protocol', 'mysql://nexus@localhost:5432/nexus_e2e_api_1'],
    ['no URL', 'nexus_e2e_api_1'],
  ])('refuses %s', (_label, url) => {
    expect(() => assertE2eDatabaseUrl(url)).toThrow(/Refusing/);
  });

  it('names the database after the suffix and refuses a suffix outside [a-z0-9]{1,32}', () => {
    expect(e2eDatabaseName('3411')).toBe('nexus_e2e_api_3411');
    for (const bad of ['', 'A', 'a-b', 'a_b', '../x', 'a'.repeat(33)]) {
      expect(() => e2eDatabaseName(bad)).toThrow(/E2E_DB_SUFFIX/);
    }
  });

  it('reads the URL only from E2E_DATABASE_ADMIN_URL, and checks it', () => {
    expect(() => e2eDatabaseUrl()).toThrow(/not set/);
    process.env['E2E_DATABASE_ADMIN_URL'] = 'postgres://nexus@localhost:5432/nexus';
    expect(() => e2eDatabaseUrl()).toThrow(/Refusing/);
    process.env['E2E_DATABASE_ADMIN_URL'] = 'postgres://nexus@localhost:5432/nexus_e2e_api_3411';
    expect(e2eDatabaseUrl()).toBe('postgres://nexus@localhost:5432/nexus_e2e_api_3411');
  });
});
