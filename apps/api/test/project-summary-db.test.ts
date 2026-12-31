import 'reflect-metadata';
import { type NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { createTestDatabase, testDatabaseAdminUrl, type TestDatabase } from '@nexus/db/testing';
import {
  DEV_USERS,
  energySummarySchema,
  equipmentSummarySchema,
  projectAssetPageSchema,
  type ProjectAssetItem,
} from '@nexus/shared';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createAppModule } from '../src/app.module.js';
import { configureApp } from '../src/common/http/configure-app.js';
import { applySecurity, createHttpAdapter } from '../src/common/http/security.js';
import { APP_CONFIG, loadConfig } from '../src/config/env.js';

const sample = (n: number): string =>
  `00000000-0000-4000-8000-00000000e0${String(n).padStart(2, '0')}`;
const P1 = sample(1); // project manager: yes; site user: no; viewer: no
const P2 = sample(2); // project manager: yes; site user: yes
const P5 = sample(5); // project manager: no; site user: yes
const NO_SUCH = '99999999-0000-4000-8000-000000000001';
/** privacy.location_reviewed_category_ids in these tests (Q71): 12 is shown, 67 is reviewed but withheld. */
const REVIEWED = ['12', '67', '18'];

interface NewAsset {
  project: string;
  type?: string | null;
  kind?: 'physical' | 'site_metric';
  name: string;
  status?: string;
  /** Age of the newest packet in seconds; undefined = no packet at all. */
  ageSeconds?: number;
  values?: Record<string, unknown>;
  sourceTypeName?: string;
  sourceTypeId?: string | null;
  location?: [number, number];
  retired?: boolean;
}

