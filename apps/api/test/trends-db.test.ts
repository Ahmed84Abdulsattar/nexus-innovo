import { testDatabaseAdminUrl } from '@nexus/db/testing';
import { trendResponseSchema } from '@nexus/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createHistoryFixture,
  type HistoryFixture,
  HISTORY_REVIEWED,
  P1,
  NO_SUCH,
  DAY,
  days,
  mins,
} from './helpers/history-fixture.js';

describe.skipIf(testDatabaseAdminUrl === undefined)('trend API on PostgreSQL (S5-03)', () => {
  let fx: HistoryFixture;
  let app: HistoryFixture['app'];
  let admin: HistoryFixture['admin'];
  let get: HistoryFixture['get'];
  let setSetting: HistoryFixture['setSetting'];
  let addAsset: HistoryFixture['addAsset'];
  let rollup1d: HistoryFixture['rollup1d'];
  let dg: string;
  let dgLoc: string;
  let moved: string;
  let straddle: string;
  let unassigned: string;
  let siteMetric: string;
  let otherProject: string;

  beforeAll(async () => {
    fx = await createHistoryFixture();
    ({ app, admin, get, setSetting, addAsset, rollup1d } = fx);
    ({ dg, dgLoc, moved, straddle, unassigned, siteMetric, otherProject } = fx.ids);
  }, 180_000);
  afterAll(async () => {
    await fx?.close();
  });

  describe('GET /assets/{assetId}/trend', () => {
    it('day uses 5-minute buckets, as stored, with coverage and no gap filling', async () => {
      const res = await get(`/v1/assets/${dg}/trend?parameter=kw&range=day`, 'project_manager');
      expect(res.statusCode, res.body).toBe(200);
      const t = trendResponseSchema.parse(res.json());
      expect(t.resolution).toBe('5m');
      expect(t.bucketSeconds).toBe(300);
      expect(t.timezone).toBe('Asia/Dubai');
      expect(t.displayName).toBe('Active power');
      expect(t.unit).toBe('kW');
      // Slots 3, 4, 6, 7, 50 and 200 ago are inside 24 h (288 slots); 5 and 8.. are missing, not zero.
      expect(mins(t)).toEqual([200, 50, 7, 6, 4, 3]);
      expect(t.points[5]).toMatchObject({
        min: 3,
        max: 13,
        avg: 8.5,
        last: 9,
        count: 5,
        packets: 5,
        expectedPackets: 5,
      });
      expect(Date.parse(t.to) - Date.parse(t.from)).toBe(DAY);
    });

    it('week uses hourly buckets', async () => {
      const res = await get(`/v1/assets/${dg}/trend?parameter=kw&range=week`, 'project_manager');
      const t = trendResponseSchema.parse(res.json());
      expect(t.resolution).toBe('1h');
      expect(t.bucketSeconds).toBe(3_600);
      expect(mins(t)).toEqual([100, 30, 6, 5, 3, 2]);
      expect(t.points[0]).toMatchObject({ packets: 58, expectedPackets: 60, count: 58 });
    });

    it('month and year use Dubai-day buckets and the window is whole Dubai days', async () => {
      const month = trendResponseSchema.parse(
        (await get(`/v1/assets/${dg}/trend?parameter=kw&range=month`, 'project_manager')).json(),
      );
      expect(month.resolution).toBe('1d');
      expect(month.bucketSeconds).toBe(86_400);
      // Day 3 has no row: absent, not zero. Day 40 is outside the 30-day window.
      expect(mins(month)).toEqual([7, 6, 5, 4, 2, 1]);
      for (const p of month.points)
        expect(new Date(p.t).toISOString().slice(11)).toBe('20:00:00.000Z');
      expect(month.points[0]).toMatchObject({ packets: 1300, expectedPackets: 1440 });
      expect(Date.parse(month.to) - Date.parse(month.from)).toBe(30 * DAY);
      expect(month.from.slice(11)).toBe('20:00:00.000Z');
      expect(month.to.slice(11)).toBe('20:00:00.000Z');

      const year = trendResponseSchema.parse(
        (await get(`/v1/assets/${dg}/trend?parameter=kw&range=year`, 'project_manager')).json(),
      );
      expect(year.resolution).toBe('1d');
      expect(mins(year)).toEqual([300, 200, 100, 40, 7, 6, 5, 4, 2, 1]);
      expect(Date.parse(year.to) - Date.parse(year.from)).toBe(365 * DAY);
    });

    it('a day window older than the 5-minute retention falls back to hourly and says so', async () => {
      const end = new Date(Date.now() - 70 * DAY).toISOString();
      const res = await get(
        `/v1/assets/${dg}/trend?parameter=kw&range=day&end=${encodeURIComponent(end)}`,
        'project_manager',
      );
      expect(res.statusCode, res.body).toBe(200);
      const t = trendResponseSchema.parse(res.json());
      expect(t.resolution).toBe('1h');
      expect(t.points).toEqual([]);
    });

    it('a parameter the asset never reported gives no points; one the admin hid gives none either', async () => {
      const res = await get(`/v1/assets/${dg}/trend?parameter=nope&range=week`, 'project_manager');
      expect(trendResponseSchema.parse(res.json())).toMatchObject({
        points: [],
        displayName: null,
        unit: null,
      });
      await admin.query(
        `UPDATE telemetry.rollup_1d SET stats = stats || jsonb_build_object('secret', jsonb_build_object('min', 1, 'max', 2, 'avg', 1.5, 'last', 2, 'n', 3)) WHERE asset_id = $1`,
        [dg],
      );
      const hidden = await get(
        `/v1/assets/${dg}/trend?parameter=secret&range=month`,
        'project_manager',
      );
      expect(trendResponseSchema.parse(hidden.json()).points).toEqual([]);
    });

    it('site-level records can be trended too', async () => {
      const res = await get(
        `/v1/assets/${siteMetric}/trend?parameter=kw&range=month`,
        'project_manager',
      );
      expect(mins(trendResponseSchema.parse(res.json()))).toEqual([2, 1]);
    });

    it('an asset that moved shows each project only its own period (first project owns the earlier readings)', async () => {
      const url = `/v1/assets/${moved}/trend?parameter=kw&range=month`;
      // Window = the 30 Dubai days up to and including today: rows 1..29 are inside it (row 30 is the 30th day back).
      const a = trendResponseSchema.parse((await get(url, 'project_manager')).json());
      const b = trendResponseSchema.parse((await get(url, 'site_user')).json());
      const all = trendResponseSchema.parse((await get(url, 'admin')).json());
      // P1 (project manager): days before the move, 11 and older. The move is at the midnight 10 days ago.
      expect(Math.min(...mins(a))).toBeGreaterThanOrEqual(11);
      expect(mins(a).length).toBeGreaterThan(0);
      // P5 (site user): days 10 .. 1 only.
      expect(mins(b)).toEqual([10, 9, 8, 7, 6, 5, 4, 3, 2, 1]);
      // Both periods together are every stored day: nothing lost, nothing counted twice.
      expect(mins(all).sort((x, y) => x - y)).toEqual(
        [...mins(a), ...mins(b)].sort((x, y) => x - y),
      );
      expect(days(a).some((t) => days(b).includes(t))).toBe(false);
    });

    it('the earlier history of the first project stays visible to it after the asset left', async () => {
      const res = trendResponseSchema.parse(
        (await get(`/v1/assets/${moved}/trend?parameter=kw&range=year`, 'project_manager')).json(),
      );
      expect(mins(res)).toEqual(Array.from({ length: 20 }, (_, i) => 30 - i));
    });

    it('a bucket that straddles the move is shown to neither project', async () => {
      const url = `/v1/assets/${straddle}/trend?parameter=kw&range=year`;
      const a = mins(trendResponseSchema.parse((await get(url, 'project_manager')).json()));
      const b = mins(trendResponseSchema.parse((await get(url, 'site_user')).json()));
      expect(a).not.toContain(10);
      expect(b).not.toContain(10);
      expect(a).toContain(11);
      expect(b).toContain(9);
      expect(a.every((m) => m >= 11)).toBe(true);
      expect(b.every((m) => m <= 9)).toBe(true);
    });

    it('never returns a position key of a withheld category, but other parameters work', async () => {
      const lat = trendResponseSchema.parse(
        (
          await get(`/v1/assets/${dgLoc}/trend?parameter=lat&range=month`, 'project_manager')
        ).json(),
      );
      expect(lat).toMatchObject({ withheld: true, points: [] });
      const kw = trendResponseSchema.parse(
        (await get(`/v1/assets/${dgLoc}/trend?parameter=kw&range=month`, 'project_manager')).json(),
      );
      expect(kw.withheld).toBe(false);
      expect(kw.points.length).toBe(2);
      // A category that is not withheld shows its lat.
      const ok = trendResponseSchema.parse(
        (await get(`/v1/assets/${dg}/trend?parameter=lat&range=month`, 'project_manager')).json(),
      );
      expect(ok.withheld).toBe(false);
    });

    it('fails closed on position keys when the privacy setting is unreadable or the category is unknown', async () => {
      const unknownCat = await addAsset({ project: P1, name: 'No category', sourceTypeId: null });
      await rollup1d(unknownCat, [1], 'lat');
      const url = `/v1/assets/${unknownCat}/trend?parameter=lat&range=month`;
      expect(trendResponseSchema.parse((await get(url, 'project_manager')).json())).toMatchObject({
        withheld: true,
        points: [],
      });
      await setSetting('privacy.location_withheld_category_ids', 'broken');
      try {
        const res = await get(
          `/v1/assets/${dg}/trend?parameter=latitude&range=month`,
          'project_manager',
        );
        expect(trendResponseSchema.parse(res.json()).withheld).toBe(true);
      } finally {
        await setSetting('privacy.location_withheld_category_ids', ['67', '132', '98']);
      }
    });

    it('Q71: withholds the position keys of an unreviewed category, also with nothing withheld', async () => {
      const unreviewed = await addAsset({ project: P1, name: 'Unreviewed', sourceTypeId: '555' });
      await rollup1d(unreviewed, [1], 'lat');
      const url = `/v1/assets/${unreviewed}/trend?parameter=lat&range=month`;
      await setSetting('privacy.location_withheld_category_ids', []);
      try {
        expect(trendResponseSchema.parse((await get(url, 'project_manager')).json())).toMatchObject(
          { withheld: true, points: [] },
        );
        // Reviewed: the same key is an ordinary series.
        await setSetting('privacy.location_reviewed_category_ids', [...HISTORY_REVIEWED, '555']);
        expect(trendResponseSchema.parse((await get(url, 'project_manager')).json()).withheld).toBe(
          false,
        );
        // A missing reviewed list hides it again (fail closed).
        await admin.query(
          `DELETE FROM core.setting WHERE key = 'privacy.location_reviewed_category_ids'`,
        );
        expect(trendResponseSchema.parse((await get(url, 'project_manager')).json()).withheld).toBe(
          true,
        );
      } finally {
        await setSetting('privacy.location_withheld_category_ids', ['67', '132', '98']);
        await setSetting('privacy.location_reviewed_category_ids', HISTORY_REVIEWED);
      }
    });

    it('401 without a token, 403 without telemetry.history', async () => {
      expect(
        (
          await app.inject({
            method: 'GET',
            url: `/v1/assets/${dg}/trend?parameter=kw&range=day`,
          })
        ).statusCode,
      ).toBe(401);
      expect(
        (await get(`/v1/assets/${dg}/trend?parameter=kw&range=day`, 'viewer')).statusCode,
      ).toBe(403);
    });

    it('404 (one body) for an out-of-scope, unassigned, unknown or malformed asset id', async () => {
      const bodies: string[] = [];
      for (const id of [otherProject, unassigned, NO_SUCH, 'not-a-uuid']) {
        const res = await get(`/v1/assets/${id}/trend?parameter=kw&range=day`, 'project_manager');
        expect(res.statusCode, id).toBe(404);
        bodies.push(
          JSON.stringify({ ...res.json(), instance: undefined, correlationId: undefined }),
        );
      }
      expect(new Set(bodies).size).toBe(1);
      // The unassigned asset is hidden from admins too (Q66).
      expect(
        (await get(`/v1/assets/${unassigned}/trend?parameter=kw&range=day`, 'admin')).statusCode,
      ).toBe(404);
      expect(
        (await get(`/v1/assets/${dg}/trend?parameter=kw&range=day`, 'site_user')).statusCode,
      ).toBe(404);
    });

    it('422 for a bad range, missing parameter or bad end', async () => {
      for (const q of [
        'parameter=kw&range=decade',
        'range=day',
        'parameter=kw&range=day&end=yesterday',
      ]) {
        expect((await get(`/v1/assets/${dg}/trend?${q}`, 'project_manager')).statusCode, q).toBe(
          422,
        );
      }
    });
  });
});
