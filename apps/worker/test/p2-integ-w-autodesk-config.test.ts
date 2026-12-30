import { generateKeyPairSync } from 'node:crypto';
import { AUTODESK_FORMA_SOURCE_SYSTEM } from '@nexus/connectors-autodesk-forma';
import { AUTODESK_SOURCE_SYSTEM, INTEGRATION_HEALTH_JOBS } from '@nexus/shared';
import { describe, expect, it } from 'vitest';
import { AUTODESK_ENV_NAMES, loadWorkerConfig, readAutodeskEnv } from '../src/config/env.js';
import {
  autodeskModelSource,
  createWorkerAutodeskConnector,
} from '../src/jobs/bim-source-sync/autodesk-model-source.js';
import { createBimSourceSyncSteps } from '../src/jobs/bim-source-sync/bim-source-sync-steps.factory.js';

/**
 * P2-INTEG-W (Q706, Q707): the worker's Autodesk configuration. None of the five variables: no model source and no
 * job, as before. Some but not all: the worker refuses to start, naming the missing variables and never a value.
 * All five: the connector is built (no request is made), with its budget and the production list of steps.
 */

const base = {
  WORKER_DATABASE_URL: 'postgres://nexus_worker_local@127.0.0.1:1/nexus_unit_tests',
  APP_ENV: 'local',
  DATOMS_MAX_SHARE_CEILING: '0.1',
};
/** Made-up values that must never appear in an error. */
const SECRET = 'zzzz-zzzz-zzzz-zzzz';

describe('the worker reads the Autodesk service account (Q706)', () => {
  it('reads the five variables of docs/04, by the names the API reads too', () => {
    expect([...AUTODESK_ENV_NAMES].sort()).toEqual([
      'AUTODESK_CLIENT_ID',
      'AUTODESK_CLIENT_SECRET',
      'AUTODESK_SERVICE_ACCOUNT_ID',
      'AUTODESK_SERVICE_ACCOUNT_KEY_ID',
      'AUTODESK_SERVICE_ACCOUNT_PRIVATE_KEY',
    ]);
  });

  it('none set, or only blanks: no model source, and the worker starts', () => {
    expect(loadWorkerConfig(base).autodesk).toBeUndefined();
    const blanks = Object.fromEntries(AUTODESK_ENV_NAMES.map((name) => [name, '  ']));
    expect(loadWorkerConfig({ ...base, ...blanks }).autodesk).toBeUndefined();
    expect(createWorkerAutodeskConnector(undefined)).toBeNull();
  });

  it('some but not all set: the worker refuses to start, naming the missing variables and never a value', () => {
    const some = {
      ...base,
      AUTODESK_CLIENT_ID: SECRET,
      AUTODESK_CLIENT_SECRET: SECRET,
      AUTODESK_SERVICE_ACCOUNT_KEY_ID: '',
    };
    let message = '';
    try {
      loadWorkerConfig(some);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toMatch(/AUTODESK_SERVICE_ACCOUNT_ID, AUTODESK_SERVICE_ACCOUNT_KEY_ID/);
    expect(message).toMatch(/AUTODESK_SERVICE_ACCOUNT_PRIVATE_KEY: not set/);
    expect(message).not.toContain(SECRET);
    for (const name of AUTODESK_ENV_NAMES) {
      expect(() => readAutodeskEnv({ [name]: SECRET })).toThrow(/not set/);
    }
  });

  it('all five set: the connector is built with its budget and the steps, and makes no request', () => {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const env = {
      ...base,
      AUTODESK_CLIENT_ID: 'aaaa-aaaa',
      AUTODESK_CLIENT_SECRET: SECRET,
      AUTODESK_SERVICE_ACCOUNT_ID: 'bbbb-bbbb',
      AUTODESK_SERVICE_ACCOUNT_KEY_ID: 'cccc-cccc',
      AUTODESK_SERVICE_ACCOUNT_PRIVATE_KEY: privateKey.export({
        type: 'pkcs8',
        format: 'pem',
      }) as string,
    };
    const config = loadWorkerConfig(env);
    // Every variable reads by name; the two secrets are not enumerable (P2-SEC, p2-sec-autodesk-env-redact.test.ts).
    for (const name of AUTODESK_ENV_NAMES)
      expect(config.autodesk!.env[name]).toBe((env as Record<string, string>)[name]);
    const connector = createWorkerAutodeskConnector(config.autodesk)!;
    expect(connector.sourceSystem).toBe(AUTODESK_SOURCE_SYSTEM);
    const source = autodeskModelSource(connector);
    expect(source.connector).toBe(connector);
    expect(source.budget).toBe(connector.budget);
    source.setBudgetWait!(1_000);
    const steps = createBimSourceSyncSteps(connector);
    expect([
      steps.link?.name,
      steps.markTracked?.name,
      ...steps.afterVersions!.map((s) => s.name),
    ]).toEqual(['model-link-track', 'model-track', 'levels-plans', 'model-sync']);
  });

  it('a key that is not a key refuses the start-up, naming the variable and not its value', () => {
    const env = Object.fromEntries(AUTODESK_ENV_NAMES.map((name) => [name, SECRET]));
    let message = '';
    try {
      createWorkerAutodeskConnector(readAutodeskEnv(env));
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toMatch(/AUTODESK_SERVICE_ACCOUNT_PRIVATE_KEY/);
    expect(message).not.toContain(SECRET);
  });
});

describe('one code for the model source (Q707)', () => {
  it("the shared constant, the connector's code and the health jobs agree", () => {
    expect(AUTODESK_FORMA_SOURCE_SYSTEM).toBe(AUTODESK_SOURCE_SYSTEM);
    expect(INTEGRATION_HEALTH_JOBS[AUTODESK_SOURCE_SYSTEM]).toEqual(['bim_source_sync']);
  });
});
