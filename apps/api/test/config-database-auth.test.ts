import { createEntraTokenProvider, DatabaseAuthError } from '@nexus/db';
import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig } from '../src/config/env.js';
import { safeStartupError } from '../src/config/startup-error.js';
import { TEST_ENV } from './helpers/auth.js';

// DATABASE_AUTH (Q103 (a), docs/06 section 9): in Azure the API signs in to PostgreSQL with a token of its
// managed identity. The values below are made up; nothing connects.
const CLIENT_ID = '11111111-2222-4333-8444-555555555555';
const AZURE_URL =
  'postgresql://id-nexus-prod-api@psql-nexus-prod.postgres.database.azure.com:5432/nexus?sslmode=verify-full';
const PROD = {
  ...TEST_ENV,
  APP_ENV: 'prod',
  CORS_ALLOWED_ORIGINS: 'https://nexus.example',
  TRUST_PROXY: '1',
};

describe('api config: DATABASE_AUTH', () => {
  it('is the plain connection string by default: local runs, tests and CI do not change', () => {
    expect(loadConfig({ ...TEST_ENV }).database.auth).toEqual({ mode: 'password' });
    expect(loadConfig({ ...TEST_ENV }).database.url).toBe(TEST_ENV.DATABASE_URL);
    const url = 'postgres://nexus_api_login@db.example.com:5432/nexus?sslmode=verify-full';
    for (const extra of [
      { DATABASE_AUTH: '' },
      { DATABASE_AUTH: 'password' },
      { AZURE_CLIENT_ID: CLIENT_ID },
    ]) {
      const c = loadConfig({ ...PROD, DATABASE_URL: url, ...extra });
      expect(c.database.auth).toEqual({ mode: 'password' });
      expect(c.database.url).toBe(url);
    }
  });

  it('entra: takes the identity from AZURE_CLIENT_ID, or DATABASE_ENTRA_CLIENT_ID when set', () => {
    const env = { ...PROD, DATABASE_URL: AZURE_URL, DATABASE_AUTH: 'entra' };
    expect(loadConfig({ ...env, AZURE_CLIENT_ID: CLIENT_ID }).database).toMatchObject({
      url: AZURE_URL,
      auth: { mode: 'entra', clientId: CLIENT_ID },
    });
    const other = '99999999-2222-4333-8444-555555555555';
    expect(
      loadConfig({ ...env, AZURE_CLIENT_ID: CLIENT_ID, DATABASE_ENTRA_CLIENT_ID: other }).database
        .auth,
    ).toEqual({ mode: 'entra', clientId: other });
    expect(loadConfig(env).database.auth).toEqual({ mode: 'entra', clientId: undefined });
  });

  it('entra: refuses a URL with a password, another host or a weaker sslmode, and never prints it', () => {
    const bad = [
      [AZURE_URL.replace('api@', 'api:made-up-value@'), /DATABASE_URL must not hold a password/],
      [
        'postgres://nexus_api@db.example.com:5432/nexus?sslmode=verify-full',
        /postgres\.database\.azure\.com/,
      ],
      [AZURE_URL.replace('verify-full', 'require'), /sslmode=verify-full/],
    ] as const;
    for (const [url, message] of bad) {
      let text = '';
      try {
        loadConfig({ ...PROD, DATABASE_URL: url, DATABASE_AUTH: 'entra' });
      } catch (error) {
        expect(error).toBeInstanceOf(ConfigError);
        text = (error as Error).message;
      }
      expect(text).toMatch(message);
      expect(text).not.toContain('made-up-value');
      expect(text).not.toContain('psql-nexus-prod');
    }
  });

  it('refuses an unknown mode and a client id that is not a GUID', () => {
    const env = { ...PROD, DATABASE_URL: AZURE_URL };
    expect(() => loadConfig({ ...env, DATABASE_AUTH: 'managed-identity' })).toThrow(
      /DATABASE_AUTH/,
    );
    expect(() => loadConfig({ ...env, DATABASE_AUTH: 'entra', AZURE_CLIENT_ID: 'x' })).toThrow(
      /AZURE_CLIENT_ID/,
    );
    expect(() =>
      loadConfig({ ...env, DATABASE_AUTH: 'entra', DATABASE_ENTRA_CLIENT_ID: 'x' }),
    ).toThrow(/DATABASE_ENTRA_CLIENT_ID/);
  });

  it('a failed token request reaches the start-up log as one clear, whole line', async () => {
    class CredentialUnavailableError extends Error {
      override readonly name = 'CredentialUnavailableError';
    }
    const provider = createEntraTokenProvider({
      credential: () => ({
        getToken: () => Promise.reject(new CredentialUnavailableError('secret=made-up-value')),
      }),
    });
    const error = await provider.getToken().then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(DatabaseAuthError);
    // What main.ts logs when the boot check cannot sign in.
    const line = safeStartupError(error);
    expect(line).toMatch(
      /^DatabaseAuthError: Could not get a Microsoft Entra token for the database sign-in/,
    );
    expect(line).toContain('CredentialUnavailableError');
    expect(line).toMatch(/database-entra-auth\.md section 9\.$/); // not cut, nothing redacted
    expect(line).not.toContain('made-up-value');
  });
});
