import { deviceCardSchema, explorerResponseSchema, trendResponseSchema } from '@nexus/shared';
import { testDatabaseAdminUrl } from '@nexus/db/testing';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { FixedWindowLimiter } from '../src/common/rate-limit/fixed-window-limiter.js';
import {
  createFixture,
  DAY,
  type Fixture,
  GROUP,
  HOUR,
  type Injected,
  P,
  problemBody,
  scopeOf,
  type UserKey,
} from './qa-di-03-fixture.js';

/**
 * QA API-answers-1215 (Q112, Q143, Q160; Q69, Q93, Q110): random lives of an asset (first seen, assigned, moved,
 * returned, taken out, retired) compared with a model written by hand from docs/08 section 4. The model is plain
 * arithmetic on milliseconds: it uses none of the API's SQL or helpers.
 *
 * The structure of the periods comes from the database trigger (the asset is really moved); only their times are then
 * set, because the trigger stamps the clock. The same periods answer three questions for five users:
 *   1. the device card: are the last values shown when they were read at time t;
 *   2. `/trend` (daily, hourly, 5-minute) and the explorer's raw readings: which buckets and readings come back;
 *   3. `POST /data-issues`: may time t be reported on project p. A parameter the asset never reported is sent, so a
 *      report that passes the project and asset checks is a 422 and one that does not is a 404: nothing is stored.
 *
 * Scope: admin and leadership every project; project_manager P1..P4; site_user P2, P5; viewer P1 (granted here) and no
 * telemetry.history. P4 is retired for the whole file.
 */
const P1 = P(1);
const P2 = P(2);
const P5 = P(5);
const RETIRED = P(4);
const PROJECTS = [P1, P2, P5, RETIRED];
const NO_SUCH = '99999999-0000-4000-8000-0000000000aa';
const USERS: UserKey[] = ['admin', 'leadership', 'project_manager', 'site_user', 'viewer'];
const SCOPE: Record<string, string[]> = {
  admin: PROJECTS,
  leadership: [P1, P2, P5],
  project_manager: [P1, P2],
  site_user: [P2, P5],
  viewer: [P1],
};
const MINUTE = 60_000;
/** Random lives per run (about 3 s each). The seeds are fixed; 1 to 30 passed on 2026-12-15. */
const LIVES = 12;
const T0 = Math.floor(Date.now() / 1000) * 1000;
const iso = (ms: number): string => new Date(ms).toISOString();
/** The Dubai midnight at or before `ms`: Dubai is UTC+4 all year. */
const midnight = (ms: number): number => Math.floor((ms + 4 * HOUR) / DAY) * DAY - 4 * HOUR;

interface Period {
  project: string;
  from: number;
  to: number | null;
}
interface Life {
  firstSeen: number;
  periods: Period[];
  /** The project now (the open period's). */
  now: string | null;
  retired: boolean;
  /** Every time something changed. */
  edges: number[];
  steps: (string | null)[];
}

// ---- The model ----

const inside = (p: Period, t: number): boolean => t >= p.from && (p.to === null || t < p.to);
const bucketInside = (p: Period, b: number, width: number): boolean =>
  b >= p.from && (p.to === null || b + width <= p.to);
const sees = (user: UserKey, project: string): boolean => SCOPE[user]!.includes(project);

/** The device card: 404, or whether values read at `t` are shown. */
function cardShows(user: UserKey, life: Life, t: number): '404' | boolean {
  if (life.retired) return '404';
  if (user === 'admin') return true;
  if (life.now === null || !sees(user, life.now)) return '404';
  const open = life.periods.at(-1)!;
  // The first project also owns what came before it.
  return t >= open.from || life.periods.length === 1;
}

/** Whether a reading at `t` of project `p` can be named in a report. */
function reportable(user: UserKey, life: Life, p: string, t: number): boolean {
  if (life.retired || life.now === null || !sees(user, p)) return false;
  if (life.periods.length === 1) return p === life.now;
  const own = life.periods.filter((x) => x.project === p && inside(x, t));
  return user === 'viewer' ? own.some((x) => x.to === null) : own.length > 0;
}

