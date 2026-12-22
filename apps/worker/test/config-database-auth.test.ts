import { describe, expect, it } from 'vitest';
import { loadWorkerConfig, WorkerConfigError } from '../src/config/env.js';

// DATABASE_AUTH (Q103 (a), docs/06 section 9): in Azure the worker signs in to PostgreSQL with a token of
// its managed identity. The values below are made up; nothing connects.
const CLIENT_ID = '11111111-2222-4333-8444-555555555555';
const AZURE_URL =
  'postgresql://id-nexus-prod-worker@psql-nexus-prod.postgres.database.azure.com:5432/nexus?sslmode=verify-full';
const PROD = { APP_ENV: 'prod', DATOMS_MAX_SHARE_CEILING: '1', DATOMS_LIVE: 'true' };

describe('worker config: DATABASE_AUTH', () => {
  it('is the plain connection string by default, also with AZURE_CLIENT_ID set for other Azure libraries', () => {
    const url = 'postgres://nexus_worker_login@db.example.com:5432/nexus?sslmode=verify-full';
    for (const extra of [
      {},
      { DATABASE_AUTH: '' },
      { DATABASE_AUTH: 'password' },
      { AZURE_CLIENT_ID: CLIENT_ID },
    ]) {
      const c = loadWorkerConfig({ ...PROD, WORKER_DATABASE_URL: url, ...extra });
      expect(c.database.auth).toEqual({ mode: 'password' });
      expect(c.database.url).toBe(url);
    }
  });

  it('entra: takes the identity from AZURE_CLIENT_ID, or DATABASE_ENTRA_CLIENT_ID when set', () => {
    const env = { ...PROD, WORKER_DATABASE_URL: AZURE_URL, DATABASE_AUTH: 'entra' };
    expect(loadWorkerConfig({ ...env, AZURE_CLIENT_ID: CLIENT_ID }).database).toMatchObject({
      url: AZURE_URL,
      auth: { mode: 'entra', clientId: CLIENT_ID },
    });
    const other = '99999999-2222-4333-8444-555555555555';
    expect(
      loadWorkerConfig({ ...env, AZURE_CLIENT_ID: CLIENT_ID, DATABASE_ENTRA_CLIENT_ID: other })
        .database.auth,
    ).toEqual({ mode: 'entra', clientId: other });
    expect(loadWorkerConfig(env).database.auth).toEqual({ mode: 'entra', clientId: undefined });
  });

  it('entra: refuses a URL with a password, another host or a weaker sslmode, and never prints it', () => {
    const bad = [
      [
        AZURE_URL.replace('worker@', 'worker:made-up-value@'),
        /WORKER_DATABASE_URL must not hold a password/,
      ],
      [
        'postgres://nexus_worker@db.example.com:5432/nexus?sslmode=verify-full',
        /postgres\.database\.azure\.com/,
      ],
      [AZURE_URL.replace('verify-full', 'require'), /sslmode=verify-full/],
    ] as const;
    for (const [url, message] of bad) {
      let text = '';
      try {
        loadWorkerConfig({ ...PROD, WORKER_DATABASE_URL: url, DATABASE_AUTH: 'entra' });
      } catch (error) {
        expect(error).toBeInstanceOf(WorkerConfigError);
        text = (error as Error).message;
      }
      expect(text).toMatch(message);
      expect(text).not.toContain('made-up-value');
      expect(text).not.toContain('psql-nexus-prod');
    }
  });

  it('refuses an unknown mode and a client id that is not a GUID', () => {
    const env = { ...PROD, WORKER_DATABASE_URL: AZURE_URL };
    expect(() => loadWorkerConfig({ ...env, DATABASE_AUTH: 'managed-identity' })).toThrow(
      /DATABASE_AUTH/,
    );
    expect(() =>
      loadWorkerConfig({ ...env, DATABASE_AUTH: 'entra', AZURE_CLIENT_ID: 'x' }),
    ).toThrow(/AZURE_CLIENT_ID/);
  });
});
