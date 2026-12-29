import 'reflect-metadata';
import { type NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { DEV_USERS } from '@nexus/shared';
import { createAppModule } from '../../src/app.module.js';
import { configureApp } from '../../src/common/http/configure-app.js';
import { applySecurity, createHttpAdapter } from '../../src/common/http/security.js';
import { APP_CONFIG, loadConfig } from '../../src/config/env.js';
import { MODEL_HOST, type ModelHost } from '../../src/modules/bim/autodesk/model-host.js';

export interface DbApp {
  app: NestFastifyApplication;
  /** Dev tokens by user key (`admin`, `leadership`, `project_manager`, `site_user`, `viewer`). */
  tokens: Record<string, string>;
  get: (url: string, user?: string) => ReturnType<NestFastifyApplication['inject']>;
  /** A POST with no body, as the user. */
  post: (url: string, user?: string) => ReturnType<NestFastifyApplication['inject']>;
}

export interface DbAppOptions {
  /** Stands in for the model host (P2-38): a fake Autodesk, so no test ever calls outside. */
  modelHost?: ModelHost;
}

/**
 * The real application against a test database, signed in as the five demo users (AUTH_MODE=dev). `databaseUrl`
 * is the administrator URL of the per-file database that `createTestDatabase()` returns.
 */
export async function createDbApp(
  databaseUrl: string,
  env: Record<string, string> = {},
  options: DbAppOptions = {},
): Promise<DbApp> {
  const config = loadConfig({
    APP_ENV: 'local',
    AUTH_MODE: 'dev',
    DATABASE_URL: databaseUrl,
    ...env,
  });
  let builder = Test.createTestingModule({ imports: [await createAppModule(config)] })
    .overrideProvider(APP_CONFIG)
    .useValue(config);
  if (options.modelHost) {
    builder = builder.overrideProvider(MODEL_HOST).useValue(options.modelHost);
  }
  const moduleRef = await builder.compile();
  const app = moduleRef.createNestApplication<NestFastifyApplication>(createHttpAdapter(config));
  configureApp(app);
  await applySecurity(app, config);
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
  const tokens: Record<string, string> = {};
  for (const u of DEV_USERS) {
    const res = await app.inject({
      method: 'POST',
      url: '/v1/dev/token',
      payload: { user: u.key },
    });
    tokens[u.key] = res.json<{ accessToken: string }>().accessToken;
  }
  const get: DbApp['get'] = (url, user = 'admin') =>
    app.inject({ method: 'GET', url, headers: { authorization: `Bearer ${tokens[user]}` } });
  const post: DbApp['post'] = (url, user = 'admin') =>
    app.inject({ method: 'POST', url, headers: { authorization: `Bearer ${tokens[user]}` } });
  return { app, tokens, get, post };
}
