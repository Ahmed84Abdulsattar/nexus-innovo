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

/** N-04 (docs/02): project info boxes and asset list answer in under 300 ms (p95) at the design target. */
const P95_LIMIT_MS = 300;
const PROJECTS = 500;
const ASSETS_PER_PROJECT = 50; // 25,000 assets over 500 projects
const BIG_PROJECT_ASSETS = 5_000; // plus one project with 5,000 assets, a tenth of them energy
const RUNS = 60;
const BIG = '00000000-0000-4000-8000-00000000e001';
const PM_GROUP = '00000000-0000-4000-8000-00000000a003';

function p95(samples: number[]): number {
  const sorted = [...samples].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)] as number;
}

describe.skipIf(testDatabaseAdminUrl === undefined)(
  `project live summary APIs at ${PROJECTS} projects / 25,000 assets and a 5,000-asset project`,
  () => {
    let testDb: TestDatabase;
    let admin: pg.Client;
    let app: NestFastifyApplication;
    const tokens: Record<string, string> = {};
    const report: string[] = [];
    let smallProject = '';

    beforeAll(async () => {
      testDb = await createTestDatabase({ seed: true });
      // Per-project access, by data: the scope rules ADR 0024 keeps (helpers/per-project-access.ts).
      await usePerProjectAccess(testDb.adminUrl);
      admin = new pg.Client({ connectionString: testDb.adminUrl });
      await admin.connect();
      await admin.query(
        `INSERT INTO core.project (name, code, state)
         SELECT 'Perf ' || n, 'PRF-' || n, 'active'
         FROM generate_series(1, $1::int) n`,
        [PROJECTS],
      );
      await admin.query(
        `INSERT INTO telemetry.status_map (source_system, source_value, display_status)
         VALUES ('sample', 'Running', 'running'), ('sample', 'Idle', 'idle')`,
      );
      // 30 parameters for the energy type, 10 of them in an energy category.
      await admin.query(
        `INSERT INTO telemetry.parameter (source_system, source_type_name, key, display_name, unit, category)
         SELECT 'sample', 'DGX', 'k' || n, 'Param ' || n, 'kW', CASE WHEN n <= 10 THEN 'energy_cat' END
         FROM generate_series(1, 30) n`,
      );
      await admin.query(
        `INSERT INTO core.setting (key, value) VALUES ('display.energy_parameter_category', '"energy_cat"')
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
      );
      const makeAssets = async (projectFilter: string, perProject: number, prefix: string) => {
        await admin.query(
          `INSERT INTO core.asset (project_id, asset_type_id, kind, name, source_system, external_id,
                                   source_type_name, source_type_id)
           SELECT p.id,
                  (SELECT id FROM core.asset_type WHERE code = CASE WHEN n % 10 = 3 THEN 'diesel_generator' ELSE (ARRAY['tower_crane','hoist','forklift'])[1 + n % 3] END),
                  'physical', 'Asset ' || p.id || '-' || n, 'sample', $2 || p.id || '-' || n,
                  CASE WHEN n % 10 = 3 THEN 'DGX' END, (n % 7)::text
           FROM core.project p CROSS JOIN generate_series(1, $1::int) n
           WHERE ${projectFilter}`,
          [perProject, prefix],
        );
      };
      await makeAssets(`p.code ~ '^PRF-'`, ASSETS_PER_PROJECT, 'pa-');
      await makeAssets(`p.id = '${BIG}'`, BIG_PROJECT_ASSETS, 'big-');
      await admin.query(
        `INSERT INTO telemetry.latest_packet (asset_id, ts, values)
         SELECT a.id, now() - make_interval(secs => (random() * 1000)::int),
                CASE WHEN a.source_type_name = 'DGX'
                     THEN (SELECT jsonb_object_agg('k' || g, g * 1.5) FROM generate_series(1, 30) g)
                     ELSE '{"x": 1.5}'::jsonb END
         FROM core.asset a WHERE a.source_system = 'sample'`,
      );
      await admin.query(
        `INSERT INTO telemetry.asset_status_current (asset_id, source_value, since, observed_at)
         SELECT a.id, (ARRAY['Running','Idle','Stopped'])[1 + (random() * 2)::int], now(), now()
         FROM core.asset a WHERE a.source_system = 'sample'`,
      );
      await admin.query(
        `INSERT INTO telemetry.asset_location_current (asset_id, latitude, longitude, observed_at)
         SELECT a.id, 25.1, 55.2, now() FROM core.asset a WHERE a.source_system = 'sample'`,
      );
      // The project manager group sees 100 perf projects (plus the sample ones 1 to 4).
      await admin.query(
        `INSERT INTO access.project_access (project_id, entra_group_id)
         SELECT id, $1::uuid FROM core.project WHERE code ~ '^PRF-[0-9]+$'
           AND substr(code, 5)::int <= 100`,
        [PM_GROUP],
      );
      smallProject = (
        await admin.query<{ id: string }>(`SELECT id FROM core.project WHERE code = 'PRF-7'`)
      ).rows[0]?.id as string;
      await admin.query('ANALYZE');
      const config = loadConfig({
        APP_ENV: 'local',
        AUTH_MODE: 'dev',
        DATABASE_URL: testDb.adminUrl,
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
    }, 300_000);
    afterAll(async () => {
      console.log(
        `\nS4-03 project summary timings (ms, ${RUNS} runs each, local PostgreSQL):\n${report.join('\n')}`,
      );
      await app?.close();
      await admin?.end();
      await testDb?.drop();
    });

    const cases: [string, string, () => string][] = [
      [
        'equipment summary, 5,000-asset project',
        'admin',
        () => `/v1/projects/${BIG}/equipment/summary`,
      ],
      ['energy summary, 5,000-asset project', 'admin', () => `/v1/projects/${BIG}/energy/summary`],
      [
        'assets page of 50, 5,000-asset project',
        'admin',
        () => `/v1/projects/${BIG}/assets?limit=50`,
      ],
      [
        'assets page of 500, 5,000-asset project',
        'admin',
        () => `/v1/projects/${BIG}/assets?limit=500`,
      ],
      [
        'assets filter type+status, big project',
        'admin',
        () => `/v1/projects/${BIG}/assets?type=hoist&status=Idle`,
      ],
      ['assets search q, big project', 'admin', () => `/v1/projects/${BIG}/assets?q=big-1234`],
      [
        'equipment summary, 50-asset project',
        'admin',
        () => `/v1/projects/${smallProject}/equipment/summary`,
      ],
      [
        'energy summary, 50-asset project',
        'admin',
        () => `/v1/projects/${smallProject}/energy/summary`,
      ],
      [
        'assets, scoped user (project 1)',
        'project_manager',
        () => `/v1/projects/${BIG}/assets?limit=50`,
      ],
    ];

    it.each(cases)('%s: p95 under 300 ms', async (label, user, url) => {
      const headers = { authorization: `Bearer ${tokens[user]}` };
      const path = url();
      for (let i = 0; i < 3; i++) await app.inject({ method: 'GET', url: path, headers });
      const samples: number[] = [];
      for (let i = 0; i < RUNS; i++) {
        const start = performance.now();
        const res = await app.inject({ method: 'GET', url: path, headers });
        samples.push(performance.now() - start);
        expect(res.statusCode, res.body.slice(0, 200)).toBe(200);
      }
      const sorted = [...samples].sort((a, b) => a - b);
      report.push(
        `  ${label.padEnd(44)} p50 ${sorted[RUNS / 2]?.toFixed(1)}  p95 ${p95(samples).toFixed(1)}  max ${sorted[RUNS - 1]?.toFixed(1)}`,
      );
      expect(p95(samples)).toBeLessThan(P95_LIMIT_MS);
    });

    it('a scoped user outside the project gets 404 at scale', async () => {
      const res = await app.inject({
        method: 'GET',
        url: `/v1/projects/${smallProject}/equipment/summary`,
        headers: { authorization: `Bearer ${tokens['viewer']}` },
      });
      expect(res.statusCode).toBe(404);
    });
  },
);
