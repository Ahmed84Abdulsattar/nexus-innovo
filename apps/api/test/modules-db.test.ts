import 'reflect-metadata';
import { type NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { createDatabase, type Database } from '@nexus/db';
import { createTestDatabase, testDatabaseAdminUrl, type TestDatabase } from '@nexus/db/testing';
import {
  DEV_USERS,
  projectLiveDetailSchema,
  projectLivePageSchema,
  projectModulesSchema,
  projectOverviewSchema,
  type PermissionKey,
  type ProjectLiveItem,
} from '@nexus/shared';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createAppModule } from '../src/app.module.js';
import type { AccessContext } from '../src/common/auth/access-context.js';
import { configureApp } from '../src/common/http/configure-app.js';
import { applySecurity, createHttpAdapter } from '../src/common/http/security.js';
import { APP_CONFIG, loadConfig } from '../src/config/env.js';
import {
  AssetCountSummaryProvider,
  MODULE_SUMMARY_PROVIDERS,
  type ModuleSummaryProvider,
} from '../src/modules/modules/module-summaries.js';
import { PostgresModulesRepository } from '../src/modules/modules/modules.repository.js';
import { PostgresProjectsRepository } from '../src/modules/projects/projects.repository.js';
import { setAccessMode } from './helpers/per-project-access.js';
import {
  addBuilding,
  addLevel,
  addModel,
  addVersion,
  addZone,
} from './helpers/site-layout-fixture.js';

/**
 * P2-03 on PostgreSQL: the live fields of the project list and detail, GET /projects/{id}/modules and /overview.
 * The rows of core.project_module are written here as the worker's freshness step writes them (the API never
 * writes that table); the step itself is tested in apps/worker/test/module-freshness-db.test.ts.
 */

const sample = (n: number): string =>
  `00000000-0000-4000-8000-00000000e0${String(n).padStart(2, '0')}`;
const NO_SUCH = '99999999-0000-4000-8000-000000000001';
const [
  FRESH,
  STALE,
  NO_DATA,
  SLOW,
  RETIRED_ROW,
  MANY,
  TRIPS_ONLY,
  WITH_MODEL,
  RETIRED_PROJECT,
  BARE,
] = Array.from({ length: 10 }, (_, i) => sample(i + 1)) as [
  string,
  string,
  string,
  string,
  string,
  string,
  string,
  string,
  string,
  string,
];
const DATOMS = 'DATOMS IoT Platform';
const FLAGS = [
  'project.bim',
  'project.manpower',
  'project.trips',
  'project.materials',
  'project.cctv',
];

