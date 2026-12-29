// @vitest-environment node
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  assertE2eDatabaseUrl,
  e2eDatabaseName,
  e2eDatabaseUrl,
  runDatabaseUrl,
} from '../e2e-api/db';
import type * as DbModule from '../e2e-api/db';
import { dropRunDatabase, maintenanceUrl, prepareRunDatabase } from '../e2e-api/run-database';

// Any attempt to load `pg` (and so to connect) fails the test: the guard must refuse before that.
const loadPg = vi.hoisted(() =>
  vi.fn(() => {
    throw new Error('loadPg called: the guard let the URL through');
  }),
);
vi.mock('../e2e-api/db', async (importOriginal) => ({
  ...(await importOriginal<typeof DbModule>()),
  loadPg,
}));

// The guard of the real-API e2e run (e2e-api/db.ts): the run creates, seeds and drops its database, so the guard is
// the only thing between a typo in a URL and a dropped `nexus` database.
describe('e2e-api database guard', () => {
  afterEach(() => {
    delete process.env['E2E_DATABASE_ADMIN_URL'];
  });

  it.each([
    'postgres://nexus@localhost:5432/nexus_e2e_api_3300',
    'postgresql://nexus@127.0.0.1:5432/nexus_e2e_api_run1',
    `postgres://nexus@localhost:5432/nexus_e2e_api_${'a'.repeat(32)}`,
  ])('accepts %s', (url) => {
    expect(() => assertE2eDatabaseUrl(url)).not.toThrow();
  });

  it.each([
    ['the developer database', 'postgres://nexus@localhost:5432/nexus'],
    ['the preview database', 'postgres://nexus@localhost:5432/nexus_preview'],
    ['the old shared database', 'postgres://nexus@localhost:5432/nexus_e2e_api'],
    ['the server database', 'postgres://nexus@localhost:5432/postgres'],
    ['another database', 'postgres://nexus@localhost:5432/other'],
    ['no database', 'postgres://nexus@localhost:5432/'],
    ['a prefix match', 'postgres://nexus@localhost:5432/nexus_e2e_api_1x/extra'],
    ['an upper-case suffix', 'postgres://nexus@localhost:5432/nexus_e2e_api_ABC'],
    ['an empty suffix', 'postgres://nexus@localhost:5432/nexus_e2e_api_'],
    ['a long suffix', `postgres://nexus@localhost:5432/nexus_e2e_api_${'a'.repeat(33)}`],
    ['an encoded name', 'postgres://nexus@localhost:5432/nexus_e2e_api_%6e'],
    ['a unicode name', 'postgres://nexus@localhost:5432/nexus_e2e_api_é'],
    ['a name with a space', 'postgres://nexus@localhost:5432/nexus_e2e_api_1 2'],
    ['a remote host', 'postgres://nexus@db.example.com:5432/nexus_e2e_api_1'],
    ['an upper-case host', 'postgres://nexus@LOCALHOST:5432/nexus_e2e_api_1'],
    ['a trailing-dot host', 'postgres://nexus@localhost.:5432/nexus_e2e_api_1'],
    ['an IPv6 host', 'postgres://nexus@[::1]:5432/nexus_e2e_api_1'],
    ['a second @', 'postgres://nexus@localhost@evil:5432/nexus_e2e_api_1'],
    ['a port before @', 'postgres://localhost:5432@evil:5432/nexus_e2e_api_1'],
    ['a percent-encoded host', 'postgres://nexus@%6cocalhost:5432/nexus_e2e_api_1'],
    ['no port', 'postgres://nexus@localhost/nexus_e2e_api_1'],
    ['another port', 'postgres://nexus@localhost:6432/nexus_e2e_api_1'],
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
    for (const bad of [
      '',
      'A',
      'a-b',
      'a_b',
      '../x',
      'a'.repeat(33),
      'é',
      'ａ1', // full-width letter
      ' 1',
      '1 ',
      '1\t',
      '1\n',
    ]) {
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

// The spec files share one database and switch its access mode (e2e-api/access-mode.ts): they must run one at a
// time. The config is read as text, because loading it creates the run's database.
describe('real-API e2e run: one worker', () => {
  const read = (file: string) => readFileSync(new URL(file, import.meta.url), 'utf8');

  it('playwright.api.config.ts sets workers: 1 and no parallel files', () => {
    const settings = read('../playwright.api.config.ts')
      .split('\n')
      .filter((line) => /^\s*(workers|fullyParallel)\b/.test(line))
      .map((line) => line.trim());
    expect(settings).toEqual(['workers: 1,', 'fullyParallel: false,']);
  });

  it('no script and no workflow gives the run another number of workers', () => {
    for (const file of ['../package.json', '../../../.github/workflows/e2e.yml']) {
      expect(read(file), file).not.toMatch(/--workers|fully-parallel|PWTEST_WORKERS/i);
    }
  });

  it('setAccessMode refuses a run with more than one worker', () => {
    expect(read('../e2e-api/access-mode.ts')).toMatch(
      /expect\(\s*test\.info\(\)\.config\.workers,[^)]*\)\.toBe\(1\);/,
    );
  });
});

describe('runDatabaseUrl', () => {
  it('uses the API port by default and overwrites a URL from the shell', () => {
    const env: NodeJS.ProcessEnv = {
      E2E_API_PORT: '3411',
      E2E_DATABASE_ADMIN_URL: 'postgres://nexus@localhost:5432/nexus',
    };
    const url = runDatabaseUrl(env);
    expect(url).toBe('postgres://nexus@localhost:5432/nexus_e2e_api_3411');
    expect(env['E2E_DATABASE_ADMIN_URL']).toBe(url);
  });

  it('defaults to port 3300 and prefers E2E_DB_SUFFIX', () => {
    expect(runDatabaseUrl({})).toBe('postgres://nexus@localhost:5432/nexus_e2e_api_3300');
    expect(runDatabaseUrl({ E2E_API_PORT: '3411', E2E_DB_SUFFIX: 'mine' })).toBe(
      'postgres://nexus@localhost:5432/nexus_e2e_api_mine',
    );
  });

  it.each(['abc', '0x10', '-1', '0', '65536', '1e3', ' 3411', '3411 ', '3.5', '３４１１'])(
    'refuses E2E_API_PORT=%j',
    (port) => {
      const env: NodeJS.ProcessEnv = { E2E_API_PORT: port };
      expect(() => runDatabaseUrl(env)).toThrow(/E2E_API_PORT must be a port number/);
      expect(env['E2E_DATABASE_ADMIN_URL']).toBeUndefined();
    },
  );

  it.each(['é', ' x', 'x ', 'a b', 'A'])('refuses E2E_DB_SUFFIX=%j', (suffix) => {
    expect(() => runDatabaseUrl({ E2E_DB_SUFFIX: suffix })).toThrow(/E2E_DB_SUFFIX/);
  });
});

describe('run database lifecycle', () => {
  it('changes only the path for the maintenance connection', () => {
    expect(maintenanceUrl('postgres://nexus:secret@localhost:5432/nexus_e2e_api_3411')).toBe(
      'postgres://nexus:secret@localhost:5432/postgres',
    );
    expect(maintenanceUrl('postgresql://u@127.0.0.1:5432/nexus_e2e_api_x')).toBe(
      'postgresql://u@127.0.0.1:5432/postgres',
    );
  });

  it.each([
    'postgres://nexus@localhost:5432/nexus',
    'postgres://nexus@localhost:5432/nexus_e2e_api',
    'postgres://nexus@db.example.com:5432/nexus_e2e_api_1',
  ])('prepare and drop refuse %s before connecting', async (url) => {
    await expect(prepareRunDatabase(url, [])).rejects.toThrow(/Refusing/);
    await expect(dropRunDatabase(url)).rejects.toThrow(/Refusing/);
    expect(loadPg).not.toHaveBeenCalled();
  });
});
