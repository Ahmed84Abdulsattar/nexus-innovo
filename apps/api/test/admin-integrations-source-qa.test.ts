import 'reflect-metadata';
import { type NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { createTestDatabase, testDatabaseAdminUrl, type TestDatabase } from '@nexus/db/testing';
import { DEV_USERS, integrationHealthSchema, integrationRunPageSchema } from '@nexus/shared';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createAppModule } from '../src/app.module.js';
import { configureApp } from '../src/common/http/configure-app.js';
import { applySecurity, createHttpAdapter } from '../src/common/http/security.js';
import { APP_CONFIG, loadConfig } from '../src/config/env.js';

// QA batch (S3-06 + worker): the worker writes the `maintenance` and `rollup` runs of `integration.sync_run`
// with source_system 'nexus' (apps/worker/src/maintenance/run-maintenance.ts:232, jobs/rollup.job.ts:107),
// not 'datoms'. The health API must show them. admin-integrations-db.test.ts seeds every run as 'datoms', so it
// cannot see the difference.
describe.skipIf(testDatabaseAdminUrl === undefined)(
  'integration health shows the runs the worker really writes',
  () => {
    let testDb: TestDatabase;
    let admin: pg.Client;
    let app: NestFastifyApplication;
    let token = '';

    beforeAll(async () => {
      testDb = await createTestDatabase({ seed: true });
      admin = new pg.Client({ connectionString: testDb.adminUrl });
      await admin.connect();
      const config = loadConfig({
        APP_ENV: 'local',
        AUTH_MODE: 'dev',
        DATABASE_URL: testDb.adminUrl,
      });
      const moduleRef = await Test.createTestingModule({ imports: [await createAppModule(config)] })
        .overrideProvider(APP_CONFIG)
        .useValue(config)
        .compile();
      app = moduleRef.createNestApplication<NestFastifyApplication>(createHttpAdapter(config));
      configureApp(app);
      await applySecurity(app, config);
      await app.init();
      await app.getHttpAdapter().getInstance().ready();
      const admins = DEV_USERS.find((u) => u.key === 'admin');
      expect(admins).toBeDefined();
      const res = await app.inject({
        method: 'POST',
        url: '/v1/dev/token',
        payload: { user: 'admin' },
      });
      token = res.json<{ accessToken: string }>().accessToken;
      await admin.query('DELETE FROM integration.sync_run');
      await admin.query(
        `INSERT INTO integration.sync_run (source_system, job, started_at, finished_at, status, api_calls, credits_used)
         VALUES ('nexus', 'maintenance', now() - interval '1 minute', now() - interval '59 seconds', 'ok', 0, 0)`,
      );
    }, 120_000);

    afterAll(async () => {
      await app?.close();
      await admin?.end();
      await testDb?.drop();
    });

    const get = (url: string) =>
      app.inject({ method: 'GET', url, headers: { authorization: `Bearer ${token}` } });

    it('the maintenance card has the last maintenance run (written with source_system nexus)', async () => {
      const res = await get('/v1/admin/integrations/health');
      expect(res.statusCode).toBe(200);
      const h = integrationHealthSchema.parse(res.json());
      const m = h.jobs.find((j) => j.job === 'maintenance');
      expect(m?.lastRun, 'maintenance lastRun is null although a run exists').not.toBeNull();
      expect(m?.runs24h).toBe(1);
    });

    it('the maintenance run history lists that run', async () => {
      const res = await get('/v1/admin/integrations/runs?job=maintenance');
      expect(res.statusCode).toBe(200);
      expect(integrationRunPageSchema.parse(res.json()).items).toHaveLength(1);
    });
  },
);
