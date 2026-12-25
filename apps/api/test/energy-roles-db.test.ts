import { createTestDatabase, testDatabaseAdminUrl, type TestDatabase } from '@nexus/db/testing';
import {
  energyAssetPageSchema,
  energySummarySchema,
  type EnergyValues,
  type LiveValue,
} from '@nexus/shared';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDbApp, type DbApp } from './helpers/db-app.js';
import { setAccessMode } from './helpers/per-project-access.js';

const P1 = '00000000-0000-4000-8000-00000000e001'; // project manager: yes; site user: no

/** The four DATOMS categories of the approved energy list and their Nexus asset types (as migration 0010). */
const ASSET_TYPE: Record<string, string> = {
  'DG Set': 'diesel_generator',
  'AC Sub-Meter': 'mains',
  'Solar Inverter': 'solar',
  'Fuel Tank': 'fuel_tank',
};

/**
 * Q72 (Ahmed 2026-12-04): the energy chart roles are data, `telemetry.parameter.energy_role` (migration 0017), and the
 * energy endpoints return them as `energyRole` with every value, so the charts pick their series by role.
 */
describe.skipIf(testDatabaseAdminUrl === undefined)(
  'Q72 energy roles (migration 0017) through the API',
  () => {
    let testDb: TestDatabase;
    let admin: pg.Client;
    let api: DbApp;

    beforeAll(async () => {
      testDb = await createTestDatabase({ seed: true });
      admin = new pg.Client({ connectionString: testDb.adminUrl });
      await admin.connect();
      await admin.query(
        `INSERT INTO core.setting (key, value) VALUES ('display.energy_parameter_category', '"energy"')
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
      );
      api = await createDbApp(testDb.adminUrl);
      // One DATOMS asset per category; its packet holds every energy key of its category.
      for (const [category, type] of Object.entries(ASSET_TYPE)) {
        const { rows: keys } = await admin.query<{ key: string }>(
          `SELECT key FROM telemetry.parameter
            WHERE source_system = 'datoms' AND source_type_name = $1 AND category = 'energy'`,
          [category],
        );
        const values = Object.fromEntries(keys.map((k, i) => [k.key, i + 1]));
        const { rows } = await admin.query<{ id: string }>(
          `INSERT INTO core.asset (project_id, asset_type_id, name, source_system, external_id, source_type_name)
           VALUES ($1, (SELECT id FROM core.asset_type WHERE code = $2), $3, 'datoms', $4, $3)
           RETURNING id`,
          [P1, type, category, `er-${type}`],
        );
        await admin.query(
          `INSERT INTO telemetry.latest_packet (asset_id, ts, values) VALUES ($1, now(), $2::jsonb)`,
          [(rows[0] as { id: string }).id, JSON.stringify(values)],
        );
      }
    }, 120_000);
    afterAll(async () => {
      await api?.app.close();
      await admin?.end();
      await testDb?.drop();
    });

    /** `{ category: { key: role } }` for the values that carry a role. */
    const roles = (assets: EnergyValues[]): Record<string, Record<string, string>> =>
      Object.fromEntries(
        assets.map((a) => [
          a.name,
          Object.fromEntries(
            a.values
              .filter((v: LiveValue) => v.energyRole != null)
              .map((v) => [v.key, v.energyRole as string]),
          ),
        ]),
      );
    const EXPECTED = {
      'DG Set': { watt: 'load', mt_power: 'load' },
      'AC Sub-Meter': { mt_power: 'load' },
      'Solar Inverter': { inv_power: 'generation', sol_enrg: 'generation' },
      'Fuel Tank': {},
    };

    it('a fresh database tags exactly the R-25 load and generation keys, all of them energy parameters', async () => {
      const { rows } = await admin.query<{ t: string; k: string; r: string; c: string }>(
        `SELECT source_type_name AS t, key AS k, energy_role AS r, category AS c FROM telemetry.parameter
          WHERE energy_role IS NOT NULL ORDER BY 1, 2`,
      );
      expect(rows).toEqual([
        { t: 'AC Sub-Meter', k: 'mt_power', r: 'load', c: 'energy' },
        { t: 'DG Set', k: 'mt_power', r: 'load', c: 'energy' },
        { t: 'DG Set', k: 'watt', r: 'load', c: 'energy' },
        { t: 'Solar Inverter', k: 'inv_power', r: 'generation', c: 'energy' },
        { t: 'Solar Inverter', k: 'sol_enrg', r: 'generation', c: 'energy' },
      ]);
      await expect(
        admin.query(`UPDATE telemetry.parameter SET energy_role = 'solar' WHERE key = 'watt'`),
      ).rejects.toThrow(/parameter_energy_role_chk/);
      // Neither service role may set a role or a hint, on update or on insert (security review M1).
      for (const role of ['nexus_api', 'nexus_worker']) {
        for (const priv of ['UPDATE', 'INSERT']) {
          for (const col of ['energy_role', 'display_format']) {
            const r = await admin.query<{ ok: boolean }>(
              `SELECT has_column_privilege($1, 'telemetry.parameter', $2, $3) AS ok`,
              [role, col, priv],
            );
            expect(r.rows[0]?.ok, `${role} ${priv} ${col}`).toBe(false);
          }
        }
      }
    });

    it('GET /projects/{id}/energy/summary returns energyRole with every value', async () => {
      const res = await api.get(`/v1/projects/${P1}/energy/summary`);
      expect(res.statusCode, res.body.slice(0, 300)).toBe(200);
      const s = energySummarySchema.parse(res.json());
      expect(roles(s.assets)).toEqual(EXPECTED);
      for (const a of s.assets) for (const v of a.values) expect(v).toHaveProperty('energyRole');
      // The value itself is as reported.
      const dg = s.assets.find((a) => a.name === 'DG Set');
      expect(typeof dg?.values.find((v) => v.key === 'watt')?.value).toBe('number');
    });

    it('GET /projects/{id}/energy/assets returns the same roles', async () => {
      const res = await api.get(`/v1/projects/${P1}/energy/assets`);
      expect(res.statusCode, res.body.slice(0, 300)).toBe(200);
      expect(roles(energyAssetPageSchema.parse(res.json()).items)).toEqual(EXPECTED);
    });

    it('follows the data: a role moved in the dictionary moves in the response', async () => {
      await admin.query(
        `UPDATE telemetry.parameter SET energy_role = 'generation'
          WHERE source_system = 'datoms' AND source_type_name = 'Fuel Tank' AND key = 'fuel'`,
      );
      try {
        const res = await api.get(`/v1/projects/${P1}/energy/assets`);
        expect(roles(energyAssetPageSchema.parse(res.json()).items)['Fuel Tank']).toEqual({
          fuel: 'generation',
        });
      } finally {
        await admin.query(
          `UPDATE telemetry.parameter SET energy_role = NULL
            WHERE source_system = 'datoms' AND source_type_name = 'Fuel Tank' AND key = 'fuel'`,
        );
      }
    });

    it('a user who was never granted the project reads its energy data (ADR 0024); unsigned is 401', async () => {
      for (const url of [`/v1/projects/${P1}/energy/summary`, `/v1/projects/${P1}/energy/assets`]) {
        for (const user of ['site_user', 'viewer']) {
          const res = await api.get(url, user);
          expect(res.statusCode, `${user} ${url}`).toBe(200);
          expect(res.body, `${user} ${url}`).toBe((await api.get(url, 'admin')).body);
        }
        expect((await api.app.inject({ method: 'GET', url })).statusCode, url).toBe(401);
      }
    });

    // The scope rule on PostgreSQL, with the roles limited to their projects again by data (ADR 0024).
    describe('per-project access (the way back, ADR 0024)', () => {
      const LIMITED = ['site_user', 'viewer'];
      const getAs = (url: string, user: string) => api.get(url, user);
      beforeAll(() => setAccessMode(admin, 'per-project', getAs, LIMITED), 60_000);
      afterAll(() => setAccessMode(admin, 'open', getAs, LIMITED), 60_000);

      it('out of scope: 404, never a value or a role', async () => {
        for (const url of [
          `/v1/projects/${P1}/energy/summary`,
          `/v1/projects/${P1}/energy/assets`,
        ]) {
          expect((await api.get(url, 'admin')).body, url).toContain('energyRole');
          for (const user of LIMITED) {
            const res = await api.get(url, user);
            expect(res.statusCode, `${user} ${url}`).toBe(404);
            expect(res.body, `${user} ${url}`).not.toContain('energyRole');
          }
        }
      });
    });
  },
);
