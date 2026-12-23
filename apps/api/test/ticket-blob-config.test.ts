import { resolve } from 'node:path';
import { inspect } from 'node:util';
import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig } from '../src/config/env.js';
import { Secret } from '../src/config/secret.js';
import { TEST_ENV } from './helpers/auth.js';

const SECRET = 'config-test-secret-0123456789-ABCDEFGHIJKLMN';
const PREVIOUS = 'config-test-previous-0123456789-abcdefghijkl';
const DEPLOYED = {
  ...TEST_ENV,
  CORS_ALLOWED_ORIGINS: 'https://nexus.example',
  TRUST_PROXY: '1',
  DATABASE_URL: 'postgres://nexus_api@db.example:5432/nexus?sslmode=verify-full',
};
const without = (env: Record<string, string>, ...names: string[]): Record<string, string> => {
  const copy = { ...env };
  for (const name of names) delete copy[name];
  return copy;
};
const messageOf = (env: Record<string, string>): string => {
  try {
    loadConfig(env);
  } catch (error) {
    expect(error).toBeInstanceOf(ConfigError);
    return (error as Error).message;
  }
  throw new Error('loadConfig did not refuse');
};

describe('TICKET_SECRET', () => {
  it('is required in dev and prod: the API refuses to start without it', () => {
    for (const APP_ENV of ['dev', 'prod']) {
      expect(messageOf(without({ ...DEPLOYED, APP_ENV }, 'TICKET_SECRET'))).toMatch(
        /TICKET_SECRET: required/,
      );
      expect(messageOf({ ...DEPLOYED, APP_ENV, TICKET_SECRET: '' })).toMatch(
        /TICKET_SECRET: required/,
      );
      const config = loadConfig({ ...DEPLOYED, APP_ENV, TICKET_SECRET: SECRET });
      expect(config.tickets.secrets.map((s) => s.reveal())).toEqual([SECRET]);
    }
  });

  it('may be missing only when APP_ENV is local', () => {
    expect(loadConfig(without({ ...TEST_ENV }, 'TICKET_SECRET')).tickets.secrets).toEqual([]);
  });

  it('the switch is APP_ENV, never NODE_ENV', () => {
    const prod = without({ ...DEPLOYED, APP_ENV: 'prod' }, 'TICKET_SECRET');
    for (const NODE_ENV of ['development', 'test', 'local']) {
      expect(messageOf({ ...prod, NODE_ENV })).toMatch(/TICKET_SECRET: required/);
    }
    const local = without({ ...TEST_ENV }, 'TICKET_SECRET');
    expect(loadConfig({ ...local, NODE_ENV: 'production' }).tickets.secrets).toEqual([]);
    const before = process.env['NODE_ENV'];
    try {
      process.env['NODE_ENV'] = 'development';
      expect(messageOf(prod)).toMatch(/TICKET_SECRET: required/);
    } finally {
      if (before === undefined) delete process.env['NODE_ENV'];
      else process.env['NODE_ENV'] = before;
    }
  });

  it('must be at least 32 bytes in every environment, local too', () => {
    for (const APP_ENV of ['local', 'dev', 'prod']) {
      const env = APP_ENV === 'local' ? TEST_ENV : DEPLOYED;
      for (const short of ['short', 'abcdefghijklmnopqrstuvwxyz01234']) {
        expect(messageOf({ ...env, APP_ENV, TICKET_SECRET: short })).toMatch(
          /TICKET_SECRET: must be 32 to/,
        );
      }
      expect(
        loadConfig({ ...env, APP_ENV, TICKET_SECRET: 'abcdefghijklmnopqrstuvwxyz012345' }).tickets
          .secrets,
      ).toHaveLength(1);
    }
  });

  it('refuses a placeholder, white space around it and an endless value', () => {
    expect(messageOf({ ...TEST_ENV, TICKET_SECRET: 'x'.repeat(64) })).toMatch(/placeholder/);
    expect(messageOf({ ...TEST_ENV, TICKET_SECRET: 'changeme'.repeat(8) })).toMatch(/placeholder/);
    expect(messageOf({ ...TEST_ENV, TICKET_SECRET: ` ${SECRET}` })).toMatch(/white space/);
    expect(messageOf({ ...TEST_ENV, TICKET_SECRET: SECRET.repeat(40) })).toMatch(
      /TICKET_SECRET: must be/,
    );
  });

  it('never repeats a secret in the refusal', () => {
    for (const bad of ['short-secret-value', 'y'.repeat(40), ` ${SECRET}`]) {
      expect(messageOf({ ...TEST_ENV, TICKET_SECRET: bad })).not.toContain(bad.trim().slice(0, 12));
      expect(
        messageOf({ ...TEST_ENV, TICKET_SECRET: SECRET, TICKET_SECRET_PREVIOUS: bad }),
      ).not.toContain(bad.trim().slice(0, 12));
    }
    expect(
      messageOf({ ...TEST_ENV, TICKET_SECRET: SECRET, TICKET_SECRET_PREVIOUS: SECRET }),
    ).not.toContain(SECRET);
  });

  it('takes a previous secret for a change of secret: current first', () => {
    const config = loadConfig({
      ...DEPLOYED,
      APP_ENV: 'prod',
      TICKET_SECRET: SECRET,
      TICKET_SECRET_PREVIOUS: PREVIOUS,
    });
    expect(config.tickets.secrets.map((s) => s.reveal())).toEqual([SECRET, PREVIOUS]);
    expect(
      messageOf({ ...TEST_ENV, TICKET_SECRET: SECRET, TICKET_SECRET_PREVIOUS: 'short' }),
    ).toMatch(/TICKET_SECRET_PREVIOUS: must be 32 to/);
    expect(
      messageOf({ ...TEST_ENV, TICKET_SECRET: SECRET, TICKET_SECRET_PREVIOUS: SECRET }),
    ).toMatch(/TICKET_SECRET_PREVIOUS: must differ/);
    expect(
      messageOf({ ...without({ ...TEST_ENV }, 'TICKET_SECRET'), TICKET_SECRET_PREVIOUS: PREVIOUS }),
    ).toMatch(/TICKET_SECRET_PREVIOUS: is set but TICKET_SECRET is not/);
  });

  it('cannot be printed out of the config', () => {
    const config = loadConfig({
      ...TEST_ENV,
      TICKET_SECRET: SECRET,
      TICKET_SECRET_PREVIOUS: PREVIOUS,
    });
    const printed = [
      JSON.stringify(config),
      inspect(config, { depth: 20, showHidden: true }),
      String(config.tickets.secrets[0]),
      `${config.tickets.secrets[1] as Secret}`,
      Object.values(config.tickets.secrets[0] as Secret).join(','),
    ].join('\n');
    expect(printed).not.toContain('config-test');
    expect(printed).toContain('[secret]');
  });
});

