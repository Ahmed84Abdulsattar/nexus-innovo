import { createTestDatabase, testDatabaseAdminUrl, type TestDatabase } from '@nexus/db/testing';
import {
  deviceCardSchema,
  equipmentPageSchema,
  isLocationKey,
  type Nameplate,
} from '@nexus/shared';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDbApp, type DbApp } from './helpers/db-app.js';
import { setAccessMode } from './helpers/per-project-access.js';

const P1 = '00000000-0000-4000-8000-00000000e001'; // project manager: yes; site user: no

/**
 * Q85 (Ahmed 2026-12-04): nameplate units from a per-(category, asset_info key) list seeded as data
 * (`core.nameplate_field`, migration 0017) and returned as `nameplate.units` and `nameplate.labels` by the equipment
 * list and the device card. A unit the asset reports itself (Solar Inverter `capacity_unit`) is returned as reported;
 * a key the reference gives no unit has none.
 */
describe.skipIf(testDatabaseAdminUrl === undefined)(
  'Q85 nameplate units (migration 0017) through the API',
  () => {
    let testDb: TestDatabase;
    let admin: pg.Client;
    let api: DbApp;
    let counter = 0;
    const ids: Record<string, string> = {};

    async function addAsset(
      name: string,
      category: string,
      info: Record<string, unknown>,
      sourceSystem = 'datoms',
    ): Promise<string> {
      const { rows } = await admin.query<{ id: string }>(
        `INSERT INTO core.asset (project_id, asset_type_id, name, source_system, external_id, source_type_name, asset_info)
         VALUES ($1, (SELECT id FROM core.asset_type WHERE code = 'generic'), $2, $3, $4, $5, $6::jsonb)
         RETURNING id`,
        [P1, name, sourceSystem, `np-${++counter}`, category, JSON.stringify(info)],
      );
      return (rows[0] as { id: string }).id;
    }

    const equipment = async (): Promise<Record<string, Nameplate>> => {
      const res = await api.get(`/v1/projects/${P1}/equipment?limit=100`);
      expect(res.statusCode, res.body.slice(0, 300)).toBe(200);
      const page = equipmentPageSchema.parse(res.json());
      return Object.fromEntries(page.items.map((i) => [i.name, i.nameplate]));
    };
    const card = async (id: string): Promise<Nameplate> => {
      const res = await api.get(`/v1/assets/${id}`);
      expect(res.statusCode, res.body.slice(0, 300)).toBe(200);
      return deviceCardSchema.parse(res.json()).nameplate;
    };

    beforeAll(async () => {
      testDb = await createTestDatabase({ seed: true });
      admin = new pg.Client({ connectionString: testDb.adminUrl });
      await admin.connect();
      api = await createDbApp(testDb.adminUrl);
      ids['dg'] = await addAsset('DG 650', 'DG Set', {
        make: 'cummins',
        kva: 650,
        capacity: 20000,
        battery_voltage: 24,
        engine_sl_no: 'E-1',
        phase: 'three',
      });
      ids['solar'] = await addAsset('Solar KVA', 'Solar Inverter', {
        capacity: 400,
        capacity_unit: 'KVA',
        rated_current: 12,
        system_capacity_kwp: 400,
      });
      ids['solarNoUnit'] = await addAsset('Solar no unit', 'Solar Inverter', {
        capacity: 400,
        capacity_unit: null,
      });
      ids['solarEmptyUnit'] = await addAsset('Solar empty unit', 'Solar Inverter', {
        capacity: 400,
        capacity_unit: '',
      });
      ids['tank'] = await addAsset('Tank', 'Fuel Tank', { capacity: 20000 });
      ids['meter'] = await addAsset('Meter', 'AC Sub-Meter', { max_current: 63 });
      ids['crane'] = await addAsset('Crane', 'Tower Crane', { kva: null, capacity: null });
      ids['otherSource'] = await addAsset('Other source DG', 'DG Set', { kva: 1 }, 'sample');
    }, 120_000);
    afterAll(async () => {
      await api?.app.close();
      await admin?.end();
      await testDb?.drop();
    });

    it('a fresh database holds the reference list, one unit source per row', async () => {
      const { rows } = await admin.query<{
        t: string;
        k: string;
        u: string | null;
        uk: string | null;
      }>(
        `SELECT source_type_name AS t, key AS k, unit AS u, unit_key AS uk FROM core.nameplate_field
          WHERE source_system = 'datoms' AND source_type_name IN ('DG Set', 'Fuel Tank', 'AC Sub-Meter', 'Solar Inverter')
          ORDER BY 1, 2`,
      );
      expect(rows).toEqual([
        { t: 'AC Sub-Meter', k: 'max_current', u: 'A', uk: null },
        { t: 'DG Set', k: 'battery_voltage', u: 'V', uk: null },
        { t: 'DG Set', k: 'capacity', u: 'L', uk: null },
        { t: 'Fuel Tank', k: 'capacity', u: 'L', uk: null },
        { t: 'Solar Inverter', k: 'capacity', u: null, uk: 'capacity_unit' },
        { t: 'Solar Inverter', k: 'rated_current', u: 'A', uk: null },
        { t: 'Solar Inverter', k: 'system_capacity_kwp', u: 'kWp', uk: null },
      ]);
      await expect(
        admin.query(
          `INSERT INTO core.nameplate_field (source_system, source_type_name, key, unit, unit_key)
           VALUES ('datoms', 'X', 'k', 'V', 'k_unit')`,
        ),
      ).rejects.toThrow(/nameplate_field_one_unit_chk/);
    });

    it('no seeded key or unit key is a position key, and no kva unit is seeded (security review L1, L5)', async () => {
      const { rows } = await admin.query<{
        key: string;
        unit_key: string | null;
        unit: string | null;
      }>(`SELECT key, unit_key, unit FROM core.nameplate_field`);
      expect(rows.length).toBeGreaterThan(0);
      for (const r of rows) {
        expect(isLocationKey(r.key), r.key).toBe(false);
        if (r.unit_key !== null) expect(isLocationKey(r.unit_key), r.unit_key).toBe(false);
      }
      expect(rows.filter((r) => r.key === 'kva')).toEqual([]);
    });

    it('the API role may only read the list', async () => {
      for (const priv of ['INSERT', 'UPDATE', 'DELETE']) {
        const { rows } = await admin.query<{ ok: boolean }>(
          `SELECT has_table_privilege('nexus_api', 'core.nameplate_field', $1) AS ok`,
          [priv],
        );
        expect(rows[0]?.ok, priv).toBe(false);
      }
      const { rows } = await admin.query<{ ok: boolean }>(
        `SELECT has_table_privilege('nexus_api', 'core.nameplate_field', 'SELECT') AS ok`,
      );
      expect(rows[0]?.ok).toBe(true);
    });

    it('GET /projects/{id}/equipment returns units and labels per category; values unchanged', async () => {
      const np = await equipment();
      // `kva` has no unit: the reference gives none (security review L5), so none is inferred from the name.
      expect(np['DG 650']?.units).toEqual({ capacity: 'L', battery_voltage: 'V' });
      expect(np['DG 650']?.labels).toEqual({ capacity: 'Fuel tank capacity' });
      expect(np['DG 650']?.info).toMatchObject({ kva: 650, capacity: 20000, battery_voltage: 24 });
      // The Solar Inverter rating is in the asset's own capacity_unit, as reported.
      expect(np['Solar KVA']).toMatchObject({
        units: { capacity: 'KVA', rated_current: 'A', system_capacity_kwp: 'kWp' },
        labels: { rated_current: 'Rated current (per phase)' },
      });
      // No reported unit: capacity has none (never guessed); the fixed units are unaffected.
      expect(np['Solar no unit']?.units).toEqual({
        rated_current: 'A',
        system_capacity_kwp: 'kWp',
      });
      expect(np['Solar empty unit']?.units).toEqual({
        rated_current: 'A',
        system_capacity_kwp: 'kWp',
      });
      expect(np['Tank']?.units).toEqual({ capacity: 'L' });
      expect(np['Meter']?.units).toEqual({ max_current: 'A' });
      // The reference gives Tower Crane (a default category) no units.
      expect(np['Crane']).toMatchObject({ units: {}, labels: {} });
      // The list is per source system: another source's "DG Set" gets nothing.
      expect(np['Other source DG']).toMatchObject({ units: {}, labels: {} });
    });

    it('GET /assets/{id} returns the same units and labels', async () => {
      const dg = await card(ids['dg'] as string);
      expect(dg.units).toEqual({ capacity: 'L', battery_voltage: 'V' });
      expect(dg.labels).toEqual({ capacity: 'Fuel tank capacity' });
      expect((await card(ids['solar'] as string)).units).toEqual({
        capacity: 'KVA',
        rated_current: 'A',
        system_capacity_kwp: 'kWp',
      });
      expect(await card(ids['crane'] as string)).toMatchObject({ units: {}, labels: {} });
    });

    it('follows the data: a new row gives a unit without a code change', async () => {
      await admin.query(
        `INSERT INTO core.nameplate_field (source_system, source_type_name, key, unit)
         VALUES ('datoms', 'Tower Crane', 'capacity', 't')`,
      );
      try {
        expect((await card(ids['crane'] as string)).units).toEqual({ capacity: 't' });
      } finally {
        await admin.query(
          `DELETE FROM core.nameplate_field WHERE source_type_name = 'Tower Crane' AND key = 'capacity'`,
        );
      }
    });

    it('never takes a unit from a position key (security review L1)', async () => {
      await admin.query(
        `INSERT INTO core.nameplate_field (source_system, source_type_name, key, unit_key)
         VALUES ('datoms', 'Tower Crane', 'capacity', 'gps_unit')`,
      );
      const id = await addAsset('Crane GPS unit', 'Tower Crane', {
        capacity: 5,
        gps_unit: '25.2048,55.2708',
      });
      try {
        expect((await card(id)).units).toEqual({});
        expect((await equipment())['Crane GPS unit']?.units).toEqual({});
      } finally {
        await admin.query(
          `DELETE FROM core.nameplate_field WHERE source_type_name = 'Tower Crane'`,
        );
        await admin.query(`UPDATE core.asset SET retired_at = now() WHERE id = $1`, [id]);
      }
    });

    it('clips a reported unit to 50 characters, and returns no units when info is too large (security review L2)', async () => {
      const long = await addAsset('Solar long unit', 'Solar Inverter', {
        capacity: 400,
        capacity_unit: 'K'.repeat(400),
      });
      const big = await addAsset('Solar big info', 'Solar Inverter', {
        capacity: 400,
        capacity_unit: 'KVA',
        // Strings are clipped to 500 characters first, so it takes many keys to pass 8 KiB.
        ...Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`note_${i}`, 'x'.repeat(400)])),
      });
      try {
        expect((await card(long)).units?.['capacity']).toBe('K'.repeat(50));
        const np = await card(big);
        expect(np.infoTruncated).toBe(true);
        expect(np.units).toEqual({});
        expect((await equipment())['Solar big info']).toMatchObject({
          infoTruncated: true,
          units: {},
        });
      } finally {
        await admin.query(`UPDATE core.asset SET retired_at = now() WHERE id = ANY($1::uuid[])`, [
          [long, big],
        ]);
      }
    });

    it('a user who was never granted the project reads the nameplate (ADR 0024); unsigned is 401', async () => {
      for (const url of [`/v1/projects/${P1}/equipment`, `/v1/assets/${ids['dg'] as string}`]) {
        const res = await api.get(url, 'site_user');
        expect(res.statusCode, url).toBe(200);
        expect(res.body, url).toContain('Fuel tank capacity');
        expect((await api.app.inject({ method: 'GET', url })).statusCode, url).toBe(401);
      }
    });

    // The scope rule on PostgreSQL, with the roles limited to their projects again by data (ADR 0024).
    describe('per-project access (the way back, ADR 0024)', () => {
      const LIMITED = ['site_user'];
      const getAs = (url: string, user: string) => api.get(url, user);
      beforeAll(() => setAccessMode(admin, 'per-project', getAs, LIMITED), 60_000);
      afterAll(() => setAccessMode(admin, 'open', getAs, LIMITED), 60_000);

      it('out of scope: 404, never the nameplate', async () => {
        for (const url of [`/v1/projects/${P1}/equipment`, `/v1/assets/${ids['dg'] as string}`]) {
          expect((await api.get(url, 'admin')).body, url).toContain('Fuel tank capacity');
          const res = await api.get(url, 'site_user');
          expect(res.statusCode, url).toBe(404);
          expect(res.body, url).not.toContain('Fuel tank capacity');
        }
      });
    });
  },
);
