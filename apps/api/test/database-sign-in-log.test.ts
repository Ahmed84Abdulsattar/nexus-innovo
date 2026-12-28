import 'reflect-metadata';
import { Global, Module, type LoggerService } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { Database } from '@nexus/db';
import { describe, expect, it } from 'vitest';
import { APP_CONFIG, loadConfig } from '../src/config/env.js';
import { DB, DatabaseModule } from '../src/common/db/database.module.js';
import { TEST_ENV } from './helpers/auth.js';

// Security review M2: the start-up log says how the api signs in to PostgreSQL, and warns when prod uses a
// password. The pool is lazy, so nothing connects. The values are made up.
const AZURE_URL =
  'postgresql://id-nexus-prod-api@psql-nexus-prod.postgres.database.azure.com:5432/nexus?sslmode=verify-full';
const PASSWORD_URL =
  'postgres://nexus_api_login:made-up-value@db.example.com:5432/nexus?sslmode=verify-full';
const PROD = {
  ...TEST_ENV,
  APP_ENV: 'prod',
  CORS_ALLOWED_ORIGINS: 'https://nexus.example',
  TRUST_PROXY: '1',
};

async function startUpLog(
  env: Record<string, string>,
): Promise<{ logs: string[]; warnings: string[] }> {
  const logs: string[] = [];
  const warnings: string[] = [];
  const logger: LoggerService = {
    log: (m: unknown) => void logs.push(String(m)),
    warn: (m: unknown) => void warnings.push(String(m)),
    error: () => undefined,
  };
  const config = loadConfig(env);
  @Global()
  @Module({ providers: [{ provide: APP_CONFIG, useValue: config }], exports: [APP_CONFIG] })
  class ConfigForTest {}
  const moduleRef = await Test.createTestingModule({ imports: [ConfigForTest, DatabaseModule] })
    .setLogger(logger)
    .compile();
  await moduleRef.get<Database>(DB).destroy();
  return { logs, warnings };
}

describe('api: database sign-in in the start-up log', () => {
  it('says Entra, with no warning, and prints no id, URL or host', async () => {
    const { logs, warnings } = await startUpLog({
      ...PROD,
      DATABASE_URL: AZURE_URL,
      DATABASE_AUTH: 'entra',
      AZURE_CLIENT_ID: '11111111-2222-4333-8444-555555555555',
    });
    const line = logs.find((l) => l.includes('sign-in: '));
    expect(line).toContain('sign-in: Microsoft Entra token (user-assigned managed identity)');
    expect(warnings).toEqual([]);
    expect(logs.join(' ')).not.toContain('11111111');
    expect(logs.join(' ')).not.toContain('id-nexus-prod-api');
  });

  it('warns when prod signs in with a password, without printing it', async () => {
    const { logs, warnings } = await startUpLog({ ...PROD, DATABASE_URL: PASSWORD_URL });
    expect(logs.find((l) => l.includes('sign-in: '))).toContain('sign-in: connection string');
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/APP_ENV=prod signs in to PostgreSQL with a password/);
    expect([...logs, ...warnings].join(' ')).not.toContain('made-up-value');
  });

  it('does not warn outside prod', async () => {
    const { warnings } = await startUpLog({ ...PROD, APP_ENV: 'dev', DATABASE_URL: PASSWORD_URL });
    expect(warnings).toEqual([]);
  });
});
