import 'reflect-metadata';
import { type NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { createTestDatabase, testDatabaseAdminUrl, type TestDatabase } from '@nexus/db/testing';
import { DEV_USERS } from '@nexus/shared';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createAppModule } from '../src/app.module.js';
import { configureApp } from '../src/common/http/configure-app.js';
import { applySecurity, createHttpAdapter } from '../src/common/http/security.js';
import { APP_CONFIG, loadConfig } from '../src/config/env.js';
import { usePerProjectAccess } from './helpers/per-project-access.js';

/** N-04 (docs/02): project list and search answer in under 300 ms (p95) at the design target. */
const P95_LIMIT_MS = 300;
const PROJECTS = 500;
const ASSETS = 25_000;
const RUNS = 100;
const PM_GROUP = '00000000-0000-4000-8000-00000000a003';

function p95(samples: number[]): number {
  const sorted = [...samples].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)] as number;
}

describe.skipIf(testDatabaseAdminUrl === undefined)(
  `projects list and search at ${PROJECTS} projects / ${ASSETS} assets (N-04)`,
  () => {
    let testDb: TestDatabase;
    let admin: pg.Client;
    let app: NestFastifyApplication;
    const tokens: Record<string, string> = {};
    const report: string[] = [];

    beforeAll(async () => {
      testDb = await createTestDatabase({ seed: true });
      // Per-project access, by data: the scope rules ADR 0024 keeps (helpers/per-project-access.ts).
      await usePerProjectAccess(testDb.adminUrl);
      admin = new pg.Client({ connectionString: testDb.adminUrl });
      await admin.connect();
      await admin.query(
        `INSERT INTO core.project (name, code, state, project_type, district_id, latitude, longitude)
         SELECT 'Perf Tower ' || lpad(n::text, 4, '0'), 'PRF-' || lpad(n::text, 4, '0'),
                (ARRAY['active','central_store','finished','in_bid','unknown'])[1 + n % 5],
                (ARRAY['residential','commercial','infrastructure','industrial'])[1 + n % 4],
                (SELECT id FROM core.district ORDER BY name OFFSET n % 9 LIMIT 1),
                22.5 + (n % 40) * 0.1, 52 + (n % 50) * 0.09
         FROM generate_series(1, $1::int) n`,
        [PROJECTS],
      );
      await admin.query(
        `INSERT INTO core.asset (project_id, kind, name, source_system, external_id)
         SELECT p.id, CASE WHEN n % 20 = 0 THEN 'site_metric' ELSE 'physical' END,
                'Asset ' || n, 'sample', 'perf-asset-' || n
         FROM generate_series(1, $1::int) n
         JOIN LATERAL (SELECT id FROM core.project WHERE name = 'Perf Tower ' || lpad((1 + n % $2::int)::text, 4, '0')) p ON true`,
        [ASSETS, PROJECTS],
      );
      // The project manager group sees 100 of the perf projects (plus the 4 sample ones).
      await admin.query(
        `INSERT INTO access.project_access (project_id, entra_group_id)
         SELECT id, $1::uuid FROM core.project WHERE name ~ '^Perf Tower [0-9]+$'
           AND substr(name, 12)::int <= 100`,
        [PM_GROUP],
      );
      await admin.query('ANALYZE');
      const config = loadConfig({
        APP_ENV: 'local',
        AUTH_MODE: 'dev',
        DATABASE_URL: testDb.adminUrl,
        // The per-user and per-address limiters are not under test here.
        RATE_LIMIT_USER_PER_MINUTE: '100000',
        RATE_LIMIT_IP_PER_MINUTE: '100000',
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
      for (const u of DEV_USERS) {
        const res = await app.inject({
          method: 'POST',
          url: '/v1/dev/token',
          payload: { user: u.key },
        });
        tokens[u.key] = res.json<{ accessToken: string }>().accessToken;
      }
    }, 180_000);
    afterAll(async () => {
      console.log(
        `\nN-04 projects API timings (ms, ${RUNS} runs each, local PostgreSQL):\n${report.join('\n')}`,
      );
      await app?.close();
      await admin?.end();
      await testDb?.drop();
    });

    const cases: [string, string, string][] = [
      ['list, first page of 50', 'admin', '/v1/projects?limit=50'],
      ['list, limit 500', 'admin', '/v1/projects?limit=500'],
      ['list, sort -updatedAt', 'admin', '/v1/projects?limit=50&sort=-updatedAt'],
      ['list, state + type filter', 'admin', '/v1/projects?state=active&type=commercial'],
      ['search q=tower 04 (name)', 'admin', '/v1/projects?q=tower%2004'],
      ['search q=PRF-0123 (code)', 'admin', '/v1/projects?q=PRF-0123'],
      ['search q=perf, no match filter scope', 'admin', '/v1/projects?q=zzzz'],
      ['summary', 'admin', '/v1/projects/summary'],
      ['list, scoped user (104 projects)', 'project_manager', '/v1/projects?limit=50'],
      ['search, scoped user', 'project_manager', '/v1/projects?q=tower%200'],
    ];

    it.each(cases)('%s: p95 under 300 ms', async (label, user, url) => {
      const headers = { authorization: `Bearer ${tokens[user]}` };
      for (let i = 0; i < 5; i++) await app.inject({ method: 'GET', url, headers }); // warm up
      const samples: number[] = [];
      for (let i = 0; i < RUNS; i++) {
        const start = performance.now();
        const res = await app.inject({ method: 'GET', url, headers });
        samples.push(performance.now() - start);
        expect(res.statusCode).toBe(200);
      }
      const sorted = [...samples].sort((a, b) => a - b);
      const line = `  ${label.padEnd(40)} p50 ${sorted[RUNS / 2]?.toFixed(1)}  p95 ${p95(samples).toFixed(1)}  max ${sorted[RUNS - 1]?.toFixed(1)}`;
      report.push(line);
      expect(p95(samples)).toBeLessThan(P95_LIMIT_MS);
    });

    it('the scoped user list holds exactly their projects', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/v1/projects?limit=500',
        headers: { authorization: `Bearer ${tokens['project_manager']}` },
      });
      expect(res.json<{ items: unknown[] }>().items).toHaveLength(104);
    });
  },
);
