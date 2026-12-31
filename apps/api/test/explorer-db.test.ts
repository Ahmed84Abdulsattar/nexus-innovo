import { testDatabaseAdminUrl } from '@nexus/db/testing';
import { assetParametersResponseSchema, explorerResponseSchema } from '@nexus/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ExplorerService } from '../src/modules/explorer/explorer.service.js';
import { ExportLimiter } from '../src/modules/explorer/export-limiter.js';
import { boundedCount } from '../src/modules/trends/history-reader.js';
import {
  createHistoryFixture,
  type HistoryFixture,
  P1,
  P2,
  P5,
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
    fx = await createHistoryFixture({ perProjectAccess: true }); // the scope rules, ADR 0024 keeps them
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
    it('an asset with no project (Q112): the all-projects admin gets the list, everyone else the 404', async () => {
      const res = await get(`/v1/assets/${unassigned}/parameters`, 'admin');
      expect(res.statusCode, res.body).toBe(200);
      const p = assetParametersResponseSchema.parse(res.json());
      expect(p.assetId).toBe(unassigned);
      // Without the hidden one, with the metadata and the stored last sighting.
      expect(p.items.map((i) => i.key)).toEqual(['hz', 'kw', 'lat']);
      expect(p.items.find((i) => i.key === 'kw')).toMatchObject({ unit: 'kW' });
      expect(p.items.every((i) => i.lastSeenAt !== null)).toBe(true);
      for (const user of ['leadership', 'project_manager']) {
        const [none, unknown] = await Promise.all(
          [unassigned, NO_SUCH].map((id) => get(`/v1/assets/${id}/parameters`, user)),
        );
        expect(none!.statusCode, user).toBe(404);
        expect({ ...none!.json(), correlationId: '' }).toEqual({
          ...unknown!.json(),
          correlationId: '',
        });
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

  describe('an asset with no project in query and export (Q160): the all-projects admin only', () => {
    const body = (ids: string[], extra: Record<string, unknown> = {}) => ({
      series: ids.map((assetId) => ({ assetId, parameter: 'kw' })),
      from: new Date(Date.now() - 7 * DAY).toISOString(),
      to: new Date().toISOString(),
      resolution: '1d',
      ...extra,
    });
    const query = async (ids: string[], user: string, extra: Record<string, unknown> = {}) => {
      const res = await post('/v1/explorer/query', body(ids, extra), user);
      expect(res.statusCode, `${user}: ${res.body}`).toBe(200);
      return explorerResponseSchema.parse(res.json());
    };
    /** The `min` cells of the CSV (the day offset) per asset id, oldest first. */
    const exported = async (ids: string[], user: string, extra: Record<string, unknown> = {}) => {
      const res = await post('/v1/explorer/export', body(ids, extra), user);
      expect(res.statusCode, `${user}: ${res.body}`).toBe(200);
      const out: Record<string, number[]> = {};
      // The first line is the header, behind the byte order mark.
      for (const line of res.body.split('\r\n').slice(1)) {
        if (line === '') continue;
        const cells = line.split(',');
        (out[cells[0]!.replaceAll('"', '')] ??= []).push(Number(cells[9]));
      }
      return out;
    };
    /** The 404 of both routes, without the correlation id: one text to compare. */
    const refused = async (ids: string[], user: string): Promise<string> => {
      const texts: string[] = [];
      for (const route of ['query', 'export']) {
        const res = await post(`/v1/explorer/${route}`, body(ids), user);
        expect(res.statusCode, `${user} ${route}: ${res.body}`).toBe(404);
        expect(res.headers['content-type']).toContain('application/problem+json');
        texts.push(JSON.stringify({ ...res.json(), correlationId: undefined }));
      }
      return texts.join('\n');
    };
    const exports = async (): Promise<{ details: Record<string, unknown> }[]> =>
      (
        await admin.query<{ details: Record<string, unknown> }>(
          `SELECT details FROM audit.log WHERE action = 'export.explorer_csv' ORDER BY id`,
        )
      ).rows;

    it('the admin gets its series with the metadata, also in a list with other assets', async () => {
      const one = await query([unassigned], 'admin');
      expect(one.series[0]).toMatchObject({
        assetId: unassigned,
        assetName: 'DG nowhere',
        displayName: 'Active power',
        unit: 'kW',
        withheld: false,
      });
      expect(mins(one.series[0]!)).toEqual([2, 1]);
      const mixed = await query([dg, unassigned, otherProject], 'admin');
      expect(mixed.series.map((s) => [s.assetId, mins(s)])).toEqual([
        [dg, [7, 6, 5, 4, 2, 1]],
        [unassigned, [2, 1]],
        [otherProject, [3, 2, 1]],
      ]);
      // The id is matched in any letter case, as for every other asset.
      expect(mins((await query([unassigned.toUpperCase()], 'admin')).series[0]!)).toEqual([2, 1]);
    });

    it('the admin exports the same rows, with the audit row of every export', async () => {
      const before = (await exports()).length;
      expect(await exported([dg, unassigned], 'admin')).toEqual({
        [dg]: [7, 6, 5, 4, 2, 1],
        [unassigned]: [2, 1],
      });
      const rows = await exports();
      expect(rows).toHaveLength(before + 1);
      expect(rows.at(-1)!.details).toMatchObject({
        assetIds: [dg, unassigned],
        parameters: ['kw'],
        resolution: '1d',
        rows: 8,
      });
    });

    it('everyone else gets the 404 of an unknown id, alone or in a list, and no audit row', async () => {
      const before = (await exports()).length;
      for (const user of ['leadership', 'project_manager']) {
        const unknown = await refused([NO_SUCH], user);
        expect(await refused([unassigned], user), user).toBe(unknown);
        // Nothing says which series was refused, wherever it stands in the list.
        expect(await refused([dg, unassigned], user), user).toBe(unknown);
        expect(await refused([unassigned, dg], user), user).toBe(unknown);
      }
      // One unknown id refuses the admin's whole list too.
      expect(await refused([dg, unassigned, NO_SUCH], 'admin')).toBe(
        await refused([NO_SUCH], 'admin'),
      );
      expect((await exports()).length).toBe(before);
      // Each route's own permission comes first.
      for (const route of ['query', 'export']) {
        for (const user of ['site_user', 'viewer']) {
          const res = await post(`/v1/explorer/${route}`, body([unassigned]), user);
          expect(res.statusCode, `${user} ${route}`).toBe(403);
        }
      }
    });

    it('a retired asset and a site-level record with no project stay 404 for the admin', async () => {
      const retired = await addAsset({ project: null, name: 'DG nowhere, retired' });
      const metric = await addAsset({ project: null, name: 'Site nowhere', kind: 'site_metric' });
      for (const id of [retired, metric]) await rollup1d(id, [1]);
      await admin.query(`UPDATE core.asset SET retired_at = now() WHERE id = $1`, [retired]);
      const unknown = await refused([NO_SUCH], 'admin');
      for (const id of [retired, metric]) {
        expect(await refused([id], 'admin')).toBe(unknown);
        expect(await refused([unassigned, id], 'admin')).toBe(unknown);
      }
    });

    it('raw, 5-minute and hourly data and the compare range are read too', async () => {
      const id = await addAsset({ project: null, name: 'DG nowhere all tables' });
      await rollup1d(id, [1, 2, 3, 5, 6]);
      await fx.rollup1h(id, [2, 3]);
      await fx.rollup5m(id, [3, 4]);
      await admin.query(
        `INSERT INTO telemetry.packet (asset_id, ts, values)
           SELECT $1, now() - make_interval(mins => m), jsonb_build_object('kw', m) FROM unnest(ARRAY[4, 5]) m`,
        [id],
      );
      const hours = (h: number) => ({ from: new Date(Date.now() - h * 3_600_000).toISOString() });
      for (const [resolution, range, want] of [
        ['packet', hours(3), [5, 4]],
        ['5m', hours(24), [4, 3]],
        ['1h', hours(24), [3, 2]],
      ] as const) {
        const extra = { resolution, ...range };
        expect(mins((await query([id], 'admin', extra)).series[0]!), resolution).toEqual(want);
        expect(await exported([id], 'admin', extra), resolution).toEqual({ [id]: want });
      }
      const compare = {
        from: (await dubaiMidnight(3)).toISOString(),
        to: (await dubaiMidnight(0)).toISOString(),
        compare: 'previous_period',
      };
      const s = (await query([id], 'admin', compare)).series[0]!;
      expect(mins(s)).toEqual([3, 2, 1]);
      expect(mins(s.compare!)).toEqual([6, 5]);
      expect(await exported([id], 'admin', compare)).toEqual({ [id]: [3, 2, 1, 6, 5] });
    });

    it('taken out of its project: the whole history for the admin, the old period for the others', async () => {
      const id = await addAsset({ project: P1, name: 'DG taken out (explorer)' });
      await rollup1d(id, [1, 2, 3, 4, 5, 6]);
      await admin.query(`UPDATE core.asset SET project_id = NULL WHERE id = $1`, [id]);
      // Taken out at noon of day 3: the bucket that spans the move is hidden from everybody (Q69).
      const noon = new Date((await dubaiMidnight(3)).getTime() + 12 * 3_600_000);
      await admin.query(`UPDATE core.asset_project_period SET valid_to = $2 WHERE asset_id = $1`, [
        id,
        noon,
      ]);
      const of = async (user: string): Promise<number[]> => {
        const days = mins((await query([id], user)).series[0]!);
        expect(await exported([id], user), user).toEqual({ [id]: days });
        return days;
      };
      expect(await of('admin')).toEqual([6, 5, 4, 2, 1]);
      expect(await of('leadership')).toEqual([6, 5, 4]);
      expect(await of('project_manager')).toEqual([6, 5, 4]);

      // Assigned again at the Dubai midnight of day 1: the time with no project is shown to nobody (Q160 part 2).
      await admin.query(`UPDATE core.asset SET project_id = $2 WHERE id = $1`, [id, P1]);
      await admin.query(
        `UPDATE core.asset_project_period SET valid_from = $2 WHERE asset_id = $1 AND valid_to IS NULL`,
        [id, await dubaiMidnight(1)],
      );
      for (const user of ['admin', 'leadership', 'project_manager']) {
        expect(await of(user), user).toEqual([6, 5, 4, 1]);
      }
    });

    describe('when the access changes', () => {
      const me = async (user: string) =>
        (await get('/v1/me', user)).json<{ id: string; permissions: string[] }>();
      /** Waits for the database's access notification (milliseconds; the cache itself would live 5 minutes). */
      const waitForManage = async (user: string, held: boolean): Promise<void> => {
        for (let i = 0; i < 100; i += 1) {
          if ((await me(user)).permissions.includes('admin.projects.manage') === held) return;
          await new Promise((r) => setTimeout(r, 100));
        }
        throw new Error('the access change was not seen');
      };
      const trend = (user: string) =>
        get(`/v1/assets/${unassigned}/trend?parameter=kw&range=month`, user);
      const explore = (user: string) => post('/v1/explorer/query', body([unassigned]), user);

      // leadership keeps all projects and both permissions, so the rule itself refuses it (404); viewer keeps
      // neither permission (403).
      it.each([
        ['leadership', 404],
        ['viewer', 403],
      ] as const)(
        'an admin who loses the role is refused on the next request (then only %s: %i)',
        async (user, status) => {
          const { id } = await me(user);
          const remove = () =>
            admin.query(`DELETE FROM access.user_role WHERE user_id = $1 AND role_code = 'admin'`, [
              id,
            ]);
          await admin.query(
            `INSERT INTO access.user_role (user_id, role_code) VALUES ($1, 'admin')`,
            [id],
          );
          try {
            await waitForManage(user, true);
            for (const res of [await trend(user), await explore(user)]) {
              expect(res.statusCode, res.body).toBe(200);
            }
            await remove();
            await waitForManage(user, false);
            for (const res of [await trend(user), await explore(user)]) {
              expect(res.statusCode, res.body).toBe(status);
              expect(res.body).not.toContain('DG nowhere');
            }
          } finally {
            await remove();
            await waitForManage(user, false);
          }
        },
      );

      it('admin.projects.manage without all projects gets the same 404 on both routes', async () => {
        const unknown = await refused([NO_SUCH], 'project_manager');
        await admin.query(
          `INSERT INTO access.role_permission (role_code, permission_key) VALUES ('project_manager', 'admin.projects.manage')`,
        );
        try {
          await waitForManage('project_manager', true);
          expect(await refused([unassigned], 'project_manager')).toBe(unknown);
          expect(await refused([dg, unassigned], 'project_manager')).toBe(unknown);
          // Its own projects still open.
          expect(mins((await query([dg], 'project_manager')).series[0]!)).toEqual([
            7, 6, 5, 4, 2, 1,
          ]);
        } finally {
          await admin.query(
            `DELETE FROM access.role_permission WHERE role_code = 'project_manager' AND permission_key = 'admin.projects.manage'`,
          );
          await waitForManage('project_manager', false);
        }
      });
    });

    it('a hidden parameter and a withheld position give no points to the admin', async () => {
      const truck = await addAsset({
        project: null,
        name: 'Truck nowhere (explorer)',
        sourceTypeId: '67',
      });
      await rollup1d(truck, [1], 'lat');
      await rollup1d(truck, [1], 'secret');
      const series = ['lat', 'secret'].map((parameter) => ({ assetId: truck, parameter }));
      const r = await query([truck], 'admin', { series });
      expect(r.series.map((s) => [s.parameter, s.withheld, s.points])).toEqual([
        ['lat', true, []],
        ['secret', false, []],
      ]);
      expect(await exported([truck], 'admin', { series })).toEqual({});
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
      // The file starts with the UTF-8 byte order mark, once, so Excel reads non-ASCII names correctly (N8).
      expect([...res.rawPayload.subarray(0, 4)]).toEqual([0xef, 0xbb, 0xbf, 'a'.charCodeAt(0)]);
      expect(res.body.split('\uFEFF')).toHaveLength(2);
      const lines = res.body.split('\r\n').filter((l) => l !== '');
      expect(lines[0]).toBe(
        '\uFEFFasset_id,asset_name,parameter,display_name,unit,range,bucket_start_utc,bucket_start_dubai,resolution,min,avg,max,last,count,packets,expected_packets',
      );
      expect(lines).toHaveLength(1 + 6);
      const first = lines[1]!.split(',');
      // Every text cell is quoted (A-L3).
      expect(first.slice(0, 6)).toEqual(
        [dg, 'DG north', 'kw', 'Active power', 'kW', 'selected'].map((c) => `"${c}"`),
      );
      expect(first[6]).toMatch(/T20:00:00\.000Z$/);
      expect(first[7]).toMatch(/ 00:00:00"$/); // Dubai midnight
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
      expect(lines.filter((l) => l.includes(',"selected",'))).toHaveLength(3);
      expect(lines.filter((l) => l.includes(',"previous_period",'))).toHaveLength(3);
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
      expect(line).toContain(`,"'@sum","'-2+3","'=1","selected",`);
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
      expect(res.body.startsWith('\uFEFFasset_id,')).toBe(true); // the mark also on a file without rows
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

    it('a missing explorer.csv_export row means off (A-L5)', async () => {
      await admin.query(`DELETE FROM core.feature_flag WHERE key = 'explorer.csv_export'`);
      try {
        expect(
          (await post('/v1/explorer/export', exportBody(), 'project_manager')).statusCode,
        ).toBe(403);
      } finally {
        await admin.query(
          `INSERT INTO core.feature_flag (key, enabled, description)
           VALUES ('explorer.csv_export', true, 'CSV export in data explorer')`,
        );
      }
      expect((await post('/v1/explorer/export', exportBody(), 'project_manager')).statusCode).toBe(
        200,
      );
    });

    it('429 with Retry-After while the user, or the instance, already runs its exports (A-M2b)', async () => {
      const limiter = app.get(ExportLimiter, { strict: false });
      const me = (await get('/v1/me', 'project_manager')).json<{ id: string }>().id;
      const releaseMine = limiter.acquire(me);
      try {
        const res = await post('/v1/explorer/export', exportBody(), 'project_manager');
        expect(res.statusCode).toBe(429);
        expect(Number(res.headers['retry-after'])).toBeGreaterThan(0);
      } finally {
        releaseMine();
      }
      // Two other users fill the instance.
      const a = limiter.acquire('someone-1');
      const b = limiter.acquire('someone-2');
      try {
        expect(
          (await post('/v1/explorer/export', exportBody(), 'project_manager')).statusCode,
        ).toBe(429);
      } finally {
        a();
        b();
      }
      // Released: the slot is free again, also after a failed export (the 404 releases in `catch`).
      const bad = await post(
        '/v1/explorer/export',
        { ...exportBody(), series: [{ assetId: NO_SUCH, parameter: 'kw' }] },
        'project_manager',
      );
      expect(bad.statusCode).toBe(404);
      expect((await post('/v1/explorer/export', exportBody(), 'project_manager')).statusCode).toBe(
        200,
      );
    });
  });

  describe('security review fixes', () => {
    it('retired projects are not readable through any history endpoint, except by a project-managing admin (A-M1)', async () => {
      const ra = await addAsset({ project: P2, name: 'DG in P2' });
      await rollup1d(ra, [1, 2]);
      await admin.query(
        `INSERT INTO telemetry.asset_parameter (asset_id, parameter_id)
         SELECT $1, id FROM telemetry.parameter WHERE source_type_name = 'DGX' AND key = 'kw'`,
        [ra],
      );
      const body = {
        series: [{ assetId: ra, parameter: 'kw' }],
        from: new Date(Date.now() - 5 * DAY).toISOString(),
        to: new Date().toISOString(),
        resolution: '1d',
      };
      const calls = (user: string) => [
        get(`/v1/assets/${ra}/trend?parameter=kw&range=month`, user),
        get(`/v1/assets/${ra}/parameters`, user),
        post('/v1/explorer/query', body, user),
        post('/v1/explorer/export', body, user),
      ];
      const ok = await Promise.all(calls('project_manager'));
      expect(ok.map((r) => r.statusCode)).toEqual([200, 200, 200, 200]);
      await admin.query(`UPDATE core.project SET retired_at = now() WHERE id = $1`, [P2]);
      try {
        const gone = await Promise.all(calls('project_manager'));
        expect(gone.map((r) => r.statusCode)).toEqual([404, 404, 404, 404]);
        const adminRes = await Promise.all(calls('admin'));
        expect(adminRes.map((r) => r.statusCode)).toEqual([200, 200, 200, 200]);
      } finally {
        await admin.query(`UPDATE core.project SET retired_at = NULL WHERE id = $1`, [P2]);
      }
    });

    it('lastSeenAt of a parameter seen after a move is null for the old project, never the period end (A-M3, L1)', async () => {
      await admin.query(
        `INSERT INTO telemetry.asset_parameter (asset_id, parameter_id, first_seen_at)
         SELECT $1, id, now() - interval '20 days' FROM telemetry.parameter
          WHERE source_type_name = 'DGX' AND key = 'kw'`,
        [moved],
      );
      const t = (await dubaiMidnight(10)).toISOString();
      const old = (await get(`/v1/assets/${moved}/parameters`, 'project_manager')).json<{
        items: { lastSeenAt: string | null }[];
      }>();
      expect(old.items.map((i) => i.lastSeenAt)).toEqual([null]);
      const all = (await get(`/v1/assets/${moved}/parameters`, 'admin')).json<{
        items: { lastSeenAt: string }[];
      }>();
      expect(Date.parse(all.items[0]!.lastSeenAt)).toBeGreaterThan(Date.parse(t));
    });

    describe('lastSeenAt is computed over the caller periods in SQL (S5-03 L-3)', () => {
      const now0 = Math.floor(Date.now() / 1000) * 1000;
      const at = (daysAgo: number) => new Date(now0 - daysAgo * DAY).toISOString();
      /** An asset whose periods and key sightings are written directly: [project, from, to (null = open)] in days ago. */
      async function assetWith(
        name: string,
        periods: [string, number, number | null][],
        seen: Record<string, number>,
      ): Promise<string> {
        const id = await addAsset({ project: null, name });
        for (const [project, from, to] of periods) {
          await admin.query(
            `INSERT INTO core.asset_project_period (asset_id, project_id, valid_from, valid_to)
             VALUES ($1, $2, $3, $4)`,
            [id, project, at(from), to === null ? null : at(to)],
          );
        }
        for (const [key, daysAgo] of Object.entries(seen)) {
          await admin.query(
            `INSERT INTO telemetry.asset_parameter (asset_id, parameter_id, last_seen_at, first_seen_at)
             SELECT $1, id, $3, $4 FROM telemetry.parameter WHERE source_type_name = 'DGX' AND key = $2`,
            [id, key, at(daysAgo), at(40)], // first seen before every period: these cases are about the last time
          );
          // Also reported 25 days ago, so a period around that day names the key whatever its last time is (Q70).
          if (daysAgo < 25) await rollup1d(id, [25], key);
        }
        return id;
      }
      const lastSeen = async (id: string, user: string) => {
        const res = await get(`/v1/assets/${id}/parameters`, user);
        expect(res.statusCode, res.body).toBe(200);
        const body = assetParametersResponseSchema.parse(res.json());
        return Object.fromEntries(body.items.map((i) => [i.key, i.lastSeenAt]));
      };

      it('leaves out a key last seen before the caller first period', async () => {
        const id = await assetWith(
          'DG late joiner',
          [
            [P5, 30, 10],
            [P1, 10, null],
          ],
          { kw: 20, hz: 1 },
        );
        expect(await lastSeen(id, 'project_manager')).toEqual({ hz: at(1) });
        // An all-projects admin is not clamped.
        expect(await lastSeen(id, 'admin')).toEqual({ hz: at(1), kw: at(20) });
      });

      it('a gap, then back in scope: a sighting in the gap or in another project is null, never a period end (L1)', async () => {
        const id = await assetWith(
          'DG away and back',
          [
            [P1, 30, 20],
            [P5, 20, 15],
            // 15..10 days ago: no project at all
            [P1, 10, null],
          ],
          { kw: 17, hz: 12, lat: 5 },
        );
        expect(await lastSeen(id, 'project_manager')).toEqual({
          kw: null,
          hz: null,
          lat: at(5),
        });
        expect(await lastSeen(id, 'admin')).toEqual({ kw: at(17), hz: at(12), lat: at(5) });
      });

      it('several periods: the stored time only when it lies in an in-scope period, else null', async () => {
        const id = await assetWith(
          'DG three projects',
          [
            [P1, 30, 20],
            [P2, 20, 10],
            [P5, 10, null],
          ],
          { kw: 2, hz: 25, lat: 31 },
        );
        // kw after the move to P5: null; hz inside P1: as stored; lat before every period: absent.
        expect(await lastSeen(id, 'project_manager')).toEqual({ kw: null, hz: at(25) });
        expect(await lastSeen(id, 'admin')).toEqual({ kw: at(2), hz: at(25), lat: at(31) });
      });

      it('a sighting exactly at the end of a period is outside it (periods are [from, to)); empty periods are ignored (L1)', async () => {
        const id = await assetWith(
          'DG boundary',
          [
            [P1, 30, 20],
            // An empty period of P2 at 20 days ago, then P5.
            [P2, 20, 20],
            [P5, 20, null],
          ],
          { kw: 20, hz: 21 },
        );
        // kw at the end of the P1 period: null (not inside); the empty P2 period lists nothing by itself.
        expect(await lastSeen(id, 'project_manager')).toEqual({ kw: null, hz: at(21) });
        const empty = await assetWith(
          'DG empty period only',
          [
            [P1, 9, 9],
            [P5, 9, null],
          ],
          { kw: 5 },
        );
        expect(await lastSeen(empty, 'project_manager')).toEqual({});
        expect(await lastSeen(empty, 'admin')).toEqual({ kw: at(5) });
      });
    });

    it('limits the raw readings per series so the response cap also holds for packet (A-M2d)', async () => {
      const pk = await addAsset({ project: P1, name: 'DG raw' });
      await admin.query(
        `INSERT INTO telemetry.packet (asset_id, ts, values)
         SELECT $1, now() - make_interval(secs => 5 * i), jsonb_build_object('kw', i)
           FROM generate_series(1, 2000) i`,
        [pk],
      );
      const series = Array.from({ length: 8 }, (_, i) => ({
        assetId: pk,
        parameter: i === 0 ? 'kw' : `p${i}`,
      }));
      const range = {
        from: new Date(Date.now() - 3 * 3_600_000).toISOString(),
        to: new Date().toISOString(),
        resolution: 'packet',
      };
      const plain = await post('/v1/explorer/query', { series, ...range }, 'project_manager');
      expect(plain.statusCode, plain.body).toBe(200);
      expect(explorerResponseSchema.parse(plain.json()).series[0]!.points).toHaveLength(2000);
      // 8 series with compare: floor(30,000 / 16) = 1,875 per series, so 2,000 raw readings are refused.
      const compare = await post(
        '/v1/explorer/query',
        { series, ...range, compare: 'previous_period' },
        'project_manager',
      );
      expect(compare.statusCode).toBe(422);
    });

    it('computes the per-series cap from the response cap', () => {
      const body = (n: number, compare: boolean) =>
        ({
          series: Array.from({ length: n }, () => ({ assetId: dg, parameter: 'kw' })),
          ...(compare ? { compare: 'previous_period' } : {}),
        }) as never;
      expect(ExplorerService.seriesCap(body(8, true), 30_000, 2_200)).toBe(1_875);
      expect(ExplorerService.seriesCap(body(1, false), 30_000, 2_200)).toBe(2_200);
      expect(ExplorerService.seriesCap(body(8, true), 50_000, 50_000)).toBe(3_125);
    });

    it('rejects times outside 2000-01-01 .. 2100-12-31 and a compare range that falls before 2000 (A-L4)', async () => {
      const one = [{ assetId: dg, parameter: 'kw' }];
      const q = (from: string, to: string, extra: object = {}) =>
        post(
          '/v1/explorer/query',
          { series: one, from, to, resolution: '1d', ...extra },
          'project_manager',
        );
      expect((await q('1999-12-31T00:00:00Z', '2000-01-05T00:00:00Z')).statusCode).toBe(422);
      expect((await q('2100-12-30T00:00:00Z', '2101-01-01T00:00:00Z')).statusCode).toBe(422);
      expect(
        (await q('2000-01-02T00:00:00Z', '2000-01-10T00:00:00Z', { compare: 'previous_period' }))
          .statusCode,
      ).toBe(422);
      expect((await q('2000-01-02T00:00:00Z', '2000-01-10T00:00:00Z')).statusCode).toBe(200);
      expect(
        (
          await get(
            `/v1/assets/${dg}/trend?parameter=kw&range=day&end=${encodeURIComponent('2101-01-01T00:00:00Z')}`,
            'project_manager',
          )
        ).statusCode,
      ).toBe(422);
    });

    it('a stat that is missing, not a number or outside float8 gives an absent bucket, never 0 (A-L6)', async () => {
      const bad = await addAsset({ project: P1, name: 'DG odd stats' });
      const day = (n: number, stats: string) =>
        admin.query(
          `INSERT INTO telemetry.rollup_1d (asset_id, bucket, stats, packets)
           SELECT $1, (date_trunc('day', now() AT TIME ZONE 'Asia/Dubai') - make_interval(days => $2::int)) AT TIME ZONE 'Asia/Dubai',
                  $3::jsonb, 10`,
          [bad, n, stats],
        );
      await day(1, '{"kw":{"min":null,"max":5,"avg":3,"last":4,"n":2}}');
      await day(2, '{"kw":{"min":1,"max":"x","avg":3,"last":4,"n":2}}');
      await day(3, '{"kw":{"min":1,"max":1e400,"avg":3,"last":4,"n":2}}');
      await day(4, '{"kw":{"min":1,"max":5,"avg":3,"last":4}}');
      await day(5, '{"kw":{"min":1,"max":5,"avg":3,"last":4,"n":2}}');
      const res = await post(
        '/v1/explorer/query',
        {
          series: [{ assetId: bad, parameter: 'kw' }],
          from: new Date(Date.now() - 8 * DAY).toISOString(),
          to: new Date().toISOString(),
          resolution: '1d',
        },
        'project_manager',
      );
      expect(res.statusCode, res.body).toBe(200);
      const points = explorerResponseSchema.parse(res.json()).series[0]!.points;
      expect(points).toHaveLength(1);
      expect(points[0]).toMatchObject({ min: 1, max: 5, avg: 3, last: 4, count: 2 });
    });

    it('underflowing stats, out-of-range counts and negative packets give an absent bucket, never a 500 (S5-03 L-4)', async () => {
      const odd = await addAsset({ project: P1, name: 'DG odder stats' });
      const day = (n: number, stats: string, packets = 10) =>
        admin.query(
          `INSERT INTO telemetry.rollup_1d (asset_id, bucket, stats, packets)
           SELECT $1, (date_trunc('day', now() AT TIME ZONE 'Asia/Dubai') - make_interval(days => $2::int)) AT TIME ZONE 'Asia/Dubai',
                  $3::jsonb, $4`,
          [odd, n, stats, packets],
        );
      await day(1, '{"kw":{"min":1e-400,"max":5,"avg":3,"last":4,"n":2}}'); // float8 underflow
      await day(2, '{"kw":{"min":1,"max":5,"avg":-1e-400,"last":4,"n":2}}');
      await day(3, '{"kw":{"min":1,"max":5,"avg":3,"last":4,"n":1e299}}'); // count above 2^53-1
      await day(4, '{"kw":{"min":1,"max":5,"avg":3,"last":4,"n":-3}}'); // negative count
      await day(5, '{"kw":{"min":1,"max":5,"avg":3,"last":4,"n":2}}', -1); // negative packets
      await day(6, '{"kw":{"min":0,"max":1e-299,"avg":0,"last":0,"n":9007199254740991}}', 0);
      const res = await post(
        '/v1/explorer/query',
        {
          series: [{ assetId: odd, parameter: 'kw' }],
          from: new Date(Date.now() - 9 * DAY).toISOString(),
          to: new Date().toISOString(),
          resolution: '1d',
        },
        'project_manager',
      );
      expect(res.statusCode, res.body).toBe(200);
      const points = explorerResponseSchema.parse(res.json()).series[0]!.points;
      // Only day 6: a stored 0 stays 0, a tiny but representable value and the largest safe count are kept.
      expect(points).toHaveLength(1);
      expect(points[0]).toMatchObject({
        min: 0,
        max: 1e-299,
        avg: 0,
        last: 0,
        count: Number.MAX_SAFE_INTEGER,
        packets: 0,
      });
      // The same data through the trend endpoint.
      const trend = await get(
        `/v1/assets/${odd}/trend?parameter=kw&range=month`,
        'project_manager',
      );
      expect(trend.statusCode, trend.body).toBe(200);
      expect(trend.json<{ points: unknown[] }>().points).toHaveLength(1);
      // Raw readings: an underflowing value is not charted.
      await admin.query(
        `INSERT INTO telemetry.packet (asset_id, ts, values)
         VALUES ($1, now() - interval '10 minutes', '{"kw": 1e-400}'::jsonb),
                ($1, now() - interval '5 minutes', '{"kw": 7}'::jsonb)`,
        [odd],
      );
      const raw = await post(
        '/v1/explorer/query',
        {
          series: [{ assetId: odd, parameter: 'kw' }],
          from: new Date(Date.now() - 3_600_000).toISOString(),
          to: new Date().toISOString(),
        },
        'project_manager',
      );
      expect(raw.statusCode, raw.body).toBe(200);
      expect(explorerResponseSchema.parse(raw.json()).series[0]!.points.map((p) => p.avg)).toEqual([
        7,
      ]);
    });

    it('boundedCount keeps whole counts in 0 .. 2^53-1 and nothing else', () => {
      expect(boundedCount(0)).toBe(0);
      expect(boundedCount(2.4)).toBeNull(); // L5: a fraction is not rounded into a count
      expect(boundedCount(0.5)).toBeNull();
      expect(boundedCount(-0)).toBe(0);
      expect(boundedCount(Number.MAX_SAFE_INTEGER)).toBe(Number.MAX_SAFE_INTEGER);
      expect(boundedCount(2 ** 53)).toBeNull();
      expect(boundedCount(1e299)).toBeNull();
      expect(boundedCount(-1)).toBeNull();
      expect(boundedCount(Number.NaN)).toBeNull();
      expect(boundedCount(Number.POSITIVE_INFINITY)).toBeNull();
      expect(boundedCount(null)).toBeNull();
    });
  });
});
