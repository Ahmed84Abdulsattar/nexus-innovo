import { createDatabase, type Database } from '@nexus/db';
import { createTestDatabase, testDatabaseAdminUrl, type TestDatabase } from '@nexus/db/testing';
import {
  assetParametersResponseSchema,
  deviceCardSchema,
  energyAssetPageSchema,
  energySummarySchema,
  equipmentPageSchema,
  explorerResponseSchema,
  isLocationKey,
  LOCATION_KEY_SUBSTRINGS,
  trendResponseSchema,
} from '@nexus/shared';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { locationKeySql } from '../src/modules/project-summary/project-summary.repository.js';
import {
  createHistoryFixture,
  DAY,
  P1,
  P5,
  type HistoryFixture,
} from './helpers/history-fixture.js';
import { setAccessMode } from './helpers/per-project-access.js';

/**
 * QA of branch data-decisions-1204 (Ahmed's answers of 2026-12-04: Q75, Q84, Q85, Q86). Adds what the branch's own
 * tests leave out:
 *   - Q75: a property-style check that `isLocationKey` and `locationKeySql` agree on thousands of generated keys
 *     (seeded, so a failure is reproducible), and every read path of a hidden category with run-together keys;
 *   - Q86: freshness and the stale / offline labels follow the reading time of an empty reading;
 *   - Q85: no unit from a non-string `capacity_unit`, none where the reference gives none, strict 404 out of scope.
 */

/** mulberry32: a small seeded PRNG, so a failing key can be reproduced from the seed. */
function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Fragments that sit near the rule's edges: position words, their parts, and ordinary look-alikes. */
const FRAGMENTS = [
  ...LOCATION_KEY_SUBSTRINGS,
  'lat',
  'lon',
  'lng',
  'long',
  'pos',
  'geo',
  'gps',
  'gnss',
  'loc',
  'location',
  'position',
  'coord',
  'utm',
  'fence',
  'address',
  'latency',
  'platform',
  'allocation',
  'composition',
  'longevity',
  'geostationary',
  'northbound',
  'heating',
  'altitud',
  'coordinat',
  'geometric',
  'latitu',
  'longitu',
  'eastin',
  'feasting',
  'calculated',
  'energy',
  'fuel',
  'kw',
  'rpm',
  'vehicle',
  'device',
  'site',
  'max',
  'x',
  'id',
];
const SEPARATORS = ['', '', '', '_', '_', '-', '.', ' ', '/', '2', '10'];
const LETTERS = 'abcdefghijklmnopqrstuvwxyz';

function generateKey(rnd: () => number): string {
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)] as T;
  const parts: string[] = [];
  const n = 1 + Math.floor(rnd() * 4);
  for (let i = 0; i < n; i++) {
    let f = rnd() < 0.8 ? pick(FRAGMENTS) : '';
    if (f === '') {
      const len = 1 + Math.floor(rnd() * 5);
      for (let j = 0; j < len; j++) f += pick([...LETTERS]);
    }
    // Case: lower, upper, capitalised, or random per character (camelCase splits, LATitude-style keys).
    const c = rnd();
    if (c < 0.15) f = f.toUpperCase();
    else if (c < 0.35) f = f.charAt(0).toUpperCase() + f.slice(1);
    else if (c < 0.45) f = [...f].map((ch) => (rnd() < 0.5 ? ch.toUpperCase() : ch)).join('');
    if (i > 0) parts.push(pick(SEPARATORS));
    parts.push(f);
  }
  let key = parts.join('');
  // Now and then a non-ASCII character (fail closed in both copies).
  if (rnd() < 0.02) key += pick(['é', 'İ', '​', 'Ｌ']);
  return key;
}

