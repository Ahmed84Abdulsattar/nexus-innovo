import { createTestDatabase, testDatabaseAdminUrl, type TestDatabase } from '@nexus/db/testing';
import type { Database } from '@nexus/db';
import { eventPageSchema, unreadCountSchema } from '@nexus/shared';
import type { CompiledQuery } from 'kysely';
import os from 'node:os';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { DB } from '../src/common/db/database.module.js';
import { ReadStateRepository } from '../src/modules/events/read-state.repository.js';
import { createDbApp, type DbApp } from './helpers/db-app.js';
import { EventsRepository } from '../src/modules/events/events.repository.js';
import { repeatedPeriodScans, repeatedProjectScans, sharedBuffers } from './helpers/plan-checks.js';

/**
 * N-04 (docs/02): the event endpoints answer in under 300 ms (p95) on 1,000,000 events (D21-04a, D21-04b acceptance;
 * docs/sprints/D21-events.md section 7 item 7). Run it with `pnpm --filter @nexus/api test:perf`, never next to
 * other test files (docs/14, "Response time tests").
 * The data: 100 projects x 50 assets, events over 180 days, one in ten a site event (every asset keeps nine in ten of
 * its events), every asset with a project period. The project manager's group gets 20 of the projects. Parallel
 * query is off in these reads (events.repository.ts withoutParallelQuery).
 * `received_at` (when Nexus stored the event; the markers are compared with it, Q89) is up to 2 minutes after
 * `occurred_at`, and one event in a hundred arrives late, up to 6 hours after (never later than the seed).
 */
const P95_LIMIT_MS = 300;
const EVENTS = 1_000_000;
const PROJECTS = 100;
const ASSETS_PER_PROJECT = 50;
const RUNS = 40;
/**
 * Shared buffers (8 kB pages, hit + read) one leadership unread count may touch on this data set. It catches a
 * nested loop that blows up: a plan that reads a table or an index again for every event. Measured for the good
 * plan: 76,900 when every bell event of the window was read one by one (about 125,000 events and as many read rows;
 * 66,000 of the pages are the site events, read through their index, and their read rows). The limit is twice
 * that. What it does not catch is a small blow-up: 60 scans of the 52 pages of the periods are 3,000 pages (2,000
 * scans would be 104,000). That is what the plan shape check is for (`repeatedPeriodScans`).
 */
const MAX_UNREAD_COUNT_BUFFERS = 150_000;
const PM_GROUP = '00000000-0000-4000-8000-00000000a003';

function p95(samples: number[]): number {
  const sorted = [...samples].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)] as number;
}

