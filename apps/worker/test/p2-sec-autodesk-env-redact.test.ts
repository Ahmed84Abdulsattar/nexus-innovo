import { inspect } from 'node:util';
import { describe, expect, it } from 'vitest';
import {
  AUTODESK_ENV_NAMES,
  AUTODESK_SECRET_ENV_NAMES,
  REDACTED,
  loadWorkerConfig,
  readAutodeskEnv,
} from '../src/config/env.js';

/**
 * P2-SEC (security review of phase 2): a logged worker config never prints the Autodesk client secret or the
 * service account's private key, the way `AutodeskSignInClient` keeps them in private fields. The connector's
 * factory still reads every variable by name.
 */

const base = {
  WORKER_DATABASE_URL: 'postgres://nexus_worker_local@127.0.0.1:1/nexus_unit_tests',
  APP_ENV: 'local',
  DATOMS_MAX_SHARE_CEILING: '0.1',
};
/** Made-up values, short and plain on purpose. */
const CLIENT_SECRET = 'made-up-client-secret';
const PRIVATE_KEY = 'made-up-private-key-text';
const autodeskVars = {
  AUTODESK_CLIENT_ID: 'client-id-aaaa',
  AUTODESK_CLIENT_SECRET: CLIENT_SECRET,
  AUTODESK_SERVICE_ACCOUNT_ID: 'account-id-bbbb',
  AUTODESK_SERVICE_ACCOUNT_KEY_ID: 'key-id-cccc',
  AUTODESK_SERVICE_ACCOUNT_PRIVATE_KEY: PRIVATE_KEY,
};

/** Every way a config is commonly written to a log. */
function printed(value: unknown): string[] {
  return [
    JSON.stringify(value),
    JSON.stringify(value, null, 2),
    inspect(value),
    inspect(value, { depth: Infinity }),
    inspect(value, { showHidden: true, depth: Infinity }),
    inspect(value, { getters: true, depth: Infinity }),
    `${JSON.stringify({ config: value })}`,
    String(value),
  ];
}

describe('the worker config hides the Autodesk secrets (P2-SEC)', () => {
  it('names the two secrets', () => {
    expect([...AUTODESK_SECRET_ENV_NAMES].sort()).toEqual([
      'AUTODESK_CLIENT_SECRET',
      'AUTODESK_SERVICE_ACCOUNT_PRIVATE_KEY',
    ]);
  });

  it('JSON.stringify and util.inspect of the whole config show neither value', () => {
    const config = loadWorkerConfig({ ...base, ...autodeskVars });
    for (const text of printed(config)) {
      expect(text).not.toContain(CLIENT_SECRET);
      expect(text).not.toContain(PRIVATE_KEY);
    }
    // The ids are not secrets and stay readable in a log.
    expect(JSON.stringify(config)).toContain('client-id-aaaa');
    expect(inspect(config, { depth: Infinity })).toContain(REDACTED);
  });

  it('nor of the env object itself, nor of a spread or its entries', () => {
    const env = readAutodeskEnv({ ...autodeskVars })!.env;
    const views: unknown[] = [env, { ...env }, Object.entries(env), Object.values(env)];
    for (const view of views) {
      for (const text of printed(view)) {
        expect(text).not.toContain(CLIENT_SECRET);
        expect(text).not.toContain(PRIVATE_KEY);
      }
    }
    expect(JSON.parse(JSON.stringify(env))).toEqual({
      AUTODESK_CLIENT_ID: 'client-id-aaaa',
      AUTODESK_CLIENT_SECRET: REDACTED,
      AUTODESK_SERVICE_ACCOUNT_ID: 'account-id-bbbb',
      AUTODESK_SERVICE_ACCOUNT_KEY_ID: 'key-id-cccc',
      AUTODESK_SERVICE_ACCOUNT_PRIVATE_KEY: REDACTED,
    });
  });

  it('still gives every value by name, to the code that needs it', () => {
    const env = readAutodeskEnv({ ...autodeskVars })!.env;
    for (const name of AUTODESK_ENV_NAMES) {
      expect(env[name]).toBe((autodeskVars as Record<string, string>)[name]);
    }
    expect(Object.isFrozen(env)).toBe(true);
  });
});
