import 'reflect-metadata';
import { type NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { createTestDatabase, testDatabaseAdminUrl, type TestDatabase } from '@nexus/db/testing';
import { DEV_USERS, energySummarySchema } from '@nexus/shared';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createAppModule } from '../src/app.module.js';
import { configureApp } from '../src/common/http/configure-app.js';
import { applySecurity, createHttpAdapter } from '../src/common/http/security.js';
import { APP_CONFIG, loadConfig } from '../src/config/env.js';

/** The approved energy parameters (docs/proposals/energy-parameters.md, Ahmed 2026-11-27), per DATOMS category. */
const APPROVED: Record<string, string[]> = {
  'DG Set': [
    'watt',
    'apow',
    'load_percentage',
    'enrg',
    'calculated_energy',
    'pf',
    'hz',
    'volt',
    'curr',
    'fuel',
    'fuel_rate',
    'fuel_consumption',
    'rnhr',
    'mt_power',
    'mt_energy',
  ],
  'AC Sub-Meter': ['mt_power', 'mt_energy', 'ma_power', 'mt_pf', 'mfreq', 'mvol', 'mcurr'],
  'Solar Inverter': ['inv_power', 'sol_enrg', 'calculated_sol_enrg', 'freq', 'mt_pf'],
  'Fuel Tank': ['fuel', 'fuel_litre', 'fuel_consumption'],
};
const ASSET_TYPE: Record<string, string> = {
  'DG Set': 'diesel_generator',
  'AC Sub-Meter': 'mains',
  'Solar Inverter': 'solar',
  'Fuel Tank': 'fuel_tank',
};
const PROJECT = '00000000-0000-4000-8000-00000000e008';

describe.skipIf(testDatabaseAdminUrl === undefined)('energy parameters (migration 0010)', () => {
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
    expect(DEV_USERS.length).toBeGreaterThan(0);
    const res = await app.inject({
      method: 'POST',
      url: '/v1/dev/token',
      payload: { user: 'admin' },
    });
    token = res.json<{ accessToken: string }>().accessToken;

    // One asset per approved category. Each packet holds every dictionary key of its category (as
    // reported, value = its position), plus lat and long, which must never come back.
    for (const [category, type] of Object.entries(ASSET_TYPE)) {
      const { rows: keys } = await admin.query<{ key: string }>(
        `SELECT key FROM telemetry.parameter WHERE source_system = 'datoms' AND source_type_name = $1`,
        [category],
      );
      const values: Record<string, number> = {};
      keys.forEach((k, i) => (values[k.key] = i + 0.5));
      values['lat'] = 25.1;
      values['long'] = 55.2;
      const { rows } = await admin.query<{ id: string }>(
        `INSERT INTO core.asset (project_id, asset_type_id, name, source_system, external_id, source_type_name, source_type_id)
         VALUES ($1, (SELECT id FROM core.asset_type WHERE code = $2), $3, 'datoms', $4, $3, '1')
         RETURNING id`,
        [PROJECT, type, category, `ep-${type}`],
      );
      await admin.query(`UPDATE core.asset SET source_type_name = $2 WHERE id = $1`, [
        (rows[0] as { id: string }).id,
        category,
      ]);
      await admin.query(
        `INSERT INTO telemetry.latest_packet (asset_id, ts, values) VALUES ($1, now(), $2::jsonb)`,
        [(rows[0] as { id: string }).id, JSON.stringify(values)],
      );
    }
  }, 120_000);
  afterAll(async () => {
    await app?.close();
    await admin?.end();
    await testDb?.drop();
  });

  it('a fresh database has exactly the approved pairs tagged energy and the setting', async () => {
    const { rows } = await admin.query<{ t: string; k: string }>(
      `SELECT source_type_name AS t, key AS k FROM telemetry.parameter WHERE category = 'energy'`,
    );
    const got = Object.fromEntries(
      Object.keys(APPROVED).map((t) => [
        t,
        rows
          .filter((r) => r.t === t)
          .map((r) => r.k)
          .sort(),
      ]),
    );
    for (const [t, keys] of Object.entries(APPROVED)) expect(got[t]).toEqual([...keys].sort());
    expect(rows).toHaveLength(15 + 7 + 5 + 3);
    const setting = await admin.query(
      `SELECT value FROM core.setting WHERE key = 'display.energy_parameter_category'`,
    );
    expect(setting.rows[0]?.value).toBe('energy');
  });

  it('never tags lat or long, in any category', async () => {
    const { rows } = await admin.query(
      `SELECT 1 FROM telemetry.parameter WHERE category IS NOT NULL AND lower(key) IN ('lat','long','lng','lon','latitude','longitude')`,
    );
    expect(rows).toHaveLength(0);
  });

  it('the fuel tank type is in the energy category', async () => {
    const { rows } = await admin.query(
      `SELECT category FROM core.asset_type WHERE code = 'fuel_tank'`,
    );
    expect(rows[0]?.category).toBe('energy');
  });

  it('the energy summary returns exactly the approved keys, as reported, nothing summed, no position', async () => {
    const res = await app.inject({
      method: 'GET',
      url: `/v1/projects/${PROJECT}/energy/summary`,
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res.statusCode, res.body).toBe(200);
    const s = energySummarySchema.parse(res.json());
    expect(s.parameterCategories).toEqual(['energy']);
    expect(s.equipment.total).toBe(4);
    expect(s.assets.map((a) => a.name).sort()).toEqual(Object.keys(APPROVED).sort());
    for (const asset of s.assets) {
      expect(asset.values.map((v) => v.key).sort()).toEqual(
        [...(APPROVED[asset.name] ?? [])].sort(),
      );
      expect(asset.values.some((v) => ['lat', 'long'].includes(v.key))).toBe(false);
      // Each value is the stored one (position in the dictionary + 0.5), not computed here.
      const { rows } = await admin.query<{ values: Record<string, number> }>(
        `SELECT values FROM telemetry.latest_packet WHERE asset_id = $1`,
        [asset.assetId],
      );
      for (const v of asset.values) expect(v.value).toBe(rows[0]?.values[v.key]);
      // Metadata comes from the dictionary for the asset's own category.
      expect(asset.values.every((v) => v.displayName !== null)).toBe(true);
    }
    // Nothing derived: no site-level values appear unless DATOMS sent site_metric records.
    expect(s.siteMetrics).toEqual([]);
  });
});
