import { createDatabase, type Database } from '@nexus/db';
import { testDatabaseAdminUrl } from '@nexus/db/testing';
import { assetParametersResponseSchema } from '@nexus/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createHistoryFixture,
  type HistoryFixture,
  P1,
  P2,
  P5,
} from './helpers/history-fixture.js';

/**
 * QA of BE-FIXES-1217, Q70: the parameter names a project sees, checked against what the assets REALLY reported. The
 * rows are not made by hand: the real live poll (poller and store) writes packets, latest values and
 * `asset_parameter`, and the real rollup job builds the rollups, while the assets move between projects and the worker
 * restarts. The truth is the list of readings the poll accepted.
 */
const MIN = 60_000;
const HOUR = 60 * MIN;
const P6 = '00000000-0000-4000-8000-00000000e006'; // project manager and site user: no
/** Who sees which project (see history-fixture.ts). */
const USERS = { project_manager: [P1, P2], site_user: [P2, P5] } as const;

interface Period {
  project: string;
  from: number;
  to: number | null;
}
type Reading = {
  externalAssetId: string;
  ts: Date;
  values: Record<string, unknown>;
  seenKeys: string[];
};

/** A small repeatable random generator (mulberry32). */
function rng(seed: number): () => number {
  let s = seed;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe.skipIf(testDatabaseAdminUrl === undefined)(
  'parameter names with data of the real poll and rollup job (Q70, QA)',
  { timeout: 600_000 },
  () => {
    let fx: HistoryFixture;
    let db: Database;
    let rig: typeof import('../../worker/test/poll-rig.js');
    let rollup: typeof import('../../worker/src/rollup/rollup-runner.js');
    const end = Math.floor(Date.now() / 1000) * 1000;
    let seq = 0;

    beforeAll(async () => {
      fx = await createHistoryFixture({ perProjectAccess: true }); // the scope rules, ADR 0024 keeps them
      db = createDatabase({
        url: `postgres://${fx.admin.user}@${fx.admin.host}:${fx.admin.port}/${fx.admin.database}`,
        applicationName: 'test-worker',
        sessionRole: 'nexus_worker',
        poolMax: 3,
      });
      rig = await import('../../worker/test/poll-rig.js');
      rollup = await import('../../worker/src/rollup/rollup-runner.js');
      await fx.admin.query(
        `SELECT core.create_range_partitions('telemetry.packet', 'day', current_date - 12, 16)`,
      );
      await fx.setSetting('poll.subset_external_ids', null);
      // The second user sees other projects; by default that role has no explorer.
      await fx.admin.query(
        `INSERT INTO access.role_permission (role_code, permission_key)
         SELECT 'site_user', k FROM unnest(ARRAY['explorer.use', 'telemetry.history']) k ON CONFLICT DO NOTHING`,
      );
    }, 180_000);
    afterAll(async () => {
      await db?.destroy();
      await fx?.close();
    });

    beforeEach(async () => {
      await fx.admin.query(
        `TRUNCATE telemetry.packet, telemetry.rollup_5m, telemetry.rollup_1h, telemetry.rollup_1d, integration.cursor`,
      );
    });

    const iso = (t: number) => new Date(t).toISOString();

    /** An asset of the DATOMS source, in `project` since `from`. */
    async function addAsset(project: string, from: number) {
      const ext = `qa-real-${++seq}`;
      const { rows } = await fx.admin.query<{ id: string }>(
        `INSERT INTO core.asset (project_id, kind, name, source_system, external_id, source_type_name, source_type_id)
         VALUES ($1, 'physical', $2, 'datoms', $2, 'QA type', '1') RETURNING id`,
        [project, ext],
      );
      const id = rows[0]!.id;
      await fx.admin.query(
        'UPDATE core.asset_project_period SET valid_from = $2 WHERE asset_id = $1',
        [id, iso(from)],
      );
      return { id, ext, periods: [{ project, from, to: null }] as Period[] };
    }
    type Asset = Awaited<ReturnType<typeof addAsset>>;

    /** The real move (the tracking trigger closes and opens the periods), then both times are set to `t`. */
    async function move(a: Asset, project: string, t: number) {
      await fx.admin.query('UPDATE core.asset SET project_id = $2 WHERE id = $1', [a.id, project]);
      const last = a.periods.at(-1)!;
      await fx.admin.query(
        `UPDATE core.asset_project_period SET valid_to = $2
          WHERE asset_id = $1 AND valid_from = $3 AND valid_to IS NOT NULL`,
        [a.id, iso(t), iso(last.from)],
      );
      const r = await fx.admin.query(
        'UPDATE core.asset_project_period SET valid_from = $2 WHERE asset_id = $1 AND valid_to IS NULL',
        [a.id, iso(t)],
      );
      expect(r.rowCount).toBe(1);
      last.to = t;
      a.periods.push({ project, from: t, to: null });
    }

    /** A worker: the real poller with its own empty caches. `feed` is what DATOMS answers. */
    function worker(feed: { now: Reading[] }, clock: { t: number }) {
      return rig.makePoller(
        db,
        rig.fakeConnector(() => [rig.batch(feed.now)]),
        {},
        clock,
      );
    }
    const poll = async (w: ReturnType<typeof worker>) => {
      const r = await w.poller.run(new AbortController().signal);
      expect(r.details.rejectedFuture ?? 0).toBe(0);
      return r;
    };
    /** Rolls up to `now`. The scripted tests write packets of the past, so they start the job from the first packet. */
    async function rollups(now: number, fromStart = true) {
      if (fromStart) await fx.admin.query('DELETE FROM integration.cursor');
      for (let i = 0; i < 3_000; i++) {
        const r = await rollup.runRollupTick({ db, now: () => now }, new AbortController().signal);
        expect(r.details.warnings.filter((x) => x.code === 'step_failed')).toEqual([]);
        if (r.idle) return;
      }
      throw new Error('the rollup job never became idle');
    }
    const names = async (id: string, user: string): Promise<string[]> => {
      let res = await fx.get(`/v1/assets/${id}/parameters`, user);
      // The request limit per user is real here too.
      for (let i = 0; res.statusCode === 429 && i < 40; i++) {
        await new Promise((resolve) => setTimeout(resolve, 2_000));
        res = await fx.get(`/v1/assets/${id}/parameters`, user);
      }
      if (res.statusCode === 404) return [];
      expect(res.statusCode, res.body).toBe(200);
      return assetParametersResponseSchema.parse(res.json()).items.map((i) => i.key);
    };
    /** The names `projects` may see: reported in one of their periods, or before the asset's first one while it is in it. */
    const truth = (a: Asset, seen: Map<string, number[]>, projects: readonly string[]) =>
      [...seen]
        .filter(([, times]) =>
          a.periods.some(
            (p, i) =>
              projects.includes(p.project) &&
              times.some(
                (t) =>
                  (p.to === null || t < p.to) &&
                  (t >= p.from || (i === 0 && a.periods.length === 1)),
              ),
          ),
        )
        .map(([k]) => k)
        .sort();

    it('random moves, delays and restarts: no project ever sees a name it has no reading of', async () => {
      const random = rng(Number(process.env['QA_SEED'] ?? 20261217));
      const pick = <T>(xs: readonly T[]): T => xs[Math.floor(random() * xs.length)]!;
      const start = end - 6 * 24 * HOUR;
      const STEP = 20 * MIN;
      const KEYS = ['n1', 'n2', 'n3', 'n4', 'text1', 'text2', 'null1'];
      const assets: (Asset & {
        delay: number;
        moves: { t: number; to: string }[];
        /** When the asset reports each key: [from, to) windows. */
        active: Map<string, [number, number][]>;
        seen: Map<string, number[]>;
        last: number;
      })[] = [];
      for (let i = 0; i < 45; i++) {
        const a = await addAsset(pick([P1, P2, P5, P6]), start - 10 * 24 * HOUR);
        const moves: { t: number; to: string }[] = [];
        let t = start;
        for (let m = Math.floor(random() * 5); m > 0; m--) {
          // Short and long stays, at any second: in the middle of an hour and of a Dubai day.
          t += Math.floor(pick([0.1, 0.5, 1.5, 5, 30, 50]) * HOUR * (0.5 + random()));
          if (t < end) moves.push({ t, to: pick([P1, P2, P5, P6]) });
        }
        const active = new Map<string, [number, number][]>();
        for (const k of KEYS) {
          const windows: [number, number][] = [];
          for (let n = 1 + Math.floor(random() * 3); n > 0; n--) {
            const from = start + random() * (end - start);
            windows.push([from, from + pick([1, 4, 12, 40, 100]) * HOUR * random()]);
          }
          active.set(k, windows);
        }
        assets.push({ ...a, delay: 0, moves, active, seen: new Map(), last: 0 });
      }
      const feed = { now: [] as Reading[] };
      const clock = { t: start };
      let w = worker(feed, clock);
      const wrong: string[] = [];
      const hidden = new Map<string, number>();
      let checked = 0;
      const check = async (label: string) => {
        for (const a of assets) {
          for (const [user, projects] of Object.entries(USERS)) {
            const got = await names(a.id, user);
            const want = truth(a, a.seen, projects);
            checked++;
            for (const k of got)
              if (!want.includes(k))
                wrong.push(`${label} ${user} ${a.ext} ${k} ${JSON.stringify(a.periods)}`);
            for (const k of want) if (!got.includes(k)) hidden.set(k, (hidden.get(k) ?? 0) + 1);
          }
        }
      };
      let step = 0;
      for (let now = start; now <= end; now += STEP, step++) {
        clock.t = now;
        for (const a of assets) {
          while (a.moves[0] && a.moves[0].t <= now) {
            const m = a.moves.shift()!;
            if (m.to !== a.periods.at(-1)!.project) await move(a, m.to, m.t);
          }
        }
        feed.now = [];
        for (const a of assets) {
          if (random() < 0.03) a.delay = pick([0, 0, 0, 1, 3, 9]) * HOUR * random(); // the device sends late for a while
          const ts = Math.floor(now - a.delay - random() * 4 * MIN);
          const keys = KEYS.filter((k) => a.active.get(k)!.some(([f, t]) => ts >= f && ts < t));
          const values: Record<string, unknown> = {};
          for (const k of keys)
            if (/^n\d/.test(k)) values[k] = Math.round(random() * 100);
            else if (k.startsWith('text')) values[k] = 'on';
          feed.now.push({ externalAssetId: a.ext, ts: new Date(ts), values, seenKeys: keys });
          if (ts > a.last) {
            a.last = ts;
            for (const k of keys) a.seen.set(k, [...(a.seen.get(k) ?? []), ts]);
          }
        }
        if (random() < 0.02) w = worker(feed, clock); // a restart: what was not refreshed yet is forgotten
        await poll(w);
        if (step % 72 === 71) {
          await check(`day ${Math.round(step / 72)} before the rollups`);
          await rollups(now, false);
          await check(`day ${Math.round(step / 72)}`);
        }
      }
      await rollups(end);
      await check('end');
      expect(assets).toHaveLength(45);
      expect(assets.filter((a) => a.periods.length > 2).length).toBeGreaterThan(10);
      console.info(
        `[qa Q70] ${checked} answers, hidden although reported: ${JSON.stringify([...hidden])}`,
      );
      expect(wrong).toEqual([]);
      // Not only "nothing is shown": the all-projects admin sees every name that was reported.
      for (const a of assets)
        expect(await names(a.id, 'admin'), a.ext).toEqual([...a.seen.keys()].sort());

      // A retired project gives its users nothing: only the periods of the other projects count.
      await fx.admin.query('UPDATE core.project SET retired_at = now() WHERE id = $1', [P2]);
      try {
        for (const a of assets) {
          for (const [user, projects] of Object.entries(USERS)) {
            const want = truth(
              a,
              a.seen,
              projects.filter((p) => p !== P2),
            );
            for (const k of await names(a.id, user)) expect(want, `${user} ${a.ext}`).toContain(k);
          }
        }
      } finally {
        await fx.admin.query('UPDATE core.project SET retired_at = NULL WHERE id = $1', [P2]);
      }
    });

    /** One asset with scripted readings [time, values, null keys]; polls in order, then the rollups up to `now`. */
    async function script(
      a: Asset,
      readings: [number, Record<string, unknown>, string[]?][],
      w?: ReturnType<typeof worker>,
    ) {
      const feed = { now: [] as Reading[] };
      const clock = { t: readings[0]?.[0] ?? end }; // a new worker refreshes `last_seen_at` a day after its start
      const own = w ?? worker(feed, clock);
      for (const [t, values, nulls = []] of readings) {
        clock.t = t + MIN;
        feed.now = [
          {
            externalAssetId: a.ext,
            ts: new Date(t),
            values,
            seenKeys: [...Object.keys(values), ...nulls],
          },
        ];
        await poll(own);
      }
      return { feed, clock, own };
    }
    const report = async (a: Asset, projectId: string, parameterKey: string, t?: number) => {
      const res = await fx.post(
        '/v1/data-issues',
        {
          projectId,
          assetId: a.id,
          parameterKey,
          ...(t === undefined ? {} : { dataFrom: iso(t) }),
          context: 'explorer',
          description: `${parameterKey} ${a.ext} ${t ?? 'now'}`,
        },
        'project_manager',
      );
      return res.statusCode;
    };

    it('the parameter check of a report gives the same answer as the list, for A, B, A and A, B, C', async () => {
      const h = (hoursAgo: number) => end - hoursAgo * HOUR;
      for (const last of [P5, P6]) {
        const a = await addAsset(P5, h(100));
        await script(a, [
          [h(72), { both: 1, only_a: 1 }],
          [h(60), { both: 1 }],
        ]);
        await move(a, P1, h(50));
        // In P1 (50 to 20 hours ago): `both` as a number for hours, `only_b`, and a key that is only ever null there.
        const { own, feed, clock } = await script(
          a,
          Array.from({ length: 20 }, (_, i) => [h(45 - i), { both: 2, only_b: 1 }, ['nul']]),
        );
        await move(a, last, h(20));
        for (const t of [h(15), h(1)]) {
          clock.t = t + MIN;
          feed.now = [
            {
              externalAssetId: a.ext,
              ts: new Date(t),
              values: { both: 3, only_c: 1 },
              seenKeys: ['both', 'only_c'],
            },
          ];
          await poll(own);
        }
        await rollups(end);
        expect(await names(a.id, 'project_manager')).toEqual(['both', 'nul', 'only_b']);
        for (const [key, status] of [
          ['both', 201],
          ['only_b', 201],
          ['only_a', 422],
          ['only_c', 422],
          ['never_heard_of', 422],
        ] as const) {
          expect(await report(a, P1, key, h(30)), `${key} in the middle period`).toBe(status);
        }
        // Outside the caller's project: not found, whatever the key, and P5 itself is out of scope.
        expect(await report(a, P1, 'both', h(70))).toBe(404);
        expect(await report(a, P1, 'both')).toBe(404);
        expect(await report(a, P5, 'only_a', h(70))).toBe(404);
        expect([403, 404]).toContain(
          (await fx.get(`/v1/assets/${a.id}/parameters`, 'viewer')).statusCode,
        );
      }
    });

    it('a reading from before the move that is stored after it names nothing in the new project', async () => {
      const t0 = end - 30 * HOUR + 17 * MIN;
      const a = await addAsset(P5, t0 - 100 * HOUR);
      await script(a, [[t0 - 5 * HOUR, { old: 1 }]]);
      await move(a, P1, t0);
      // Polled an hour after the move: the device was behind, its reading is from 10 minutes before the move.
      const { own, feed, clock } = await script(a, []);
      clock.t = t0 + HOUR;
      feed.now = [
        {
          externalAssetId: a.ext,
          ts: new Date(t0 - 10 * MIN),
          values: { old: 2, late_a: 1 },
          seenKeys: ['old', 'late_a'],
        },
      ];
      await poll(own);
      await rollups(end);
      expect(await names(a.id, 'project_manager')).toEqual([]);
      expect(await names(a.id, 'site_user')).toEqual(['late_a', 'old']);
      // After the move: an empty reading (last seen only), then a real one exactly at the boundary time of the move.
      clock.t = t0 + 2 * HOUR;
      feed.now = [{ externalAssetId: a.ext, ts: new Date(t0 + HOUR), values: {}, seenKeys: [] }];
      await poll(own);
      expect(await names(a.id, 'project_manager')).toEqual([]);
      const b = await addAsset(P5, t0 - 100 * HOUR);
      await script(b, [[t0 - 5 * HOUR, { old: 1 }]]);
      await move(b, P1, t0);
      await script(b, [[t0, { old: 1, edge: 1 }]]);
      expect(await names(b.id, 'project_manager')).toEqual(['edge', 'old']); // [from, to): the first instant is P1's
      expect(await names(b.id, 'site_user')).toEqual(['old']);
    });

    it('cases where a reported name stays hidden (as built, the smaller error)', async () => {
      const out: Record<string, string[]> = {};
      const dayStart = end - 70 * HOUR;
      // 1. A number reported in a middle period that holds no whole UTC hour (40 minutes across an hour change).
      const hour = Math.floor(dayStart / HOUR) * HOUR;
      const short = await addAsset(P5, hour - 100 * HOUR);
      await script(short, [[hour - 2 * HOUR, { k: 1 }]]);
      await move(short, P1, hour + 40 * MIN);
      const s = await script(short, [
        [hour + 50 * MIN, { k: 1 }],
        [hour + 70 * MIN, { k: 1 }],
      ]);
      await move(short, P5, hour + 80 * MIN);
      for (const t of [hour + 90 * MIN, hour + 30 * HOUR]) {
        s.clock.t = t + MIN;
        s.feed.now = [
          { externalAssetId: short.ext, ts: new Date(t), values: { k: 1 }, seenKeys: ['k'] },
        ];
        await poll(s.own);
      }
      // 2. A text in a long middle period.
      const text = await addAsset(P5, hour - 100 * HOUR);
      await script(text, [[hour - 2 * HOUR, { k: 'on' }]]);
      await move(text, P1, hour);
      const x = await script(text, [
        [hour + HOUR, { k: 'on' }],
        [hour + 25 * HOUR, { k: 'on' }],
      ]);
      await move(text, P5, hour + 40 * HOUR);
      x.clock.t = hour + 60 * HOUR + MIN;
      x.feed.now = [
        {
          externalAssetId: text.ext,
          ts: new Date(hour + 60 * HOUR),
          values: { k: 'on' },
          seenKeys: ['k'],
        },
      ];
      await poll(x.own);
      // 3. A number first reported before the move, reported for 10 hours after it, then never again; the worker
      //    restarts before its daily refresh, so `last_seen_at` stays before the move for good.
      const lost = await addAsset(P5, hour - 100 * HOUR);
      await script(lost, [[hour - HOUR, { k: 1 }]]);
      await move(lost, P1, hour);
      await script(
        lost,
        Array.from({ length: 10 }, (_, i) => [hour + i * HOUR + 30 * MIN, { k: 1 }]),
      );
      expect(await names(lost.id, 'project_manager')).toEqual(['k']); // still in the latest values
      await script(lost, [
        [hour + 12 * HOUR, { other: 1 }],
        [hour + 50 * HOUR, { other: 1 }],
      ]); // a new process
      await rollups(end);
      out['short middle period'] = await names(short.id, 'project_manager');
      out['text in a middle period'] = await names(text.id, 'project_manager');
      out['restart before the daily refresh'] = await names(lost.id, 'project_manager');
      console.info(`[qa Q70] hidden cases: ${JSON.stringify(out)}`);
      expect(out['short middle period']).toEqual([]);
      expect(out['text in a middle period']).toEqual([]);
      expect(out['restart before the daily refresh']).toEqual(['other']);
      // The rollups do have the proof for the third case: 10 hourly rows with the key after the move.
      const { rows } = await fx.admin.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM telemetry.rollup_1h WHERE asset_id = $1 AND bucket >= $2 AND stats ? 'k'`,
        [lost.id, iso(hour)],
      );
      expect(rows[0]!.n).toBe(10);
    });
  },
);
