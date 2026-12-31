import { createTestDatabase, testDatabaseAdminUrl, type TestDatabase } from '@nexus/db/testing';
import {
  deviceCardSchema,
  energyAssetPageSchema,
  energySummarySchema,
  projectAssetPageSchema,
  type EnergyValues,
} from '@nexus/shared';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDbApp, type DbApp } from './helpers/db-app.js';
import { usePerProjectAccess } from './helpers/per-project-access.js';

const P1 = '00000000-0000-4000-8000-00000000e001'; // project manager: yes; site user: no; viewer: no

/**
 * QA of Q93 (Ahmed 2026-12-07) through the API: `valuesTs` next to `ts` on every endpoint that returns latest values
 * (device card, energy summary, energy assets). Freshness (`stale`, `offline`, the summary counts, the asset list's
 * `lastPacketAt`) follows `ts`, the newest reading ("last seen"), never `valuesTs`. Site-level records (ADR 0009) stay
 * out of the asset lists and counts. Out of scope is 404 with nothing of the asset in the body.
 */
describe.skipIf(testDatabaseAdminUrl === undefined)(
  'Q93 last real values through the API (QA)',
  () => {
    let testDb: TestDatabase;
    let admin: pg.Client;
    let api: DbApp;
    let n = 0;

    /** ts = now - age; values_ts = now - valuesAge (null = NULL); no row when age is undefined. */
    async function addAsset(
      name: string,
      opts: {
        kind?: 'physical' | 'site_metric';
        age?: string;
        valuesAge?: string | null;
        values?: Record<string, unknown>;
      },
    ): Promise<string> {
      const { rows } = await admin.query<{ id: string }>(
        `INSERT INTO core.asset (project_id, asset_type_id, kind, name, source_system, external_id, source_type_name)
       VALUES ($1, CASE WHEN $2 = 'physical' THEN (SELECT id FROM core.asset_type WHERE code = 'diesel_generator') END,
               $2, $3, 'sample', $4, 'DGX')
       RETURNING id`,
        [P1, opts.kind ?? 'physical', name, `q93-${++n}`],
      );
      const id = rows[0]!.id;
      if (opts.age !== undefined) {
        await admin.query(
          `INSERT INTO telemetry.latest_packet (asset_id, ts, values, values_ts)
         VALUES ($1, now() - $2::interval, $3::jsonb, now() - $4::interval)`,
          [id, opts.age, JSON.stringify(opts.values ?? {}), opts.valuesAge ?? null],
        );
      }
      return id;
    }
    const times = async (id: string) => {
      const r = await admin.query<{ ts: Date; values_ts: Date | null }>(
        'SELECT ts, values_ts FROM telemetry.latest_packet WHERE asset_id = $1',
        [id],
      );
      const row = r.rows[0]!;
      return { ts: row.ts.toISOString(), valuesTs: row.values_ts?.toISOString() ?? null };
    };
    const ok = async (url: string, user = 'admin') => {
      const res = await api.get(url, user);
      expect(res.statusCode, res.body.slice(0, 300)).toBe(200);
      return res.json();
    };

    let carried: string; // fresh last seen, values 3 days old
    let oldBoth: string; // last seen 2 days ago, values 3 days ago
    let emptyOnly: string; // only readings with no values so far
    let none: string; // no reading at all
    let site: string; // a site-level record whose values are 1 hour older than its last seen

    beforeAll(async () => {
      testDb = await createTestDatabase({ seed: true });
      // Per-project access, by data: the scope rules ADR 0024 keeps (helpers/per-project-access.ts).
      await usePerProjectAccess(testDb.adminUrl);
      admin = new pg.Client({ connectionString: testDb.adminUrl });
      await admin.connect();
      await admin.query(
        `INSERT INTO telemetry.parameter (source_system, source_type_name, key, display_name, unit, category, data_type)
       VALUES ('sample', 'DGX', 'kw', 'Active power', 'kW', 'energy_cat', 'number')`,
      );
      await admin.query(
        `INSERT INTO core.setting (key, value) VALUES ('display.energy_parameter_category', '"energy_cat"')
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
      );
      carried = await addAsset('QA carried', {
        age: '20 seconds',
        valuesAge: '3 days',
        values: { kw: 12.5 },
      });
      oldBoth = await addAsset('QA old', { age: '2 days', valuesAge: '3 days', values: { kw: 0 } });
      emptyOnly = await addAsset('QA empty only', {
        age: '20 seconds',
        valuesAge: null,
        values: {},
      });
      none = await addAsset('QA none', {});
      site = await addAsset('QA site', {
        kind: 'site_metric',
        age: '20 seconds',
        valuesAge: '1 hour',
        values: { kw: 3 },
      });
      api = await createDbApp(testDb.adminUrl);
    }, 120_000);
    afterAll(async () => {
      await api?.app.close();
      await admin?.end();
      await testDb?.drop();
    });

    describe('device card', () => {
      it('carried values: valuesTs is their own time, every value has it, freshness follows last seen', async () => {
        const c = deviceCardSchema.parse(await ok(`/v1/assets/${carried}`, 'project_manager'));
        const t = await times(carried);
        expect(c.latest).toMatchObject({
          ts: t.ts,
          valuesTs: t.valuesTs,
          stale: false,
          offline: false,
        });
        expect(c.latest.values.map((v) => [v.key, v.value, v.ts])).toEqual([
          ['kw', 12.5, t.valuesTs],
        ]);
      });

      it('old last seen: stale and offline from ts; a reported 0 stays 0 with its own time', async () => {
        const c = deviceCardSchema.parse(await ok(`/v1/assets/${oldBoth}`));
        const t = await times(oldBoth);
        expect(c.latest).toMatchObject({
          ts: t.ts,
          valuesTs: t.valuesTs,
          stale: true,
          offline: true,
        });
        expect(c.latest.values.find((v) => v.key === 'kw')).toMatchObject({
          value: 0,
          ts: t.valuesTs,
        });
      });

      it('only empty readings: last seen is set, no values and no values time (never a zero)', async () => {
        const c = deviceCardSchema.parse(await ok(`/v1/assets/${emptyOnly}`));
        expect(c.latest.ts).not.toBeNull();
        expect(c.latest).toMatchObject({ valuesTs: null, values: [], stale: false });
      });

      it('no reading at all: everything null', async () => {
        const c = deviceCardSchema.parse(await ok(`/v1/assets/${none}`));
        expect(c.latest).toEqual({
          ts: null,
          receivedAt: null,
          valuesTs: null,
          stale: false,
          offline: false,
          values: [],
        });
      });
    });

    describe('energy summary and energy assets', () => {
      const check = async (assets: EnergyValues[]) => {
        const by = new Map(assets.map((a) => [a.name, a]));
        // ADR 0009: the site-level record is never an energy asset.
        expect(by.has('QA site')).toBe(false);
        const c = await times(carried);
        expect(by.get('QA carried')).toMatchObject({
          ts: c.ts,
          valuesTs: c.valuesTs,
          stale: false,
          offline: false,
        });
        expect(by.get('QA carried')?.values.map((v) => v.value)).toEqual([12.5]);
        const o = await times(oldBoth);
        expect(by.get('QA old')).toMatchObject({
          ts: o.ts,
          valuesTs: o.valuesTs,
          stale: true,
          offline: true,
        });
        expect(by.get('QA empty only')).toMatchObject({ valuesTs: null, values: [], stale: false });
        expect(by.get('QA empty only')?.ts).not.toBeNull();
        expect(by.get('QA none')).toMatchObject({ ts: null, valuesTs: null, values: [] });
      };

      it('GET energy/summary: assets and site metrics carry valuesTs; counts use last seen', async () => {
        const s = energySummarySchema.parse(
          await ok(`/v1/projects/${P1}/energy/summary`, 'project_manager'),
        );
        await check(s.assets);
        const st = await times(site);
        expect(s.siteMetrics.find((m) => m.name === 'QA site')).toMatchObject({
          ts: st.ts,
          valuesTs: st.valuesTs,
          stale: false,
        });
        // Freshness counts: QA old is stale and offline (ts 2 days); QA carried is not (its values are 3 days old).
        const f = s.equipment.freshness;
        expect(f).toMatchObject({ stale: 1, offline: 1, noData: 1 });
        expect(s.equipment.total).toBe(4);
        expect(f.newestPacketAt).not.toBeNull();
        expect(Date.now() - Date.parse(f.newestPacketAt as string)).toBeLessThan(10 * 60_000);
      });

      it('GET energy/assets: the same valuesTs and flags', async () => {
        const page = energyAssetPageSchema.parse(
          await ok(`/v1/projects/${P1}/energy/assets?limit=50`),
        );
        await check(page.items);
      });

      it('GET projects/{id}/assets: lastPacketAt is last seen (ts), not the values time', async () => {
        const page = projectAssetPageSchema.parse(await ok(`/v1/projects/${P1}/assets?limit=200`));
        const item = page.items.find((a) => a.id === carried);
        expect(item?.lastPacketAt).toBe((await times(carried)).ts);
        expect(item).toMatchObject({ stale: false, offline: false });
        expect(page.items.some((a) => a.id === site)).toBe(false);
      });
    });

    describe('after a move (3fa903a, security review M1, docs/08 section 4)', () => {
      const P5 = '00000000-0000-4000-8000-00000000e005'; // site user: yes; project manager: no
      /** Replaces the asset's periods: [project, from, to] with times as SQL intervals before now (null = open). */
      async function periods(id: string, rows: [string, string, string | null][]) {
        await admin.query('DELETE FROM core.asset_project_period WHERE asset_id = $1', [id]);
        for (const [project, from, to] of rows) {
          await admin.query(
            `INSERT INTO core.asset_project_period (asset_id, project_id, valid_from, valid_to)
           VALUES ($1, $2, now() - $3::interval, CASE WHEN $4::text IS NULL THEN NULL ELSE now() - $4::interval END)`,
            [id, project, from, to],
          );
        }
      }
      let moved: string; // P5, then P1 since 1 hour; values read 2 hours ago (in P5), empty readings since
      let movedSite: string; // the same for a site-level record
      let roundTrip: string; // P5, then P1, then P5 again since 2 hours (current P5)

      beforeAll(async () => {
        moved = await addAsset('QA moved', {
          age: '20 seconds',
          valuesAge: '2 hours',
          values: { kw: 8 },
        });
        await periods(moved, [
          [P5, '10 days', '1 hour'],
          [P1, '1 hour', null],
        ]);
        movedSite = await addAsset('QA moved site', {
          kind: 'site_metric',
          age: '20 seconds',
          valuesAge: '2 hours',
          values: { kw: 9 },
        });
        await periods(movedSite, [
          [P5, '10 days', '1 hour'],
          [P1, '1 hour', null],
        ]);
        roundTrip = await addAsset('QA round trip', {
          age: '20 seconds',
          valuesAge: '7 days',
          values: { kw: 6 },
        });
        await admin.query('UPDATE core.asset SET project_id = $2 WHERE id = $1', [roundTrip, P5]);
        await periods(roundTrip, [
          [P5, '10 days', '5 days'],
          [P1, '5 days', '2 hours'],
          [P5, '2 hours', null],
        ]);
      });

      it('energy summary and energy assets hide pre-move values of assets and site records, also for an admin', async () => {
        for (const user of ['project_manager', 'admin']) {
          const s = energySummarySchema.parse(await ok(`/v1/projects/${P1}/energy/summary`, user));
          const page = energyAssetPageSchema.parse(
            await ok(`/v1/projects/${P1}/energy/assets?limit=50`, user),
          );
          for (const item of [
            s.assets.find((a) => a.assetId === moved),
            page.items.find((a) => a.assetId === moved),
            s.siteMetrics.find((m) => m.assetId === movedSite),
          ]) {
            expect(item, user).toBeDefined();
            expect(item?.ts, user).not.toBeNull();
            expect(item, user).toMatchObject({ valuesTs: null, values: [], stale: false });
          }
          // The first-period asset keeps values read before it was assigned (docs/08: the first project owns them).
          expect(s.assets.find((a) => a.assetId === carried)?.values.length, user).toBe(1);
        }
      });

      it('device card: project manager and leadership get none, an all-projects admin gets them with their time', async () => {
        for (const user of ['project_manager', 'leadership']) {
          const c = deviceCardSchema.parse(await ok(`/v1/assets/${moved}`, user));
          expect(c.latest.ts, user).not.toBeNull();
          expect(c.latest, user).toMatchObject({ valuesTs: null, values: [] });
        }
        const a = deviceCardSchema.parse(await ok(`/v1/assets/${moved}`, 'admin'));
        const t = await times(moved);
        expect(a.latest.valuesTs).toBe(t.valuesTs);
        expect(a.latest.values.map((v) => [v.key, v.value, v.ts])).toEqual([['kw', 8, t.valuesTs]]);
      });

      it('a reading exactly at the move time belongs to the new project and is shown', async () => {
        await admin.query(
          `UPDATE telemetry.latest_packet SET values_ts = (SELECT valid_from FROM core.asset_project_period
                                                          WHERE asset_id = $1 AND valid_to IS NULL)
          WHERE asset_id = $1`,
          [moved],
        );
        try {
          const c = deviceCardSchema.parse(await ok(`/v1/assets/${moved}`, 'project_manager'));
          expect(c.latest.valuesTs).not.toBeNull();
          expect(c.latest.values.map((v) => v.value)).toEqual([8]);
        } finally {
          await admin.query(
            `UPDATE telemetry.latest_packet SET values_ts = now() - interval '2 hours' WHERE asset_id = $1`,
            [moved],
          );
        }
      });

      it('round trip P5 -> P1 -> P5: values read in the earlier P5 period are hidden from P5 users (fails closed)', async () => {
        const c = deviceCardSchema.parse(await ok(`/v1/assets/${roundTrip}`, 'site_user'));
        expect(c.latest.ts).not.toBeNull();
        expect(c.latest).toMatchObject({ valuesTs: null, values: [] });
        // P1's project manager no longer has the asset at all.
        expect((await api.get(`/v1/assets/${roundTrip}`, 'project_manager')).statusCode).toBe(404);
      });
    });

    describe('out of scope', () => {
      it.each(['site_user', 'viewer'])(
        '%s gets 404 for the device card, energy summary and energy assets',
        async (user) => {
          for (const url of [
            `/v1/assets/${carried}`,
            `/v1/assets/${site}`,
            `/v1/projects/${P1}/energy/summary`,
            `/v1/projects/${P1}/energy/assets`,
          ]) {
            const res = await api.get(url, user);
            expect(res.statusCode, `${user} ${url}`).toBe(404);
            expect(res.body).not.toContain('valuesTs');
            expect(res.body).not.toContain('12.5');
          }
        },
      );
    });
  },
);
