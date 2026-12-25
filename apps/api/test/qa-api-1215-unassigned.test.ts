import {
  assetParametersResponseSchema,
  deviceCardSchema,
  explorerResponseSchema,
  trendResponseSchema,
} from '@nexus/shared';
import { testDatabaseAdminUrl } from '@nexus/db/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AccessContext } from '../src/common/auth/access-context.js';
import { HistoryReader } from '../src/modules/trends/history-reader.js';
import {
  createFixture,
  DAY,
  type Fixture,
  HOUR,
  type Injected,
  P,
  problemBody,
  type UserKey,
} from './qa-di-03-fixture.js';

/**
 * QA API-answers-1215, Q112 and Q160: the history and the export of an asset with no project. The pool is the
 * nexus_api role (the builder's tests run as the database owner). Expected texts and times are written by hand.
 */
const P1 = P(1);
const P5 = P(5);
const NO_SUCH = '99999999-0000-4000-8000-0000000000aa';
const OTHERS: UserKey[] = ['leadership', 'project_manager', 'site_user', 'viewer'];
const iso = (ms: number): string => new Date(ms).toISOString();
/** The Dubai midnight `n` days ago: Dubai is UTC+4 all year. */
const midnight = (n: number): number =>
  Math.floor((Date.now() + 4 * HOUR) / DAY) * DAY - 4 * HOUR - n * DAY;

