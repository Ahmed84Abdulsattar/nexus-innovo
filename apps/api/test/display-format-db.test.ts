import { createTestDatabase, testDatabaseAdminUrl, type TestDatabase } from '@nexus/db/testing';
import {
  assetParametersResponseSchema,
  deviceCardSchema,
  energyAssetPageSchema,
  energySummarySchema,
  explorerResponseSchema,
  trendResponseSchema,
} from '@nexus/shared';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDbApp, type DbApp } from './helpers/db-app.js';
import { setAccessMode } from './helpers/per-project-access.js';

const P1 = '00000000-0000-4000-8000-00000000e001'; // project manager: yes; site user: no
const DUBAI_TIME_KEYS = [
  'fuel_filling_start_time',
  'fuel_filling_end_time',
  'fuel_drain_start_time',
  'fuel_drain_end_time',
];

/**
 * Q84 (Ahmed 2026-12-04): `telemetry.parameter.display_format` is a display hint held as data (migration 0017) and
 * every endpoint that returns parameter metadata returns it as `displayFormat`. The value itself never changes.
 */
describe.skipIf(testDatabaseAdminUrl === undefined)(
  'Q84 display_format (migration 0017) through the API',
  () => {
    let testDb: TestDatabase;
    let admin: pg.Client;
    let api: DbApp;
    let dg: string;
    let energy: string;

    const ok = async (url: string, user = 'admin') => {
      const res = await api.get(url, user);
      expect(res.statusCode, res.body.slice(0, 300)).toBe(200);
      return res.json<unknown>();
    };
    const post = (url: string, payload: unknown, user = 'admin') =>
      api.app.inject({
        method: 'POST',
        url,
        headers: { authorization: `Bearer ${api.tokens[user]}` },
        payload: payload as never,
      });

    beforeAll(async () => {
      testDb = await createTestDatabase({ seed: true });
      admin = new pg.Client({ connectionString: testDb.adminUrl });
      await admin.connect();
      api = await createDbApp(testDb.adminUrl);

      // A DATOMS DG Set in P1 whose latest packet holds the hinted keys (0 included) and an ordinary one.
      const { rows } = await admin.query<{ id: string }>(
        `INSERT INTO core.asset (project_id, asset_type_id, name, source_system, external_id, source_type_name)
         VALUES ($1, (SELECT id FROM core.asset_type WHERE code = 'diesel_generator'), 'DG time', 'datoms',
                 'df-1', 'DG Set')
         RETURNING id`,
        [P1],
      );
      dg = (rows[0] as { id: string }).id;
      await admin.query(
        `INSERT INTO telemetry.latest_packet (asset_id, ts, values) VALUES ($1, now() - interval '20 seconds', $2::jsonb)`,
        [
          dg,
          JSON.stringify({
            fuel_filling_start_time: 1760000000,
            fuel_filling_end_time: 0,
            fuel_drain_start_time: 1760000500,
            fuel_drain_end_time: 1760000900,
            calculated_idle_hour: 5400,
            watt: 12.5,
          }),
        ],
      );
      await admin.query(
        `INSERT INTO telemetry.asset_parameter (asset_id, parameter_id)
         SELECT $1, id FROM telemetry.parameter
          WHERE source_system = 'datoms' AND source_type_name = 'DG Set'
            AND key IN ('fuel_filling_start_time', 'calculated_idle_hour', 'watt')`,
        [dg],
      );

      // An energy asset of a test source whose energy-category parameter carries a hint (the energy endpoints only
      // return parameters of the energy category).
      await admin.query(
        `INSERT INTO telemetry.parameter (source_system, source_type_name, key, display_name, unit, category, display_format)
         VALUES ('sample', 'EnergyX', 'run_secs', 'Run time', 's', 'energy', 'duration_seconds'),
                ('sample', 'EnergyX', 'kw', 'Power', 'kW', 'energy', NULL)`,
      );
      const e = await admin.query<{ id: string }>(
        `INSERT INTO core.asset (project_id, asset_type_id, name, source_system, external_id, source_type_name)
         VALUES ($1, (SELECT id FROM core.asset_type WHERE code = 'diesel_generator'), 'Energy X', 'sample',
                 'df-2', 'EnergyX')
         RETURNING id`,
        [P1],
      );
      energy = (e.rows[0] as { id: string }).id;
      await admin.query(
        `INSERT INTO telemetry.latest_packet (asset_id, ts, values) VALUES ($1, now(), '{"run_secs": 7260, "kw": 3}'::jsonb)`,
        [energy],
      );
    }, 120_000);
    afterAll(async () => {
      await api?.app.close();
      await admin?.end();
      await testDb?.drop();
    });

    it('a fresh database holds exactly the five DG Set hints of the reference', async () => {
      const { rows } = await admin.query<{ t: string; k: string; f: string }>(
        `SELECT source_type_name AS t, key AS k, display_format AS f FROM telemetry.parameter
          WHERE source_system = 'datoms' AND display_format IS NOT NULL ORDER BY key`,
      );
      expect(rows).toEqual(
        [
          ...DUBAI_TIME_KEYS.map((k) => ({ t: 'DG Set', k, f: 'unix_seconds' })),
          { t: 'DG Set', k: 'calculated_idle_hour', f: 'duration_seconds' },
        ].sort((a, b) => a.k.localeCompare(b.k)),
      );
    });

    it('refuses an unknown hint (CHECK constraint)', async () => {
      await expect(
        admin.query(
          `UPDATE telemetry.parameter SET display_format = 'iso_date' WHERE key = 'calculated_idle_hour'`,
        ),
      ).rejects.toThrow(/parameter_display_format_chk/);
    });

    it('neither service role may set a hint, on update or on insert (security review M1)', async () => {
      for (const role of ['nexus_api', 'nexus_worker']) {
        for (const priv of ['UPDATE', 'INSERT']) {
          for (const col of ['display_format', 'energy_role']) {
            const { rows } = await admin.query<{ ok: boolean }>(
              `SELECT has_column_privilege($1, 'telemetry.parameter', $2, $3) AS ok`,
              [role, col, priv],
            );
            expect(rows[0]?.ok, `${role} ${priv} ${col}`).toBe(false);
          }
        }
      }
    });

    it('GET /assets/{id}: every latest value carries displayFormat; the value is unchanged (0 stays 0)', async () => {
      const card = deviceCardSchema.parse(await ok(`/v1/assets/${dg}`));
      const byKey = Object.fromEntries(card.latest.values.map((v) => [v.key, v]));
      expect(byKey['fuel_filling_start_time']).toMatchObject({
        value: 1760000000,
        displayFormat: 'unix_seconds',
        displayName: 'Fuel Filling Start Time',
      });
      expect(byKey['fuel_filling_end_time']).toMatchObject({
        value: 0,
        displayFormat: 'unix_seconds',
      });
      expect(byKey['calculated_idle_hour']).toMatchObject({
        value: 5400,
        displayFormat: 'duration_seconds',
        unit: 'Sec',
      });
      expect(byKey['watt']).toMatchObject({ value: 12.5, displayFormat: null });
      for (const v of card.latest.values) expect(v).toHaveProperty('displayFormat');
    });

    it('GET /assets/{id}/parameters returns displayFormat per parameter', async () => {
      const body = assetParametersResponseSchema.parse(await ok(`/v1/assets/${dg}/parameters`));
      const byKey = Object.fromEntries(body.items.map((p) => [p.key, p.displayFormat]));
      expect(byKey).toEqual({
        fuel_filling_start_time: 'unix_seconds',
        calculated_idle_hour: 'duration_seconds',
        watt: null,
      });
    });

    it('GET /assets/{id}/trend returns the displayFormat of the parameter', async () => {
      const t = trendResponseSchema.parse(
        await ok(`/v1/assets/${dg}/trend?parameter=calculated_idle_hour&range=day`),
      );
      expect(t.displayFormat).toBe('duration_seconds');
      const w = trendResponseSchema.parse(
        await ok(`/v1/assets/${dg}/trend?parameter=watt&range=day`),
      );
      expect(w.displayFormat).toBeNull();
    });

    it('POST /explorer/query returns displayFormat per series', async () => {
      const to = new Date();
      const from = new Date(to.getTime() - 3_600_000);
      const res = await post('/v1/explorer/query', {
        series: [
          { assetId: dg, parameter: 'fuel_drain_start_time' },
          { assetId: dg, parameter: 'watt' },
          { assetId: dg, parameter: 'not_in_dictionary' },
        ],
        from: from.toISOString(),
        to: to.toISOString(),
      });
      expect(res.statusCode, res.body.slice(0, 300)).toBe(200);
      const body = explorerResponseSchema.parse(res.json());
      expect(body.series.map((s) => s.displayFormat)).toEqual(['unix_seconds', null, null]);
    });

    it('the energy endpoints return displayFormat with every value', async () => {
      const summary = energySummarySchema.parse(await ok(`/v1/projects/${P1}/energy/summary`));
      const page = energyAssetPageSchema.parse(await ok(`/v1/projects/${P1}/energy/assets`));
      for (const list of [summary.assets, page.items]) {
        const asset = list.find((a) => a.assetId === energy);
        expect(asset?.values).toEqual([
          {
            key: 'kw',
            displayName: 'Power',
            unit: 'kW',
            displayFormat: null,
            energyRole: null,
            value: 3,
          },
          {
            key: 'run_secs',
            displayName: 'Run time',
            unit: 's',
            displayFormat: 'duration_seconds',
            energyRole: null,
            value: 7260,
          },
        ]);
      }
    });

    it('a user never granted the project: 200 where the role holds the permission (ADR 0024), else 403 without the metadata', async () => {
      // site_user holds asset.read, project.read and telemetry.history, but not explorer.use.
      for (const [url, status] of [
        [`/v1/assets/${dg}`, 200],
        [`/v1/assets/${dg}/parameters`, 403],
        [`/v1/assets/${dg}/trend?parameter=calculated_idle_hour&range=day`, 200],
        [`/v1/projects/${P1}/energy/summary`, 200],
        [`/v1/projects/${P1}/energy/assets`, 200],
      ] as const) {
        const res = await api.get(url, 'site_user');
        expect(res.statusCode, url).toBe(status);
        if (status === 403) expect(res.body).not.toContain('duration_seconds');
      }
      const now = Date.now();
      const res = await post(
        '/v1/explorer/query',
        {
          series: [{ assetId: dg, parameter: 'calculated_idle_hour' }],
          from: new Date(now - 3_600_000).toISOString(),
          to: new Date(now).toISOString(),
        },
        'site_user',
      );
      expect(res.statusCode).toBe(403);
      expect(res.body).not.toContain('duration_seconds');
    });

    // The scope rule on PostgreSQL, with the roles limited to their projects again by data (ADR 0024).
    describe('per-project access (the way back, ADR 0024)', () => {
      const LIMITED = ['site_user'];
      const getAs = (url: string, user: string) => api.get(url, user);
      beforeAll(() => setAccessMode(admin, 'per-project', getAs, LIMITED), 60_000);
      afterAll(() => setAccessMode(admin, 'open', getAs, LIMITED), 60_000);

      it('out of scope: every endpoint answers 404 (or 403 without the permission), never the metadata', async () => {
        for (const url of [
          `/v1/assets/${dg}`,
          `/v1/assets/${dg}/parameters`,
          `/v1/assets/${dg}/trend?parameter=calculated_idle_hour&range=day`,
          `/v1/projects/${P1}/energy/summary`,
          `/v1/projects/${P1}/energy/assets`,
        ]) {
          const res = await api.get(url, 'site_user');
          // site_user holds every key but explorer.use (the parameters list): 403 there, 404 everywhere else.
          expect(res.statusCode, url).toBe(url.endsWith('/parameters') ? 403 : 404);
          expect(res.body).not.toContain('duration_seconds');
        }
        const now = Date.now();
        const res = await post(
          '/v1/explorer/query',
          {
            series: [{ assetId: dg, parameter: 'calculated_idle_hour' }],
            from: new Date(now - 3_600_000).toISOString(),
            to: new Date(now).toISOString(),
          },
          'site_user',
        );
        expect([403, 404]).toContain(res.statusCode);
        expect(res.body).not.toContain('duration_seconds');
      });
    });
  },
);