describe.skipIf(testDatabaseAdminUrl === undefined)(
  'modules API on PostgreSQL (P2-03)',
  { timeout: 60_000 },
  () => {
    let testDb: TestDatabase;
    let admin: pg.Client;
    let db: Database;
    let app: NestFastifyApplication;
    /** The same application, but the energy summary throws. */
    let brokenApp: NestFastifyApplication;
    const tokens: Record<string, string> = {};
    /** The broken application signs its own dev tokens. */
    const brokenTokens: Record<string, string> = {};
    let counter = 0;

    const getFrom = (target: NestFastifyApplication) => (url: string, user: string) =>
      target.inject({
        method: 'GET',
        url,
        headers: {
          authorization: `Bearer ${(target === brokenApp ? brokenTokens : tokens)[user]}`,
        },
      });
    const get = (url: string, user = 'viewer') => getFrom(app)(url, user);

    async function start(
      override?: (repository: PostgresModulesRepository) => ModuleSummaryProvider[],
    ): Promise<NestFastifyApplication> {
      const config = loadConfig({
        APP_ENV: 'local',
        AUTH_MODE: 'dev',
        DATABASE_URL: testDb.adminUrl,
        RATE_LIMIT_USER_PER_MINUTE: '100000',
        RATE_LIMIT_IP_PER_MINUTE: '100000',
      });
      let builder = Test.createTestingModule({ imports: [await createAppModule(config)] })
        .overrideProvider(APP_CONFIG)
        .useValue(config);
      if (override) {
        builder = builder
          .overrideProvider(MODULE_SUMMARY_PROVIDERS)
          .useValue(override(new PostgresModulesRepository(db)));
      }
      const moduleRef = await builder.compile();
      const created = moduleRef.createNestApplication<NestFastifyApplication>(
        createHttpAdapter(config),
      );
      configureApp(created);
      await applySecurity(created, config);
      await created.init();
      await created.getHttpAdapter().getInstance().ready();
      return created;
    }

    /** One row of core.project_module. `ageSeconds` null = connected, no data yet. */
    async function addModule(m: {
      project: string;
      key: string;
      source?: string;
      feedKind?: string;
      ageSeconds?: number | null;
      poll?: number | null;
      retired?: boolean;
    }): Promise<void> {
      const feedKind = m.feedKind ?? 'live';
      await admin.query(
        `INSERT INTO core.project_module
                (project_id, module_key, source_system, feed_kind, poll_interval_seconds, last_data_at, retired_at)
         VALUES ($1, $2, $3, $4, $5,
                 CASE WHEN $6::double precision IS NULL THEN NULL
                      ELSE now() - make_interval(secs => $6::double precision) END,
                 CASE WHEN $7::boolean THEN now() END)`,
        [
          m.project,
          m.key,
          m.source ?? 'datoms',
          feedKind,
          m.poll === undefined ? (feedKind === 'live' ? 60 : null) : m.poll,
          m.ageSeconds === undefined ? 30 : m.ageSeconds,
          m.retired ?? false,
        ],
      );
    }

    async function addAsset(a: {
      project: string;
      type?: string;
      kind?: string;
      status?: string;
      retired?: boolean;
    }): Promise<void> {
      const n = ++counter;
      const { rows } = await admin.query<{ id: string }>(
        `INSERT INTO core.asset (project_id, asset_type_id, kind, name, source_system, external_id, retired_at)
         VALUES ($1, (SELECT id FROM core.asset_type WHERE code = $2), $3, $4, 'datoms', $5,
                 CASE WHEN $6::boolean THEN now() END)
         RETURNING id`,
        [
          a.project,
          a.type ?? null,
          a.kind ?? 'physical',
          `Module asset ${n}`,
          `p203-${n}`,
          a.retired ?? false,
        ],
      );
      if (a.status !== undefined) {
        await admin.query(
          `INSERT INTO telemetry.asset_status_current (asset_id, source_value, since, observed_at)
           VALUES ($1, $2, now() - interval '1 hour', now() - interval '1 hour')`,
          [(rows[0] as { id: string }).id, a.status],
        );
      }
    }

    async function setFlags(enabled: boolean, keys: string[] = FLAGS): Promise<void> {
      await admin.query(`UPDATE core.feature_flag SET enabled = $1 WHERE key = ANY ($2::text[])`, [
        enabled,
        keys,
      ]);
    }

    /**
     * The module flags as the migrations left them (since 0035, `project.bim` is on). Every test that changes a flag
     * gets them back after it (`afterEach` below), so no test depends on the order the others ran in.
     */
    let initialFlags: { key: string; enabled: boolean }[] = [];
    async function restoreFlags(): Promise<void> {
      await admin.query(
        `UPDATE core.feature_flag f SET enabled = v.enabled
           FROM unnest($1::text[], $2::boolean[]) AS v(key, enabled)
          WHERE f.key = v.key AND f.enabled IS DISTINCT FROM v.enabled`,
        [initialFlags.map((f) => f.key), initialFlags.map((f) => f.enabled)],
      );
    }
    afterEach(async () => {
      if (admin !== undefined && initialFlags.length > 0) await restoreFlags();
    });

    const listItems = async (user = 'viewer'): Promise<Map<string, ProjectLiveItem>> => {
      const res = await get('/v1/projects?limit=500', user);
      expect(res.statusCode, res.body).toBe(200);
      return new Map(projectLivePageSchema.parse(res.json()).items.map((i) => [i.id, i]));
    };
    const modulesOf = async (project: string, user = 'viewer') => {
      const res = await get(`/v1/projects/${project}/modules`, user);
      expect(res.statusCode, res.body).toBe(200);
      expect(res.headers['cache-control']).toBe('no-store');
      return projectModulesSchema.parse(res.json());
    };
    const overviewOf = async (project: string, user = 'viewer', from = getFrom(app)) => {
      const res = await from(`/v1/projects/${project}/overview`, user);
      expect(res.statusCode, res.body).toBe(200);
      expect(res.headers['cache-control']).toBe('no-store');
      return projectOverviewSchema.parse(res.json());
    };
    /** How long ago an ISO time was, in seconds, by this machine's clock (the same machine as the database). */
    const ago = (isoTime: string | null): number => (Date.now() - Date.parse(isoTime ?? '')) / 1000;

    beforeAll(async () => {
      testDb = await createTestDatabase({ seed: true });
      admin = new pg.Client({ connectionString: testDb.adminUrl });
      await admin.connect();
      db = createDatabase({ url: testDb.adminUrl, applicationName: 'test', poolMax: 2 });
      initialFlags = (
        await admin.query<{ key: string; enabled: boolean }>(
          `SELECT key, enabled FROM core.feature_flag WHERE key = ANY ($1::text[])`,
          [FLAGS],
        )
      ).rows;

      await admin.query(
        `INSERT INTO core.source_system (code, name, enabled) VALUES
           ('p203_forma', 'Test model source', true),
           ('p203_trips', 'Test trips source', true),
           ('p203_cams',  'Test camera source', true),
           ('p203_sheet', 'Test materials source', true)`,
      );

      // FRESH: equipment and energy both reporting.
      await addModule({ project: FRESH, key: 'equipment', ageSeconds: 40 });
      await addModule({ project: FRESH, key: 'energy', ageSeconds: 20 });
      await addAsset({ project: FRESH, type: 'tower_crane', status: 'Running' });
      await addAsset({ project: FRESH, type: 'tower_crane', status: 'Running' });
      await addAsset({ project: FRESH, type: 'hoist', status: 'Stopped' });
      await addAsset({ project: FRESH, type: 'hoist' }); // no stored status: counted, no line
      await addAsset({ project: FRESH, type: 'diesel_generator', status: 'Running' }); // energy
      await addAsset({ project: FRESH, kind: 'site_metric' }); // a site-level record never counts
      await addAsset({ project: FRESH, type: 'truck', status: 'Running', retired: true });
      // STALE: the last data is two hours old.
      await addModule({ project: STALE, key: 'equipment', ageSeconds: 7200 });
      await addAsset({ project: STALE, type: 'truck', status: 'Running' });
      // NO_DATA: connected, nothing delivered yet.
      await addModule({ project: NO_DATA, key: 'equipment', ageSeconds: null });
      await addAsset({ project: NO_DATA, type: 'truck' });
      // SLOW: a feed polled every 15 minutes; 20 minutes old is inside twice the interval.
      await addModule({ project: SLOW, key: 'equipment', ageSeconds: 1200, poll: 900 });
      // RETIRED_ROW: the project has no such data any more.
      await addModule({ project: RETIRED_ROW, key: 'equipment', ageSeconds: 10, retired: true });
      // MANY: every module; the phase 2 ones are behind their flags.
      await addModule({
        project: MANY,
        key: 'cctv',
        source: 'p203_cams',
        feedKind: 'catalogue',
        ageSeconds: 86_400,
      });
      await addModule({
        project: MANY,
        key: 'materials',
        source: 'p203_sheet',
        feedKind: 'static',
        ageSeconds: 864_000,
      });
      await addModule({
        project: MANY,
        key: 'trips',
        source: 'p203_trips',
        ageSeconds: 15,
        poll: 300,
      });
      await addModule({
        project: MANY,
        key: 'manpower',
        source: 'p203_trips',
        ageSeconds: null,
        poll: 300,
      });
      await addModule({ project: MANY, key: 'energy', ageSeconds: 7200 });
      await addModule({ project: MANY, key: 'equipment', ageSeconds: 7200 });
      await addModule({
        project: MANY,
        key: 'site_layout',
        source: 'p203_forma',
        feedKind: 'static',
        ageSeconds: 5_000_000,
      });
      // WITH_MODEL: a model synced, with its buildings, levels and zones, and rows the routes leave out (Q710).
      await addModule({
        project: WITH_MODEL,
        key: 'site_layout',
        source: 'p203_forma',
        feedKind: 'static',
        ageSeconds: 3600,
        poll: null,
      });
      {
        const tower = await addBuilding(admin, WITH_MODEL, 'P203 tower');
        const podium = await addBuilding(admin, WITH_MODEL, 'P203 podium');
        const gone = await addBuilding(admin, WITH_MODEL, 'P203 gone');
        const ground = await addLevel(admin, tower, { name: 'L00', sortOrder: 0 });
        await addLevel(admin, tower, { name: 'L01', sortOrder: 1 });
        const oldLevel = await addLevel(admin, tower, { name: 'L02', sortOrder: 2 });
        await addLevel(admin, podium, { name: 'P00', sortOrder: 0 });
        const goneLevel = await addLevel(admin, gone, { name: 'G00', sortOrder: 0 });
        const model = await addModel(admin, WITH_MODEL, {
          name: 'P203 tower model',
          buildingId: tower,
        });
        await addVersion(admin, WITH_MODEL, model, { versionNo: 1 });
        // A model whose only version is still syncing has no current version: not counted, as not listed.
        const syncing = await addModel(admin, WITH_MODEL, {
          name: 'P203 podium model',
          buildingId: podium,
        });
        await addVersion(admin, WITH_MODEL, syncing, { versionNo: 1, status: 'syncing' });
        await addZone(admin, WITH_MODEL, { name: 'P203 laydown' }); // a site zone
        await addZone(admin, WITH_MODEL, { name: 'P203 lobby', levelId: ground });
        const oldZone = await addZone(admin, WITH_MODEL, {
          name: 'P203 old room',
          levelId: ground,
        });
        await addZone(admin, WITH_MODEL, { name: 'P203 gone room', levelId: goneLevel });
        await admin.query(`UPDATE core.level SET retired_at = now() WHERE id = $1`, [oldLevel]);
        await admin.query(`UPDATE core.zone SET retired_at = now() WHERE id = $1`, [oldZone]);
        await admin.query(`UPDATE core.building SET retired_at = now() WHERE id = $1`, [gone]);
      }
      // TRIPS_ONLY: its only live feed is behind a flag.
      await addModule({
        project: TRIPS_ONLY,
        key: 'trips',
        source: 'p203_trips',
        ageSeconds: 15,
        poll: 300,
      });
      // RETIRED_PROJECT: fresh rows of a retired project are never shown.
      await addModule({ project: RETIRED_PROJECT, key: 'equipment', ageSeconds: 10 });
      await admin.query(`UPDATE core.project SET retired_at = now() WHERE id = $1`, [
        RETIRED_PROJECT,
      ]);

      app = await start();
      for (const u of DEV_USERS) {
        const res = await app.inject({
          method: 'POST',
          url: '/v1/dev/token',
          payload: { user: u.key },
        });
        tokens[u.key] = res.json<{ accessToken: string }>().accessToken;
      }
      brokenApp = await start((repository) => [
        new AssetCountSummaryProvider('equipment', repository),
        {
          key: 'energy',
          summary: () => Promise.reject(new Error('the energy summary is broken on purpose')),
        },
      ]);
      const res = await brokenApp.inject({
        method: 'POST',
        url: '/v1/dev/token',
        payload: { user: 'viewer' },
      });
      brokenTokens['viewer'] = res.json<{ accessToken: string }>().accessToken;
    }, 180_000);

    afterAll(async () => {
      await brokenApp?.close();
      await app?.close();
      await db?.destroy();
      await admin?.end();
      await testDb?.drop();
    });

    describe('the live fields of GET /projects and GET /projects/{id}', () => {
      it('a fresh project is live, with its newest data time and the source that reports', async () => {
        const item = (await listItems()).get(FRESH);
        expect(item).toMatchObject({ live: true, liveSources: [DATOMS], equipmentCount: 5 });
        // The newest of the two feeds (energy, 20 s), not the oldest.
        expect(ago(item?.lastDataAt ?? null)).toBeGreaterThan(5);
        expect(ago(item?.lastDataAt ?? null)).toBeLessThan(38);
      });

      it('a stale project is not live, keeps its last data time and names no source', async () => {
        const item = (await listItems()).get(STALE);
        expect(item).toMatchObject({ live: false, liveSources: [] });
        expect(ago(item?.lastDataAt ?? null)).toBeGreaterThan(7100);
        expect(ago(item?.lastDataAt ?? null)).toBeLessThan(7300);
      });

      it('no data yet, no row, or a retired row: not live and a null time, never a zero or a guess', async () => {
        const items = await listItems();
        for (const id of [NO_DATA, RETIRED_ROW, BARE]) {
          expect(items.get(id)).toMatchObject({ live: false, lastDataAt: null, liveSources: [] });
        }
      });

      it('the stale limit is max(display.stale_after_seconds, 2 x the feed poll interval)', async () => {
        // 20 minutes old: over display.stale_after_seconds (300), inside 2 x 900.
        expect((await listItems()).get(SLOW)).toMatchObject({ live: true, liveSources: [DATOMS] });
        await admin.query(
          `UPDATE core.project_module SET poll_interval_seconds = 400 WHERE project_id = $1`,
          [SLOW],
        );
        expect((await listItems()).get(SLOW)).toMatchObject({ live: false, liveSources: [] });
        // No interval written yet: display.stale_after_seconds alone.
        await admin.query(
          `UPDATE core.project_module SET poll_interval_seconds = NULL WHERE project_id = $1`,
          [SLOW],
        );
        expect((await listItems()).get(SLOW)).toMatchObject({ live: false });
        await admin.query(
          `UPDATE core.project_module SET poll_interval_seconds = 900 WHERE project_id = $1`,
          [SLOW],
        );
      });

      it('stale is worked out when the answer is built: a changed setting applies to the next request', async () => {
        const before = (await listItems()).get(STALE);
        expect(before?.live).toBe(false);
        const old = await admin.query<{ value: unknown }>(
          `SELECT value FROM core.setting WHERE key = 'display.stale_after_seconds'`,
        );
        // 3 hours, with the offline limit kept above it (the two settings are checked together).
        await admin.query(
          `UPDATE core.setting SET value = '10800'::jsonb WHERE key = 'display.stale_after_seconds'`,
        );
        try {
          const after = (await listItems()).get(STALE);
          expect(after).toMatchObject({ live: true, liveSources: [DATOMS] });
          expect(after?.lastDataAt).toBe(before?.lastDataAt);
          expect((await modulesOf(STALE)).modules[0]).toMatchObject({ stale: false });
        } finally {
          await admin.query(
            `UPDATE core.setting SET value = $1::jsonb WHERE key = 'display.stale_after_seconds'`,
            [JSON.stringify(old.rows[0]?.value ?? 300)],
          );
        }
        expect((await listItems()).get(STALE)?.live).toBe(false);
      });

      it('a retired project is not listed', async () => {
        expect((await listItems('admin')).has(RETIRED_PROJECT)).toBe(false);
      });

      it('the project detail carries the same three fields', async () => {
        const items = await listItems();
        for (const id of [FRESH, STALE, NO_DATA, BARE]) {
          const res = await get(`/v1/projects/${id}`);
          expect(res.statusCode, res.body).toBe(200);
          const detail = projectLiveDetailSchema.parse(res.json());
          const item = items.get(id);
          expect(detail).toMatchObject({
            live: item?.live,
            lastDataAt: item?.lastDataAt,
            liveSources: item?.liveSources,
          });
        }
      });

      it('a live feed behind a flag that is off does not make the pin blink', async () => {
        expect((await listItems()).get(TRIPS_ONLY)).toMatchObject({
          live: false,
          lastDataAt: null,
          liveSources: [],
        });
        await setFlags(true, ['project.trips']);
        try {
          expect((await listItems()).get(TRIPS_ONLY)).toMatchObject({
            live: true,
            liveSources: ['Test trips source'],
          });
        } finally {
          await setFlags(false, ['project.trips']);
        }
      });
    });

    describe('GET /projects/{id}/modules', () => {
      it('lists the connected modules in tab order, with the source name from the data', async () => {
        const body = await modulesOf(FRESH);
        expect(body.projectId).toBe(FRESH);
        expect(ago(body.generatedAt)).toBeLessThan(30);
        expect(body.live).toBe(true);
        expect(body.modules).toHaveLength(2);
        expect(body.modules[0]).toMatchObject({
          key: 'equipment',
          name: 'Equipment',
          sourceSystem: 'datoms',
          sourceName: DATOMS,
          feedKind: 'live',
          stale: false,
          countsForLive: true,
        });
        expect(body.modules[1]).toMatchObject({ key: 'energy', name: 'Energy', stale: false });
        // The project's time is the newest of its live feeds.
        expect(body.lastDataAt).toBe(body.modules[1]?.lastDataAt);
      });

      it('a stale module says so and keeps its time; no data yet is null and not stale', async () => {
        const stale = await modulesOf(STALE);
        expect(stale.live).toBe(false);
        expect(stale.modules[0]).toMatchObject({ key: 'equipment', stale: true });
        expect(stale.modules[0]?.lastDataAt).not.toBeNull();
        const none = await modulesOf(NO_DATA);
        expect(none).toMatchObject({ live: false, lastDataAt: null });
        expect(none.modules[0]).toMatchObject({ key: 'equipment', stale: false, lastDataAt: null });
      });

      it('a module with no row, or whose row is retired, is not listed', async () => {
        expect((await modulesOf(BARE)).modules).toEqual([]);
        expect(await modulesOf(BARE)).toMatchObject({ live: false, lastDataAt: null });
        expect((await modulesOf(RETIRED_ROW)).modules).toEqual([]);
      });

      it('a module with its flag off is not listed, for any role', async () => {
        // Since migration 0035 (P2-50) the site layout flag is on in a new database: turn every flag off first.
        await setFlags(false);
        for (const user of ['admin', 'viewer']) {
          expect((await modulesOf(MANY, user)).modules.map((m) => m.key)).toEqual([
            'equipment',
            'energy',
          ]);
        }
      });

      it('with the flags on: every module in tab order; cctv only for a caller with cctv.view', async () => {
        await setFlags(true);
        try {
          const forAdmin = await modulesOf(MANY, 'admin');
          expect(forAdmin.modules.map((m) => [m.key, m.name, m.sourceName, m.feedKind])).toEqual([
            ['site_layout', 'Site layout', 'Test model source', 'static'],
            ['equipment', 'Equipment', DATOMS, 'live'],
            ['energy', 'Energy', DATOMS, 'live'],
            ['manpower', 'Manpower', 'Test trips source', 'live'],
            ['trips', 'Trips', 'Test trips source', 'live'],
            ['materials', 'Materials', 'Test materials source', 'static'],
            ['cctv', 'CCTV', 'Test camera source', 'catalogue'],
          ]);
          // A static or a catalogue module is never stale and never counts for the blink, however old.
          for (const m of forAdmin.modules.filter((x) => x.feedKind !== 'live')) {
            expect(m).toMatchObject({ stale: false, countsForLive: false });
            expect(m.lastDataAt).not.toBeNull();
          }
          // Equipment and energy are stale; the fresh trips feed alone makes the project live.
          expect(forAdmin.live).toBe(true);
          expect(forAdmin.modules.find((m) => m.key === 'equipment')?.stale).toBe(true);
          expect(forAdmin.modules.find((m) => m.key === 'trips')?.stale).toBe(false);
          expect(forAdmin.lastDataAt).toBe(
            forAdmin.modules.find((m) => m.key === 'trips')?.lastDataAt,
          );

          // No seeded role but admin holds cctv.view.
          for (const user of ['leadership', 'project_manager', 'site_user', 'viewer']) {
            const keys = (await modulesOf(MANY, user)).modules.map((m) => m.key);
            expect(keys).toEqual([
              'site_layout',
              'equipment',
              'energy',
              'manpower',
              'trips',
              'materials',
            ]);
          }
          // One flag off again: only that module goes.
          await setFlags(false, ['project.materials']);
          expect((await modulesOf(MANY, 'admin')).modules.map((m) => m.key)).not.toContain(
            'materials',
          );
        } finally {
          await restoreFlags();
        }
      });

      it('a flag with no row at all hides its module (default deny)', async () => {
        await setFlags(true);
        const kept = await admin.query<{
          key: string;
          enabled: boolean;
          description: string | null;
        }>(
          `DELETE FROM core.feature_flag WHERE key = 'project.trips' RETURNING key, enabled, description`,
        );
        try {
          expect((await modulesOf(MANY, 'admin')).modules.map((m) => m.key)).not.toContain('trips');
        } finally {
          await admin.query(
            `INSERT INTO core.feature_flag (key, enabled, description) VALUES ($1, false, $2)`,
            [kept.rows[0]?.key, kept.rows[0]?.description],
          );
          await restoreFlags();
        }
      });
    });

    describe('GET /projects/{id}/overview', () => {
      it('the header, the modules and one summary per listed module, keyed by the module key as it is', async () => {
        const body = await overviewOf(FRESH);
        expect(body.project).toMatchObject({
          id: FRESH,
          name: 'Sample project 01',
          code: 'SMP-01',
          state: 'active',
          district: 'Abu Dhabi City',
          emirate: 'Abu Dhabi',
          clientName: null,
          consultantName: null,
          managerName: null,
          equipmentCount: 5,
          live: true,
          liveSources: [DATOMS],
        });
        expect(body.modules).toEqual((await modulesOf(FRESH)).modules);
        expect(Object.keys(body.summaries)).toEqual(['equipment', 'energy']);
        // Plain counts of the stored rows: 5 physical assets that are not retired, by stored status label.
        expect(body.summaries.equipment).toMatchObject({
          state: 'ok',
          headline: { value: 5, label: 'assets' },
          valueOrigin: 'counted',
          lines: [
            { label: 'Running', value: 3 },
            { label: 'Stopped', value: 1 },
          ],
        });
        expect(body.summaries.equipment?.asOf).toBe(body.modules[0]?.lastDataAt);
        expect(body.summaries.energy).toMatchObject({
          state: 'ok',
          headline: { value: 1, label: 'assets' },
          lines: [{ label: 'Running', value: 1 }],
        });
      });

      it('site_layout keeps its key as it is when its flag is on', async () => {
        await setFlags(true);
        try {
          const body = await overviewOf(MANY, 'admin');
          expect(Object.keys(body.summaries)).toEqual(body.modules.map((m) => m.key));
          expect(Object.keys(body.summaries)).toContain('site_layout');
          expect(Object.keys(body.summaries)).not.toContain('siteLayout');
          // The site layout has its own summary now (Q710), never the "not built" error.
          expect(body.summaries.site_layout?.state).not.toBe('error');
          // The viewer has no cctv.view: no cctv module and no cctv summary.
          const forViewer = await overviewOf(MANY, 'viewer');
          expect(Object.keys(forViewer.summaries)).not.toContain('cctv');
          expect(forViewer.modules.map((m) => m.key)).not.toContain('cctv');
        } finally {
          await restoreFlags();
        }
      });

      it('the site layout box: plain counts of what its routes list, never "error"; no_data while nothing is synced (Q710)', async () => {
        await setFlags(true, ['project.bim']);
        const body = await overviewOf(WITH_MODEL);
        const feed = body.modules.find((m) => m.key === 'site_layout');
        expect(feed).toBeDefined();
        // One model with a current version, two live buildings, three live levels of live buildings, two zones
        // (one on the site, one on a live level). Retired rows, a syncing model and a zone of a retired building
        // are left out, exactly as the routes leave them out.
        expect(body.summaries.site_layout).toEqual({
          state: 'ok',
          headline: { value: 1, label: 'models' },
          valueOrigin: 'counted',
          asOf: feed?.lastDataAt,
          lines: [
            { label: 'buildings', value: 2 },
            { label: 'levels', value: 3 },
            { label: 'zones', value: 2 },
          ],
        });
        // The same figures as the routes the tab reads.
        const items = async (route: string): Promise<unknown[]> => {
          const res = await get(`/v1/projects/${WITH_MODEL}/${route}`);
          expect(res.statusCode, res.body).toBe(200);
          return (res.json() as { items: unknown[] }).items;
        };
        expect(await items('models')).toHaveLength(1);
        const buildings = (await items('buildings')) as { levels: unknown[] }[];
        expect(buildings).toHaveLength(2);
        expect(buildings.flatMap((b) => b.levels)).toHaveLength(3);
        expect(await items('zones')).toHaveLength(2);

        // MANY: the site layout is connected and the worker has synced nothing yet.
        expect((await overviewOf(MANY)).summaries.site_layout).toMatchObject({
          state: 'no_data',
          headline: { value: 0, label: 'models' },
          valueOrigin: 'counted',
          lines: [
            { label: 'buildings', value: 0 },
            { label: 'levels', value: 0 },
            { label: 'zones', value: 0 },
          ],
        });
      });

      it('the header carries the project type and district id as stored (Q710)', async () => {
        const header = (await overviewOf(WITH_MODEL)).project;
        const detail = projectLiveDetailSchema.parse(
          (await get(`/v1/projects/${WITH_MODEL}`)).json(),
        );
        expect(header.type).toBe('industrial');
        expect(header.districtId).not.toBeNull();
        expect([header.type, header.districtId]).toEqual([detail.type, detail.districtId]);
        expect((await overviewOf(BARE)).project).toMatchObject({ type: null, districtId: null });
      });

      it('no data yet: state no_data and a null time; the count of listed assets is a count, not a guess', async () => {
        const body = await overviewOf(NO_DATA);
        expect(body.project).toMatchObject({ live: false, lastDataAt: null, liveSources: [] });
        expect(body.summaries.equipment).toMatchObject({
          state: 'no_data',
          asOf: null,
          headline: { value: 1, label: 'assets' },
          lines: [],
        });
      });

      it('a project with no module has no summary', async () => {
        const body = await overviewOf(BARE);
        expect(body.modules).toEqual([]);
        expect(body.summaries).toEqual({});
        expect(body.project).toMatchObject({ id: BARE, code: null, live: false, lastDataAt: null });
      });

      it('an over-long stored name is clipped the same way on the detail and on the overview', async () => {
        const long = 'c'.repeat(599) + '😀' + 'tail';
        await admin.query(
          `UPDATE core.project SET client_name = $2, consultant_name = $3, manager_name = $2 WHERE id = $1`,
          [BARE, long, 'k'.repeat(650)],
        );
        try {
          const detail = projectLiveDetailSchema.parse((await get(`/v1/projects/${BARE}`)).json());
          const header = (await overviewOf(BARE)).project;
          // The emoji sits across the bound: it is dropped whole, never cut in half.
          expect(detail.clientName).toBe('c'.repeat(599));
          expect(detail.consultantName).toHaveLength(600);
          expect(detail.managerName).toBe('c'.repeat(599));
          expect([header.clientName, header.consultantName, header.managerName]).toEqual([
            detail.clientName,
            detail.consultantName,
            detail.managerName,
          ]);
        } finally {
          await admin.query(
            `UPDATE core.project SET client_name = NULL, consultant_name = NULL, manager_name = NULL WHERE id = $1`,
            [BARE],
          );
        }
      });

      it('one overview costs a fixed, small number of statements: one more than the modules list', async () => {
        // Every statement any connection of this process sends while one request runs.
        async function statementsOf(url: string): Promise<string[]> {
          const spy = vi.spyOn(pg.Client.prototype, 'query');
          try {
            expect((await get(url)).statusCode).toBe(200);
            return spy.mock.calls.map(([first]) =>
              typeof first === 'string' ? first : ((first as { text?: string }).text ?? ''),
            );
          } finally {
            spy.mockRestore();
          }
        }
        const mentions = (texts: string[], word: string): number =>
          texts.filter((t) => t.includes(word)).length;

        // Warm up, so a first-request statement (a new connection, the user row) is not counted.
        await statementsOf(`/v1/projects/${FRESH}/modules`);
        await statementsOf(`/v1/projects/${FRESH}/overview`);
        const modules = await statementsOf(`/v1/projects/${FRESH}/modules`);
        const overview = await statementsOf(`/v1/projects/${FRESH}/overview`);

        // The modules list: the flags, the settings, and the module rows.
        expect(mentions(modules, 'project_module')).toBe(1);
        expect(mentions(modules, 'feature_flag')).toBe(1);
        // The overview: the same rules once, ONE statement for the header with the module rows, and ONE count of
        // the assets for the equipment and the energy box together.
        expect(mentions(overview, 'project_module')).toBe(1);
        expect(mentions(overview, 'feature_flag')).toBe(1);
        expect(mentions(overview, 'asset_status_current')).toBe(1);
        // Nothing of the project detail the header does not show.
        expect(mentions(overview, 'project_source')).toBe(0);
        expect(mentions(overview, 'source_site')).toBe(0);
        // The settings are read once in each (Kysely quotes the table name).
        expect(mentions(modules, '"setting"')).toBeGreaterThanOrEqual(1);
        expect(mentions(overview, '"setting"')).toBe(mentions(modules, '"setting"'));
        // So the overview's own statements are the list's three plus the one count. Counted over the statements
        // that name a table either route reads, so signing in and background writes cannot move the figure.
        const own = (texts: string[]): number =>
          texts.filter((t) =>
            /project_module|feature_flag|"setting"|asset_status_current|project_source|source_site/.test(
              t,
            ),
          ).length;
        expect(own(overview)).toBe(own(modules) + 1);
      });

      it('one failing summary does not fail the overview', async () => {
        const body = await overviewOf(FRESH, 'viewer', getFrom(brokenApp));
        expect(body.summaries.energy).toEqual({ state: 'error' });
        expect(body.summaries.equipment).toMatchObject({ state: 'ok', headline: { value: 5 } });
        expect(body.modules.map((m) => m.key)).toEqual(['equipment', 'energy']);
        expect(JSON.stringify(body)).not.toContain('broken on purpose');
      });
    });

    describe('scope: out of scope is 404', () => {
      const routes = ['modules', 'overview'];

      it.each(routes)('open visibility: /%s answers for every role', async (route) => {
        for (const user of ['admin', 'leadership', 'project_manager', 'site_user', 'viewer']) {
          expect((await get(`/v1/projects/${FRESH}/${route}`, user)).statusCode).toBe(200);
        }
      });

      it.each(routes)(
        '/%s: an unknown project and a retired project are 404, with one body',
        async (route) => {
          const unknown = await get(`/v1/projects/${NO_SUCH}/${route}`, 'admin');
          const retired = await get(`/v1/projects/${RETIRED_PROJECT}/${route}`, 'admin');
          expect(unknown.statusCode).toBe(404);
          expect(retired.statusCode).toBe(404);
          const strip = (body: string) => {
            const problem = JSON.parse(body) as Record<string, unknown>;
            return {
              title: problem['title'],
              status: problem['status'],
              detail: problem['detail'],
            };
          };
          expect(strip(retired.body)).toEqual(strip(unknown.body));
          expect(retired.body).not.toContain('equipment');
        },
      );

      it.each(routes)('/%s: no token is 401', async (route) => {
        const res = await app.inject({ method: 'GET', url: `/v1/projects/${FRESH}/${route}` });
        expect(res.statusCode).toBe(401);
      });

      describe('with per-project access switched back on (ADR 0024, "How to reverse")', () => {
        const limited = ['project_manager', 'site_user', 'viewer'];
        beforeAll(() => setAccessMode(admin, 'per-project', get, limited), 60_000);
        afterAll(() => setAccessMode(admin, 'open', get, limited), 60_000);

        it.each(routes)(
          '/%s: 200 inside the scope, 404 outside it, with the body of an unknown project',
          async (route) => {
            // The seed grants the project manager samples 01 to 04, the site user 02 and 05, the viewer none.
            expect(
              (await get(`/v1/projects/${FRESH}/${route}`, 'project_manager')).statusCode,
            ).toBe(200);
            expect((await get(`/v1/projects/${FRESH}/${route}`, 'leadership')).statusCode).toBe(
              200,
            );
            const unknown = await get(`/v1/projects/${NO_SUCH}/${route}`, 'viewer');
            expect(unknown.statusCode).toBe(404);
            for (const [user, project] of [
              ['viewer', FRESH],
              ['site_user', FRESH],
              ['project_manager', MANY],
              ['project_manager', FRESH.toUpperCase().replace('E001', 'E006')],
            ] as const) {
              const res = await get(`/v1/projects/${project}/${route}`, user);
              expect(res.statusCode, `${user} ${project}`).toBe(404);
              expect(res.body).not.toContain(DATOMS);
              expect(res.body).not.toContain('lastDataAt');
              expect((JSON.parse(res.body) as { title?: string }).title).toBe(
                (JSON.parse(unknown.body) as { title?: string }).title,
              );
            }
          },
        );

        it('the list carries live fields only for the projects in scope', async () => {
          const items = await listItems('project_manager');
          expect([...items.keys()].sort()).toEqual([FRESH, STALE, NO_DATA, SLOW].sort());
          expect(items.get(FRESH)).toMatchObject({ live: true, liveSources: [DATOMS] });
          expect((await listItems('viewer')).size).toBe(0);
        });

        it('the repository itself filters: a caller scoped to another project gets null, not the rows', async () => {
          const repository = new PostgresModulesRepository(db);
          const scoped = (projectIds: string[]): AccessContext => ({
            userId: sample(0),
            roles: [],
            permissions: new Set<PermissionKey>(['project.read']),
            allProjects: false,
            projectIds: new Set(projectIds),
          });
          expect(await repository.feeds(scoped([STALE]), FRESH)).toBeNull();
          expect(await repository.feeds(scoped([]), FRESH)).toBeNull();
          expect(await repository.feeds(scoped([FRESH]), FRESH)).toHaveLength(2);
          expect(await repository.assetCounts(scoped([STALE]), FRESH)).toEqual({
            equipment: { total: 0, byStatus: [] },
            energy: { total: 0, byStatus: [] },
          });
          const own = await repository.assetCounts(scoped([FRESH]), FRESH);
          expect(own.equipment.total).toBe(5);
          expect(own.energy.total).toBe(1);
          expect(await repository.siteLayoutCounts(scoped([STALE]), WITH_MODEL)).toEqual({
            models: 0,
            buildings: 0,
            levels: 0,
            zones: 0,
          });
          expect(await repository.siteLayoutCounts(scoped([WITH_MODEL]), WITH_MODEL)).toEqual({
            models: 1,
            buildings: 2,
            levels: 3,
            zones: 2,
          });
          expect(await repository.overview(scoped([STALE]), FRESH)).toBeNull();
          expect((await repository.overview(scoped([FRESH]), FRESH))?.header.id).toBe(FRESH);
          const projects = new PostgresProjectsRepository(db);
          expect(await projects.find(scoped([STALE]), FRESH)).toBeNull();
        });
      });
    });

    describe('the API only reads core.project_module (ADR 0026)', () => {
      it('no request of this suite changed a row', async () => {
        const before = await admin.query<{ n: string; newest: Date | null }>(
          `SELECT count(*) AS n, max(updated_at) AS newest FROM core.project_module`,
        );
        for (const id of [FRESH, STALE, MANY]) {
          await get(`/v1/projects/${id}/modules`);
          await get(`/v1/projects/${id}/overview`);
        }
        await get('/v1/projects?limit=500');
        const after = await admin.query<{ n: string; newest: Date | null }>(
          `SELECT count(*) AS n, max(updated_at) AS newest FROM core.project_module`,
        );
        expect(after.rows[0]).toEqual(before.rows[0]);
      });
    });

    describe('many projects, and the plan of the list', () => {
      const PROJECTS = 500;

      beforeAll(async () => {
        await admin.query(
          `INSERT INTO core.project (name, code, state, latitude, longitude)
           SELECT 'Module Tower ' || lpad(n::text, 4, '0'), 'MOD-' || lpad(n::text, 4, '0'), 'active',
                  22.5 + (n % 40) * 0.1, 52 + (n % 50) * 0.09
             FROM generate_series(1, $1::int) n`,
          [PROJECTS],
        );
        // Every third project is fresh, every third stale, every third has no data yet; half also have energy.
        await admin.query(
          `INSERT INTO core.project_module
                  (project_id, module_key, source_system, feed_kind, poll_interval_seconds, last_data_at)
           SELECT p.id, m.key, 'datoms', 'live', 60,
                  CASE substr(p.name, 14)::int % 3
                    WHEN 0 THEN now() - interval '30 seconds'
                    WHEN 1 THEN now() - interval '3 hours' END
             FROM core.project p
            CROSS JOIN (VALUES ('equipment'), ('energy')) AS m(key)
            WHERE p.name ~ '^Module Tower [0-9]+$'
              AND (m.key = 'equipment' OR substr(p.name, 14)::int % 2 = 0)`,
        );
        // Telemetry that the list must not read: 20 assets with a latest packet per project.
        await admin.query(
          `INSERT INTO core.asset (project_id, kind, name, source_system, external_id)
           SELECT p.id, 'physical', 'Plan asset ' || n, 'datoms', 'p203-plan-' || p.code || '-' || n
             FROM core.project p CROSS JOIN generate_series(1, 20) n
            WHERE p.name ~ '^Module Tower [0-9]+$'`,
        );
        await admin.query(
          `INSERT INTO telemetry.latest_packet (asset_id, ts, values)
           SELECT a.id, now() - interval '10 seconds', '{}'::jsonb FROM core.asset a
            WHERE a.external_id LIKE 'p203-plan-%'`,
        );
        await admin.query('ANALYZE');
      }, 120_000);

      it(`one request gives the live fields of ${PROJECTS} projects`, async () => {
        const items = [...(await listItems()).values()].filter((i) =>
          i.name.startsWith('Module Tower'),
        );
        expect(items).toHaveLength(PROJECTS);
        for (const item of items) {
          const kind = Number(item.name.slice(13)) % 3;
          if (kind === 0) {
            expect(item).toMatchObject({ live: true, liveSources: [DATOMS] });
          } else if (kind === 1) {
            expect(item).toMatchObject({ live: false, liveSources: [] });
            expect(item.lastDataAt).not.toBeNull();
          } else {
            expect(item).toMatchObject({ live: false, lastDataAt: null, liveSources: [] });
          }
          expect(item.equipmentCount).toBe(20);
        }
      });

      it('the project list adds no scan of telemetry: its plan reads core.project_module by its key', async () => {
        const repository = new PostgresProjectsRepository(db);
        const access = (allProjects: boolean, projectIds: string[] = []): AccessContext => ({
          userId: sample(0),
          roles: [],
          permissions: new Set<PermissionKey>(['portfolio.read', 'project.read']),
          allProjects,
          projectIds: new Set(projectIds),
        });
        const plans: string[] = [];
        for (const [who, sort, limit] of [
          [access(true), 'name', 500],
          [access(true), '-updatedAt', 50],
          [access(false, [FRESH, STALE, NO_DATA, SLOW]), 'name', 50],
        ] as const) {
          const compiled = repository.listQuery(who, {}, sort, limit, null).compile();
          const { rows } = await admin.query<{ 'QUERY PLAN': string }>(
            `EXPLAIN (ANALYZE, VERBOSE, COSTS OFF, TIMING OFF) ${compiled.sql}`,
            [...compiled.parameters],
          );
          const plan = rows.map((r) => r['QUERY PLAN']).join('\n');
          plans.push(plan);
          // VERBOSE names every relation with its schema: no table of the telemetry schema is read, and neither
          // are the asset periods (the worker's freshness step reads those, once per poll).
          expect(plan).not.toMatch(/telemetry\./);
          expect(plan).not.toMatch(/latest_packet|asset_project_period|rollup_/);
          expect(plan).toMatch(/core\.project_module/);
          // The module rows of each project are found through the primary key, not by walking the table per row.
          expect(plan).toMatch(
            /Index (Only )?Scan using project_module_pkey on core\.project_module|Bitmap Index Scan on project_module_pkey/,
          );
          expect(plan).not.toMatch(/Seq Scan on core\.project_module/);
        }
        console.log(
          `\nP2-03 plan of GET /v1/projects (limit 500, ${PROJECTS} projects):\n${plans[0]}`,
        );
      });
    });
  },
);
