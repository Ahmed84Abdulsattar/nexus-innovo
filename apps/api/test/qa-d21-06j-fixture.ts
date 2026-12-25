import 'reflect-metadata';
import { type NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { createDatabase, type Database } from '@nexus/db';
import { createTestDatabase, type TestDatabase } from '@nexus/db/testing';
import {
  adminSourceSitePageSchema,
  DEV_USERS,
  type AdminSourceSite,
  type CatalogueWarning,
} from '@nexus/shared';
import pg from 'pg';
import {
  createRepository,
  syncOnce,
  type CatalogueRepository,
  type SourceSiteCatalogue,
  type SyncOptions,
} from '../../worker/test/qa-d21-06j-sync.js';
import { createAppModule } from '../src/app.module.js';
import { DB } from '../src/common/db/database.module.js';
import { configureApp } from '../src/common/http/configure-app.js';
import { applySecurity, createHttpAdapter } from '../src/common/http/security.js';
import { APP_CONFIG, loadConfig } from '../src/config/env.js';
import { usePerProjectAccess } from './helpers/per-project-access.js';

/**
 * QA of D21-06j: the REAL API (as nexus_api) and the REAL catalogue sync of the worker (as nexus_worker) on one throwaway
 * database. Only the connector is in memory; nothing here calls DATOMS.
 */
export const HOUR = 60 * 60_000;
export const WORKER_APP = 'qa-06j-worker';
export const API_APP = 'qa-06j-api';

export {
  assetOf,
  complete,
  forbidden,
  incomplete,
  siteOf,
  type CatalogueRepository,
} from '../../worker/test/qa-d21-06j-sync.js';

export interface Rig {
  testDb: TestDatabase;
  app: NestFastifyApplication;
  workerDb: Database;
  repo: CatalogueRepository;
  q: <T = Record<string, unknown>>(text: string, ...args: unknown[]) => Promise<T[]>;
  call: (
    method: 'GET' | 'POST' | 'PATCH',
    url: string,
    body?: unknown,
    user?: string,
  ) => ReturnType<NestFastifyApplication['inject']>;
  retire: (id: string, body?: unknown, user?: string) => ReturnType<Rig['call']>;
  /** Every page of the admin list. */
  list: (query?: string) => Promise<AdminSourceSite[]>;
  sync: (
    sites: SourceSiteCatalogue | Error,
    options: SyncOptions,
  ) => Promise<{ warnings: CatalogueWarning[]; blocked: (string | undefined)[]; status: string }>;
  siteId: (externalId: string, sourceSystem?: string) => Promise<string>;
  /** Sites, links, assets, runs and to-do items gone; the projects the worker made too. */
  reset: () => Promise<void>;
  close: () => Promise<void>;
}

export async function createRig(
  env: { apiOptions?: string; config?: Record<string, string>; perProjectAccess?: boolean } = {},
): Promise<Rig> {
  const testDb = await createTestDatabase({ seed: true });
  // Per-project access for the suites about scope (helpers/per-project-access.ts); else as seeded (ADR 0024).
  if (env.perProjectAccess) await usePerProjectAccess(testDb.adminUrl);
  const admin = new pg.Client({ connectionString: testDb.adminUrl });
  await admin.connect();
  const apiUrl = new URL(testDb.adminUrl);
  apiUrl.searchParams.set('options', `-c role=nexus_api ${env.apiOptions ?? ''}`.trim());
  const apiDb = createDatabase({
    url: apiUrl.toString(),
    applicationName: API_APP,
    poolMax: 5,
  });
  const workerDb = createDatabase({
    url: testDb.adminUrl,
    applicationName: WORKER_APP,
    sessionRole: 'nexus_worker',
    poolMax: 4,
  });
  const repo = createRepository(workerDb);
  const config = loadConfig({
    APP_ENV: 'local',
    AUTH_MODE: 'dev',
    DATABASE_URL: testDb.adminUrl,
    ...env.config,
  });
  const moduleRef = await Test.createTestingModule({ imports: [await createAppModule(config)] })
    .overrideProvider(APP_CONFIG)
    .useValue(config)
    .overrideProvider(DB)
    .useValue(apiDb)
    .compile();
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

  const q: Rig['q'] = async <T>(text: string, ...args: unknown[]) =>
    (await admin.query(text, args)).rows as T[];
  const call: Rig['call'] = (method, url, body, user = 'admin') =>
    app.inject({
      method,
      url: `/v1${url}`,
      headers: { authorization: `Bearer ${tokens[user]}` },
      ...(body === undefined ? {} : { payload: body as object }),
    });

  return {
    testDb,
    app,
    workerDb,
    repo,
    q,
    call,
    retire: (id, body = {}, user = 'admin') =>
      call('POST', `/admin/source-sites/${id}/retire`, body, user),
    list: async (query = '') => {
      const out: AdminSourceSite[] = [];
      let cursor: string | null = null;
      do {
        const res = await call(
          'GET',
          `/admin/source-sites?limit=50${query}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
        );
        if (res.statusCode !== 200) throw new Error(`list: ${res.statusCode} ${res.body}`);
        const page = adminSourceSitePageSchema.parse(res.json());
        out.push(...page.items);
        cursor = page.nextCursor;
      } while (cursor);
      return out;
    },
    sync: async (sites, options) => {
      const warnings = await syncOnce(workerDb, repo, sites, options);
      const [run] = await q<{ status: string }>(
        `SELECT status FROM integration.sync_run WHERE source_system = $1 ORDER BY id DESC LIMIT 1`,
        options.sourceSystem ?? 'datoms',
      );
      return {
        warnings,
        blocked: warnings.flatMap((w) => (w.code === 'site_retire_blocked' ? [w.reason] : [])),
        status: run!.status,
      };
    },
    siteId: async (externalId, sourceSystem = 'datoms') =>
      (
        await q<{ id: string }>(
          `SELECT id FROM core.source_site WHERE source_system = $1 AND external_id = $2`,
          sourceSystem,
          externalId,
        )
      )[0]!.id,
    reset: async () => {
      await q(
        `TRUNCATE core.source_site, core.asset, core.asset_project_period, integration.sync_run,
                  integration.link_todo, integration.cursor RESTART IDENTITY CASCADE`,
      );
      await q(`DELETE FROM core.project_source WHERE source_system = 'datoms'`);
      await q(`DELETE FROM access.project_access WHERE project_id NOT IN
                 (SELECT id FROM core.project WHERE id::text LIKE '00000000-0000-4000-8000-%')`);
      await q(`DELETE FROM core.project WHERE id::text NOT LIKE '00000000-0000-4000-8000-%'`);
      await q(`UPDATE core.setting SET value = '2' WHERE key = 'catalogue.retire_after_misses'`);
      await q(
        `UPDATE core.setting SET value = '1' WHERE key = 'catalogue.retire_max_sites_per_run'`,
      );
    },
    close: async () => {
      await app.close();
      await apiDb.destroy().catch(() => undefined);
      await workerDb.destroy();
      await admin.end();
      await testDb.drop();
    },
  };
}