describe.skipIf(testDatabaseAdminUrl === undefined)(
  'project live summary APIs on PostgreSQL',
  () => {
    let testDb: TestDatabase;
    let admin: pg.Client;
    let app: NestFastifyApplication;
    const tokens: Record<string, string> = {};
    let counter = 0;

    const get = (url: string, user = 'admin') =>
      app.inject({ method: 'GET', url, headers: { authorization: `Bearer ${tokens[user]}` } });

    async function setSetting(key: string, value: unknown): Promise<void> {
      await admin.query(
        `INSERT INTO core.setting (key, value) VALUES ($1, $2::jsonb)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
        [key, JSON.stringify(value)],
      );
    }
    async function deleteSetting(key: string): Promise<void> {
      await admin.query('DELETE FROM core.setting WHERE key = $1', [key]);
    }

    async function addAsset(a: NewAsset): Promise<string> {
      const n = ++counter;
      const { rows } = await admin.query<{ id: string }>(
        `INSERT INTO core.asset (project_id, asset_type_id, kind, name, source_system, external_id,
                               source_type_name, source_type_id, retired_at)
       VALUES ($1, (SELECT id FROM core.asset_type WHERE code = $2), $3, $4, 'sample', $5, $6, $7,
               CASE WHEN $8::boolean THEN now() END)
       RETURNING id`,
        [
          a.project,
          a.type ?? null,
          a.kind ?? 'physical',
          a.name,
          `ext-${n}`,
          a.sourceTypeName ?? null,
          a.sourceTypeId ?? null,
          a.retired ?? false,
        ],
      );
      const id = (rows[0] as { id: string }).id;
      if (a.status !== undefined) {
        await admin.query(
          `INSERT INTO telemetry.asset_status_current (asset_id, source_value, since, observed_at)
         VALUES ($1, $2, now() - interval '1 hour', now() - interval '1 hour')`,
          [id, a.status],
        );
      }
      if (a.ageSeconds !== undefined) {
        await admin.query(
          `INSERT INTO telemetry.latest_packet (asset_id, ts, values)
         VALUES ($1, now() - make_interval(secs => $2::double precision), $3::jsonb)`,
          [id, a.ageSeconds, JSON.stringify(a.values ?? {})],
        );
      }
      if (a.location) {
        await admin.query(
          `INSERT INTO telemetry.asset_location_current (asset_id, latitude, longitude, observed_at)
         VALUES ($1, $2, $3, now())`,
          [id, a.location[0], a.location[1]],
        );
      }
      return id;
    }

    beforeAll(async () => {
      testDb = await createTestDatabase({ seed: true });
      admin = new pg.Client({ connectionString: testDb.adminUrl });
      await admin.connect();
      await admin.query(
        `INSERT INTO telemetry.status_map (source_system, source_value, display_status) VALUES
         ('sample', 'Running', 'running'), ('sample', 'Idle', 'idle'), ('sample', 'Off', 'off')`,
      );
      await admin.query(
        `INSERT INTO telemetry.parameter (source_system, source_type_name, key, display_name, unit, category)
       VALUES ('sample', 'DGX', 'kw', 'Active power', 'kW', 'energy_cat'),
              ('sample', 'DGX', 'hz', 'Frequency', 'Hz', 'electrical'),
              ('sample', 'DGX', 'kwh', 'Energy', 'kWh', 'energy_cat'),
              ('sample', 'DGX', 'secret_kw', 'Hidden', 'kW', 'energy_cat'),
              ('sample', 'SITE', 'solar_total', 'Solar total', 'kW', NULL)`,
      );
      await admin.query(`UPDATE telemetry.parameter SET is_hidden = true WHERE key = 'secret_kw'`);
      await setSetting('privacy.location_withheld_category_ids', ['67', '132', '98']);
      // Q71: only reviewed categories show a position; 12 is shown, 67 is reviewed but withheld.
      await setSetting('privacy.location_reviewed_category_ids', REVIEWED);

      // Project 1: hand-seeded equipment.
      await addAsset({
        project: P1,
        type: 'tower_crane',
        name: 'Crane fresh',
        status: 'Running',
        ageSeconds: 10,
      });
      await addAsset({
        project: P1,
        type: 'tower_crane',
        name: 'Crane edge ok',
        status: 'Running',
        ageSeconds: 260,
      });
      await addAsset({
        project: P1,
        type: 'tower_crane',
        name: 'Crane stale',
        status: 'Idle',
        ageSeconds: 340,
      });
      await addAsset({
        project: P1,
        type: 'hoist',
        name: 'Hoist unmapped',
        status: 'Weird Label',
        ageSeconds: 86_360,
      });
      await addAsset({
        project: P1,
        type: 'hoist',
        name: 'Hoist offline',
        status: 'Off',
        ageSeconds: 86_440,
      });
      await addAsset({ project: P1, type: 'forklift', name: 'Forklift nodata' });
      await addAsset({
        project: P1,
        type: null,
        name: 'Untyped',
        status: 'Running',
        ageSeconds: 5,
      });
      await addAsset({
        project: P1,
        type: 'hoist',
        name: 'Hoist retired',
        status: 'Running',
        ageSeconds: 5,
        retired: true,
      });
      await addAsset({
        project: P1,
        type: 'diesel_generator',
        name: 'DG 1',
        status: 'Running',
        ageSeconds: 5,
        sourceTypeName: 'DGX',
        values: { kw: 12.5, hz: 50, kwh: 0, secret_kw: 3, note: 'x', obj: { a: 1 } },
      });
      await addAsset({
        project: P1,
        type: 'diesel_generator',
        name: 'DG 2 nodata',
        sourceTypeName: 'DGX',
      });
      await addAsset({
        project: P1,
        kind: 'site_metric',
        name: 'Site solar',
        sourceTypeName: 'SITE',
        ageSeconds: 20,
        values: { solar_total: 42.5, other: 7 },
      });
      // Locations: shown, withheld category, unknown category (fail closed).
      await addAsset({
        project: P1,
        type: 'tower_crane',
        name: 'Loc crane',
        sourceTypeId: '12',
        ageSeconds: 5,
        location: [25.1, 55.2],
      });
      await addAsset({
        project: P1,
        type: 'truck',
        name: 'Loc truck',
        sourceTypeId: '67',
        ageSeconds: 5,
        location: [25.2, 55.3],
      });
      await addAsset({
        project: P1,
        type: 'forklift',
        name: 'Loc unknown cat',
        sourceTypeId: null,
        location: [25.3, 55.4],
      });
      // Another project's asset must never leak into P1.
      await addAsset({
        project: P2,
        type: 'tower_crane',
        name: 'Other project crane',
        status: 'Running',
        ageSeconds: 5,
      });
      await admin.query('ANALYZE');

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
      for (const u of DEV_USERS) {
        const res = await app.inject({
          method: 'POST',
          url: '/v1/dev/token',
          payload: { user: u.key },
        });
        tokens[u.key] = res.json<{ accessToken: string }>().accessToken;
      }
    }, 120_000);
    afterAll(async () => {
      await app?.close();
      await admin?.end();
      await testDb?.drop();
    });

    describe('GET /projects/{id}/equipment/summary', () => {
      it('counts physical non-energy assets by type and DATOMS status, as stored', async () => {
        const res = await get(`/v1/projects/${P1}/equipment/summary`);
        expect(res.statusCode, res.body).toBe(200);
        const s = equipmentSummarySchema.parse(res.json());
        // 3 cranes + 2 hoists + 1 forklift + untyped + loc crane + loc truck + loc forklift; no DG, no site metric, no retired.
        expect(s.total).toBe(10);
        const types = Object.fromEntries(s.byType.map((t) => [t.assetType ?? 'none', t]));
        expect(types['tower_crane']?.count).toBe(4);
        expect(types['hoist']?.count).toBe(2);
        expect(types['forklift']?.count).toBe(2);
        expect(types['truck']?.count).toBe(1);
        expect(types['none']?.count).toBe(1);
        expect(types['diesel_generator']).toBeUndefined();
        expect(types['hoist']?.byStatus).toEqual([
          { sourceValue: 'Off', display: 'off', count: 1 },
          { sourceValue: 'Weird Label', display: 'unknown', count: 1 },
        ]);
        // Crane statuses: unmapped labels stay as stored; "no status" is its own unknown entry.
        expect(s.byStatus).toContainEqual({ sourceValue: 'Idle', display: 'idle', count: 1 });
        expect(s.byStatus).toContainEqual({
          sourceValue: 'Weird Label',
          display: 'unknown',
          count: 1,
        });
        expect(s.byStatus).toContainEqual({ sourceValue: null, display: 'unknown', count: 4 });
        expect(s.byStatus.reduce((t, e) => t + e.count, 0)).toBe(s.total);
      });

      it('labels stale after 300 s and offline after 24 h, at the boundaries, and never as a status', async () => {
        const s = equipmentSummarySchema.parse(
          (await get(`/v1/projects/${P1}/equipment/summary`)).json(),
        );
        expect(s.thresholds).toEqual({ staleAfterSeconds: 300, offlineAfterSeconds: 86_400 });
        // Stale (older than 300 s): crane 340 s, hoist 86360 s, hoist 86440 s. 260 s is not stale.
        expect(s.freshness.stale).toBe(3);
        // Offline (older than 86400 s): only the 86440 s hoist.
        expect(s.freshness.offline).toBe(1);
        const crane = s.byType.find((t) => t.assetType === 'tower_crane');
        expect(crane?.freshness.stale).toBe(1);
        expect(crane?.freshness.offline).toBe(0);
        const hoist = s.byType.find((t) => t.assetType === 'hoist');
        expect(hoist?.freshness).toMatchObject({ stale: 2, offline: 1, noData: 0 });
        // The offline hoist keeps its DATOMS status.
        expect(hoist?.byStatus.map((e) => e.sourceValue)).toContain('Off');
      });

      it('never zero-fills: no packet means null time and a noData count, not stale or offline', async () => {
        const s = equipmentSummarySchema.parse(
          (await get(`/v1/projects/${P1}/equipment/summary`)).json(),
        );
        const forklift = s.byType.find((t) => t.assetType === 'forklift');
        expect(forklift?.freshness.noData).toBe(2);
        expect(s.freshness.newestPacketAt).not.toBeNull();
        // A project with no assets at all: empty lists, null newest time.
        const empty = equipmentSummarySchema.parse(
          (await get(`/v1/projects/${sample(3)}/equipment/summary`)).json(),
        );
        expect(empty).toMatchObject({
          total: 0,
          byType: [],
          byStatus: [],
          freshness: { newestPacketAt: null, noData: 0, stale: 0, offline: 0 },
        });
      });

      it('does not count another project', async () => {
        const s = equipmentSummarySchema.parse(
          (await get(`/v1/projects/${P2}/equipment/summary`)).json(),
        );
        expect(s.total).toBe(1);
      });

      it('uses the settings, with a floor of twice the type poll interval', async () => {
        await setSetting('display.stale_after_seconds', 100);
        await admin.query(
          `UPDATE core.asset_type SET poll_interval_seconds = 200 WHERE code = 'tower_crane'`,
        );
        try {
          const s = equipmentSummarySchema.parse(
            (await get(`/v1/projects/${P1}/equipment/summary`)).json(),
          );
          // Cranes: floor 400 s, so 260 s and 340 s are not stale; hoists (60 s default): stale after 120 s.
          expect(s.byType.find((t) => t.assetType === 'tower_crane')?.freshness.stale).toBe(0);
          expect(s.thresholds.staleAfterSeconds).toBe(100);
        } finally {
          await setSetting('display.stale_after_seconds', 300);
          await admin.query(
            `UPDATE core.asset_type SET poll_interval_seconds = NULL WHERE code = 'tower_crane'`,
          );
        }
      });

      it('takes the offline limit from display.offline_after_seconds when it is set', async () => {
        await setSetting('display.offline_after_seconds', 600);
        try {
          const s = equipmentSummarySchema.parse(
            (await get(`/v1/projects/${P1}/equipment/summary`)).json(),
          );
          expect(s.thresholds.offlineAfterSeconds).toBe(600);
          expect(s.freshness.offline).toBe(2);
        } finally {
          await deleteSetting('display.offline_after_seconds');
        }
      });

      it('uses the defaults for an invalid stale setting', async () => {
        await setSetting('display.stale_after_seconds', 'soon');
        try {
          const s = equipmentSummarySchema.parse(
            (await get(`/v1/projects/${P1}/equipment/summary`)).json(),
          );
          expect(s.thresholds.staleAfterSeconds).toBe(300);
        } finally {
          await setSetting('display.stale_after_seconds', 300);
        }
      });
    });

    describe('GET /projects/{id}/energy/summary', () => {
      it('lists energy equipment by status and returns no values until a category is configured', async () => {
        await deleteSetting('display.energy_parameter_category');
        const s = energySummarySchema.parse(
          (await get(`/v1/projects/${P1}/energy/summary`)).json(),
        );
        expect(s.equipment.total).toBe(2);
        expect(s.equipment.byType.map((t) => t.assetType)).toEqual(['diesel_generator']);
        expect(s.equipment.byStatus).toEqual([
          { sourceValue: 'Running', display: 'running', count: 1 },
          { sourceValue: null, display: 'unknown', count: 1 },
        ]);
        expect(s.parameterCategories).toEqual([]);
        expect(s.assets.map((a) => a.values)).toEqual([[], []]);
      });

      it('returns the values of the admin-flagged parameter category with metadata, exactly as reported', async () => {
        await setSetting('display.energy_parameter_category', 'energy_cat');
        try {
          const s = energySummarySchema.parse(
            (await get(`/v1/projects/${P1}/energy/summary`)).json(),
          );
          expect(s.parameterCategories).toEqual(['energy_cat']);
          const dg1 = s.assets.find((a) => a.name === 'DG 1');
          expect(dg1?.statusSourceValue).toBe('Running');
          expect(dg1?.ts).not.toBeNull();
          // hz is another category, secret_kw is hidden, note/obj are not parameters of that category.
          // kwh is a reported 0 and stays 0: a reported value is shown as reported.
          expect(dg1?.values).toEqual([
            {
              key: 'kw',
              displayName: 'Active power',
              unit: 'kW',
              displayFormat: null,
              energyRole: null,
              value: 12.5,
            },
            {
              key: 'kwh',
              displayName: 'Energy',
              unit: 'kWh',
              displayFormat: null,
              energyRole: null,
              value: 0,
            },
          ]);
          // A row written without values_ts (this fixture) holds the values of `ts` (Q93).
          expect(dg1?.valuesTs).toBe(dg1?.ts);
          // An asset with no packet has no values and no time: nothing is filled in.
          const dg2 = s.assets.find((a) => a.name === 'DG 2 nodata');
          expect(dg2).toMatchObject({
            values: [],
            ts: null,
            receivedAt: null,
            valuesTs: null,
            stale: false,
            offline: false,
          });
        } finally {
          await deleteSetting('display.energy_parameter_category');
        }
      });

      it('returns site-level records (site_metric) with their values and no derived total', async () => {
        const s = energySummarySchema.parse(
          (await get(`/v1/projects/${P1}/energy/summary`)).json(),
        );
        expect(s.siteMetrics).toHaveLength(1);
        const site = s.siteMetrics[0];
        expect(site?.name).toBe('Site solar');
        expect([...(site?.values ?? [])].sort((a, b) => a.key.localeCompare(b.key))).toEqual([
          {
            key: 'other',
            displayName: null,
            unit: null,
            displayFormat: null,
            energyRole: null,
            value: 7,
          },
          {
            key: 'solar_total',
            displayName: 'Solar total',
            unit: 'kW',
            displayFormat: null,
            energyRole: null,
            value: 42.5,
          },
        ]);
        // The site metric is not counted as equipment anywhere.
        const eq = equipmentSummarySchema.parse(
          (await get(`/v1/projects/${P1}/equipment/summary`)).json(),
        );
        expect(eq.total).toBe(10);
      });

      it('Q93: assets and site metrics return the time of their values next to last seen', async () => {
        await setSetting('display.energy_parameter_category', 'energy_cat');
        // The live poll after an empty reading: ts (last seen) moved, values and values_ts stayed.
        await admin.query(
          `UPDATE telemetry.latest_packet lp SET values_ts = lp.ts - interval '7 minutes'
             FROM core.asset a WHERE a.id = lp.asset_id AND a.name IN ('DG 1', 'Site solar')`,
        );
        try {
          const s = energySummarySchema.parse(
            (await get(`/v1/projects/${P1}/energy/summary`)).json(),
          );
          for (const item of [s.assets.find((a) => a.name === 'DG 1'), s.siteMetrics[0]]) {
            expect(item?.values.length).toBeGreaterThan(0);
            expect(Date.parse(item?.ts as string) - Date.parse(item?.valuesTs as string)).toBe(
              7 * 60_000,
            );
            expect(item).toMatchObject({ stale: false, offline: false });
          }
        } finally {
          await admin.query(
            `UPDATE telemetry.latest_packet lp SET values_ts = NULL
               FROM core.asset a WHERE a.id = lp.asset_id AND a.name IN ('DG 1', 'Site solar')`,
          );
          await deleteSetting('display.energy_parameter_category');
        }
      });

      it('Q93 M1: values read before the asset moved into this project are not returned; last seen is', async () => {
        await setSetting('display.energy_parameter_category', 'energy_cat');
        const id = (
          await admin.query<{ id: string }>(
            `SELECT id FROM core.asset WHERE name = 'DG 1' AND project_id = $1`,
            [P1],
          )
        ).rows[0]!.id;
        const saved = (
          await admin.query<{ project_id: string; valid_from: Date; valid_to: Date | null }>(
            `SELECT project_id, valid_from, valid_to FROM core.asset_project_period WHERE asset_id = $1`,
            [id],
          )
        ).rows;
        const setPeriods = async (
          rows: { project_id: string; valid_from: Date | string; valid_to: Date | string | null }[],
        ) => {
          await admin.query('DELETE FROM core.asset_project_period WHERE asset_id = $1', [id]);
          for (const r of rows) {
            await admin.query(
              `INSERT INTO core.asset_project_period (asset_id, project_id, valid_from, valid_to) VALUES ($1, $2, $3, $4)`,
              [id, r.project_id, r.valid_from, r.valid_to],
            );
          }
        };
        const moved = new Date(Date.now() - 3_600_000).toISOString(); // P5, then P1 since an hour ago
        await setPeriods([
          { project_id: P5, valid_from: '2026-01-01T00:00:00Z', valid_to: moved },
          { project_id: P1, valid_from: moved, valid_to: null },
        ]);
        const dg1 = async () => {
          const s = energySummarySchema.parse(
            (await get(`/v1/projects/${P1}/energy/summary`)).json(),
          );
          const page = (await get(`/v1/projects/${P1}/energy/assets`)).json<{
            items: {
              name: string;
              valuesTs?: string | null;
              ts: string | null;
              values: unknown[];
            }[];
          }>();
          return [
            s.assets.find((a) => a.name === 'DG 1'),
            page.items.find((a) => a.name === 'DG 1'),
          ];
        };
        try {
          // Values read in P5 two hours ago; only empty readings since (ts is recent).
          await admin.query(
            `UPDATE telemetry.latest_packet SET values_ts = now() - interval '2 hours' WHERE asset_id = $1`,
            [id],
          );
          for (const item of await dg1()) {
            expect(item?.ts).not.toBeNull();
            expect(item).toMatchObject({ valuesTs: null, values: [] });
          }
          // A real reading after the move shows normally.
          await admin.query(
            `UPDATE telemetry.latest_packet SET values_ts = now() - interval '10 minutes' WHERE asset_id = $1`,
            [id],
          );
          for (const item of await dg1()) {
            expect(item?.valuesTs).not.toBeNull();
            expect(item?.values.length).toBeGreaterThan(0);
          }
        } finally {
          await admin.query(
            `UPDATE telemetry.latest_packet SET values_ts = NULL WHERE asset_id = $1`,
            [id],
          );
          await setPeriods(saved);
          await deleteSetting('display.energy_parameter_category');
        }
      });

      it('a project with no energy data returns empty lists', async () => {
        const s = energySummarySchema.parse(
          (await get(`/v1/projects/${sample(3)}/energy/summary`)).json(),
        );
        expect(s).toMatchObject({
          equipment: { total: 0, byType: [], byStatus: [], freshness: { newestPacketAt: null } },
          assets: [],
          siteMetrics: [],
        });
      });
    });

    describe('GET /projects/{id}/assets', () => {
      const list = async (query = '', user = 'admin') => {
        const res = await get(`/v1/projects/${P1}/assets${query}`, user);
        expect(res.statusCode, res.body).toBe(200);
        return projectAssetPageSchema.parse(res.json());
      };
      const byName = (items: ProjectAssetItem[], name: string) =>
        items.find((i) => i.name === name);

      it('lists physical, non-retired assets with status, last packet time and freshness, no values', async () => {
        const page = await list('?limit=500');
        // 10 equipment + 2 DGs; no site metric, no retired asset, nothing of another project.
        expect(page.items).toHaveLength(12);
        expect(page.items.map((i) => i.name)).not.toContain('Site solar');
        expect(page.items.map((i) => i.name)).not.toContain('Hoist retired');
        expect(page.items.map((i) => i.name)).not.toContain('Other project crane');
        expect(page.items.every((i) => !('latestValues' in i))).toBe(true);
        const stale = byName(page.items, 'Crane stale');
        expect(stale).toMatchObject({
          assetType: 'tower_crane',
          category: 'equipment',
          statusSourceValue: 'Idle',
          statusDisplay: 'idle',
          stale: true,
          offline: false,
        });
        expect(stale?.lastPacketAt).not.toBeNull();
        // `icon` is core.asset_type.icon as stored (data, never hard-coded); null without a type.
        const icons = new Map(
          (
            await admin.query<{ code: string; icon: string }>(
              'SELECT code, icon FROM core.asset_type',
            )
          ).rows.map((r) => [r.code, r.icon]),
        );
        for (const i of page.items) {
          expect(i.icon, i.name).toBe(i.assetType === null ? null : icons.get(i.assetType));
        }
        expect(stale?.icon).toBe(icons.get('tower_crane'));
        expect(byName(page.items, 'Hoist offline')).toMatchObject({ stale: true, offline: true });
        expect(byName(page.items, 'Hoist unmapped')).toMatchObject({
          statusSourceValue: 'Weird Label',
          statusDisplay: 'unknown',
          stale: true,
          offline: false,
        });
        expect(byName(page.items, 'Forklift nodata')).toMatchObject({
          statusSourceValue: null,
          statusDisplay: 'unknown',
          statusSince: null,
          lastPacketAt: null,
          stale: false,
          offline: false,
        });
      });

      it('withholds positions of withheld and unknown categories, even when stored', async () => {
        const page = await list('?limit=500');
        expect(byName(page.items, 'Loc crane')).toMatchObject({ latitude: 25.1, longitude: 55.2 });
        expect(byName(page.items, 'Loc crane')?.locationAt).not.toBeNull();
        expect(byName(page.items, 'Loc truck')).toMatchObject({
          latitude: null,
          longitude: null,
          locationAt: null,
        });
        expect(byName(page.items, 'Loc unknown cat')).toMatchObject({
          latitude: null,
          longitude: null,
        });
        expect(byName(page.items, 'Crane fresh')).toMatchObject({
          latitude: null,
          longitude: null,
        });
      });

      it('withholds a category as soon as the setting names it, and every position if the setting is missing', async () => {
        await setSetting('privacy.location_withheld_category_ids', ['12']);
        try {
          const page = await list('?limit=500');
          expect(byName(page.items, 'Loc crane')).toMatchObject({
            latitude: null,
            longitude: null,
          });
          // Truck (67) is no longer listed, so its stored position is shown; unknown category is still withheld.
          expect(byName(page.items, 'Loc truck')).toMatchObject({ latitude: 25.2 });
          expect(byName(page.items, 'Loc unknown cat')?.latitude).toBeNull();
          await setSetting('privacy.location_withheld_category_ids', []);
          const open = await list('?limit=500');
          // Q71 (hide until reviewed): nothing withheld still shows only reviewed categories.
          expect(byName(open.items, 'Loc unknown cat')).toMatchObject({
            latitude: null,
            longitude: null,
          });
          expect(byName(open.items, 'Loc truck')).toMatchObject({ latitude: 25.2 });
          await deleteSetting('privacy.location_withheld_category_ids');
          const closed = await list('?limit=500');
          expect(closed.items.every((i) => i.latitude === null && i.longitude === null)).toBe(true);
        } finally {
          await setSetting('privacy.location_withheld_category_ids', ['67', '132', '98']);
        }
      });

      it('Q71: shows only reviewed categories, and nothing when the reviewed list is missing or invalid', async () => {
        try {
          await setSetting('privacy.location_reviewed_category_ids', ['18']);
          const page = await list('?limit=500');
          // 12 is not reviewed any more: its stored position is no longer returned.
          expect(byName(page.items, 'Loc crane')).toMatchObject({
            latitude: null,
            longitude: null,
          });
          for (const broken of [undefined, 'all', ['12', '']] as const) {
            if (broken === undefined) await deleteSetting('privacy.location_reviewed_category_ids');
            else await setSetting('privacy.location_reviewed_category_ids', broken);
            const closed = await list('?limit=500');
            expect(
              closed.items.every((i) => i.latitude === null && i.longitude === null),
              JSON.stringify(broken),
            ).toBe(true);
          }
        } finally {
          await setSetting('privacy.location_reviewed_category_ids', REVIEWED);
        }
        expect(byName((await list('?limit=500')).items, 'Loc crane')?.latitude).not.toBeNull();
      });

      it('filters by type, category, status and name, and pages by cursor without gaps', async () => {
        expect((await list('?type=hoist')).items).toHaveLength(2);
        expect((await list('?category=energy')).items.map((i) => i.name).sort()).toEqual([
          'DG 1',
          'DG 2 nodata',
        ]);
        expect((await list('?status=Weird%20Label')).items.map((i) => i.name)).toEqual([
          'Hoist unmapped',
        ]);
        expect((await list('?q=crane')).items.length).toBeGreaterThanOrEqual(4);
        expect((await list('?q=%25')).items).toHaveLength(0);
        const seen: string[] = [];
        let cursor: string | null = null;
        for (let i = 0; i < 20; i++) {
          const page: Awaited<ReturnType<typeof list>> = await list(
            `?limit=5${cursor ? `&cursor=${cursor}` : ''}`,
          );
          seen.push(...page.items.map((x) => x.id));
          cursor = page.nextCursor;
          if (!cursor) break;
        }
        expect(seen).toHaveLength(12);
        expect(new Set(seen).size).toBe(12);
      });

      it('rejects a malformed cursor and a bad limit with 422', async () => {
        expect((await get(`/v1/projects/${P1}/assets?cursor=zzz`)).statusCode).toBe(422);
        expect((await get(`/v1/projects/${P1}/assets?limit=0`)).statusCode).toBe(422);
      });
    });

    describe('location keys in the energy summary (Q55)', () => {
      const P6 = sample(6);
      const POS = ['lat', 'long', 'Latitude', 'GPS_LNG'];
      const keysOf = (values: { key: string }[]): string[] => values.map((v) => v.key).sort();

      beforeAll(async () => {
        await admin.query(
          `INSERT INTO telemetry.parameter (source_system, source_type_name, key, display_name, unit, category)
         VALUES ('sample', 'DGX', 'lat', 'Latitude', NULL, 'energy_cat')
         ON CONFLICT DO NOTHING`,
        );
        const position = { solar_total: 1.5, lat: 25.1, long: 55.2, Latitude: 25.1, GPS_LNG: 55.2 };
        await addAsset({
          project: P6,
          kind: 'site_metric',
          name: 'S withheld',
          sourceTypeName: 'SITE',
          sourceTypeId: '67',
          ageSeconds: 5,
          values: position,
        });
        await addAsset({
          project: P6,
          kind: 'site_metric',
          name: 'S unknown cat',
          sourceTypeName: 'SITE',
          sourceTypeId: null,
          ageSeconds: 5,
          values: position,
        });
        await addAsset({
          project: P6,
          kind: 'site_metric',
          name: 'S shown',
          sourceTypeName: 'SITE',
          sourceTypeId: '12',
          ageSeconds: 5,
          values: position,
        });
        const dg = { kw: 3, lat: 25.1 };
        await addAsset({
          project: P6,
          type: 'diesel_generator',
          name: 'DG withheld',
          sourceTypeName: 'DGX',
          sourceTypeId: '67',
          ageSeconds: 5,
          values: dg,
        });
        await addAsset({
          project: P6,
          type: 'diesel_generator',
          name: 'DG shown',
          sourceTypeName: 'DGX',
          sourceTypeId: '12',
          ageSeconds: 5,
          values: dg,
        });
        await setSetting('display.energy_parameter_category', 'energy_cat');
      });
      afterAll(async () => {
        await deleteSetting('display.energy_parameter_category');
      });

      it('a withheld or unknown-category site metric returns no position keys', async () => {
        const s = energySummarySchema.parse(
          (await get(`/v1/projects/${P6}/energy/summary`)).json(),
        );
        const site = (name: string) => s.siteMetrics.find((m) => m.name === name);
        expect(keysOf(site('S withheld')?.values ?? [])).toEqual(['solar_total']);
        expect(keysOf(site('S unknown cat')?.values ?? [])).toEqual(['solar_total']);
        // Nothing withheld for this category: the values come as reported.
        expect(keysOf(site('S shown')?.values ?? [])).toEqual([...POS, 'solar_total'].sort());
      });

      it('an energy asset whose lat parameter is in an energy category returns no position when withheld', async () => {
        const s = energySummarySchema.parse(
          (await get(`/v1/projects/${P6}/energy/summary`)).json(),
        );
        const dg = (name: string) => s.assets.find((a) => a.name === name);
        expect(keysOf(dg('DG withheld')?.values ?? [])).toEqual(['kw']);
        expect(keysOf(dg('DG shown')?.values ?? [])).toEqual(['kw', 'lat']);
        const paged = await get(`/v1/projects/${P6}/energy/assets`);
        const items = paged.json<{ items: { name: string; values: { key: string }[] }[] }>().items;
        expect(keysOf(items.find((a) => a.name === 'DG withheld')?.values ?? [])).toEqual(['kw']);
      });

      it('drops every position key when the privacy setting is unreadable', async () => {
        await deleteSetting('privacy.location_withheld_category_ids');
        try {
          const s = energySummarySchema.parse(
            (await get(`/v1/projects/${P6}/energy/summary`)).json(),
          );
          for (const a of [...s.assets, ...s.siteMetrics]) {
            expect(a.values.filter((v) => POS.includes(v.key))).toEqual([]);
          }
        } finally {
          await setSetting('privacy.location_withheld_category_ids', ['67', '132', '98']);
        }
      });
    });

    describe('limits of the energy summary and GET /energy/assets', () => {
      const P7 = sample(7);
      beforeAll(async () => {
        await admin.query(
          `INSERT INTO core.asset (project_id, asset_type_id, kind, name, source_system, external_id)
         SELECT $1, (SELECT id FROM core.asset_type WHERE code = 'diesel_generator'), 'physical',
                'DG ' || lpad(n::text, 4, '0'), 'sample', 'cap-dg-' || n
         FROM generate_series(1, 201) n`,
          [P7],
        );
        await admin.query(
          `INSERT INTO core.asset (project_id, kind, name, source_system, external_id)
         SELECT $1, 'site_metric', 'Site ' || lpad(n::text, 4, '0'), 'sample', 'cap-site-' || n
         FROM generate_series(1, 101) n`,
          [P7],
        );
      });

      it('caps assets at 200 and site metrics at 100 and says so', async () => {
        const s = energySummarySchema.parse(
          (await get(`/v1/projects/${P7}/energy/summary`)).json(),
        );
        expect(s.assets).toHaveLength(200);
        expect(s.assetsTruncated).toBe(true);
        expect(s.siteMetrics).toHaveLength(100);
        expect(s.siteMetricsTruncated).toBe(true);
        expect(s.equipment.total).toBe(201);
        // A project under the caps is not truncated.
        const small = energySummarySchema.parse(
          (await get(`/v1/projects/${P1}/energy/summary`)).json(),
        );
        expect(small.assetsTruncated).toBe(false);
        expect(small.siteMetricsTruncated).toBe(false);
      });

      it('pages through every energy asset, once each', async () => {
        const seen: string[] = [];
        let cursor: string | null = null;
        for (let i = 0; i < 10; i++) {
          const res = await get(
            `/v1/projects/${P7}/energy/assets?limit=100${cursor ? `&cursor=${cursor}` : ''}`,
          );
          expect(res.statusCode, res.body).toBe(200);
          const page = res.json<{ items: { assetId: string }[]; nextCursor: string | null }>();
          seen.push(...page.items.map((x) => x.assetId));
          cursor = page.nextCursor;
          if (!cursor) break;
        }
        expect(seen).toHaveLength(201);
        expect(new Set(seen).size).toBe(201);
      });

      it('a cursor from another project gives an empty page, never that project data', async () => {
        const first = (await get(`/v1/projects/${P7}/energy/assets?limit=1`)).json<{
          nextCursor: string;
        }>();
        const res = await get(`/v1/projects/${P1}/energy/assets?cursor=${first.nextCursor}`);
        expect(res.statusCode).toBe(200);
        expect(res.json<{ items: unknown[] }>().items).toEqual([]);
      });

      it('answers for a project the user was never granted (ADR 0024)', async () => {
        const res = await get(`/v1/projects/${P7}/energy/assets`, 'site_user');
        expect(res.statusCode).toBe(200);
        expect(res.body).toBe((await get(`/v1/projects/${P7}/energy/assets`, 'admin')).body);
      });
    });

    describe('setting bounds and the offline rule', () => {
      const thresholds = async () =>
        equipmentSummarySchema.parse((await get(`/v1/projects/${P1}/equipment/summary`)).json())
          .thresholds;

      it.each([
        ['stale below 60 s', 'display.stale_after_seconds', 30],
        ['stale above 30 days', 'display.stale_after_seconds', 2_592_001],
      ])('%s falls back to the defaults', async (_label, key, value) => {
        await setSetting(key, value);
        try {
          expect(await thresholds()).toEqual({
            staleAfterSeconds: 300,
            offlineAfterSeconds: 86_400,
          });
        } finally {
          await setSetting('display.stale_after_seconds', 300);
        }
      });

      it('offline not greater than stale, or above 365 days, falls back to the defaults', async () => {
        for (const value of [300, 100, 31_536_001]) {
          await setSetting('display.offline_after_seconds', value);
          try {
            expect(await thresholds()).toEqual({
              staleAfterSeconds: 300,
              offlineAfterSeconds: 86_400,
            });
          } finally {
            await deleteSetting('display.offline_after_seconds');
          }
        }
      });

      it('an out-of-range poll interval is ignored (60 s)', async () => {
        await setSetting('poll.interval_seconds', 5);
        try {
          const s = equipmentSummarySchema.parse(
            (await get(`/v1/projects/${P1}/equipment/summary`)).json(),
          );
          // With the 60 s default the floor is 120 s, below the 300 s stale limit: the 260 s crane is fresh.
          expect(s.byType.find((t) => t.assetType === 'tower_crane')?.freshness.stale).toBe(1);
        } finally {
          await setSetting('poll.interval_seconds', 60);
        }
      });

      it('offline always implies stale, even when a poll floor exceeds the offline limit', async () => {
        await admin.query(
          `UPDATE core.asset_type SET poll_interval_seconds = 50000 WHERE code = 'hoist'`,
        );
        try {
          const s = equipmentSummarySchema.parse(
            (await get(`/v1/projects/${P1}/equipment/summary`)).json(),
          );
          const hoist = s.byType.find((t) => t.assetType === 'hoist');
          // Floor 100000 s: a 86440 s old packet is not stale, so it is not offline either.
          expect(hoist?.freshness).toMatchObject({ stale: 0, offline: 0 });
          expect(s.freshness.offline).toBeLessThanOrEqual(s.freshness.stale);
        } finally {
          await admin.query(
            `UPDATE core.asset_type SET poll_interval_seconds = NULL WHERE code = 'hoist'`,
          );
        }
      });
    });

    describe('scope, authentication and permission', () => {
      const urls = (id: string): string[] => [
        `/v1/projects/${id}/equipment/summary`,
        `/v1/projects/${id}/energy/summary`,
        `/v1/projects/${id}/energy/assets`,
        `/v1/projects/${id}/assets`,
      ];

      it.each(urls(P1))('%s: 401 without a token', async (url) => {
        const res = await app.inject({ method: 'GET', url });
        expect(res.statusCode).toBe(401);
      });

      it.each(urls(P1))(
        '%s: 200 for a user who was never granted the project (ADR 0024)',
        async (url) => {
          for (const user of ['site_user', 'viewer']) {
            const res = await get(url, user);
            expect(res.statusCode, `${user} ${url}`).toBe(200);
          }
        },
      );

      it.each(urls(NO_SUCH))('%s: 404 for a project that does not exist', async (url) => {
        expect((await get(url)).statusCode).toBe(404);
      });

      it.each(urls('not-a-uuid'))('%s: 404 for an id that is not a UUID', async (url) => {
        expect((await get(url)).statusCode).toBe(404);
      });

      it.each(urls(P1))('%s: 200 for the roles the seed grants it or all projects', async (url) => {
        for (const user of ['admin', 'leadership', 'project_manager']) {
          expect((await get(url, user)).statusCode, `${user} ${url}`).toBe(200);
        }
      });

      it('a project granted to one role only is open to the others too (P5: the site user; ADR 0024)', async () => {
        for (const user of ['site_user', 'project_manager', 'viewer']) {
          expect((await get(`/v1/projects/${P5}/equipment/summary`, user)).statusCode, user).toBe(
            200,
          );
        }
      });

      it('a retired project is 404 for everyone', async () => {
        await admin.query('UPDATE core.project SET retired_at = now() WHERE id = $1', [sample(4)]);
        try {
          for (const url of urls(sample(4))) expect((await get(url)).statusCode).toBe(404);
        } finally {
          await admin.query('UPDATE core.project SET retired_at = NULL WHERE id = $1', [sample(4)]);
        }
      });

      it('answers with Cache-Control: no-store', async () => {
        const res = await get(`/v1/projects/${P1}/equipment/summary`);
        expect(res.headers['cache-control']).toBe('no-store');
      });
    });
  },
);
