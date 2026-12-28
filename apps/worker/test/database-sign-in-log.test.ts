import 'reflect-metadata';
import { Global, Module, type LoggerService } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { Database } from '@nexus/db';
import { describe, expect, it } from 'vitest';
import { WORKER_CONFIG, loadWorkerConfig } from '../src/config/env.js';
import { DB, DatabaseModule } from '../src/db/database.module.js';

// Security review M2: the start-up log says how the worker signs in to PostgreSQL, and warns when prod uses a
// password. The pool is lazy, so nothing connects. The values are made up.
const AZURE_URL =
  'postgresql://id-nexus-prod-worker@psql-nexus-prod.postgres.database.azure.com:5432/nexus?sslmode=verify-full';
const PASSWORD_URL =
  'postgres://nexus_worker_login:made-up-value@db.example.com:5432/nexus?sslmode=verify-full';
const PROD = { APP_ENV: 'prod', DATOMS_MAX_SHARE_CEILING: '1', DATOMS_LIVE: 'true' };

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
  const config = loadWorkerConfig(env);
  @Global()
  @Module({ providers: [{ provide: WORKER_CONFIG, useValue: config }], exports: [WORKER_CONFIG] })
  class ConfigForTest {}
  const moduleRef = await Test.createTestingModule({ imports: [ConfigForTest, DatabaseModule] })
    .setLogger(logger)
    .compile();
  await moduleRef.get<Database>(DB).destroy();
  return { logs, warnings };
}

describe('worker: database sign-in in the start-up log', () => {
  it('says Entra, with no warning, and prints no id, URL or host', async () => {
    const { logs, warnings } = await startUpLog({
      ...PROD,
      WORKER_DATABASE_URL: AZURE_URL,
      DATABASE_AUTH: 'entra',
      AZURE_CLIENT_ID: '11111111-2222-4333-8444-555555555555',
    });
    const line = logs.find((l) => l.includes('sign-in: '));
    expect(line).toContain('sign-in: Microsoft Entra token (user-assigned managed identity)');
    expect(warnings).toEqual([]);
    expect(logs.join(' ')).not.toContain('11111111');
    expect(logs.join(' ')).not.toContain('id-nexus-prod-worker');
  });

  it('warns when prod signs in with a password, without printing it', async () => {
    const { logs, warnings } = await startUpLog({ ...PROD, WORKER_DATABASE_URL: PASSWORD_URL });
    expect(logs.find((l) => l.includes('sign-in: '))).toContain('sign-in: connection string');
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/APP_ENV=prod signs in to PostgreSQL with a password/);
    expect([...logs, ...warnings].join(' ')).not.toContain('made-up-value');
  });

  it('does not warn outside prod', async () => {
    const { warnings } = await startUpLog({
      ...PROD,
      APP_ENV: 'dev',
      DATOMS_LIVE: 'false',
      DATOMS_MAX_SHARE_CEILING: '0.1',
      WORKER_DATABASE_URL: PASSWORD_URL,
    });
    expect(warnings).toEqual([]);
  });
});