describe.skipIf(testDatabaseAdminUrl === undefined)(`event APIs on ${EVENTS} events`, () => {
  let db: TestDatabase;
  let admin: pg.Client;
  let t: DbApp;
  let projects: string[] = [];
  let assets: string[] = [];
  const report: string[] = [];

  beforeAll(async () => {
    // The p95 figures differ by about 1.5 times between runners (docs/14): the report says which one this was.
    report.push(`processor: ${os.cpus()[0]?.model ?? 'unknown'} x ${String(os.cpus().length)}`);
    db = await createTestDatabase({ seed: true });
    admin = new pg.Client({ connectionString: db.adminUrl });
    await admin.connect();
    await admin.query(
      `SELECT core.create_range_partitions('events.event', 'month', current_date - 190, 8)`,
    );
    await admin.query(
      `SELECT core.create_range_partitions('events.event_read', 'month', current_date - 190, 8)`,
    );
    projects = (
      await admin.query<{ id: string }>(
        `INSERT INTO core.project (name, code, state, state_origin)
         SELECT 'Perf project ' || lpad(g::text, 3, '0'), 'PF-' || lpad(g::text, 3, '0'), 'active', 'admin'
           FROM generate_series(1, $1::int) g RETURNING id`,
        [PROJECTS],
      )
    ).rows.map((r) => r.id);
    // Created 400 days ago: each asset's first period covers all of its events.
    await admin.query(
      `INSERT INTO core.asset (project_id, kind, name, source_system, external_id, source_type_name, source_type_id,
                               created_at, first_seen_at)
       SELECT p.id, 'physical', 'Perf ' || p.code || '-' || n, 'datoms', 'pf-' || p.code || '-' || n, 'DG Set', '18',
              now() - interval '400 days', now() - interval '400 days'
         FROM core.project p CROSS JOIN generate_series(1, $1::int) n
        WHERE p.code LIKE 'PF-%'`,
      [ASSETS_PER_PROJECT],
    );
    assets = (
      await admin.query<{ id: string }>(
        `SELECT a.id FROM core.asset a JOIN core.project p ON p.id = a.project_id
          WHERE p.code LIKE 'PF-%' ORDER BY p.code, a.external_id`,
      )
    ).rows.map((r) => r.id);
    await admin.query(
      `CREATE TEMP TABLE alist AS
         SELECT (row_number() OVER (ORDER BY a.external_id) - 1)::int AS n, a.id, a.project_id
           FROM core.asset a JOIN core.project p ON p.id = a.project_id WHERE p.code LIKE 'PF-%'`,
    );
    const started = performance.now();
    await admin.query(
      `INSERT INTO events.event (occurred_at, received_at, source_system, external_id, project_id, asset_id, category,
                                 source_state, title, message, payload)
       SELECT t.at,
              LEAST(now(), t.at + CASE WHEN g % 100 = 0 THEN random() * interval '6 hours'
                                       ELSE random() * interval '2 minutes' END),
              'datoms', 'pf-e' || g,
              CASE WHEN (g / $2::int) % 10 = 0 THEN a.project_id END,
              CASE WHEN (g / $2::int) % 10 = 0 THEN NULL ELSE a.id END,
              (ARRAY['activity','fault','maintenance','violation'])[1 + g % 4],
              (ARRAY['violation','revocation'])[1 + g % 2],
              'Rule ' || (g % 20), 'Event message ' || (g % 50),
              jsonb_build_object('entityType', CASE WHEN (g / $2::int) % 10 = 0 THEN 'site' ELSE 'asset' END,
                                 'ruleName', 'Rule ' || (g % 20),
                                 'ruleParams', CASE WHEN g % 4 = 3 THEN
                                   jsonb_build_array(jsonb_build_object('param', 'temp', 'value', 4.8, 'operator', 'gt',
                                                                        'threshold', 4, 'unit', '°C'))
                                   ELSE '[]'::jsonb END)
         FROM (SELECT g, now() - random() * interval '180 days' FROM generate_series(1, $1::int) g) t (g, at)
         JOIN alist a ON a.n = t.g % $2::int`,
      [EVENTS, PROJECTS * ASSETS_PER_PROJECT],
    );
    report.push(
      `seeded ${EVENTS} events in ${((performance.now() - started) / 1000).toFixed(1)} s`,
    );
    await admin.query(
      `INSERT INTO access.project_access (project_id, entra_group_id)
       SELECT id, $1 FROM core.project WHERE code LIKE 'PF-%' ORDER BY code LIMIT 20`,
      [PM_GROUP],
    );
    for (const table of [
      'events.event',
      'core.asset',
      'core.asset_project_period',
      'core.project',
    ]) {
      await admin.query(`ANALYZE ${table}`);
    }
    t = await createDbApp(db.adminUrl);
  }, 900_000);
  afterAll(async () => {
    console.info(report.join('\n'));
    await t?.app.close();
    await admin?.end();
    await db?.drop();
  });

  /**
   * The p95 of RUNS requests after a warm-up, against the 300 ms of N-04, in one pass. The report also has the min,
   * the median and the max. The figure is only fair on a quiet machine: CI runs the `*-perf.test.ts` files alone, one
   * after the other, with a PostgreSQL of their own (`pnpm --filter @nexus/api test:perf`, docs/14). Next to the
   * other test files of the package the same statement and plan gave a p95 from 134 to 357 ms.
   */
  async function measure(
    name: string,
    user: string,
    url: (i: number) => string,
    check: (body: string) => void,
  ): Promise<void> {
    const get = (u: string) => t.get(u, user);
    for (let i = 0; i < 5; i++) await get(url(i)); // warm-up
    const times: number[] = [];
    for (let i = 0; i < RUNS; i++) {
      const start = performance.now();
      const res = await get(url(i));
      times.push(performance.now() - start);
      expect(res.statusCode, res.body).toBe(200);
      if (i === 0) check(res.body);
    }
    const sorted = [...times].sort((x, y) => x - y);
    const v = p95(times);
    report.push(
      `${name}: p95 ${v.toFixed(1)} ms over ${RUNS} runs (min ${(sorted[0] as number).toFixed(1)},` +
        ` median ${(sorted[RUNS >> 1] as number).toFixed(1)}, max ${(sorted[RUNS - 1] as number).toFixed(1)})`,
    );
    expect(v, name).toBeLessThan(P95_LIMIT_MS);
  }

  /**
   * The unread count statement of one real request: `GET /v1/events/unread-count` runs as `user`, and the statement
   * that ReadStateRepository built for it is kept. So the access context, the window, the categories and the markers
   * are the route's own, not a copy made here.
   */
  async function unreadCountStatement(user: string): Promise<CompiledQuery> {
    const spy = vi.spyOn(t.app.get(ReadStateRepository), 'unreadCountQuery');
    try {
      const res = await t.get('/v1/events/unread-count', user);
      expect(res.statusCode, res.body).toBe(200);
      expect(spy).toHaveBeenCalledTimes(1);
      return (
        spy.mock.results[0] as { value: { compile: (db: Database) => CompiledQuery } }
      ).value.compile(t.app.get<Database>(DB));
    } finally {
      spy.mockRestore();
    }
  }

  /** EXPLAIN (ANALYZE, BUFFERS) of a statement, parallel query off as the API runs it. The plan goes to the report. */
  async function explain(
    name: string,
    query: CompiledQuery,
    sets: string[] = [],
  ): Promise<string[]> {
    await admin.query('SET max_parallel_workers_per_gather = 0');
    for (const set of sets) await admin.query(`SET ${set}`);
    try {
      const { rows } = await admin.query<{ 'QUERY PLAN': string }>(
        `EXPLAIN (ANALYZE, BUFFERS) ${query.sql}`,
        query.parameters as unknown[],
      );
      const plan = rows.map((r) => r['QUERY PLAN']);
      report.push(`EXPLAIN, ${name}:\n  ${plan.join('\n  ')}`);
      return plan;
    } finally {
      for (const set of sets) await admin.query(`RESET ${set.split(' ')[0] as string}`);
      await admin.query('RESET max_parallel_workers_per_gather');
    }
  }

  /**
   * Checks that do not depend on how busy the machine is, on the plan of `user`'s unread count as the route runs it:
   *  - the shared buffers the statement touched (hit + read, the first Buffers line is the whole statement) stay under
   *    MAX_UNREAD_COUNT_BUFFERS;
   *  - core.asset_project_period is never read in full once per event (a repeated Seq Scan, or a Materialize of it
   *    that is read again and again). Such a plan costs (unread events) x (periods): it grows with the assets and
   *    can reach statement_timeout. `helpers/plan-checks.ts`, tested on a recorded bad plan in plan-checks.test.ts.
   */
  async function checkUnreadCountPlan(name: string, user: string): Promise<void> {
    const plan = await explain(name, await unreadCountStatement(user));
    const buffers = sharedBuffers(plan);
    expect(buffers, `${name}: no Buffers line`).not.toBeNull();
    report.push(`${name}: ${String(buffers)} shared buffers (limit ${MAX_UNREAD_COUNT_BUFFERS})`);
    expect(buffers, `${name}: shared buffers`).toBeLessThan(MAX_UNREAD_COUNT_BUFFERS);
    expect(repeatedPeriodScans(plan), `${name}: the periods are read once per event`).toEqual([]);
    expect(repeatedProjectScans(plan), `${name}: the projects are read once per event`).toEqual([]);
    // The live projects are a hash read once (event-scope.ts, `inLiveProject`), never a join.
    expect(plan.join('\n'), `${name}: the live projects are a hashed SubPlan`).toContain(
      'hashed SubPlan',
    );
  }

  /**
   * `n` bell events of these projects' assets that DATOMS recorded late: they happened 1 to 20 days ago and Nexus
   * stores them now (received_at = now()), after every marker. They must be unread (Q89).
   */
  async function addLateEvents(
    tag: string,
    n: number,
    projectIds: readonly string[],
  ): Promise<void> {
    await admin.query(
      `INSERT INTO events.event (occurred_at, source_system, external_id, asset_id, category, source_state, title,
                                 message, payload)
       SELECT now() - interval '1 day' - (g % 20) * interval '1 day' - g * interval '1 minute', 'datoms',
              'pf-late-' || $1 || '-' || g, a.id, (ARRAY['fault','violation','maintenance'])[1 + g % 3], 'violation',
              'Late rule', 'Late event', '{"entityType":"asset","ruleParams":[]}'::jsonb
         FROM generate_series(1, $2::int) g
         JOIN LATERAL (SELECT a.id FROM core.asset a WHERE a.project_id = ($3::uuid[])[1 + g % cardinality($3::uuid[])]
                        ORDER BY a.external_id OFFSET g % 7 LIMIT 1) a ON true`,
      [tag, n, projectIds],
    );
  }

  const full = (body: string) => {
    expect(eventPageSchema.parse(JSON.parse(body)).items.length).toBeGreaterThan(0);
  };

  it('latest 50 for a project (period join, project manager)', async () => {
    await measure(
      'GET /events?projectId (pm)',
      'project_manager',
      (i) => `/v1/events?projectId=${projects[i % 20]}`,
      full,
    );
  }, 120_000);

  it('latest 50 for a leadership user (all projects)', async () => {
    await measure('GET /events (leadership)', 'leadership', () => '/v1/events', full);
  }, 120_000);

  it('latest 50 for a leadership user over 92 days, and the next page', async () => {
    const to = new Date().toISOString();
    const from = new Date(Date.parse(to) - 92 * 86_400_000).toISOString();
    const first = eventPageSchema.parse(
      (await t.get(`/v1/events?from=${from}&to=${to}`, 'leadership')).json(),
    );
    expect(first.nextCursor).not.toBeNull();
    await measure(
      'GET /events 92 days, page 2 (leadership)',
      'leadership',
      () => `/v1/events?from=${from}&to=${to}&cursor=${first.nextCursor}`,
      full,
    );
  }, 120_000);

  it('latest 50 for a project manager (20 projects) over 92 days', async () => {
    const to = new Date().toISOString();
    const from = new Date(Date.parse(to) - 92 * 86_400_000).toISOString();
    await measure(
      'GET /events 92 days (pm)',
      'project_manager',
      () => `/v1/events?from=${from}&to=${to}`,
      full,
    );
  }, 120_000);

  it('latest 10 of one asset (device card)', async () => {
    await measure(
      'GET /assets/{id}/events?limit=10 (pm)',
      'project_manager',
      (i) => `/v1/assets/${assets[(i * 7) % (20 * ASSETS_PER_PROJECT)]}/events?limit=10`,
      full,
    );
  }, 120_000);

  it('unread count, 20 projects, 30 days, nothing read (stops at the cap)', async () => {
    await measure(
      'GET /events/unread-count (pm, nothing read)',
      'project_manager',
      () => '/v1/events/unread-count',
      (b) => {
        expect(unreadCountSchema.parse(JSON.parse(b))).toEqual({
          count: 100,
          capped: true,
          windowDays: 30,
        });
      },
    );
  }, 120_000);

  it('unread count, 20 projects, 30 days, every project marked read one by one', async () => {
    // Every project of the caller's scope (the 20 perf projects and the sample projects of the dev seed).
    const scope = (await t.get('/v1/projects?limit=500', 'project_manager'))
      .json<{ items: { id: string }[] }>()
      .items.map((p) => p.id);
    expect(scope.length).toBeGreaterThanOrEqual(20);
    for (const projectId of scope) {
      const res = await t.app.inject({
        method: 'POST',
        url: '/v1/events/read',
        headers: { authorization: `Bearer ${t.tokens['project_manager']}` },
        payload: { all: true, projectId },
      });
      expect(res.statusCode, res.body).toBe(200);
    }
    await measure(
      'GET /events/unread-count (pm, all read)',
      'project_manager',
      () => '/v1/events/unread-count',
      (b) => {
        expect(unreadCountSchema.parse(JSON.parse(b))).toEqual({
          count: 0,
          capped: false,
          windowDays: 30,
        });
      },
    );
    await measure(
      'GET /events?unread=true (pm, all read)',
      'project_manager',
      () => '/v1/events?unread=true',
      (b) => {
        expect(eventPageSchema.parse(JSON.parse(b)).items).toEqual([]);
      },
    );
  }, 240_000);

  it('after "mark all read" per project, 40 events DATOMS recorded late are unread (Q89)', async () => {
    const pmProjects = (
      await admin.query<{ id: string }>(
        `SELECT pa.project_id AS id FROM access.project_access pa JOIN core.project p ON p.id = pa.project_id
          WHERE pa.entra_group_id = $1 AND p.code LIKE 'PF-%'`,
        [PM_GROUP],
      )
    ).rows.map((r) => r.id);
    expect(pmProjects).toHaveLength(20);
    await addLateEvents('pm', 40, pmProjects);
    await measure(
      'GET /events/unread-count (pm, all read, 40 late events)',
      'project_manager',
      () => '/v1/events/unread-count',
      (b) => {
        expect(unreadCountSchema.parse(JSON.parse(b))).toEqual({
          count: 40,
          capped: false,
          windowDays: 30,
        });
      },
    );
    await measure(
      'GET /events?unread=true, 30 days (pm, all read, 40 late events)',
      'project_manager',
      () => `/v1/events?unread=true&from=${new Date(Date.now() - 30 * 86_400_000).toISOString()}`,
      (b) => {
        const page = eventPageSchema.parse(JSON.parse(b));
        expect(page.items).toHaveLength(40);
        expect(page.items.every((i) => i.externalId.startsWith('pf-late-pm-'))).toBe(true);
      },
    );
  }, 240_000);

  it('unread count for leadership (100 projects, nothing read)', async () => {
    await measure(
      'GET /events/unread-count (leadership)',
      'leadership',
      () => '/v1/events/unread-count',
      (b) => {
        expect(unreadCountSchema.parse(JSON.parse(b)).capped).toBe(true);
      },
    );
  }, 120_000);

  // D21-04a security review L1: the two most expensive query shapes.
  it('leadership over 92 days with a category that matches nothing (reads the whole window)', async () => {
    const to = new Date().toISOString();
    const from = new Date(Date.parse(to) - 92 * 86_400_000).toISOString();
    await measure(
      'GET /events 92 days, category matches nothing (leadership)',
      'leadership',
      () => `/v1/events?from=${from}&to=${to}&category=no-such-category`,
      (b) => {
        expect(eventPageSchema.parse(JSON.parse(b)).items).toEqual([]);
      },
    );
    // D21-04h security review L5: the plan of the asset branch of that list (the shape event-scope.ts builds for an
    // all-projects reader) probes event_category_time_idx instead of walking the window (migration 0018).
    await admin.query('SET max_parallel_workers_per_gather = 0');
    const plan = (
      await admin.query<{ 'QUERY PLAN': string }>(
        `EXPLAIN (ANALYZE, COSTS OFF, TIMING OFF)
         SELECT e.id FROM events.event e
           JOIN core.asset_project_period pp ON pp.asset_id = e.asset_id
                AND e.occurred_at >= pp.valid_from AND (pp.valid_to IS NULL OR e.occurred_at < pp.valid_to)
          WHERE e.occurred_at >= $1::timestamptz AND e.occurred_at < $2::timestamptz
            AND e.category = ANY($3::text[])
            AND (pp.project_id IN (SELECT lp.id FROM core.project lp WHERE lp.retired_at IS NULL)) IS TRUE
          ORDER BY e.occurred_at DESC, e.id DESC LIMIT 51`,
        [from, to, ['no-such-category']],
      )
    ).rows.map((r) => r['QUERY PLAN']);
    await admin.query('RESET max_parallel_workers_per_gather');
    report.push(`EXPLAIN, 92 days, category matches nothing:\n  ${plan.join('\n  ')}`);
    expect(plan.join('\n')).toMatch(
      /(Index (Only )?Scan.* using|Bitmap Index Scan on) \S*category/,
    );
  }, 120_000);

  it('unread count for leadership (100 projects) when every bell event of 30 days was read one by one, no marker', async () => {
    const me = (await t.get('/v1/me', 'leadership')).json<{ id: string }>().id;
    const marked = await admin.query(
      `INSERT INTO events.event_read (user_id, event_id, occurred_at)
       SELECT $1::uuid, e.id, e.occurred_at FROM events.event e
        WHERE e.occurred_at > now() - interval '31 days'
          AND e.category IN (SELECT jsonb_array_elements_text(value) FROM core.setting
                              WHERE key = 'events.bell_categories')
       ON CONFLICT DO NOTHING`,
      [me],
    );
    report.push(`leadership: ${marked.rowCount} events read one by one, no marker`);
    await admin.query('ANALYZE events.event_read');
    expect(
      (await admin.query(`SELECT 1 FROM events.read_marker WHERE user_id = $1`, [me])).rowCount,
    ).toBe(0);
    for (let i = 0; i < 5; i++) await t.get('/v1/events/unread-count', 'leadership');
    await checkUnreadCountPlan(
      'unread count, leadership, every bell event read one by one',
      'leadership',
    );
    await measure(
      'GET /events/unread-count (leadership, every bell event read one by one)',
      'leadership',
      () => '/v1/events/unread-count',
      (b) => {
        expect(unreadCountSchema.parse(JSON.parse(b))).toEqual({
          count: 0,
          capped: false,
          windowDays: 30,
        });
      },
    );
  }, 240_000);

  // The three cases below add unread events after the case above and run no ANALYZE: the planner may still believe
  // that the user has read nearly every bell event of the window (autovacuum decides). Whatever it believes, the
  // plan must stay cheap for each event that is left: the plan checks say so, and they do not depend on the load.

  // 2,000 bell events the user cannot see (a retired project): they are unread for ever, and the cap never stops
  // the count on them.
  it('leadership, all read one by one, then 2,000 bell events of a retired project (not visible)', async () => {
    const retired = (
      await admin.query<{ id: string }>(
        `INSERT INTO core.project (name, code, state, state_origin)
         VALUES ('Perf retired project', 'RET-001', 'active', 'admin') RETURNING id`,
      )
    ).rows[0]?.id as string;
    await admin.query(
      `INSERT INTO core.asset (project_id, kind, name, source_system, external_id, source_type_name, source_type_id,
                               created_at, first_seen_at)
       SELECT $1::uuid, 'physical', 'Perf RET-001-' || n, 'datoms', 'pf-RET-001-' || n, 'DG Set', '18',
              now() - interval '400 days', now() - interval '400 days'
         FROM generate_series(1, $2::int) n`,
      [retired, ASSETS_PER_PROJECT],
    );
    await addLateEvents('retired', 2_000, [retired]);
    await admin.query(`UPDATE core.project SET retired_at = now() WHERE id = $1`, [retired]);
    await checkUnreadCountPlan(
      'unread count, leadership, all read one by one + 2,000 events of a retired project',
      'leadership',
    );
    await measure(
      'GET /events/unread-count (leadership, all read one by one, 2,000 events of a retired project)',
      'leadership',
      () => '/v1/events/unread-count',
      (b) => {
        expect(unreadCountSchema.parse(JSON.parse(b))).toEqual({
          count: 0,
          capped: false,
          windowDays: 30,
        });
      },
    );
  }, 240_000);

  // 60 unread events the user can see: fewer than the cap, so the count reads the whole window.
  it('leadership, all read one by one, then 60 late events and no ANALYZE', async () => {
    await addLateEvents('stale-a', 60, projects);
    await checkUnreadCountPlan(
      'unread count, leadership, all read one by one + 60 late events',
      'leadership',
    );
    await measure(
      'GET /events/unread-count (leadership, all read one by one, 60 late events, no ANALYZE)',
      'leadership',
      () => '/v1/events/unread-count',
      (b) => {
        expect(unreadCountSchema.parse(JSON.parse(b))).toEqual({
          count: 60,
          capped: false,
          windowDays: 30,
        });
      },
    );
  }, 240_000);

  // 1,000 more: the count stops at the cap.
  it('leadership, all read one by one, then 1,000 more late events and no ANALYZE', async () => {
    await addLateEvents('stale-b', 1_000, projects);
    await checkUnreadCountPlan(
      'unread count, leadership, all read one by one + 1,060 late events',
      'leadership',
    );
    await measure(
      'GET /events/unread-count (leadership, all read one by one, 1,060 late events, no ANALYZE)',
      'leadership',
      () => '/v1/events/unread-count',
      (b) => {
        expect(unreadCountSchema.parse(JSON.parse(b))).toEqual({
          count: 100,
          capped: true,
          windowDays: 30,
        });
      },
    );
  }, 240_000);

  it('leadership (100 projects): global "mark all read", then 10 events DATOMS recorded late (Q89)', async () => {
    const res = await t.app.inject({
      method: 'POST',
      url: '/v1/events/read',
      headers: { authorization: `Bearer ${t.tokens['leadership']}` },
      payload: { all: true },
    });
    expect(res.statusCode, res.body).toBe(200);
    await addLateEvents('lead', 10, projects);
    await measure(
      'GET /events/unread-count (leadership, global marker, 10 late events)',
      'leadership',
      () => '/v1/events/unread-count',
      (b) => {
        expect(unreadCountSchema.parse(JSON.parse(b))).toEqual({
          count: 10,
          capped: false,
          windowDays: 30,
        });
      },
    );
    await measure(
      'GET /events?unread=true, 30 days (leadership, global marker, 10 late events)',
      'leadership',
      () => `/v1/events?unread=true&from=${new Date(Date.now() - 30 * 86_400_000).toISOString()}`,
      (b) => {
        expect(eventPageSchema.parse(JSON.parse(b)).items).toHaveLength(10);
      },
    );
  }, 240_000);

  // P1-PERF-20K. 3,000 bell events of a second retired project, all inside the 7 days of the list and stored after
  // the global marker: unread for ever, never shown. Before `inLiveProject` (event-scope.ts) each of them cost the
  // list one scan of core.project. The list and the count must answer as they did without them.
  it('leadership: 3,000 unread events of a retired project inside 7 days change nothing (list and count)', async () => {
    const list = async (): Promise<string[]> =>
      eventPageSchema
        .parse((await t.get('/v1/events?unread=true', 'leadership')).json())
        .items.map((e) => e.id);
    const before = await list();
    expect(before.length).toBeGreaterThan(0);
    const retired = (
      await admin.query<{ id: string }>(
        `INSERT INTO core.project (name, code, state, state_origin)
         VALUES ('Perf retired project 2', 'RET-002', 'active', 'admin') RETURNING id`,
      )
    ).rows[0]?.id as string;
    await admin.query(
      `INSERT INTO core.asset (project_id, kind, name, source_system, external_id, source_type_name, source_type_id,
                               created_at, first_seen_at)
       SELECT $1::uuid, 'physical', 'Perf RET-002-' || n, 'datoms', 'pf-RET-002-' || n, 'DG Set', '18',
              now() - interval '400 days', now() - interval '400 days'
         FROM generate_series(1, $2::int) n`,
      [retired, ASSETS_PER_PROJECT],
    );
    const added = await admin.query(
      `INSERT INTO events.event (occurred_at, source_system, external_id, asset_id, category, source_state, title,
                                 message, payload)
       SELECT now() - interval '1 hour' - g * interval '2 minutes', 'datoms', 'pf-ret2-' || g, a.id,
              (ARRAY['fault','violation','maintenance'])[1 + g % 3], 'violation', 'Late rule', 'Late event',
              '{"entityType":"asset","ruleParams":[]}'::jsonb
         FROM generate_series(1, 3000) g
         JOIN LATERAL (SELECT a.id FROM core.asset a WHERE a.project_id = $1::uuid
                        ORDER BY a.external_id OFFSET g % 7 LIMIT 1) a ON true
        WHERE now() - interval '1 hour' - g * interval '2 minutes' > now() - interval '7 days'`,
      [retired],
    );
    expect(added.rowCount).toBe(3_000);
    await admin.query(`UPDATE core.project SET retired_at = now() WHERE id = $1`, [retired]);

    const spy = vi.spyOn(t.app.get(EventsRepository), 'pageQuery');
    let statement: CompiledQuery;
    try {
      expect(await list()).toEqual(before);
      expect(spy).toHaveBeenCalledTimes(1);
      statement = (
        spy.mock.results[0] as { value: { compile: (db: Database) => CompiledQuery } }
      ).value.compile(t.app.get<Database>(DB));
    } finally {
      spy.mockRestore();
    }
    const name = 'unread list, leadership, 3,000 unread events of a retired project in 7 days';
    const plan = await explain(name, statement);
    expect(repeatedPeriodScans(plan), name).toEqual([]);
    expect(repeatedProjectScans(plan), name).toEqual([]);
    expect(plan.join('\n'), name).toContain('hashed SubPlan');
    await checkUnreadCountPlan(
      'unread count, leadership, 3,000 unread events of a retired project in 7 days',
      'leadership',
    );
    await measure(
      'GET /events?unread=true (leadership, 3,000 unread events of a retired project in 7 days)',
      'leadership',
      () => '/v1/events?unread=true',
      (b) => {
        expect(eventPageSchema.parse(JSON.parse(b)).items.map((e) => e.id)).toEqual(before);
      },
    );
    await measure(
      'GET /events/unread-count (leadership, 3,000 unread events of a retired project in 7 days)',
      'leadership',
      () => '/v1/events/unread-count',
      (b) => {
        expect(unreadCountSchema.parse(JSON.parse(b))).toEqual({
          count: 10,
          capped: false,
          windowDays: 30,
        });
      },
    );
  }, 240_000);
});