describe.skipIf(testDatabaseAdminUrl === undefined)(
  'Q75 property check: isLocationKey and locationKeySql agree on generated keys (PostgreSQL)',
  () => {
    let testDb: TestDatabase;
    let db: Database;

    beforeAll(async () => {
      testDb = await createTestDatabase();
      db = createDatabase({ url: testDb.adminUrl, applicationName: 'test', poolMax: 1 });
    }, 120_000);
    afterAll(async () => {
      await db?.destroy();
      await testDb?.drop();
    });

    const sqlAnswers = async (keys: string[]): Promise<boolean[]> => {
      const { rows } = await sql<{ hit: boolean }>`
        SELECT ${locationKeySql(sql.raw('k.key'))} AS hit
          FROM unnest(${keys}::text[]) WITH ORDINALITY AS k(key, i)
         ORDER BY k.i`.execute(db);
      return rows.map((r) => r.hit);
    };

    it.each([1, 2, 3, 4])(
      'seed %i: 2,000 generated keys give the same answer in TS and SQL',
      async (seed) => {
        const rnd = prng(seed * 7919);
        const keys = Array.from({ length: 2_000 }, () => generateKey(rnd));
        const got = await sqlAnswers(keys);
        const mismatches = keys.filter((k, i) => got[i] !== isLocationKey(k));
        expect(mismatches, `seed ${seed}`).toEqual([]);
        // Both answers occur, so the check is not vacuous.
        expect(got.some((x) => x)).toBe(true);
        expect(got.some((x) => !x)).toBe(true);
      },
    );

    it('every long word matches inside a run-together key, in any case, in both copies', async () => {
      const rnd = prng(42);
      const keys: string[] = [];
      for (const w of LOCATION_KEY_SUBSTRINGS) {
        for (const [pre, post] of [
          ['vehicle', ''],
          ['', 'deg'],
          ['site', 'x'],
          ['my', '2'],
        ] as const) {
          keys.push(`${pre}${w}${post}`);
          keys.push(`${pre}${w.toUpperCase()}${post}`);
          keys.push(
            `${pre}${[...w].map((ch) => (rnd() < 0.5 ? ch.toUpperCase() : ch)).join('')}${post}`,
          );
        }
      }
      for (const k of keys) expect(isLocationKey(k), k).toBe(true);
      expect(await sqlAnswers(keys)).toEqual(keys.map(() => true));
    });

    it('location, position and the short tokens never match inside a run-together word', async () => {
      const keys: string[] = [];
      for (const w of [
        'location',
        'position',
        'lat',
        'lon',
        'lng',
        'long',
        'pos',
        'geo',
        'loc',
        'coord',
      ]) {
        for (const [pre, post] of [
          ['device', 'x'],
          ['al', 'pct'],
          ['comp', 'ity'],
          ['p', 'form'],
        ] as const) {
          keys.push(`${pre}${w}${post}`);
        }
      }
      // Some of these could form another word by accident; check them as data, not by hand.
      const unexpected = keys.filter((k) => isLocationKey(k));
      expect(unexpected).toEqual([]);
      expect(await sqlAnswers(keys)).toEqual(keys.map(() => false));
    });
  },
);

