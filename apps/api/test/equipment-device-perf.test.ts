import { createTestDatabase, testDatabaseAdminUrl, type TestDatabase } from '@nexus/db/testing';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDbApp, type DbApp } from './helpers/db-app.js';
import { usePerProjectAccess } from './helpers/per-project-access.js';

/** N-04 (docs/02): lists and detail pages answer in under 300 ms (p95) at the design target. */
const P95_LIMIT_MS = 300;
const PROJECTS = 500;
const ASSETS_PER_PROJECT = 50; // 25,000 assets over 500 projects
const BIG_PROJECT_ASSETS = 5_000; // plus one project with 5,000 assets
const RUNS = 60;
const BIG = '00000000-0000-4000-8000-00000000e001';
const PM_GROUP = '00000000-0000-4000-8000-00000000a003';
/** The DATOMS site every asset of the big project reports, actively linked to it. */
const BIG_SITE = 'perf-big-site';

function p95(samples: number[]): number {
  const sorted = [...samples].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)] as number;
}

describe.skipIf(testDatabaseAdminUrl === undefined)(
  `S6-01 / S6-02 at ${PROJECTS} projects / 25,000 assets and a 5,000-asset project`,
  () => {
    let testDb: TestDatabase;
    let admin: pg.Client;
    let api: DbApp;
    const report: string[] = [];
    let bigAsset = '';
    let bigDg = '';
    let smallProject = '';
    let deepCursor = '';

    beforeAll(async () => {
      testDb = await createTestDatabase({ seed: true });
      // Per-project access, by data: the scope rules ADR 0024 keeps (helpers/per-project-access.ts).
      await usePerProjectAccess(testDb.adminUrl);
      admin = new pg.Client({ connectionString: testDb.adminUrl });
      await admin.connect();
      await admin.query(
        `INSERT INTO core.project (name, code, state)
         SELECT 'Perf ' || n, 'PRF-' || n, 'active' FROM generate_series(1, $1::int) n`,
        [PROJECTS],
      );
      await admin.query(
        `INSERT INTO telemetry.status_map (source_system, source_value, display_status)
         VALUES ('sample', 'Running', 'running'), ('sample', 'Idle', 'idle')`,
      );
      // A DG type with 103 parameters (the real DG Set list size).
      await admin.query(
        `INSERT INTO telemetry.parameter (source_system, source_type_name, key, display_name, unit, category)
         SELECT 'sample', 'DGX', 'k' || n, 'Param ' || n, 'kW', CASE WHEN n % 7 = 0 THEN 'flags' END
         FROM generate_series(1, 103) n`,
      );
      const makeAssets = async (projectFilter: string, perProject: number, prefix: string) => {
        await admin.query(
          `INSERT INTO core.asset (project_id, asset_type_id, kind, name, source_system, external_id,
                                   source_type_name, source_type_id, make, asset_info, source_lifecycle_status,
                                   source_created_at)
           SELECT p.id,
                  (SELECT id FROM core.asset_type WHERE code = CASE WHEN n % 10 = 3 THEN 'diesel_generator' ELSE (ARRAY['tower_crane','hoist','forklift'])[1 + n % 3] END),
                  'physical', 'Asset ' || p.id || '-' || n, 'sample', $2 || p.id || '-' || n,
                  CASE WHEN n % 10 = 3 THEN 'DGX' ELSE 'Construction Equipment' END, (n % 7)::text,
                  CASE WHEN n % 4 = 0 THEN 'Maker ' || n END,
                  jsonb_build_object('kva', n, 'phase', '3', 'capacity', NULL, 'serial', 'SN-' || n),
                  'active', now() - make_interval(days => n)
           FROM core.project p CROSS JOIN generate_series(1, $1::int) n
           WHERE ${projectFilter}`,
          [perProject, prefix],
        );
      };
      await makeAssets(`p.code ~ '^PRF-'`, ASSETS_PER_PROJECT, 'pa-');
      await makeAssets(`p.id = '${BIG}'`, BIG_PROJECT_ASSETS, 'big-');
      // Every asset of the big project reports one DATOMS site, linked to that project (Q67), so a scoped caller's
      // siteName goes through the EXISTS on core.project_source for every row (security review L1).
      await admin.query(
        `UPDATE core.asset SET source_site_id = $2, source_site_name = 'Perf big site'
          WHERE project_id = $1 AND source_system = 'sample'`,
        [BIG, BIG_SITE],
      );
      await admin.query(
        `INSERT INTO core.project_source (project_id, source_system, external_id, link_method)
         VALUES ($1, 'sample', $2, 'auto_name')`,
        [BIG, BIG_SITE],
      );
      await admin.query(
        `INSERT INTO telemetry.latest_packet (asset_id, ts, values)
         SELECT a.id, now() - make_interval(secs => (random() * 1000)::int),
                CASE WHEN a.source_type_name = 'DGX'
                     THEN (SELECT jsonb_object_agg('k' || g, g * 1.5) FROM generate_series(1, 103) g)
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
      // Ten status changes per asset of the big project inside the last 20 minutes.
      await admin.query(
        `INSERT INTO telemetry.asset_status_history (asset_id, started_at, ended_at, source_value)
         SELECT a.id, now() - make_interval(mins => 2 * g), CASE WHEN g > 1 THEN now() - make_interval(mins => 2 * (g - 1)) END,
                CASE WHEN g % 2 = 0 THEN 'Running' ELSE 'Idle' END
         FROM core.asset a CROSS JOIN generate_series(1, 10) g
         WHERE a.project_id = '${BIG}' AND a.source_system = 'sample'`,
      );
      await admin.query(
        `INSERT INTO access.project_access (project_id, entra_group_id)
         SELECT id, $1::uuid FROM core.project WHERE code ~ '^PRF-[0-9]+$' AND substr(code, 5)::int <= 100`,
        [PM_GROUP],
      );
      smallProject = (
        await admin.query<{ id: string }>(`SELECT id FROM core.project WHERE code = 'PRF-7'`)
      ).rows[0]?.id as string;
      bigAsset = (
        await admin.query<{ id: string }>(
          `SELECT id FROM core.asset WHERE project_id = $1 AND source_type_name <> 'DGX' ORDER BY name LIMIT 1`,
          [BIG],
        )
      ).rows[0]?.id as string;
      bigDg = (
        await admin.query<{ id: string }>(
          `SELECT id FROM core.asset WHERE project_id = $1 AND source_type_name = 'DGX' ORDER BY name LIMIT 1`,
          [BIG],
        )
      ).rows[0]?.id as string;
      await admin.query('ANALYZE');
      api = await createDbApp(testDb.adminUrl, {
        RATE_LIMIT_USER_PER_MINUTE: '100000',
        RATE_LIMIT_IP_PER_MINUTE: '100000',
      });
      // A cursor deep in the list: the 4,000th asset by name.
      const deep = await api.get(`/v1/projects/${BIG}/equipment?limit=500`);
      let cursor = (deep.json() as { nextCursor: string }).nextCursor;
      for (let i = 0; i < 7; i++) {
        const res = await api.get(`/v1/projects/${BIG}/equipment?limit=500&cursor=${cursor}`);
        cursor = (res.json() as { nextCursor: string }).nextCursor;
      }
      deepCursor = cursor;
    }, 300_000);
    afterAll(async () => {
      console.log(
        `\nS6-01 / S6-02 timings (ms, ${RUNS} runs each, local PostgreSQL):\n${report.join('\n')}`,
      );
      await api?.app.close();
      await admin?.end();
      await testDb?.drop();
    });

    const cases: [string, string, () => string][] = [
      ['equipment page of 50, 5,000-asset project', 'admin', () => `/v1/projects/${BIG}/equipment`],
      [
        'equipment page of 500, 5,000-asset project',
        'admin',
        () => `/v1/projects/${BIG}/equipment?limit=500`,
      ],
      [
        'equipment sort=-lastPacket page of 500',
        'admin',
        () => `/v1/projects/${BIG}/equipment?limit=500&sort=-lastPacket`,
      ],
      [
        'equipment sort=status page of 500',
        'admin',
        () => `/v1/projects/${BIG}/equipment?limit=500&sort=status`,
      ],
      [
        'equipment deep page (cursor at 4,000), sort=name',
        'admin',
        () => `/v1/projects/${BIG}/equipment?limit=500&cursor=${deepCursor}`,
      ],
      [
        'equipment filter type+status, big project',
        'admin',
        () => `/v1/projects/${BIG}/equipment?type=hoist&status=Idle`,
      ],
      [
        'equipment search q, big project',
        'admin',
        () => `/v1/projects/${BIG}/equipment?q=big-1234`,
      ],
      [
        'equipment, scoped user (project manager)',
        'project_manager',
        () => `/v1/projects/${BIG}/equipment?limit=500`,
      ],
      ['equipment, 50-asset project', 'admin', () => `/v1/projects/${smallProject}/equipment`],
      ['device card, 103-value DG, 10 status changes today', 'admin', () => `/v1/assets/${bigDg}`],
      [
        'device card, 103-value DG, scoped user (period join)',
        'project_manager',
        () => `/v1/assets/${bigDg}`,
      ],
      ['device card, plain asset', 'admin', () => `/v1/assets/${bigAsset}`],
      ['device card with a past date', 'admin', () => `/v1/assets/${bigDg}?date=2026-03-10`],
    ];

    it.each(cases)('%s: p95 under 300 ms', async (label, user, url) => {
      const headers = { authorization: `Bearer ${api.tokens[user]}` };
      const path = url();
      for (let i = 0; i < 3; i++) await api.app.inject({ method: 'GET', url: path, headers });
      const samples: number[] = [];
      for (let i = 0; i < RUNS; i++) {
        const start = performance.now();
        const res = await api.app.inject({ method: 'GET', url: path, headers });
        samples.push(performance.now() - start);
        expect(res.statusCode, res.body.slice(0, 200)).toBe(200);
      }
      const sorted = [...samples].sort((a, b) => a - b);
      report.push(
        `  ${label.padEnd(54)} p50 ${sorted[RUNS / 2]?.toFixed(1)}  p95 ${p95(samples).toFixed(1)}  max ${sorted[RUNS - 1]?.toFixed(1)}`,
      );
      expect(p95(samples)).toBeLessThan(P95_LIMIT_MS);
    });

    it('the timed scoped requests take the linked-site path: siteName is returned for every row', async () => {
      const page = (
        await api.get(`/v1/projects/${BIG}/equipment?limit=500`, 'project_manager')
      ).json() as {
        items: { siteName: string | null }[];
      };
      expect(page.items).toHaveLength(500);
      expect(page.items.every((i) => i.siteName === 'Perf big site')).toBe(true);
      const card = (await api.get(`/v1/assets/${bigDg}`, 'project_manager')).json() as {
        siteName: string | null;
      };
      expect(card.siteName).toBe('Perf big site');
    });

    it('a scoped user outside the project gets 404 at scale', async () => {
      const res = await api.get(`/v1/projects/${smallProject}/equipment`, 'viewer');
      expect(res.statusCode).toBe(404);
      expect((await api.get(`/v1/assets/${bigDg}`, 'viewer')).statusCode).toBe(404);
    });
  },
);