describe.skipIf(testDatabaseAdminUrl === undefined)('QA 1215: an asset with no project', () => {
  let f: Fixture;
  const send = (url: string, user: UserKey, payload: unknown): Promise<Injected> =>
    f.app.inject({
      method: 'POST',
      url,
      headers: { authorization: `Bearer ${f.tokens[user]}` },
      payload: payload as never,
    });
  const daily = (id: string) => ({
    series: [{ assetId: id, parameter: 'kw' }],
    from: iso(midnight(9)),
    to: iso(midnight(0)),
    resolution: '1d',
  });
  async function days(id: string, starts: number[]): Promise<void> {
    await f.admin.query(
      `INSERT INTO telemetry.rollup_1d (asset_id, bucket, stats, packets)
       SELECT $1, t::timestamptz, '{"kw": {"min": 1, "avg": 2, "max": 3, "last": 2, "n": 5}}', 5
         FROM unnest($2::text[]) t`,
      [id, starts.map(iso)],
    );
  }
  const month = async (id: string, user: UserKey): Promise<string[]> => {
    const res = await f.get(`/v1/assets/${id}/trend?parameter=kw&range=month`, user);
    expect(res.statusCode, `${user} ${res.body}`).toBe(200);
    return trendResponseSchema.parse(res.json()).points.map((p) => p.t);
  };
  async function periods(id: string, list: [string, number, number | null][]): Promise<void> {
    await f.admin.query('DELETE FROM core.asset_project_period WHERE asset_id = $1', [id]);
    for (const [project, from, to] of list) {
      await f.admin.query(
        `INSERT INTO core.asset_project_period (asset_id, project_id, valid_from, valid_to)
         VALUES ($1, $2, $3, $4)`,
        [id, project, iso(from), to === null ? null : iso(to)],
      );
    }
  }
  const audits = async (): Promise<Record<string, unknown>[]> =>
    (
      await f.admin.query<Record<string, unknown>>(
        `SELECT user_id, action, target_type, target_id, details FROM audit.log
          WHERE action = 'export.explorer_csv' ORDER BY id`,
      )
    ).rows;

  beforeAll(async () => {
    f = await createFixture({ perProjectAccess: true }); // the scope rules, ADR 0024 keeps them
  }, 180_000);
  afterAll(async () => {
    await f?.close();
  });

  describe('the export', () => {
    it('the CSV text to the byte, its headers and its audit row', async () => {
      const id = await f.addAsset({ project: null, name: '=SUM(A1), "west"' });
      const key = await f.addParameter('DG Set', 'kw');
      await f.admin.query(`UPDATE telemetry.parameter SET unit = 'kW' WHERE id = $1`, [key]);
      // 2026-11-30 and 2026-12-01 in Dubai: the buckets start at 20:00 UTC of the day before.
      await f.admin.query(
        `INSERT INTO telemetry.rollup_1d (asset_id, bucket, stats, packets) VALUES
           ($1, '2026-11-29T20:00:00Z', '{"kw": {"min": -1.5, "avg": 0.25, "max": 3, "last": 0, "n": 7}}', 9),
           ($1, '2026-11-30T20:00:00Z', '{"kw": {"min": 4, "avg": 5, "max": 6, "last": 5, "n": 1}}', 1),
           ($1, '2026-12-01T20:00:00Z', '{"other": {"min": 4, "avg": 5, "max": 6, "last": 5, "n": 1}}', 1)`,
        [id],
      );
      const before = (await audits()).length;
      const body = {
        series: [{ assetId: id.toUpperCase(), parameter: 'kw' }],
        from: '2026-11-30T00:00:00+04:00',
        to: '2026-12-03T00:00:00+04:00',
        resolution: '1d',
      };
      const res = await send('/v1/explorer/export', 'admin', body);
      expect(res.statusCode, res.body).toBe(200);
      const start = `"${id}","'=SUM(A1), ""west""","kw","DG Set kw","kW","selected"`;
      expect([...res.rawPayload.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
      expect(res.body).toBe(
        '\uFEFFasset_id,asset_name,parameter,display_name,unit,range,bucket_start_utc,bucket_start_dubai,' +
          'resolution,min,avg,max,last,count,packets,expected_packets\r\n' +
          `${start},2026-11-29T20:00:00.000Z,"2026-11-30 00:00:00",1d,-1.5,0.25,3,0,7,9,1440\r\n` +
          `${start},2026-11-30T20:00:00.000Z,"2026-12-01 00:00:00",1d,4,5,6,5,1,1,1440\r\n`,
      );
      expect(res.headers['content-type']).toBe('text/csv; charset=utf-8');
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.headers['content-disposition']).toMatch(
        /^attachment; filename="nexus-explorer-\d{4}-\d\d-\d\d\.csv"$/,
      );
      const rows = await audits();
      expect(rows).toHaveLength(before + 1);
      expect(rows.at(-1)).toEqual({
        user_id: f.userIds.admin,
        action: 'export.explorer_csv',
        target_type: 'asset',
        target_id: id,
        details: {
          actor: { displayName: 'Demo Admin', oid: expect.any(String) as string },
          assetIds: [id],
          parameters: ['kw'],
          from: '2026-11-29T20:00:00.000Z',
          to: '2026-12-02T20:00:00.000Z',
          resolution: '1d',
          rows: 2,
        },
      });
      // Nobody else gets a byte of it, and the refusal is the one of an unknown asset.
      for (const user of OTHERS) {
        const refused = await send('/v1/explorer/export', user, body);
        const unknown = await send('/v1/explorer/export', user, daily(NO_SUCH));
        expect([403, 404], user).toContain(refused.statusCode);
        expect(problemBody(refused), user).toBe(problemBody(unknown));
      }
      expect(await audits()).toHaveLength(before + 1);
    });

    it('no reading: a file with the header only, and an audit row that says 0 rows', async () => {
      const id = await f.addAsset({ project: null, name: 'Nothing yet' });
      const res = await send('/v1/explorer/export', 'admin', daily(id));
      expect(res.statusCode).toBe(200);
      expect(res.body.split('\r\n')).toHaveLength(2);
      expect((await audits()).at(-1)).toMatchObject({ target_id: id, details: { rows: 0 } });
      const query = await send('/v1/explorer/query', 'admin', daily(id));
      expect(explorerResponseSchema.parse(query.json()).series[0]).toMatchObject({
        points: [],
        assetName: 'Nothing yet',
      });
    });

    it('the row limit: 50,000 rows pass; one reading more per series is a 422 and no audit row', async () => {
      const id = await f.addAsset({ project: null, name: 'Many readings' });
      const now = Math.floor(Date.now() / 1000) * 1000;
      const keys = Array.from({ length: 8 }, (_, i) => `k${i}`);
      const values = JSON.stringify(Object.fromEntries(keys.map((k) => [k, 1])));
      // 6,250 readings of 8 parameters, one every 3 s: about 5 h 12 min.
      const oldest = now - 6_250 * 3_000;
      await f.admin.query(
        `INSERT INTO telemetry.packet (asset_id, ts, values)
         SELECT $1, $2::timestamptz + make_interval(secs => 3 * n), $3::jsonb FROM generate_series(1, 6250) n`,
        [id, iso(oldest), values],
      );
      const body = {
        series: keys.map((parameter) => ({ assetId: id, parameter })),
        from: iso(oldest),
        to: iso(now + 1_000),
        resolution: 'packet',
      };
      const before = (await audits()).length;
      const full = await send('/v1/explorer/export', 'admin', body);
      expect(full.statusCode, full.body.slice(0, 300)).toBe(200);
      // The header, the rows and the end of the last line.
      expect(full.body.split('\r\n')).toHaveLength(50_002);
      expect((await audits()).at(-1)).toMatchObject({ details: { rows: 50_000 } });

      await f.admin.query(
        'INSERT INTO telemetry.packet (asset_id, ts, values) VALUES ($1, $2, $3)',
        [id, iso(oldest), values],
      );
      const over = await send('/v1/explorer/export', 'admin', body);
      expect(over.statusCode).toBe(422);
      expect(over.headers['content-type']).toContain('application/problem+json');
      const { errors } = over.json<{ errors: { path: string }[] }>();
      expect(errors.map((e) => e.path)).toEqual(['series']);
      expect(await audits()).toHaveLength(before + 1);
      // The chart's own limit is lower. Others learn nothing from the size: the same 404 as ever.
      expect((await send('/v1/explorer/query', 'admin', body)).statusCode).toBe(422);
      for (const route of ['query', 'export']) {
        for (const user of ['leadership', 'project_manager'] as const) {
          const res = await send(`/v1/explorer/${route}`, user, body);
          expect(res.statusCode, `${route} ${user}`).toBe(404);
        }
      }
    });

    it('the export flag still rules the admin: off is 403 without an audit row', async () => {
      const id = await f.addAsset({ project: null, name: 'Flag' });
      const before = (await audits()).length;
      const flag = (on: boolean) =>
        f.admin.query(
          `UPDATE core.feature_flag SET enabled = $1 WHERE key = 'explorer.csv_export'`,
          [on],
        );
      await flag(false);
      try {
        expect((await send('/v1/explorer/export', 'admin', daily(id))).statusCode).toBe(403);
        expect((await send('/v1/explorer/query', 'admin', daily(id))).statusCode).toBe(200);
      } finally {
        await flag(true);
      }
      expect(await audits()).toHaveLength(before);
    });
  });

  describe('a move at the edge of a Dubai day (Q69)', () => {
    it.each([
      [-1, [6, 5, 3, 2], [6, 5]], // one millisecond before midnight: day 4 holds the move
      [0, [6, 5, 4, 3, 2], [6, 5, 4]], // exactly at midnight: no day holds it
      [1, [6, 5, 4, 2], [6, 5, 4]], // one millisecond after: day 3 holds it
    ])('taken out %i ms from the midnight that ends day 4', async (offset, admin, manager) => {
      const id = await f.addAsset({ project: null, name: `Taken out ${offset}` });
      await days(id, [6, 5, 4, 3, 2].map(midnight));
      await periods(id, [[P1, midnight(20), midnight(3) + offset]]);
      const starts = (list: number[]): string[] => list.map((n) => iso(midnight(n)));
      expect(await month(id, 'admin')).toEqual(starts(admin));
      expect(await month(id, 'project_manager')).toEqual(starts(manager));
      expect(await month(id, 'leadership')).toEqual(starts(manager));
      const res = await send('/v1/explorer/query', 'admin', daily(id));
      const points = explorerResponseSchema.parse(res.json()).series[0]!.points;
      expect(points.map((p) => p.t)).toEqual(starts(admin));
    });

    it('a stay that starts and ends inside one day hides that day from everyone', async () => {
      const id = await f.addAsset({ project: null, name: 'One morning' });
      await days(id, [6, 5, 4, 3, 2].map(midnight));
      await periods(id, [
        [P1, midnight(20), midnight(5)],
        [P5, midnight(4) + 6 * HOUR, midnight(4) + 9 * HOUR],
      ]);
      expect(await month(id, 'admin')).toEqual([6, 5, 3, 2].map((n) => iso(midnight(n))));
      expect(await month(id, 'leadership')).toEqual([iso(midnight(6))]);
      expect(await month(id, 'site_user')).toEqual([]);
    });

    it('as built (Q190): the day an asset was first seen is shown until its first assignment, and hidden once it was taken out', async () => {
      const id = await f.addAsset({ project: null, name: 'First day' });
      const firstSeen = midnight(6) + 10 * HOUR;
      await f.admin.query(
        'UPDATE core.asset SET first_seen_at = $2, created_at = $2 WHERE id = $1',
        [id, iso(firstSeen)],
      );
      const all = [6, 5, 4, 3, 2].map(midnight);
      await days(id, all);
      expect(await month(id, 'admin')).toEqual(all.map(iso));
      // The trigger: the first period starts when the asset was first seen, in the middle of day 6. No move then.
      await f.admin.query('UPDATE core.asset SET project_id = $2 WHERE id = $1', [id, P1]);
      await f.admin.query('UPDATE core.asset SET project_id = NULL WHERE id = $1', [id]);
      const { rows } = await f.admin.query<{ a: Date }>(
        'SELECT valid_from AS a FROM core.asset_project_period WHERE asset_id = $1',
        [id],
      );
      expect(rows.map((r) => r.a.getTime())).toEqual([firstSeen]);
      expect(await month(id, 'admin')).toEqual(all.slice(1).map(iso));
    });
  });

  describe('rights and assets that change between two steps', () => {
    const permission = async (role: string, key: string, on: boolean): Promise<void> => {
      await f.admin.query(
        on
          ? 'INSERT INTO access.role_permission (role_code, permission_key) VALUES ($1, $2) ON CONFLICT DO NOTHING'
          : 'DELETE FROM access.role_permission WHERE role_code = $1 AND permission_key = $2',
        [role, key],
      );
    };
    const has = (user: UserKey, key: string, on: boolean): Promise<void> =>
      f.waitForMe(user, (me) => (me['permissions'] as string[]).includes(key) === on);
    /** Card, trend, parameters, query, export. */
    const answers = async (id: string, user: UserKey): Promise<number[]> =>
      (
        await Promise.all([
          f.get(`/v1/assets/${id}`, user),
          f.get(`/v1/assets/${id}/trend?parameter=kw&range=month`, user),
          f.get(`/v1/assets/${id}/parameters`, user),
          send('/v1/explorer/query', user, daily(id)),
          send('/v1/explorer/export', user, daily(id)),
        ])
      ).map((r) => r.statusCode);

    it('the right to manage projects opens it: taken away, then given to another all-projects role', async () => {
      const id = await f.addAsset({ project: null, name: 'Rights' });
      await days(id, [midnight(2)]);
      const KEY = 'admin.projects.manage';
      expect(await answers(id, 'admin')).toEqual([200, 200, 200, 200, 200]);
      expect(await answers(id, 'leadership')).toEqual([404, 404, 404, 404, 404]);
      await permission('admin', KEY, false);
      try {
        await has('admin', KEY, false);
        expect(await answers(id, 'admin')).toEqual([404, 404, 404, 404, 404]);
        await permission('leadership', KEY, true);
        await has('leadership', KEY, true);
        expect(await answers(id, 'leadership')).toEqual([200, 200, 200, 200, 200]);
      } finally {
        await permission('leadership', KEY, false);
        await permission('admin', KEY, true);
        await has('leadership', KEY, false);
        await has('admin', KEY, true);
      }
      expect(await answers(id, 'admin')).toEqual([200, 200, 200, 200, 200]);
    });

    it('each route keeps its own permission for the admin', async () => {
      const id = await f.addAsset({ project: null, name: 'Own permission' });
      for (const [key, want] of [
        ['telemetry.history', [200, 403, 200, 200, 200]],
        ['explorer.export', [200, 200, 200, 200, 403]],
        ['explorer.use', [200, 200, 403, 403, 200]],
      ] as const) {
        await permission('admin', key, false);
        try {
          await has('admin', key, false);
          expect(await answers(id, 'admin'), key).toEqual(want);
        } finally {
          await permission('admin', key, true);
          await has('admin', key, true);
        }
      }
    });

    it('assigned to a project between two requests: only the project periods from then on', async () => {
      const id = await f.addAsset({ project: P1, name: 'Assigned again' });
      await days(id, [6, 5, 4, 3, 2].map(midnight));
      await f.admin.query('UPDATE core.asset SET project_id = NULL WHERE id = $1', [id]);
      await periods(id, [[P1, midnight(20), midnight(5)]]);
      expect(await month(id, 'admin')).toHaveLength(5);
      await f.admin.query('UPDATE core.asset SET project_id = $2 WHERE id = $1', [id, P5]);
      for (const user of ['admin', 'leadership', 'project_manager'] as const) {
        expect(await month(id, user), user).toEqual([iso(midnight(6))]);
      }
      expect(await month(id, 'site_user')).toEqual([]);
    });

    it('a change between the check and the read of one request gives no row either', async () => {
      const reader = new HistoryReader(f.apiDb);
      const settings = await reader.settings();
      const context = (permissions: string[], allProjects = true): AccessContext => ({
        userId: f.userIds.admin,
        roles: [],
        permissions: new Set(permissions) as unknown as AccessContext['permissions'],
        allProjects,
        projectIds: new Set(allProjects ? [] : [P1]),
      });
      const admin = context(['admin.projects.manage']);
      const read = (access: AccessContext, assetId: string) =>
        reader.points(
          access,
          { assetId, key: 'kw', unassigned: true },
          '1d',
          new Date(midnight(9)),
          new Date(),
          settings,
        );
      const changes: [string, string][] = [
        ['assigned', `UPDATE core.asset SET project_id = '${P5}' WHERE id = $1`],
        ['retired', 'UPDATE core.asset SET retired_at = now() WHERE id = $1'],
      ];
      for (const [name, change] of changes) {
        const id = await f.addAsset({ project: null, name: `Race ${name}` });
        await days(id, [3, 2].map(midnight));
        expect((await reader.openAsset(admin, id))?.unassigned).toBe(true);
        expect(await read(admin, id), name).toHaveLength(2);
        // A caller who is not the all-projects admin gets nothing, even if the flag were set by mistake.
        expect(await read(context([]), id), name).toEqual([]);
        expect(await read(context(['admin.projects.manage'], false), id), name).toEqual([]);
        await f.admin.query(change, [id]);
        expect(await read(admin, id), name).toEqual([]);
      }
    });
  });

  it('the parameter list: no position of a withheld or unreviewed category, no hidden key, the stored time', async () => {
    const types: [string, string | null, boolean][] = [
      ['QA reviewed', '18', true],
      ['QA withheld', '67', false],
      ['QA unreviewed', '4242', false],
      ['QA no category', null, false],
    ];
    for (const [typeName, typeId, shown] of types) {
      const id = await f.addAsset({ project: null, name: typeName, typeName, typeId });
      await f.reports(id, [
        await f.addParameter(typeName, 'lat'),
        await f.addParameter(typeName, 'kw'),
        await f.addParameter(typeName, 'secret', true),
      ]);
      await f.admin.query(
        `UPDATE telemetry.asset_parameter SET last_seen_at = '2026-11-30T10:00:00Z' WHERE asset_id = $1`,
        [id],
      );
      const res = await f.get(`/v1/assets/${id}/parameters`, 'admin');
      expect(res.statusCode, typeName).toBe(200);
      const { items } = assetParametersResponseSchema.parse(res.json());
      expect(
        items.map((i) => [i.key, i.lastSeenAt]),
        typeName,
      ).toEqual((shown ? ['kw', 'lat'] : ['kw']).map((k) => [k, '2026-11-30T10:00:00.000Z']));
      for (const user of ['leadership', 'project_manager'] as const) {
        const refused = await f.get(`/v1/assets/${id}/parameters`, user);
        const unknown = await f.get(`/v1/assets/${NO_SUCH}/parameters`, user);
        expect(refused.statusCode).toBe(404);
        expect(problemBody(refused)).toBe(problemBody(unknown));
      }
    }
  });

  it('as built (Q191): the admin card of a moved asset shows older values whose time cannot be reported', async () => {
    const id = await f.addAsset({ project: P5, name: 'Silent since the move' });
    await periods(id, [
      [P1, midnight(20), midnight(5)],
      [P5, midnight(5), null],
    ]);
    const at = iso(midnight(7)); // read while the asset was in P1
    await f.admin.query(
      `INSERT INTO telemetry.latest_packet (asset_id, ts, received_at, values, values_ts)
       VALUES ($1, now(), now(), '{"kw": 7}', $2)`,
      [id, at],
    );
    const shown = async (user: UserKey): Promise<string | null | undefined> =>
      deviceCardSchema.parse((await f.get(`/v1/assets/${id}`, user)).json()).latest.valuesTs;
    expect(await shown('site_user')).toBeNull();
    expect(await shown('admin')).toBe(at);
    // The card names P5; P5 with that time is the 404.
    const body = {
      projectId: P5,
      assetId: id,
      context: 'device_card',
      description: 'QA value time',
      dataFrom: at,
    };
    expect((await f.post(body, 'admin')).statusCode).toBe(404);
  });
});