describe('BLOB_* in the API config', () => {
  const URL = 'https://stnexusprod.blob.core.windows.net';
  const DIR = resolve('nexus-api-blob-config-test');

  it('has no store by default', () => {
    expect(loadConfig({ ...TEST_ENV }).blob).toEqual({ kind: 'none' });
    expect(loadConfig({ ...DEPLOYED, APP_ENV: 'prod' }).blob).toEqual({ kind: 'none' });
  });

  it('takes Azure with the managed identity', () => {
    const id = '11111111-2222-4333-8444-555555555555';
    expect(
      loadConfig({
        ...DEPLOYED,
        APP_ENV: 'prod',
        BLOB_STORE: 'azure',
        BLOB_ACCOUNT_URL: URL,
        AZURE_CLIENT_ID: id,
      }).blob,
    ).toEqual({ kind: 'azure', accountUrl: URL, managedIdentityClientId: id });
  });

  it('takes the local folder only when APP_ENV is local', () => {
    expect(loadConfig({ ...TEST_ENV, BLOB_STORE: 'local', BLOB_LOCAL_DIR: DIR }).blob).toEqual({
      kind: 'local',
      rootDir: DIR,
    });
    for (const APP_ENV of ['dev', 'prod']) {
      expect(messageOf({ ...DEPLOYED, APP_ENV, BLOB_STORE: 'local', BLOB_LOCAL_DIR: DIR })).toMatch(
        /BLOB_STORE: "local" is allowed only when APP_ENV is local/,
      );
      // NODE_ENV does not open it.
      expect(
        messageOf({
          ...DEPLOYED,
          APP_ENV,
          NODE_ENV: 'development',
          BLOB_STORE: 'local',
          BLOB_LOCAL_DIR: DIR,
        }),
      ).toMatch(/BLOB_STORE/);
    }
  });

  it('refuses a bad store, a missing address and an address with a SAS, without showing it', () => {
    expect(messageOf({ ...TEST_ENV, BLOB_STORE: 'azurite' })).toMatch(/BLOB_STORE/);
    expect(messageOf({ ...DEPLOYED, APP_ENV: 'prod', BLOB_STORE: 'azure' })).toMatch(
      /BLOB_ACCOUNT_URL: required/,
    );
    const sas = messageOf({
      ...DEPLOYED,
      APP_ENV: 'prod',
      BLOB_STORE: 'azure',
      BLOB_ACCOUNT_URL: `${URL}?sv=2024&sig=SASSECRET`,
    });
    expect(sas).toMatch(/BLOB_ACCOUNT_URL: must be exactly/);
    expect(sas).not.toContain('SASSECRET');
    expect(messageOf({ ...TEST_ENV, BLOB_LOCAL_DIR: DIR })).toMatch(
      /BLOB_LOCAL_DIR: is set but BLOB_STORE is not/,
    );
  });
});