describe.skipIf(testDatabaseAdminUrl === undefined)(
  'QA data-decisions-1204 through the API (PostgreSQL)',
  () => {
    let fx: HistoryFixture;
    let dg: string; // category 1: reviewed, positions shown
    let dgLoc: string; // category 67: withheld
    let otherProject: string; // P5: out of the project manager's scope

    const RUN_TOGETHER = ['vehiclelatitude', 'DeviceGeoLocation', 'sitegeofenceid', 'maxaltitude'];

    beforeAll(async () => {
      fx = await createHistoryFixture();
      ({ dg, dgLoc, otherProject } = fx.ids);
      const { admin } = fx;
      await fx.setSetting('display.energy_parameter_category', 'energy');
      // Run-together position keys (Q75) and one ordinary key, all in the energy category, so even the energy
      // endpoints (which return only energy parameters) would carry them if the rule failed.
      await admin.query(
        `INSERT INTO telemetry.parameter (source_system, source_type_name, key, display_name, unit, category)
         SELECT 'sample', 'DGX', k, k, NULL, 'energy' FROM unnest($1::text[]) k`,
        [[...RUN_TOGETHER, 'allocation']],
      );
      await admin.query(
        `UPDATE core.asset SET asset_type_id = (SELECT id FROM core.asset_type WHERE code = 'diesel_generator'),
                               asset_info = $2::jsonb
          WHERE id = ANY($1::uuid[])`,
        [
          [dg, dgLoc],
          JSON.stringify({
            vehiclelatitude: 25.2048,
            DeviceGeoLocation: '25.2,55.3',
            allocation: 'A1',
          }),
        ],
      );
      const values = Object.fromEntries(
        [...RUN_TOGETHER, 'allocation', 'kw'].map((k, i) => [k, 25 + i]),
      );
      for (const id of [dg, dgLoc]) {
        await admin.query(
          `INSERT INTO telemetry.asset_parameter (asset_id, parameter_id)
           SELECT $1, id FROM telemetry.parameter WHERE source_type_name = 'DGX' AND key = ANY($2::text[])
           ON CONFLICT DO NOTHING`,
          [id, [...RUN_TOGETHER, 'allocation']],
        );
        await admin.query(
          `INSERT INTO telemetry.latest_packet (asset_id, ts, values) VALUES ($1, now() - interval '10 seconds', $2::jsonb)
           ON CONFLICT (asset_id) DO UPDATE SET ts = EXCLUDED.ts, values = EXCLUDED.values`,
          [id, JSON.stringify(values)],
        );
        for (const k of [...RUN_TOGETHER, 'allocation']) await fx.rollup1d(id, [1, 2], k);
      }
    }, 240_000);
    afterAll(async () => {
      await fx?.close();
    });

    describe('Q75: a hidden category never returns a run-together position key, on any read path', () => {
      const month = (id: string, p: string) => `/v1/assets/${id}/trend?parameter=${p}&range=month`;

      it('device card: neither in latest.values nor in nameplate.info (and shown for a reviewed category)', async () => {
        const hidden = deviceCardSchema.parse(
          (await fx.get(`/v1/assets/${dgLoc}`, 'project_manager')).json(),
        );
        const keys = hidden.latest.values.map((v) => v.key);
        for (const k of RUN_TOGETHER) expect(keys, k).not.toContain(k);
        expect(keys).toContain('allocation');
        expect(Object.keys(hidden.nameplate.info)).toEqual(['allocation']);
        const shown = deviceCardSchema.parse(
          (await fx.get(`/v1/assets/${dg}`, 'project_manager')).json(),
        );
        for (const k of RUN_TOGETHER)
          expect(
            shown.latest.values.map((v) => v.key),
            k,
          ).toContain(k);
      });

      it('parameters list', async () => {
        const hidden = assetParametersResponseSchema.parse(
          (await fx.get(`/v1/assets/${dgLoc}/parameters`, 'project_manager')).json(),
        );
        for (const k of RUN_TOGETHER)
          expect(
            hidden.items.map((i) => i.key),
            k,
          ).not.toContain(k);
        expect(hidden.items.map((i) => i.key)).toContain('allocation');
        const shown = assetParametersResponseSchema.parse(
          (await fx.get(`/v1/assets/${dg}/parameters`, 'project_manager')).json(),
        );
        for (const k of RUN_TOGETHER)
          expect(
            shown.items.map((i) => i.key),
            k,
          ).toContain(k);
      });

      it('trend (history)', async () => {
        for (const k of RUN_TOGETHER) {
          const t = trendResponseSchema.parse(
            (await fx.get(month(dgLoc, k), 'project_manager')).json(),
          );
          expect(t, k).toMatchObject({ withheld: true, points: [] });
          const s = trendResponseSchema.parse(
            (await fx.get(month(dg, k), 'project_manager')).json(),
          );
          expect(s.withheld, k).toBe(false);
          expect(s.points.length, k).toBe(2);
        }
        const a = trendResponseSchema.parse(
          (await fx.get(month(dgLoc, 'allocation'), 'project_manager')).json(),
        );
        expect(a.withheld).toBe(false);
        expect(a.points.length).toBe(2);
      });

      it('explorer query and CSV export', async () => {
        const range = {
          from: new Date(Date.now() - 7 * DAY).toISOString(),
          to: new Date().toISOString(),
          resolution: '1d',
        };
        const q = explorerResponseSchema.parse(
          (
            await fx.post(
              '/v1/explorer/query',
              {
                series: RUN_TOGETHER.map((parameter) => ({ assetId: dgLoc, parameter })),
                ...range,
              },
              'project_manager',
            )
          ).json(),
        );
        for (const s of q.series)
          expect(s, s.parameter).toMatchObject({ withheld: true, points: [] });
        for (const k of RUN_TOGETHER) {
          const csv = await fx.post(
            '/v1/explorer/export',
            { series: [{ assetId: dgLoc, parameter: k }], ...range },
            'project_manager',
          );
          expect(csv.statusCode, k).toBe(200);
          expect(
            csv.body.split('\r\n').filter((l) => l !== ''),
            k,
          ).toHaveLength(1);
          const shown = await fx.post(
            '/v1/explorer/export',
            { series: [{ assetId: dg, parameter: k }], ...range },
            'project_manager',
          );
          expect(shown.body.split('\r\n').filter((l) => l !== '').length, k).toBeGreaterThan(1);
        }
      });

      it('energy summary and energy assets', async () => {
        const summary = energySummarySchema.parse(
          (await fx.get(`/v1/projects/${P1}/energy/summary`, 'project_manager')).json(),
        );
        const page = energyAssetPageSchema.parse(
          (await fx.get(`/v1/projects/${P1}/energy/assets`, 'project_manager')).json(),
        );
        for (const list of [summary.assets, page.items]) {
          const hidden = list.find((a) => a.assetId === dgLoc);
          const shown = list.find((a) => a.assetId === dg);
          expect(hidden?.values.map((v) => v.key).sort()).toEqual(['allocation', 'kw']);
          expect(shown?.values.map((v) => v.key).sort()).toEqual(
            [...RUN_TOGETHER, 'allocation', 'kw'].sort(),
          );
        }
      });
    });

    describe('Q86: an empty reading keeps freshness on the reading time; no data yet stays "no data"', () => {
      it('device card and equipment list: fresh, stale and offline follow ts; values are empty, never zero', async () => {
        const { admin } = fx;
        const make = async (name: string, ageSeconds: number | null) => {
          const id = await fx.addAsset({ project: P1, name });
          if (ageSeconds !== null) {
            await admin.query(
              `INSERT INTO telemetry.latest_packet (asset_id, ts, values)
               VALUES ($1, now() - make_interval(secs => $2::int), '{}'::jsonb)`,
              [id, ageSeconds],
            );
          }
          return id;
        };
        const fresh = await make('Empty fresh', 20);
        const stale = await make('Empty stale', 3_600);
        const offline = await make('Empty offline', 3 * 86_400);
        const never = await make('No data yet', null);

        const expectations: [string, string, boolean, boolean, number | null][] = [
          [fresh, 'Empty fresh', false, false, 20],
          [stale, 'Empty stale', true, false, 3_600],
          [offline, 'Empty offline', true, true, 3 * 86_400],
          [never, 'No data yet', false, false, null],
        ];
        const page = equipmentPageSchema.parse(
          (await fx.get(`/v1/projects/${P1}/equipment?limit=100`, 'project_manager')).json(),
        );
        const now = Date.now();
        for (const [id, name, isStale, isOffline, age] of expectations) {
          const card = deviceCardSchema.parse(
            (await fx.get(`/v1/assets/${id}`, 'project_manager')).json(),
          );
          expect(card.latest.values, name).toEqual([]);
          expect(card.latest.stale, name).toBe(isStale);
          expect(card.latest.offline, name).toBe(isOffline);
          const item = page.items.find((i) => i.id === id);
          expect(item, name).toBeDefined();
          expect(item?.stale, name).toBe(isStale);
          expect(item?.offline, name).toBe(isOffline);
          if (age === null) {
            expect(card.latest.ts, name).toBeNull();
            expect(item?.lastPacketAt, name).toBeNull();
          } else {
            const t = Date.parse(card.latest.ts as string);
            expect(Math.abs(now - age * 1000 - t), name).toBeLessThan(60_000);
            expect(item?.lastPacketAt, name).toBe(card.latest.ts);
          }
        }
        // ADR 0009: a site metric is never an equipment row.
        expect(page.items.some((i) => i.id === fx.ids.siteMetric)).toBe(false);
      });
    });

    describe('Q85: no unit where the reference gives none; out of scope is 404', () => {
      let n = 0;
      const addDatoms = async (category: string, info: Record<string, unknown>, project = P1) => {
        const { rows } = await fx.admin.query<{ id: string }>(
          `INSERT INTO core.asset (project_id, asset_type_id, name, source_system, external_id, source_type_name, asset_info)
           VALUES ($1, (SELECT id FROM core.asset_type WHERE code = 'generic'), $2, 'datoms', $3, $4, $5::jsonb)
           RETURNING id`,
          [project, `QA ${category} ${++n}`, `qa-np-${n}`, category, JSON.stringify(info)],
        );
        return (rows[0] as { id: string }).id;
      };
      const units = async (id: string) =>
        deviceCardSchema.parse((await fx.get(`/v1/assets/${id}`, 'project_manager')).json())
          .nameplate;

      it('a non-string capacity_unit gives no unit; Elevator capacity and DG kva have none', async () => {
        const num = await addDatoms('Solar Inverter', { capacity: 400, capacity_unit: 5 });
        const obj = await addDatoms('Solar Inverter', {
          capacity: 400,
          capacity_unit: { u: 'KVA' },
        });
        const bool = await addDatoms('Solar Inverter', { capacity: 400, capacity_unit: true });
        const missing = await addDatoms('Solar Inverter', { capacity: 400 });
        for (const id of [num, obj, bool, missing]) {
          const np = await units(id);
          expect(np.units, id).toEqual({ rated_current: 'A', system_capacity_kwp: 'kWp' });
          expect(np.units?.['capacity']).toBeUndefined();
        }
        const lift = await addDatoms('Elevator', { capacity: 1000, kva: 15 });
        expect((await units(lift)).units).toEqual({});
        const dgSet = await addDatoms('DG Set', { kva: 650, capacity: 1000 });
        const np = await units(dgSet);
        expect(np.units?.['kva']).toBeUndefined();
        expect(np.info).toMatchObject({ kva: 650, capacity: 1000 });
      });

      it('units and labels of a project the user was never granted: shown, as to the admin (ADR 0024)', async () => {
        const other = await addDatoms('DG Set', { capacity: 5 }, P5);
        for (const url of [
          `/v1/assets/${other}`,
          `/v1/assets/${otherProject}`,
          `/v1/projects/${P5}/equipment`,
          `/v1/projects/${P5}/energy/summary`,
          `/v1/projects/${P5}/energy/assets`,
          `/v1/assets/${otherProject}/parameters`,
          `/v1/assets/${otherProject}/trend?parameter=kw&range=month`,
        ]) {
          const res = await fx.get(url, 'project_manager');
          expect(res.statusCode, url).toBe(200);
          expect(res.statusCode, url).toBe((await fx.get(url, 'admin')).statusCode);
        }
        expect((await fx.get(`/v1/projects/${P5}/equipment`, 'project_manager')).body).toContain(
          'Fuel tank capacity',
        );
      });

      // The scope rule on PostgreSQL, with the roles limited to their projects again by data (ADR 0024).
      describe('per-project access (the way back, ADR 0024)', () => {
        const LIMITED = ['project_manager'];
        const getAs = (url: string, user: string) => fx.get(url, user);
        beforeAll(() => setAccessMode(fx.admin, 'per-project', getAs, LIMITED), 60_000);
        afterAll(() => setAccessMode(fx.admin, 'open', getAs, LIMITED), 60_000);

        it('units and labels of an out-of-scope project: 404 for a user who holds the permission', async () => {
          const other = await addDatoms('DG Set', { capacity: 5 }, P5);
          expect((await fx.get(`/v1/projects/${P5}/equipment`, 'admin')).body).toContain(
            'Fuel tank capacity',
          );
          for (const url of [
            `/v1/assets/${other}`,
            `/v1/assets/${otherProject}`,
            `/v1/projects/${P5}/equipment`,
            `/v1/projects/${P5}/energy/summary`,
            `/v1/projects/${P5}/energy/assets`,
            `/v1/assets/${otherProject}/parameters`,
            `/v1/assets/${otherProject}/trend?parameter=kw&range=month`,
          ]) {
            const res = await fx.get(url, 'project_manager');
            expect(res.statusCode, url).toBe(404);
            expect(res.body, url).not.toContain('Fuel tank capacity');
            expect(res.body, url).not.toContain('"units"');
          }
        });
      });
    });
  },
);
