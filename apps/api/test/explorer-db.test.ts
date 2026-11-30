import { testDatabaseAdminUrl } from '@nexus/db/testing';
import { assetParametersResponseSchema, explorerResponseSchema } from '@nexus/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createHistoryFixture,
  type HistoryFixture,
  P1,
  NO_SUCH,
  DAY,
  mins,
} from './helpers/history-fixture.js';

describe.skipIf(testDatabaseAdminUrl === undefined)('explorer API on PostgreSQL (S7-01)', () => {
  let fx: HistoryFixture;
  let app: HistoryFixture['app'];
  let admin: HistoryFixture['admin'];
  let get: HistoryFixture['get'];
  let post: HistoryFixture['post'];
  let addAsset: HistoryFixture['addAsset'];
  let rollup1d: HistoryFixture['rollup1d'];
  let dubaiMidnight: HistoryFixture['dubaiMidnight'];
  let dg: string;
  let dgLoc: string;
  let moved: string;
  let unassigned: string;
  let otherProject: string;

  beforeAll(async () => {
    fx = await createHistoryFixture();
    ({ app, admin, get, post, addAsset, rollup1d, dubaiMidnight } = fx);
    ({ dg, dgLoc, moved, unassigned, otherProject } = fx.ids);
  }, 180_000);
  afterAll(async () => {
    await fx?.close();
  });

  describe('GET /assets/{assetId}/parameters', () => {
    it('lists the parameters with metadata, without hidden ones or withheld positions', async () => {
      const res = await get(`/v1/assets/${dg}/parameters`, 'project_manager');
      expect(res.statusCode, res.body).toBe(200);
      const p = assetParametersResponseSchema.parse(res.json());
      expect(p.items.map((i) => i.key)).toEqual(['hz', 'kw', 'lat']);
      expect(p.items.find((i) => i.key === 'kw')).toMatchObject({
        displayName: 'Active power',
        unit: 'kW',
        dataType: 'number',
      });
      const loc = assetParametersResponseSchema.parse(
        (await get(`/v1/assets/${dgLoc}/parameters`, 'project_manager')).json(),
      );
      expect(loc.items.map((i) => i.key)).toEqual(['hz', 'kw']);
    });
    it('401, 403, 404', async () => {
      expect(
        (await app.inject({ method: 'GET', url: `/v1/assets/${dg}/parameters` })).statusCode,
      ).toBe(401);
      expect((await get(`/v1/assets/${dg}/parameters`, 'site_user')).statusCode).toBe(403);
      for (const id of [otherProject, unassigned, NO_SUCH, 'x']) {
        expect((await get(`/v1/assets/${id}/parameters`, 'project_manager')).statusCode, id).toBe(
          404,
        );
      }
    });
  });

  describe('POST /explorer/query', () => {
    const body = (extra: Record<string, unknown> = {}) => ({
      series: [{ assetId: dg, parameter: 'kw' }],
      from: new Date(Date.now() - 6 * DAY).toISOString(),
      to: new Date().toISOString(),
      ...extra,
    });

    it('picks the resolution from the range', async () => {
      const now = Date.now();
      const cases: [number, string, number][] = [
        [3 * 3_600_000, 'packet', 0],
        [2 * DAY, '5m', 300],
        [7 * DAY, '5m', 300],
        [8 * DAY, '1h', 3_600],
        [89 * DAY, '1h', 3_600],
        [200 * DAY, '1d', 86_400],
      ];
      for (const [span, resolution, bucketSeconds] of cases) {
        const res = await post(
          '/v1/explorer/query',
          {
            series: [{ assetId: dg, parameter: 'kw' }],
            from: new Date(now - span).toISOString(),
            to: new Date(now).toISOString(),
          },
          'project_manager',
        );
        expect(res.statusCode, `${span}: ${res.body}`).toBe(200);
        const r = explorerResponseSchema.parse(res.json());
        expect(r.resolution, String(span)).toBe(resolution);
        expect(r.bucketSeconds).toBe(bucketSeconds);
      }
      // Older than the 5-minute retention: a 3-day range is hourly.
      const old = await post(
        '/v1/explorer/query',
        {
          series: [{ assetId: dg, parameter: 'kw' }],
          from: new Date(now - 100 * DAY).toISOString(),
          to: new Date(now - 97 * DAY).toISOString(),
        },
        'project_manager',
      );
      expect(explorerResponseSchema.parse(old.json()).resolution).toBe('1h');
    });

    it('returns per-series buckets as stored, with metadata, gaps absent', async () => {
      const res = await post('/v1/explorer/query', body({ resolution: '1d' }), 'project_manager');
      expect(res.statusCode, res.body).toBe(200);
      const r = explorerResponseSchema.parse(res.json());
      expect(r.series).toHaveLength(1);
      const s = r.series[0]!;
      expect(s).toMatchObject({
        assetId: dg,
        assetName: 'DG north',
        parameter: 'kw',
        displayName: 'Active power',
        unit: 'kW',
        withheld: false,
        compare: null,
      });
      expect(mins(s)).toEqual([6, 5, 4, 2, 1]); // day 3 absent
    });

    it('returns raw readings up to 6 hours, scoped by period', async () => {
      await admin.query(
        `INSERT INTO telemetry.packet (asset_id, ts, values)
           SELECT $1, now() - make_interval(mins => m), jsonb_build_object('kw', 100 + m, 'name', 'text')
             FROM unnest(ARRAY[10, 20, 30]) m`,
        [dg],
      );
      const res = await post(
        '/v1/explorer/query',
        {
          series: [{ assetId: dg, parameter: 'kw' }],
          from: new Date(Date.now() - 3_600_000).toISOString(),
          to: new Date().toISOString(),
        },
        'project_manager',
      );
      const r = explorerResponseSchema.parse(res.json());
      expect(r.resolution).toBe('packet');
      expect(r.series[0]!.points.map((p) => p.avg)).toEqual([130, 120, 110]);
      expect(r.series[0]!.points[0]).toMatchObject({
        min: 130,
        max: 130,
        last: 130,
        count: 1,
        expectedPackets: null,
      });
      // Text values are not charted.
      const text = await post(
        '/v1/explorer/query',
        {
          series: [{ assetId: dg, parameter: 'name' }],
          from: new Date(Date.now() - 3_600_000).toISOString(),
          to: new Date().toISOString(),
        },
        'project_manager',
      );
      expect(explorerResponseSchema.parse(text.json()).series[0]!.points).toEqual([]);
    });

    it('compare returns the same series for the previous period, never a sum', async () => {
      const res = await post(
        '/v1/explorer/query',
        {
          series: [
            { assetId: dg, parameter: 'kw' },
            { assetId: dgLoc, parameter: 'kw' },
          ],
          from: (await dubaiMidnight(4)).toISOString(),
          to: (await dubaiMidnight(0)).toISOString(),
          resolution: '1d',
          compare: 'previous_period',
        },
        'project_manager',
      );
      expect(res.statusCode, res.body).toBe(200);
      const r = explorerResponseSchema.parse(res.json());
      expect(r.series).toHaveLength(2);
      const s = r.series[0]!;
      expect(s.compare).not.toBeNull();
      const c = s.compare!;
      expect(c.shiftSeconds).toBe(4 * 86_400);
      expect(Date.parse(r.to) - Date.parse(c.to)).toBe(c.shiftSeconds * 1000);
      expect(Date.parse(r.from) - Date.parse(c.from)).toBe(c.shiftSeconds * 1000);
      // Current window = Dubai days 4..1 (3 is a gap). Previous window = days 8..5 (8 has no row).
      expect(mins(s)).toEqual([4, 2, 1]);
      expect(mins(c)).toEqual([7, 6, 5]);
      // Line up: compare t + shift is inside the main range.
      for (const p of c.points) {
        const shifted = Date.parse(p.t) + c.shiftSeconds * 1000;
        expect(shifted).toBeGreaterThanOrEqual(Date.parse(r.from));
      }
      // No series holds a combined value.
      expect(r.series[1]!.assetId).toBe(dgLoc);
      expect(mins(r.series[1]!)).toEqual([2, 1]);
    });

    it("scopes every series by period: a moved asset shows only the caller's own project", async () => {
      const q = (user: string) =>
        post(
          '/v1/explorer/query',
          {
            series: [{ assetId: moved, parameter: 'kw' }],
            from: new Date(Date.now() - 40 * DAY).toISOString(),
            to: new Date().toISOString(),
            resolution: '1d',
          },
          user,
        );
      const a = explorerResponseSchema.parse((await q('project_manager')).json()).series[0]!;
      const b = explorerResponseSchema.parse((await q('admin')).json()).series[0]!;
      expect(mins(a).every((m) => m >= 11)).toBe(true);
      expect(mins(b).length).toBe(30);
      // The site user (the other project) has no explorer.use; the P5 side of the split is in the trend tests.
    });

    it('withheld positions come back empty and flagged', async () => {
      const res = await post(
        '/v1/explorer/query',
        {
          series: [
            { assetId: dgLoc, parameter: 'lat' },
            { assetId: dgLoc, parameter: 'kw' },
          ],
          from: new Date(Date.now() - 7 * DAY).toISOString(),
          to: new Date().toISOString(),
          resolution: '1d',
        },
        'project_manager',
      );
      const r = explorerResponseSchema.parse(res.json());
      expect(r.series[0]).toMatchObject({ parameter: 'lat', withheld: true, points: [] });
      expect(r.series[1]!.points.length).toBe(2);
    });

    it('401, 403 (no explorer.use), 404 for out-of-scope assets (also when mixed with allowed ones)', async () => {
      expect(
        (
          await app.inject({
            method: 'POST',
            url: '/v1/explorer/query',
            payload: body() as never,
          })
        ).statusCode,
      ).toBe(401);
      expect((await post('/v1/explorer/query', body(), 'site_user')).statusCode).toBe(403);
      expect((await post('/v1/explorer/query', body(), 'viewer')).statusCode).toBe(403);
      for (const id of [otherProject, unassigned, NO_SUCH]) {
        const res = await post(
          '/v1/explorer/query',
          body({
            series: [
              { assetId: dg, parameter: 'kw' },
              { assetId: id, parameter: 'kw' },
            ],
          }),
          'project_manager',
        );
        expect(res.statusCode, id).toBe(404);
      }
    });

    it('422 for the limits: series, range per resolution, retention, points, bad bodies', async () => {
      const now = Date.now();
      const nine = Array.from({ length: 9 }, (_, i) => ({ assetId: dg, parameter: `p${i}` }));
      const cases: [string, Record<string, unknown>][] = [
        ['9 series', body({ series: nine })],
        ['no series', body({ series: [] })],
        [
          'same series twice',
          body({
            series: [
              { assetId: dg, parameter: 'kw' },
              { assetId: dg, parameter: 'kw' },
            ],
          }),
        ],
        [
          'from after to',
          body({ from: new Date(now).toISOString(), to: new Date(now - DAY).toISOString() }),
        ],
        [
          'raw over 6 h',
          body({
            resolution: 'packet',
            from: new Date(now - 7 * 3_600_000).toISOString(),
            to: new Date(now).toISOString(),
          }),
        ],
        [
          '5m over 7 days',
          body({
            resolution: '5m',
            from: new Date(now - 8 * DAY).toISOString(),
            to: new Date(now).toISOString(),
          }),
        ],
        [
          '1h over 90 days',
          body({
            resolution: '1h',
            from: new Date(now - 91 * DAY).toISOString(),
            to: new Date(now).toISOString(),
          }),
        ],
        [
          '1d over 1830 days',
          body({
            resolution: '1d',
            from: new Date(now - 1831 * DAY).toISOString(),
            to: new Date(now).toISOString(),
          }),
        ],
        [
          '5m older than its retention',
          body({
            resolution: '5m',
            from: new Date(now - 100 * DAY).toISOString(),
            to: new Date(now - 99 * DAY).toISOString(),
          }),
        ],
        ['unknown resolution', body({ resolution: '2h' })],
        ['unknown compare', body({ compare: 'next_period' })],
        [
          'too many points',
          {
            series: Array.from({ length: 8 }, (_, i) => ({ assetId: dg, parameter: `p${i}` })),
            from: new Date(now - 7 * DAY).toISOString(),
            to: new Date(now).toISOString(),
            resolution: '5m',
            compare: 'previous_period',
          },
        ],
        ['not a uuid', body({ series: [{ assetId: 'nope', parameter: 'kw' }] })],
        ['empty parameter', body({ series: [{ assetId: dg, parameter: '' }] })],
      ];
      for (const [name, payload] of cases) {
        const res = await post('/v1/explorer/query', payload, 'project_manager');
        expect(res.statusCode, `${name}: ${res.body}`).toBe(422);
      }
    });

    it('accepts exactly 8 series and a 7-day 5-minute range', async () => {
      const res = await post(
        '/v1/explorer/query',
        {
          series: Array.from({ length: 8 }, (_, i) => ({
            assetId: dg,
            parameter: i === 0 ? 'kw' : `p${i}`,
          })),
          from: new Date(Date.now() - 7 * DAY + 60_000).toISOString(),
          to: new Date().toISOString(),
          resolution: '5m',
        },
        'project_manager',
      );
      expect(res.statusCode, res.body).toBe(200);
      expect(explorerResponseSchema.parse(res.json()).series).toHaveLength(8);
    });
  });

  describe('POST /explorer/export', () => {
    const exportBody = () => ({
      series: [{ assetId: dg, parameter: 'kw' }],
      from: new Date(Date.now() - 7 * DAY).toISOString(),
      to: new Date().toISOString(),
      resolution: '1d',
    });
    const auditRows = async () =>
      (
        await admin.query(
          `SELECT * FROM audit.log WHERE action = 'export.explorer_csv' ORDER BY id`,
        )
      ).rows;

    it('streams CSV, one row per bucket, and writes the audit row in the same request', async () => {
      const before = (await auditRows()).length;
      const res = await post('/v1/explorer/export', exportBody(), 'project_manager');
      expect(res.statusCode, res.body).toBe(200);
      expect(res.headers['content-type']).toContain('text/csv');
      expect(res.headers['content-disposition']).toMatch(
        /^attachment; filename="nexus-explorer-\d{4}-\d{2}-\d{2}\.csv"$/,
      );
      expect(res.headers['cache-control']).toBe('no-store');
      const lines = res.body.split('\r\n').filter((l) => l !== '');
      expect(lines[0]).toBe(
        'asset_id,asset_name,parameter,display_name,unit,range,bucket_start_utc,bucket_start_dubai,resolution,min,avg,max,last,count,packets,expected_packets',
      );
      expect(lines).toHaveLength(1 + 6);
      const first = lines[1]!.split(',');
      expect(first.slice(0, 6)).toEqual([dg, 'DG north', 'kw', 'Active power', 'kW', 'selected']);
      expect(first[6]).toMatch(/T20:00:00\.000Z$/);
      expect(first[7]).toMatch(/ 00:00:00$/); // Dubai midnight
      expect(first.slice(8)).toEqual(['1d', '7', '12.5', '17', '13', '1000', '1300', '1440']);

      const rows = await auditRows();
      expect(rows).toHaveLength(before + 1);
      const row = rows[rows.length - 1];
      expect(row).toMatchObject({
        action: 'export.explorer_csv',
        target_type: 'asset',
        target_id: dg,
      });
      expect(row.user_id).not.toBeNull();
      expect(row.details).toMatchObject({
        assetIds: [dg],
        parameters: ['kw'],
        resolution: '1d',
        rows: 6,
      });
      expect(typeof row.details.from).toBe('string');
      expect(row.correlation_id).toBeTruthy();
    });

    it('includes the compare rows with their own range label', async () => {
      const res = await post(
        '/v1/explorer/export',
        {
          ...exportBody(),
          from: (await dubaiMidnight(4)).toISOString(),
          to: new Date().toISOString(),
          compare: 'previous_period',
        },
        'project_manager',
      );
      expect(res.statusCode, res.body).toBe(200);
      const lines = res.body
        .split('\r\n')
        .filter((l) => l !== '')
        .slice(1);
      expect(lines.filter((l) => l.includes(',selected,'))).toHaveLength(3);
      expect(lines.filter((l) => l.includes(',previous_period,'))).toHaveLength(3);
    });

    it('guards text cells against formula injection and quotes commas and quotes', async () => {
      const evil = await addAsset({ project: P1, name: '=HYPERLINK("http://x","go"),+1' });
      await admin.query(
        `INSERT INTO telemetry.parameter (source_system, source_type_name, key, display_name, unit)
           VALUES ('sample', 'DGX', '@sum', '-2+3', '=1')`,
      );
      await rollup1d(evil, [1], '@sum');
      const res = await post(
        '/v1/explorer/export',
        {
          series: [{ assetId: evil, parameter: '@sum' }],
          from: new Date(Date.now() - 3 * DAY).toISOString(),
          to: new Date().toISOString(),
          resolution: '1d',
        },
        'project_manager',
      );
      expect(res.statusCode, res.body).toBe(200);
      const line = res.body.split('\r\n')[1]!;
      // Name starts with "=": prefixed with ' and quoted (it holds commas and quotes, which are doubled).
      expect(line).toContain(`,"'=HYPERLINK(""http://x"",""go""),+1",`);
      expect(line).toContain(`,'@sum,'-2+3,'=1,selected,`);
    });

    it('403 without explorer.export, 401, 404 out of scope (and then no audit row), 422 limits', async () => {
      const before = (await auditRows()).length;
      expect(
        (
          await app.inject({
            method: 'POST',
            url: '/v1/explorer/export',
            payload: exportBody() as never,
          })
        ).statusCode,
      ).toBe(401);
      expect((await post('/v1/explorer/export', exportBody(), 'site_user')).statusCode).toBe(403);
      expect((await post('/v1/explorer/export', exportBody(), 'viewer')).statusCode).toBe(403);
      for (const id of [otherProject, unassigned, NO_SUCH]) {
        const res = await post(
          '/v1/explorer/export',
          { ...exportBody(), series: [{ assetId: id, parameter: 'kw' }] },
          'project_manager',
        );
        expect(res.statusCode, id).toBe(404);
      }
      const bad = await post(
        '/v1/explorer/export',
        {
          ...exportBody(),
          from: new Date(Date.now() - 100 * DAY).toISOString(),
          resolution: '1h',
        },
        'project_manager',
      );
      expect(bad.statusCode).toBe(422);
      expect((await auditRows()).length).toBe(before);
    });

    it('does not export withheld positions (header only) and honours the explorer.csv_export flag', async () => {
      const res = await post(
        '/v1/explorer/export',
        { ...exportBody(), series: [{ assetId: dgLoc, parameter: 'lat' }] },
        'project_manager',
      );
      expect(res.statusCode).toBe(200);
      expect(res.body.split('\r\n').filter((l) => l !== '')).toHaveLength(1);
      await admin.query(
        `UPDATE core.feature_flag SET enabled = false WHERE key = 'explorer.csv_export'`,
      );
      try {
        const off = await post('/v1/explorer/export', exportBody(), 'project_manager');
        expect(off.statusCode).toBe(403);
      } finally {
        await admin.query(
          `UPDATE core.feature_flag SET enabled = true WHERE key = 'explorer.csv_export'`,
        );
      }
    });
  });
});