/** Whether the chart range [from, to) of project `p` can be named: it lies in one stay of the asset in `p`. */
function rangeReportable(user: UserKey, life: Life, p: string, from: number, to: number): boolean {
  if (life.retired || life.now === null || !sees(user, p)) return false;
  if (life.periods.length === 1) return p === life.now;
  return life.periods.some(
    (x) =>
      x.project === p &&
      from >= x.from &&
      (x.to === null || to <= x.to) &&
      (user !== 'viewer' || x.to === null),
  );
}

/** The rows of `starts` the caller gets; width 0 = raw readings. */
function history(user: UserKey, life: Life, starts: number[], width: number): '404' | number[] {
  if (user === 'admin' && life.now === null && !life.retired) {
    // The whole history, without the buckets in which a period starts or ends. As built this also hides the bucket in
    // which the asset was first seen, once it has been assigned (Q190).
    const bounds = life.periods.flatMap((p) => [p.from, ...(p.to === null ? [] : [p.to])]);
    return starts.filter((b) => !bounds.some((e) => e > b && e < b + width));
  }
  const mine = life.periods.filter((p) => sees(user, p.project));
  if (mine.length === 0) return '404';
  return starts.filter((b) =>
    mine.some((p) => (width === 0 ? inside(p, b) : bucketInside(p, b, width))),
  );
}

// ---- Random lives ----

function random(seed: number): () => number {
  let a = (seed * 2_654_435_761) >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function makeLife(seed: number): Life {
  const r = random(seed);
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)] as T;
  /** On a Dubai midnight, an hour, a 5-minute slot, or any millisecond. */
  const snap = (t: number): number =>
    pick([
      () => midnight(t),
      () => Math.floor(t / HOUR) * HOUR,
      () => Math.floor(t / (5 * MINUTE)) * 5 * MINUTE,
      () => Math.floor(t),
    ])();
  const firstSeen = snap(T0 - (24 + r() * 4) * DAY);
  const steps: (string | null)[] = [];
  const times: number[] = [];
  let at = firstSeen;
  let project: string | null = null;
  const periods: Period[] = [];
  const count = Math.floor(r() * 6);
  for (let i = 0; i < count; i += 1) {
    at = snap(at + 1.2 * DAY + r() * 2.5 * DAY);
    const next: string | null = pick([...PROJECTS, P1, P2, null].filter((x) => x !== project));
    const open = periods.at(-1);
    if (open && open.to === null) open.to = at;
    if (next !== null) {
      // The first period starts when the asset was first seen, whenever it was assigned (Ahmed, 2026-11-27).
      periods.push({ project: next, from: periods.length === 0 ? firstSeen : at, to: null });
    }
    project = next;
    steps.push(next);
    times.push(at);
  }
  return {
    firstSeen,
    periods,
    now: project,
    retired: r() < 0.12,
    edges: [firstSeen, ...times],
    steps,
  };
}

