import { testDatabaseAdminUrl } from '@nexus/db/testing';
import { assetParametersResponseSchema } from '@nexus/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createHistoryFixture,
  DAY,
  type HistoryFixture,
  P1,
  P5,
} from './helpers/history-fixture.js';

/**
 * Q70: after a move a project sees only the parameter names the asset reported while it was in that project. The
 * project manager sees P1 and not P5, so an asset that left P1 shows the old project's side and one that came to P1 the
 * new project's side.
 */
const P6 = '00000000-0000-4000-8000-00000000e006'; // project manager: no
describe.skipIf(testDatabaseAdminUrl === undefined)('parameter names after a move (Q70)', () => {
  let fx: HistoryFixture;
  const now0 = Math.floor(Date.now() / 1000) * 1000;
  const at = (daysAgo: number) => new Date(now0 - daysAgo * DAY).toISOString();
  /** Names first and last reported [from, to] days ago; the move is 10 days ago. */
  const NAMES: Record<string, [number, number]> = {
    q70_before: [30, 20],
    q70_both: [30, 1],
    q70_after: [5, 1],
  };

  /** An asset with these periods ([project, from, to (null = open)] in days ago; the last one is its project now). */
  async function assetWith(
    name: string,
    periods: [string, number, number | null][],
    names = NAMES,
  ): Promise<string> {
    const id = await fx.addAsset({ project: periods.at(-1)![0], name });
    await fx.admin.query('DELETE FROM core.asset_project_period WHERE asset_id = $1', [id]);
    for (const [project, from, to] of periods) {
      await fx.admin.query(
        `INSERT INTO core.asset_project_period (asset_id, project_id, valid_from, valid_to)
         VALUES ($1, $2, $3, $4)`,
        [id, project, at(from), to === null ? null : at(to)],
      );
    }
    for (const [key, [first, last]] of Object.entries(names)) {
      await fx.admin.query(
        `INSERT INTO telemetry.asset_parameter (asset_id, parameter_id, first_seen_at, last_seen_at)
         SELECT $1, id, $3, $4 FROM telemetry.parameter WHERE source_type_name = 'DGX' AND key = $2`,
        [id, key, at(first), at(last)],
      );
    }
    return id;
  }
  const names = async (id: string, user = 'project_manager') => {
    const res = await fx.get(`/v1/assets/${id}/parameters`, user);
    expect(res.statusCode, res.body).toBe(200);
    const { items } = assetParametersResponseSchema.parse(res.json());
    return Object.fromEntries(items.map((i) => [i.key, i.lastSeenAt]));
  };
  const report = async (id: string, projectId: string, parameterKey: string, daysAgo?: number) =>
    (
      await fx.post(
        '/v1/data-issues',
        {
          projectId,
          assetId: id,
          parameterKey,
          ...(daysAgo === undefined ? {} : { dataFrom: at(daysAgo) }),
          context: 'explorer',
          description: `${parameterKey} ${id} ${daysAgo ?? 'now'}`,
        },
        'project_manager',
      )
    ).statusCode;

  beforeAll(async () => {
    fx = await createHistoryFixture({ perProjectAccess: true }); // the scope rules, ADR 0024 keeps them
    await fx.admin.query(
      `INSERT INTO telemetry.parameter (source_system, source_type_name, key)
       SELECT 'sample', 'DGX', k FROM unnest($1::text[]) k`,
      [Object.keys(NAMES)],
    );
  }, 180_000);
  afterAll(async () => {
    await fx?.close();
  });

  it('the old project does not see a name first reported after the move', async () => {
    const id = await assetWith('Left P1', [
      [P1, 40, 10],
      [P5, 10, null],
    ]);
    expect(await names(id)).toEqual({ q70_before: at(20), q70_both: null });
    expect(Object.keys(await names(id, 'admin'))).toEqual(['q70_after', 'q70_before', 'q70_both']);
    // The check of a data issue report about the past period follows the same rule.
    expect(await report(id, P1, 'q70_before', 15)).toBe(201);
    expect(await report(id, P1, 'q70_after', 15)).toBe(422);
  });

  it('the new project does not see a name last reported before the move', async () => {
    const id = await assetWith('Came to P1', [
      [P5, 40, 10],
      [P1, 10, null],
    ]);
    expect(await names(id)).toEqual({ q70_after: at(1), q70_both: at(1) });
    expect(await report(id, P1, 'q70_both')).toBe(201);
    expect(await report(id, P1, 'q70_before')).toBe(422);
  });

  describe('a middle period, with the name first seen before it and last seen after it', () => {
    const KEY = 'q70_both';
    const SEEN = { [KEY]: [35, 5] } as Record<string, [number, number]>;
    /** Hourly rollups with `key` that many days ago. */
    const hours = (id: string, daysAgo: number[], key = KEY) =>
      fx.rollup1h(
        id,
        daysAgo.map((d) => Math.round(d * 24)),
        key,
      );

    it.each([
      ['A, B, A', P5],
      ['A, B, C', P6],
    ])(
      '%s: the project in the middle sees it only when its own history has it',
      async (_n, last) => {
        const id = await assetWith(
          `Middle ${last}`,
          [
            [P5, 40, 30],
            [P1, 30, 20],
            [last, 20, null],
          ],
          SEEN,
        );
        expect(await names(id)).toEqual({}); // no history at all (also a key that is only ever text)
        expect(await report(id, P1, KEY, 25)).toBe(422);
        // Reported before and after the period, and in the hours the period starts and ends in; another key inside it.
        await hours(id, [32, 10]);
        await fx.admin.query(
          `INSERT INTO telemetry.rollup_1h (asset_id, bucket, stats, packets)
         SELECT $1, date_trunc('hour', t), jsonb_build_object($2::text, '{"n": 1}'::jsonb), 1
           FROM unnest(ARRAY[$3::timestamptz - interval '1 second', $4::timestamptz + interval '1 second']) t
         ON CONFLICT DO NOTHING`,
          [id, KEY, at(30), at(20)],
        );
        await hours(id, [25, 22], 'q70_before');
        expect(await names(id)).toEqual({});
        expect(await report(id, P1, KEY, 25)).toBe(422);
        // Reported inside it: named, without a time (the last sighting belongs to a later project).
        await fx.rollup1d(id, [24], KEY);
        expect(await names(id)).toEqual({ [KEY]: null });
        expect(await report(id, P1, KEY, 25)).toBe(201);
      },
    );

    it('hours prove it at the ends of the period, days only when they lie inside it as a whole', async () => {
      const id = await assetWith(
        'Middle, at the ends',
        [
          [P5, 40, 30],
          [P1, 30, 20],
          [P5, 20, null],
        ],
        { q70_before: [35, 5], q70_after: [35, 5], q70_both: [35, 5] },
      );
      await hours(id, [29.5], 'q70_before');
      await hours(id, [20.5], 'q70_after');
      // The days the moves are in, and the one after the period, do not belong to this project as a whole.
      for (const daysAgo of [30, 20, 19])
        await fx.admin.query(
          `INSERT INTO telemetry.rollup_1d (asset_id, bucket, stats, packets)
           VALUES ($1, date_trunc('day', $2::timestamptz AT TIME ZONE 'Asia/Dubai') AT TIME ZONE 'Asia/Dubai', $3, 1)`,
          [id, at(daysAgo), { q70_both: { n: 1 } }],
        );
      expect(await names(id)).toEqual({ q70_after: null, q70_before: null });
    });

    it('a sighting inside the period is proof enough, at either end', async () => {
      const id = await assetWith(
        'Middle, seen inside',
        [
          [P5, 40, 30],
          [P1, 30, 20],
          [P5, 20, null],
        ],
        { q70_before: [35, 25], q70_after: [25, 5] },
      );
      expect(await names(id)).toEqual({ q70_before: at(25), q70_after: null });
    });

    it('the project that came back keeps the name; a report is checked in the period of its time', async () => {
      const id = await assetWith(
        'Came back',
        [
          [P1, 40, 30],
          [P5, 30, 20],
          [P1, 20, null],
        ],
        { q70_both: [35, 5], q70_after: [5, 1] },
      );
      expect(await names(id)).toEqual({ q70_both: at(5), q70_after: at(1) });
      expect(await report(id, P1, 'q70_both', 32)).toBe(201);
      expect(await report(id, P1, 'q70_after', 32)).toBe(422); // first reported in the later period
      expect(await report(id, P1, 'q70_after')).toBe(201); // without a time any period of the project counts
    });
  });

  it('right after a move the latest values name what the asset still reports (last_seen_at is daily)', async () => {
    const id = await assetWith(
      'Just came to P1',
      [
        [P5, 40, 0.1],
        [P1, 0.1, null],
      ],
      { q70_both: [30, 0.5], q70_before: [30, 0.5] },
    );
    expect(await names(id)).toEqual({});
    const latest = (daysAgo: number) =>
      fx.admin.query(
        `INSERT INTO telemetry.latest_packet (asset_id, ts, values, values_ts) VALUES ($1, $2, '{"q70_both": 1}', $2)
         ON CONFLICT (asset_id) DO UPDATE SET ts = EXCLUDED.ts, values_ts = EXCLUDED.values_ts`,
        [id, at(daysAgo)],
      );
    await latest(0.2); // read before the move: still nothing
    expect(await names(id)).toEqual({});
    await latest(0.05);
    // Named now; the stored sighting belongs to the old project, so its time is not shown.
    expect(await names(id)).toEqual({ q70_both: null });
  });

  it('the first project also sees names last reported before the asset was assigned', async () => {
    const id = await assetWith('Only P1', [[P1, 10, null]]);
    expect(await names(id)).toEqual({ q70_after: at(1), q70_before: at(20), q70_both: at(1) });
  });

  it('a name first seen exactly at the end of a period, and an empty period, show nothing', async () => {
    const boundary = await assetWith(
      'Boundary',
      [
        [P1, 40, 10],
        [P5, 10, null],
      ],
      { q70_after: [10, 1] },
    );
    expect(await names(boundary)).toEqual({});
    const empty = await assetWith('Empty period', [
      [P5, 40, 10],
      [P1, 10, 10],
      [P5, 10, null],
    ]);
    expect(await names(empty)).toEqual({});
  });

  it('answers in under 300 ms (p95) with 5,000 assets of 100 names, also for a moved asset', async () => {
    await fx.admin.query(
      `INSERT INTO telemetry.parameter (source_system, source_type_name, key)
       SELECT 'sample', 'DGX', 'perf_' || n FROM generate_series(1, 100) n`,
    );
    await fx.admin.query(
      `INSERT INTO core.asset (project_id, kind, name, source_system, external_id, source_type_name, source_type_id)
       SELECT $1, 'physical', 'Perf ' || n, 'sample', 'q70-perf-' || n, 'DGX', '1' FROM generate_series(1, 5000) n`,
      [P1],
    );
    await fx.admin.query(
      `INSERT INTO telemetry.asset_parameter (asset_id, parameter_id, first_seen_at, last_seen_at)
       SELECT a.id, p.id, now() - interval '30 days', now() - interval '1 day'
         FROM core.asset a CROSS JOIN telemetry.parameter p
        WHERE a.external_id LIKE 'q70-perf-%' AND p.key LIKE 'perf\\_%'`,
    );
    const { rows } = await fx.admin.query<{ id: string }>(
      `SELECT id FROM core.asset WHERE external_id LIKE 'q70-perf-%' ORDER BY external_id LIMIT 30`,
    );
    // Half of the measured assets came from P5 an hour ago: every name needs the latest values (the slowest path).
    const moved = rows.slice(0, 15).map((r) => r.id);
    await fx.admin.query(
      `UPDATE core.asset_project_period SET valid_from = $2 WHERE asset_id = ANY($1)`,
      [moved, at(1 / 24)],
    );
    await fx.admin.query(
      `INSERT INTO core.asset_project_period (asset_id, project_id, valid_from, valid_to)
       SELECT x, $2, $3, $4 FROM unnest($1::uuid[]) x`,
      [moved, P5, at(40), at(1 / 24)],
    );
    await fx.admin.query(
      `INSERT INTO telemetry.latest_packet (asset_id, ts, values, values_ts)
       SELECT x, now(), (SELECT jsonb_object_agg('perf_' || n, n * 1.5) FROM generate_series(1, 100) n), now()
         FROM unnest($1::uuid[]) x`,
      [moved],
    );
    await fx.admin.query(
      'ANALYZE core.asset, core.asset_project_period, telemetry.asset_parameter',
    );
    const measure = async (ids: string[], expected = 100): Promise<number> => {
      const ms: number[] = [];
      for (let i = 0; i < 60; i++) {
        const started = performance.now();
        const res = await fx.get(`/v1/assets/${ids[i % ids.length]}/parameters`, 'project_manager');
        ms.push(performance.now() - started);
        expect(res.json<{ items: unknown[] }>().items).toHaveLength(expected);
      }
      return ms.sort((a, b) => a - b)[56]!;
    };
    const stayed = await measure(rows.slice(15).map((r) => r.id));
    const came = await measure(moved);
    // Five assets that were in P1 only for the 90 days before last week, with hourly rows of 100 keys for all that time;
    // 20 of the names were never reported in it, so every row of the period is read for them.
    const middle = rows.slice(15, 20).map((r) => r.id);
    await fx.admin.query(`UPDATE core.asset SET project_id = $2 WHERE id = ANY($1)`, [middle, P5]);
    await fx.admin.query('DELETE FROM core.asset_project_period WHERE asset_id = ANY($1)', [
      middle,
    ]);
    await fx.admin.query(
      `INSERT INTO core.asset_project_period (asset_id, project_id, valid_from, valid_to)
       SELECT x, p.id, p.f, p.t FROM unnest($1::uuid[]) x,
         (VALUES ($2::uuid, $4::timestamptz, $5::timestamptz), ($3, $5, $6), ($2, $6, NULL)) p(id, f, t)`,
      [middle, P5, P1, at(200), at(97), at(7)],
    );
    await fx.admin.query(
      `UPDATE telemetry.asset_parameter SET first_seen_at = $2 WHERE asset_id = ANY($1)`,
      [middle, at(150)],
    );
    await fx.admin.query(
      `INSERT INTO telemetry.rollup_1h (asset_id, bucket, stats, packets)
       SELECT x, h, (SELECT jsonb_object_agg(CASE WHEN n > 80 THEN 'other_' ELSE 'perf_' END || n, jsonb_build_object(
                       'min', random(), 'max', random(), 'avg', random(), 'last', random(), 'n', 60))
                       FROM generate_series(1, 100) n WHERE h IS NOT NULL), 60
         FROM unnest($1::uuid[]) x,
              generate_series(date_trunc('hour', $2::timestamptz), $3::timestamptz, interval '1 hour') h`,
      [middle, at(97), at(0)],
    );
    await fx.admin.query(
      `INSERT INTO telemetry.rollup_1d (asset_id, bucket, stats, packets)
       SELECT DISTINCT ON (asset_id, date_trunc('day', bucket AT TIME ZONE 'Asia/Dubai'))
              asset_id, date_trunc('day', bucket AT TIME ZONE 'Asia/Dubai') AT TIME ZONE 'Asia/Dubai', stats, 1440
         FROM telemetry.rollup_1h WHERE asset_id = ANY($1) AND bucket >= $2`,
      [middle, at(97)],
    );
    await fx.admin.query(
      'ANALYZE telemetry.rollup_1h, telemetry.rollup_1d, core.asset_project_period',
    );
    const between = await measure(middle, 80);
    console.info(
      `[perf] /parameters p95: never moved ${stayed.toFixed(1)} ms, moved ${came.toFixed(1)} ms, ` +
        `a middle period of 90 days ${between.toFixed(1)} ms`,
    );
    expect(Math.max(stayed, came, between)).toBeLessThan(300);
  }, 120_000);
});
