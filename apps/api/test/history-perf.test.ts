import 'reflect-metadata';
import { type NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { createTestDatabase, testDatabaseAdminUrl, type TestDatabase } from '@nexus/db/testing';
import { DEV_USERS, explorerResponseSchema, trendResponseSchema } from '@nexus/shared';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createAppModule } from '../src/app.module.js';
import { configureApp } from '../src/common/http/configure-app.js';
import { applySecurity, createHttpAdapter } from '../src/common/http/security.js';
import { APP_CONFIG, loadConfig } from '../src/config/env.js';

/** N-04 (docs/02) and R-32: history reads answer in under 300 ms (p95) at the design target of 5,000 assets. */
const P95_LIMIT_MS = 300;
const ASSETS = 5_000;
const RUNS = 60;
const P1 = '00000000-0000-4000-8000-00000000e001';
const DAY = 86_400_000;

function p95(samples: number[]): number {
  const sorted = [...samples].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)] as number;
}

describe.skipIf(testDatabaseAdminUrl === undefined)(
  `trend and explorer APIs at ${ASSETS} assets`,
  () => {
    let testDb: TestDatabase;
    let admin: pg.Client;
    let app: NestFastifyApplication;
    let token = '';
    let ids: string[] = [];
    const report: string[] = [];

    beforeAll(async () => {
      testDb = await createTestDatabase({ seed: true });
      admin = new pg.Client({ connectionString: testDb.adminUrl });
      await admin.connect();
      await admin.query(
        `SELECT core.create_range_partitions('telemetry.rollup_1h', 'month', current_date - 40, 3)`,
      );
      await admin.query(
        `INSERT INTO core.asset (project_id, kind, name, source_system, external_id, source_type_name, source_type_id, created_at, first_seen_at)
         SELECT $1, 'physical', 'Perf ' || n, 'sample', 'perf-' || n, 'DGX', '1', now() - interval '400 days', now() - interval '400 days'
           FROM generate_series(1, $2::int) n`,
        [P1, ASSETS],
      );
      ids = (
        await admin.query<{ id: string }>(
          `SELECT id FROM core.asset WHERE external_id LIKE 'perf-%' ORDER BY external_id`,
        )
      ).rows.map((r) => r.id);
      // One year of Dubai days and one week of hours for every asset, three parameters each.
      await admin.query(
        `INSERT INTO telemetry.rollup_1d (asset_id, bucket, stats, packets)
         SELECT a.id, (date_trunc('day', now() AT TIME ZONE 'Asia/Dubai') - make_interval(days => d)) AT TIME ZONE 'Asia/Dubai',
                jsonb_build_object(
                  'kw', jsonb_build_object('min', d, 'max', d + 10, 'avg', d + 5.5, 'last', d + 6, 'n', 1300),
                  'hz', jsonb_build_object('min', 49.9, 'max', 50.1, 'avg', 50, 'last', 50, 'n', 1300),
                  'rpm', jsonb_build_object('min', 1490, 'max', 1510, 'avg', 1500, 'last', 1500, 'n', 1300)),
                1300
           FROM core.asset a CROSS JOIN generate_series(1, 365) d
          WHERE a.external_id LIKE 'perf-%'`,
      );
      await admin.query(
        `INSERT INTO telemetry.rollup_1h (asset_id, bucket, stats, packets)
         SELECT a.id, date_trunc('hour', now()) - make_interval(hours => h),
                jsonb_build_object(
                  'kw', jsonb_build_object('min', h, 'max', h + 10, 'avg', h + 5.5, 'last', h + 6, 'n', 58),
                  'hz', jsonb_build_object('min', 49.9, 'max', 50.1, 'avg', 50, 'last', 50, 'n', 58),
                  'rpm', jsonb_build_object('min', 1490, 'max', 1510, 'avg', 1500, 'last', 1500, 'n', 58)),
                58
           FROM core.asset a CROSS JOIN generate_series(1, 168) h
          WHERE a.external_id LIKE 'perf-%'`,
      );
      await admin.query('ANALYZE telemetry.rollup_1d');
      await admin.query('ANALYZE telemetry.rollup_1h');
      await admin.query('ANALYZE core.asset');
      await admin.query('ANALYZE core.asset_project_period');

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
      const pm = DEV_USERS.find((u) => u.key === 'project_manager');
      const res = await app.inject({
        method: 'POST',
        url: '/v1/dev/token',
        payload: { user: pm?.key },
      });
      token = res.json<{ accessToken: string }>().accessToken;
    }, 600_000);
    afterAll(async () => {
      console.info(report.join('\n'));
      await app?.close();
      await admin?.end();
      await testDb?.drop();
    });

    async function measure(
      name: string,
      call: (i: number) => Promise<{ statusCode: number; body: string }>,
      check: (body: string) => void,
    ) {
      for (let i = 0; i < 5; i++) await call(i); // warm-up
      const times: number[] = [];
      for (let i = 0; i < RUNS; i++) {
        const start = performance.now();
        const res = await call(i);
        times.push(performance.now() - start);
        expect(res.statusCode, res.body).toBe(200);
        if (i === 0) check(res.body);
      }
      const v = p95(times);
      report.push(`${name}: p95 ${v.toFixed(1)} ms over ${RUNS} runs`);
      expect(v).toBeLessThan(P95_LIMIT_MS);
    }

    it('a one-year daily trend of one asset answers in under 300 ms (p95)', async () => {
      await measure(
        'GET /assets/{id}/trend?range=year',
        (i) =>
          app.inject({
            method: 'GET',
            url: `/v1/assets/${ids[(i * 37) % ids.length]}/trend?parameter=kw&range=year`,
            headers: { authorization: `Bearer ${token}` },
          }),
        (body) => {
          const t = trendResponseSchema.parse(JSON.parse(body));
          expect(t.resolution).toBe('1d');
          expect(t.points.length).toBeGreaterThan(300);
        },
      );
    }, 120_000);

    it('an 8-series one-week hourly explorer query answers in under 300 ms (p95)', async () => {
      await measure(
        'POST /explorer/query 8 series, 1 week, 1h',
        (i) =>
          app.inject({
            method: 'POST',
            url: '/v1/explorer/query',
            headers: { authorization: `Bearer ${token}` },
            payload: {
              series: Array.from({ length: 8 }, (_, k) => ({
                assetId: ids[(i * 53 + k * 601) % ids.length],
                parameter: ['kw', 'hz', 'rpm'][k % 3],
              })),
              from: new Date(Date.now() - 7 * DAY).toISOString(),
              to: new Date().toISOString(),
              resolution: '1h',
            },
          }),
        (body) => {
          const r = explorerResponseSchema.parse(JSON.parse(body));
          expect(r.series).toHaveLength(8);
          expect(r.series.every((s) => s.points.length >= 160)).toBe(true);
        },
      );
    }, 120_000);
  },
);
