import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadWorkerConfig, WorkerConfigError } from '../src/config/env.js';

/** P2-06: the worker reads the same file storage settings as the API, with the same refusals. */
const local = {
  WORKER_DATABASE_URL: 'postgres://nexus_worker_local@127.0.0.1:1/nexus_unit_tests',
  APP_ENV: 'local',
  DATOMS_MAX_SHARE_CEILING: '0.1',
};
const prod = {
  ...local,
  APP_ENV: 'prod',
  DATOMS_LIVE: 'true',
  DATOMS_MAX_SHARE_CEILING: '1',
  WORKER_DATABASE_URL: 'postgres://nexus_worker@db.example:5432/nexus?sslmode=verify-full',
};
const URL = 'https://stnexusprod.blob.core.windows.net';
const DIR = resolve('nexus-worker-blob-config-test');

describe('BLOB_* in the worker environment', () => {
  it('has no store by default, and the worker still starts', () => {
    expect(loadWorkerConfig(local).blob).toEqual({ kind: 'none' });
    expect(loadWorkerConfig(prod).blob).toEqual({ kind: 'none' });
    expect(loadWorkerConfig({ ...prod, BLOB_STORE: '' }).blob).toEqual({ kind: 'none' });
  });

  it('takes Azure with the managed identity', () => {
    const id = '11111111-2222-4333-8444-555555555555';
    expect(
      loadWorkerConfig({ ...prod, BLOB_STORE: 'azure', BLOB_ACCOUNT_URL: URL, AZURE_CLIENT_ID: id })
        .blob,
    ).toEqual({ kind: 'azure', accountUrl: URL, managedIdentityClientId: id });
  });

  it('takes the local folder only when APP_ENV is local, whatever NODE_ENV says', () => {
    expect(loadWorkerConfig({ ...local, BLOB_STORE: 'local', BLOB_LOCAL_DIR: DIR }).blob).toEqual({
      kind: 'local',
      rootDir: DIR,
    });
    for (const APP_ENV of ['dev', 'prod']) {
      for (const NODE_ENV of ['development', 'production']) {
        expect(() =>
          loadWorkerConfig({
            ...prod,
            APP_ENV,
            NODE_ENV,
            BLOB_STORE: 'local',
            BLOB_LOCAL_DIR: DIR,
          }),
        ).toThrow(/BLOB_STORE: "local" is allowed only when APP_ENV is local/);
      }
    }
  });

  it('refuses a bad store, a missing address and an address with a SAS, without showing it', () => {
    expect(() => loadWorkerConfig({ ...local, BLOB_STORE: 'azurite' })).toThrow(WorkerConfigError);
    expect(() => loadWorkerConfig({ ...prod, BLOB_STORE: 'azure' })).toThrow(
      /BLOB_ACCOUNT_URL: required/,
    );
    let message = '';
    try {
      loadWorkerConfig({ ...prod, BLOB_STORE: 'azure', BLOB_ACCOUNT_URL: `${URL}?sig=SASSECRET` });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toMatch(/BLOB_ACCOUNT_URL: must be exactly/);
    expect(message).not.toContain('SASSECRET');
  });
});