describe.skipIf(testDatabaseAdminUrl === undefined)(
  'QA 1215: project periods against an independent model',
  () => {
    let f: Fixture;
    let unknownReport = '';
    let unknownAsset = '';
    const seen = {
      shown: 0,
      hidden: 0,
      card404: 0,
      beforeFirst: 0,
      beforeFirstRefused: 0,
      reported: 0,
      refused: 0,
      ranges: 0,
      rangesRefused: 0,
      wholeHistory: 0,
      moveBucketHiddenFromAdmin: 0,
      gapHiddenFromAdmin: 0,
    };

    const trend = (id: string, user: UserKey, range: string, end: number) =>
      f.get(
        `/v1/assets/${id}/trend?parameter=kw&range=${range}&end=${encodeURIComponent(iso(end))}`,
        user,
      );
    const raw = (id: string, user: UserKey, from: number, to: number): Promise<Injected> =>
      f.app.inject({
        method: 'POST',
        url: '/v1/explorer/query',
        headers: { authorization: `Bearer ${f.tokens[user]}` },
        payload: {
          series: [{ assetId: id, parameter: 'kw' }],
          from: iso(from),
          to: iso(to),
          resolution: 'packet',
        },
      });
    const reportAt = (id: string, user: UserKey, project: string, from: number, to?: number) =>
      f.post(
        {
          projectId: project,
          assetId: id,
          parameterKey: 'never_reported',
          context: 'device_card',
          description: 'QA period model',
          dataFrom: iso(from),
          ...(to === undefined ? {} : { dataTo: iso(to) }),
        },
        user,
      );

    async function rows(table: string, id: string, starts: number[]): Promise<void> {
      await f.admin.query(
        `INSERT INTO telemetry.${table} (asset_id, bucket, stats, packets)
         SELECT $1, t::timestamptz, '{"kw": {"min": 1, "avg": 2, "max": 3, "last": 2, "n": 5}}', 5
           FROM unnest($2::text[]) t`,
        [id, starts.map(iso)],
      );
    }

    /** The asset of a life in the database, with its rollups, its raw readings and the two row sets. */
    async function build(life: Life, name: string) {
      const id = await f.addAsset({ project: null, name });
      await f.admin.query(
        'UPDATE core.asset SET first_seen_at = $2, created_at = $2 WHERE id = $1',
        [id, iso(life.firstSeen)],
      );
      for (const project of life.steps) {
        await f.admin.query('UPDATE core.asset SET project_id = $2 WHERE id = $1', [id, project]);
      }
      const { rows: stored } = await f.admin.query<{ project: string; open: boolean; at: Date }>(
        `SELECT project_id AS project, valid_to IS NULL AS open, valid_from AS at
           FROM core.asset_project_period WHERE asset_id = $1 ORDER BY valid_from`,
        [id],
      );
      // The trigger makes the periods of the model.
      expect(stored.map((s) => [s.project, s.open])).toEqual(
        life.periods.map((p) => [p.project, p.to === null]),
      );
      if (stored[0]) expect(stored[0].at.getTime()).toBe(life.firstSeen);
      await f.admin.query('DELETE FROM core.asset_project_period WHERE asset_id = $1', [id]);
      for (const p of life.periods) {
        await f.admin.query(
          `INSERT INTO core.asset_project_period (asset_id, project_id, valid_from, valid_to)
           VALUES ($1, $2, $3, $4)`,
          [id, p.project, iso(p.from), p.to === null ? null : iso(p.to)],
        );
      }
      if (life.retired) {
        await f.admin.query('UPDATE core.asset SET retired_at = now() WHERE id = $1', [id]);
      }
      const around = (width: number, n: number): number[] => {
        const out = new Set<number>();
        for (const e of life.edges) {
          const b = Math.floor(e / width) * width;
          for (let i = -n; i <= n; i += 1) if (b + i * width < T0) out.add(b + i * width);
        }
        return [...out].sort((a, b) => a - b);
      };
      const data = {
        day: Array.from({ length: 35 }, (_, i) => midnight(T0) - (35 - i) * DAY),
        hour: around(HOUR, 4),
        slot: around(5 * MINUTE, 6),
        raw: [
          ...new Set(life.edges.flatMap((e) => [e - 30 * MINUTE, e - 1, e, e + 1, e + HOUR])),
        ].sort((a, b) => a - b),
      };
      await rows('rollup_1d', id, data.day);
      await rows('rollup_1h', id, data.hour);
      await rows('rollup_5m', id, data.slot);
      await f.admin.query(
        `INSERT INTO telemetry.packet (asset_id, ts, values)
         SELECT $1, t::timestamptz, '{"kw": 1}' FROM unnest($2::text[]) t`,
        [id, data.raw.map(iso)],
      );
      return { id, data };
    }

    beforeAll(async () => {
      // Thousands of requests of five users: the per-minute limits have their own tests (http-protections.test.ts).
      vi.spyOn(FixedWindowLimiter.prototype, 'hit').mockReturnValue({
        allowed: true,
        retryAfterSeconds: 1,
      });
      f = await createFixture({ perProjectAccess: true }); // the scope rules, ADR 0024 keeps them
      for (const [table, step, count] of [
        ['rollup_1h', 'month', 4],
        ['rollup_5m', 'month', 4],
        ['packet', 'day', 45],
      ] as const) {
        await f.admin.query(
          `SELECT core.create_range_partitions('telemetry.${table}', '${step}', current_date - 40, ${count})`,
        );
      }
      await f.admin.query('UPDATE core.project SET retired_at = now() WHERE id = $1', [RETIRED]);
      await f.admin.query(
        'INSERT INTO access.project_access (project_id, entra_group_id) VALUES ($1, $2)',
        [P1, GROUP(5)],
      );
      await f.waitForMe('viewer', (me) => scopeOf(me).includes(P1));
      const none = await reportAt(NO_SUCH, 'admin', P1, T0 - DAY);
      expect(none.statusCode).toBe(404);
      unknownReport = problemBody(none);
      unknownAsset = problemBody(await trend(NO_SUCH, 'admin', 'month', T0));
    }, 240_000);
    afterAll(async () => {
      vi.restoreAllMocks();
      await f?.close();
    });

    it.each(Array.from({ length: LIVES }, (_, i) => i + 1))(
      'life %i: card, history and reports are what the model says',
      async (seed) => {
        const life = makeLife(seed);
        const { id, data } = await build(life, `Life ${seed}`);
        const story = JSON.stringify(
          life.periods.map((p) => [p.project.slice(-2), iso(p.from), p.to && iso(p.to)]),
        );
        const ctx = `seed ${seed} retired=${life.retired} now=${life.now?.slice(-2)} first=${iso(life.firstSeen)} ${story}`;

        // ---- 1. The card and 3. the reports, at many times ----
        const times = [
          life.firstSeen - 5 * DAY,
          ...life.edges.flatMap((e) => [e - 1, e, e + 1]),
          ...life.edges.map((e) => e + 7 * HOUR),
          T0 - HOUR,
        ];
        for (const t of times) {
          await f.admin.query(
            `INSERT INTO telemetry.latest_packet (asset_id, ts, received_at, values, values_ts)
             VALUES ($1, now(), now(), '{"kw": 7}', $2)
             ON CONFLICT (asset_id) DO UPDATE SET values_ts = EXCLUDED.values_ts`,
            [id, iso(t)],
          );
          const owner = life.periods.find((p) => inside(p, t))?.project;
          for (const user of USERS) {
            const label = `${user} ${iso(t)} ${ctx}`;
            const card = await f.get(`/v1/assets/${id}`, user);
            const want = cardShows(user, life, t);
            if (want === '404') {
              expect(card.statusCode, label).toBe(404);
              expect(problemBody(card), label).toBe(unknownAsset);
              seen.card404 += 1;
            } else {
              expect(card.statusCode, label).toBe(200);
              const { latest } = deviceCardSchema.parse(card.json());
              expect(latest.valuesTs, label).toBe(want ? iso(t) : null);
              expect(
                latest.values.map((v) => v.value),
                label,
              ).toEqual(want ? [7] : []);
              seen[want ? 'shown' : 'hidden'] += 1;
            }
            for (const project of new Set([life.now, owner, PROJECTS[seed % 4]])) {
              if (project === null || project === undefined) continue;
              const res = await reportAt(id, user, project, t);
              const ok = reportable(user, life, project, t);
              const where = `report on ${project.slice(-2)} ${label}`;
              expect(res.statusCode, where).toBe(ok ? 422 : 404);
              if (!ok) expect(problemBody(res), where).toBe(unknownReport);
              seen[ok ? 'reported' : 'refused'] += 1;
              if (t < life.firstSeen && project === life.now) {
                seen[ok ? 'beforeFirst' : 'beforeFirstRefused'] += 1;
              }
              // What a screen of a project shows can be reported with its time, and nothing else from before.
              if (user !== 'admin' && project === life.now && want !== '404') {
                const past = owner === project && t < life.periods.at(-1)!.from;
                expect(res.statusCode === 422, where).toBe(
                  want || (past && user !== 'viewer'), // Q110: an earlier period of the same project
                );
              }
            }
          }
        }

        // ---- 3b. Ranges, from edge to edge and one millisecond past each end ----
        for (const [i, e] of life.edges.entries()) {
          const next = life.edges[i + 1] ?? T0 - HOUR;
          const ranges: [number, number][] = [
            [e, next],
            [e - 1, next],
            [e, next + 1],
            [life.firstSeen - DAY, next],
          ];
          for (const [from, to] of ranges) {
            for (const user of USERS) {
              for (const project of new Set([life.now, life.steps[i - 1] ?? null])) {
                if (project === null) continue;
                const res = await reportAt(id, user, project, from, to);
                const ok = rangeReportable(user, life, project, from, to);
                const where = `range ${iso(from)} to ${iso(to)} on ${project.slice(-2)} ${user} ${ctx}`;
                expect(res.statusCode, where).toBe(ok ? 422 : 404);
                if (!ok) expect(problemBody(res), where).toBe(unknownReport);
                seen[ok ? 'ranges' : 'rangesRefused'] += 1;
              }
            }
          }
        }

        // ---- 2. The history ----
        const queries: [string, number, number, number, number[]][] = [
          ['month', T0, midnight(T0) + DAY - 30 * DAY, DAY, data.day],
          ...life.edges.flatMap((e): [string, number, number, number, number[]][] => [
            ['week', e + DAY, e - 6 * DAY, HOUR, data.hour],
            ['day', e + 12 * HOUR, e - 12 * HOUR, 5 * MINUTE, data.slot],
          ]),
        ];
        for (const user of USERS) {
          for (const [range, end, from, width, starts] of queries) {
            const label = `${user} ${range} end ${iso(end)} ${ctx}`;
            const res = await trend(id, user, range, end);
            if (user === 'viewer') {
              expect(res.statusCode, label).toBe(403);
              continue;
            }
            const all = history(user, life, starts, width);
            if (all === '404') {
              expect(res.statusCode, label).toBe(404);
              expect(problemBody(res), label).toBe(unknownAsset);
              continue;
            }
            expect(res.statusCode, label).toBe(200);
            const got = trendResponseSchema.parse(res.json());
            const inWindow = (b: number): boolean => b > from - width && b < end;
            const want = all.filter(inWindow);
            expect(got.points.map((p) => p.t), label).toEqual(want.map(iso)); // prettier-ignore
            if (user === 'admin') {
              const missing = starts.filter(inWindow).length - want.length;
              if (life.now === null && !life.retired) {
                seen.wholeHistory += 1;
                seen.moveBucketHiddenFromAdmin += missing;
              }
            }
          }
          if (user === 'site_user' || user === 'viewer') continue;
          for (const e of life.edges) {
            const label = `${user} raw at ${iso(e)} ${ctx}`;
            const res = await raw(id, user, e - HOUR, e + 2 * HOUR);
            const all = history(user, life, data.raw, 0);
            if (all === '404') {
              expect(res.statusCode, label).toBe(404);
              expect(problemBody(res), label).toBe(unknownAsset);
              continue;
            }
            expect(res.statusCode, label).toBe(200);
            const want = all.filter((t) => t >= e - HOUR && t < e + 2 * HOUR);
            const got = explorerResponseSchema.parse(res.json()).series[0]!;
            expect(got.points.map((p) => p.t), label).toEqual(want.map(iso)); // prettier-ignore
            if (user === 'admin' && life.now !== null && life.periods.length > 1) {
              // Time with no project between two periods (Q160 part 2).
              seen.gapHiddenFromAdmin += data.raw.filter(
                (t) =>
                  t >= e - HOUR &&
                  t < e + 2 * HOUR &&
                  t >= life.firstSeen &&
                  !life.periods.some((p) => inside(p, t)),
              ).length;
            }
          }
        }
      },
      180_000,
    );

    it('the lives above covered every case (the comparison was not empty)', () => {
      for (const [name, n] of Object.entries(seen)) expect(n, name).toBeGreaterThan(0);
    });
  },
);
