import type { Database } from '@nexus/db';
import { createTestDatabase, testDatabaseAdminUrl, type TestDatabase } from '@nexus/db/testing';
import { eventPageSchema, unreadCountSchema } from '@nexus/shared';
import type { CompiledQuery } from 'kysely';
import os from 'node:os';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { DB } from '../src/common/db/database.module.js';
import { EventsRepository } from '../src/modules/events/events.repository.js';
import { ReadStateRepository } from '../src/modules/events/read-state.repository.js';
import { createDbApp, type DbApp } from './helpers/db-app.js';
import { repeatedPeriodScans, repeatedProjectScans, sharedBuffers } from './helpers/plan-checks.js';

/**
 * The bell (unread count and unread list) at the design target of the platform (CLAUDE.md): 500 projects, 20,000
 * assets and as many project periods, 1,000,000 events over 180 days. `events-perf.test.ts` has the same shapes on
 * 100 projects x 50 assets; this file asks what changes when the periods are four times as many (P1-PERF-20K).
 *
 * Opt-in: it runs only with PERF_SCALE_20K=true (CI sets it in the api-perf part), with
 * `pnpm --filter @nexus/api test:perf`. Two users: leadership (all projects) and the project manager (20 projects).
 */
const P95_LIMIT_MS = 300;
/** A quarter of the pool's `statement_timeout` (5 s). Measured: 465 to 628 ms for leadership (2026-12-25). */
const FORCED_PLAN_LIMIT_MS = 1_250;
const EVENTS = 1_000_000;
const PROJECTS = 500;
const ASSETS_PER_PROJECT = 40;
const RUNS = 40;
const PM_GROUP = '00000000-0000-4000-8000-00000000a003';
const USERS = ['leadership', 'project_manager'] as const;
/** The bell's list: unread events of the bell categories (the seed's `events.bell_categories`). */
const LIST_URL = '/v1/events?unread=true&category=fault,maintenance,violation';
const enabled = process.env['PERF_SCALE_20K'] === 'true' && testDatabaseAdminUrl !== undefined;

function p95(samples: number[]): number {
  const sorted = [...samples].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)] as number;
}

describe.skipIf(!enabled)(
  `the bell on ${PROJECTS * ASSETS_PER_PROJECT} assets and ${EVENTS} events`,
  () => {
    let db: TestDatabase;
    let admin: pg.Client;
    let t: DbApp;
    let pmProjects: string[] = [];
    const ids: Record<string, string> = {};
    const report: string[] = [];

    beforeAll(async () => {
      db = await createTestDatabase({ seed: true });
      admin = new pg.Client({ connectionString: db.adminUrl });
      await admin.connect();
      await admin.query(
        `SELECT core.create_range_partitions('events.event', 'month', current_date - 190, 8)`,
      );
      await admin.query(
        `SELECT core.create_range_partitions('events.event_read', 'month', current_date - 190, 8)`,
      );
      const started = performance.now();
      await admin.query(
        `INSERT INTO core.project (name, code, state, state_origin)
         SELECT 'Scale project ' || lpad(g::text, 3, '0'), 'SC-' || lpad(g::text, 3, '0'), 'active', 'admin'
           FROM generate_series(1, $1::int) g`,
        [PROJECTS],
      );
      // Created 400 days ago: each asset's first period covers all of its events.
      await admin.query(
        `INSERT INTO core.asset (project_id, kind, name, source_system, external_id, source_type_name, source_type_id,
                                 created_at, first_seen_at)
         SELECT p.id, 'physical', 'Scale ' || p.code || '-' || n, 'datoms', 'sc-' || p.code || '-' || n, 'DG Set', '18',
                now() - interval '400 days', now() - interval '400 days'
           FROM core.project p CROSS JOIN generate_series(1, $1::int) n
          WHERE p.code LIKE 'SC-%'`,
        [ASSETS_PER_PROJECT],
      );
      report.push(
        `seeded ${PROJECTS * ASSETS_PER_PROJECT} assets in ${((performance.now() - started) / 1000).toFixed(1)} s`,
      );
      await admin.query(
        `CREATE TEMP TABLE alist AS
           SELECT (row_number() OVER (ORDER BY a.external_id) - 1)::int AS n, a.id, a.project_id
             FROM core.asset a JOIN core.project p ON p.id = a.project_id WHERE p.code LIKE 'SC-%'`,
      );
      const eventsStarted = performance.now();
      // The same mix as events-perf.test.ts: one event in ten a site event, four categories, three of them bell ones.
      await admin.query(
        `INSERT INTO events.event (occurred_at, received_at, source_system, external_id, project_id, asset_id, category,
                                   source_state, title, message, payload)
         SELECT t.at, LEAST(now(), t.at + random() * interval '2 minutes'), 'datoms', 'sc-e' || g,
                CASE WHEN (g / $2::int) % 10 = 0 THEN a.project_id END,
                CASE WHEN (g / $2::int) % 10 = 0 THEN NULL ELSE a.id END,
                (ARRAY['activity','fault','maintenance','violation'])[1 + g % 4],
                (ARRAY['violation','revocation'])[1 + g % 2],
                'Rule ' || (g % 20), 'Event message ' || (g % 50),
                jsonb_build_object('entityType', CASE WHEN (g / $2::int) % 10 = 0 THEN 'site' ELSE 'asset' END,
                                   'ruleName', 'Rule ' || (g % 20), 'ruleParams', '[]'::jsonb)
           FROM (SELECT g, now() - random() * interval '180 days' FROM generate_series(1, $1::int) g) t (g, at)
           JOIN alist a ON a.n = t.g % $2::int`,
        [EVENTS, PROJECTS * ASSETS_PER_PROJECT],
      );
      report.push(
        `seeded ${EVENTS} events in ${((performance.now() - eventsStarted) / 1000).toFixed(1)} s`,
      );
      pmProjects = (
        await admin.query<{ project_id: string }>(
          `INSERT INTO access.project_access (project_id, entra_group_id)
           SELECT id, $1 FROM core.project WHERE code LIKE 'SC-%' ORDER BY code LIMIT 20 RETURNING project_id`,
          [PM_GROUP],
        )
      ).rows.map((r) => r.project_id);
      for (const table of [
        'events.event',
        'core.asset',
        'core.asset_project_period',
        'core.project',
      ]) {
        await admin.query(`ANALYZE ${table}`);
      }
      t = await createDbApp(db.adminUrl);
      for (const user of USERS) {
        ids[user] = (await t.get('/v1/me', user)).json<{ id: string }>().id;
      }
      const periods = await admin.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM core.asset_project_period`,
      );
      report.push(`periods: ${String(periods.rows[0]?.n)}`);
      report.push(`processor: ${os.cpus()[0]?.model ?? 'unknown'} x ${String(os.cpus().length)}`);
    }, 900_000);
    afterAll(async () => {
      console.info(report.join('\n'));
      await t?.app.close();
      await admin?.end();
      await db?.drop();
    });

    /** The statement a repository built for one real request of `user` (the route's own access and arguments). */
    async function captured(
      repo: object,
      method: string,
      url: string,
      user: string,
    ): Promise<CompiledQuery> {
      const spy = vi.spyOn(repo as Record<string, (...args: unknown[]) => unknown>, method);
      try {
        const res = await t.get(url, user);
        expect(res.statusCode, res.body).toBe(200);
        expect(spy).toHaveBeenCalledTimes(1);
        const built = spy.mock.results[0]?.value as { compile: (db: Database) => CompiledQuery };
        return built.compile(t.app.get<Database>(DB));
      } finally {
        spy.mockRestore();
      }
    }
    const countStatement = (user: string) =>
      captured(t.app.get(ReadStateRepository), 'unreadCountQuery', '/v1/events/unread-count', user);
    const listStatement = (user: string) =>
      captured(t.app.get(EventsRepository), 'pageQuery', LIST_URL, user);

    /** EXPLAIN (ANALYZE, BUFFERS), parallel query off as the API runs it. The plan goes to the report. */
    async function explain(
      name: string,
      query: CompiledQuery,
      sets: string[] = [],
    ): Promise<string[]> {
      await admin.query('SET max_parallel_workers_per_gather = 0');
      await admin.query(`SET statement_timeout = '60s'`);
      for (const set of sets) await admin.query(`SET ${set}`);
      try {
        const { rows } = await admin.query<{ 'QUERY PLAN': string }>(
          `EXPLAIN (ANALYZE, BUFFERS) ${query.sql}`,
          query.parameters as unknown[],
        );
        const plan = rows.map((r) => r['QUERY PLAN']);
        const time = plan.find((l) => l.startsWith('Execution Time')) ?? '';
        report.push(
          `EXPLAIN, ${name}: ${String(sharedBuffers(plan))} shared buffers, ${time}\n  ${plan.join('\n  ')}`,
        );
        return plan;
      } catch (error) {
        report.push(
          `EXPLAIN, ${name}: FAILED ${error instanceof Error ? error.message : String(error)}`,
        );
        return [];
      } finally {
        await admin.query('RESET statement_timeout');
        for (const set of sets) await admin.query(`RESET ${set.split(' ')[0] as string}`);
        await admin.query('RESET max_parallel_workers_per_gather');
      }
    }

    async function measure(name: string, user: string, url: string): Promise<string> {
      for (let i = 0; i < 5; i++) await t.get(url, user); // warm-up
      const times: number[] = [];
      let body = '';
      for (let i = 0; i < RUNS; i++) {
        const start = performance.now();
        const res = await t.get(url, user);
        times.push(performance.now() - start);
        expect(res.statusCode, res.body).toBe(200);
        body = res.body;
      }
      const sorted = [...times].sort((x, y) => x - y);
      const v = p95(times);
      report.push(
        `${name}: p95 ${v.toFixed(1)} ms over ${RUNS} runs (min ${(sorted[0] as number).toFixed(1)},` +
          ` median ${(sorted[RUNS >> 1] as number).toFixed(1)}, max ${(sorted[RUNS - 1] as number).toFixed(1)})`,
      );
      expect(v, name).toBeLessThan(P95_LIMIT_MS);
      return body;
    }

    /** Both statements of both users in the situation `when`: the plan, the plan shape check, then the p95. */
    async function bell(
      when: string,
      expected: Record<(typeof USERS)[number], { count: number; capped: boolean; list: number }>,
    ): Promise<void> {
      for (const user of USERS) {
        const countPlan = await explain(
          `${when}: unread count, ${user}`,
          await countStatement(user),
        );
        expect(repeatedPeriodScans(countPlan), `${when}: unread count, ${user}`).toEqual([]);
        expect(repeatedProjectScans(countPlan), `${when}: unread count, ${user}`).toEqual([]);
        // The live projects are a hash read once (event-scope.ts, `inLiveProject`), never a join.
        expect(countPlan.join('\n'), `${when}: unread count, ${user}`).toContain('hashed SubPlan');
        const listPlan = await explain(`${when}: unread list, ${user}`, await listStatement(user));
        expect(repeatedPeriodScans(listPlan), `${when}: unread list, ${user}`).toEqual([]);
        expect(repeatedProjectScans(listPlan), `${when}: unread list, ${user}`).toEqual([]);
        expect(listPlan.join('\n'), `${when}: unread list, ${user}`).toContain('hashed SubPlan');
        const count = unreadCountSchema.parse(
          JSON.parse(
            await measure(
              `${when}: GET /events/unread-count (${user})`,
              user,
              '/v1/events/unread-count',
            ),
          ),
        );
        expect({ count: count.count, capped: count.capped }, `${when}, ${user}`).toEqual({
          count: expected[user].count,
          capped: expected[user].capped,
        });
        const list = eventPageSchema.parse(
          JSON.parse(await measure(`${when}: GET /events?unread=true (${user})`, user, LIST_URL)),
        );
        expect(list.items.length, `${when}, list, ${user}`).toBe(expected[user].list);
      }
    }

    /** `n` bell events of these projects' assets, stored now (received_at = now()), 1 to 20 days old. */
    /** Unread bell events of the last 1 to 6 days: inside the list's default window (7 days) as well. */
    async function addLateEvents(
      tag: string,
      n: number,
      projectIds: readonly string[],
    ): Promise<void> {
      await admin.query(
        `INSERT INTO events.event (occurred_at, source_system, external_id, asset_id, category, source_state, title,
                                   message, payload)
         SELECT now() - interval '1 day' - (g % 4) * interval '1 day' - g * interval '1 minute', 'datoms',
                'sc-late-' || $1 || '-' || g, a.id, (ARRAY['fault','violation','maintenance'])[1 + g % 3], 'violation',
                'Late rule', 'Late event', '{"entityType":"asset","ruleParams":[]}'::jsonb
           FROM generate_series(1, $2::int) g
           JOIN LATERAL (SELECT a.id FROM core.asset a WHERE a.project_id = ($3::uuid[])[1 + g % cardinality($3::uuid[])]
                          ORDER BY a.external_id OFFSET g % 7 LIMIT 1) a ON true`,
        [tag, n, projectIds],
      );
    }

    // EXPERIMENT M1 (P1-PERF-20K review, removed before the end): the live project ids as a bound uuid[] read by a
    // statement before, against today's hashed SubPlan. Same rows? Which is faster, in every situation?
    async function experiment(when: string): Promise<void> {
      const live = (
        await admin.query<{ id: string }>(`SELECT id FROM core.project WHERE retired_at IS NULL`)
      ).rows.map((r) => r.id);
      const today = (column: string) =>
        `("${column}"."project_id" IN (SELECT lp.id FROM core.project lp WHERE lp.retired_at IS NULL)) IS TRUE`;
      await admin.query('SET max_parallel_workers_per_gather = 0');
      try {
        for (const user of USERS) {
          for (const [what, statement] of [
            ['count', await countStatement(user)],
            ['list', await listStatement(user)],
          ] as const) {
            const n = statement.parameters.length + 1;
            expect(statement.sql.split(today('pp')).length, 'branch a').toBe(2);
            expect(statement.sql.split(today('e')).length, 'branch b').toBe(2);
            const bound: CompiledQuery = {
              ...statement,
              sql: statement.sql
                .replace(today('pp'), `"pp"."project_id" = any($${String(n)}::uuid[])`)
                .replace(today('e'), `"e"."project_id" = any($${String(n)}::uuid[])`),
              parameters: [...statement.parameters, live],
            };
            const run = async (q: CompiledQuery) => {
              const start = performance.now();
              const { rows } = await admin.query(q.sql, q.parameters as unknown[]);
              return { ms: performance.now() - start, rows: JSON.stringify(rows) };
            };
            const times: Record<'today' | 'bound', number[]> = { today: [], bound: [] };
            let same = true;
            for (let i = 0; i < 17; i++) {
              const a = await run(statement);
              const b = await run(bound);
              if (a.rows !== b.rows) same = false;
              if (i >= 2) {
                times.today.push(a.ms);
                times.bound.push(b.ms);
              }
            }
            const median = (v: number[]) =>
              ([...v].sort((x, y) => x - y)[v.length >> 1] as number).toFixed(1);
            const planToday = await explain(
              `EXPERIMENT ${when}, ${what}, ${user}, today`,
              statement,
            );
            const planBound = await explain(`EXPERIMENT ${when}, ${what}, ${user}, bound`, bound);
            const shape = (plan: string[]) =>
              `buffers ${String(sharedBuffers(plan))}, project scans ${String(repeatedProjectScans(plan).length)}, period scans ${String(repeatedPeriodScans(plan).length)}`;
            report.push(
              `EXPERIMENT SUMMARY ${when} | ${what} | ${user} | same rows ${String(same)} | median of 15: today ${median(times.today)} ms, bound ${median(times.bound)} ms | today: ${shape(planToday)} | bound: ${shape(planBound)}`,
            );
          }
        }
      } finally {
        await admin.query('RESET max_parallel_workers_per_gather');
      }
    }

    it('nothing read: both stop early', async () => {
      await bell('nothing read', {
        leadership: { count: 100, capped: true, list: 50 },
        project_manager: { count: 100, capped: true, list: 50 },
      });
      await experiment('nothing read');
    }, 600_000);

    it('every bell event of the window read one by one, no marker', async () => {
      // Leadership: every bell event. The project manager: the bell events of the 20 projects (asset and site events).
      const lead = await admin.query(
        `INSERT INTO events.event_read (user_id, event_id, occurred_at)
         SELECT $1::uuid, e.id, e.occurred_at FROM events.event e
          WHERE e.occurred_at > now() - interval '31 days'
            AND e.category IN (SELECT jsonb_array_elements_text(value) FROM core.setting
                                WHERE key = 'events.bell_categories')
         ON CONFLICT DO NOTHING`,
        [ids['leadership']],
      );
      const pm = await admin.query(
        `INSERT INTO events.event_read (user_id, event_id, occurred_at)
         SELECT $1::uuid, e.id, e.occurred_at FROM events.event e
           LEFT JOIN core.asset a ON a.id = e.asset_id
          WHERE e.occurred_at > now() - interval '31 days'
            AND COALESCE(e.project_id, a.project_id) = ANY($2::uuid[])
         ON CONFLICT DO NOTHING`,
        [ids['project_manager'], pmProjects],
      );
      report.push(
        `read one by one: leadership ${String(lead.rowCount)}, project manager ${String(pm.rowCount)}`,
      );
      await admin.query('ANALYZE events.event_read');
      await bell('all read one by one', {
        leadership: { count: 0, capped: false, list: 0 },
        project_manager: { count: 0, capped: false, list: 0 },
      });
      await experiment('all read one by one');
    }, 600_000);

    it('then 2,000 bell events of a retired project (not visible), no ANALYZE', async () => {
      const retired = (
        await admin.query<{ id: string }>(
          `INSERT INTO core.project (name, code, state, state_origin)
           VALUES ('Scale retired project', 'RET-001', 'active', 'admin') RETURNING id`,
        )
      ).rows[0]?.id as string;
      await admin.query(
        `INSERT INTO core.asset (project_id, kind, name, source_system, external_id, source_type_name, source_type_id,
                                 created_at, first_seen_at)
         SELECT $1::uuid, 'physical', 'Scale RET-001-' || n, 'datoms', 'sc-RET-001-' || n, 'DG Set', '18',
                now() - interval '400 days', now() - interval '400 days'
           FROM generate_series(1, $2::int) n`,
        [retired, ASSETS_PER_PROJECT],
      );
      await addLateEvents('retired', 2_000, [retired]);
      await admin.query(`UPDATE core.project SET retired_at = now() WHERE id = $1`, [retired]);
      await bell('all read + 2,000 events of a retired project', {
        leadership: { count: 0, capped: false, list: 0 },
        project_manager: { count: 0, capped: false, list: 0 },
      });
      await experiment('all read + 2,000 events of a retired project');
    }, 600_000);

    it('then 60 late events in the 20 projects, no ANALYZE', async () => {
      await addLateEvents('late', 60, pmProjects);
      await bell('all read + retired + 60 late events', {
        leadership: { count: 60, capped: false, list: 50 },
        project_manager: { count: 60, capped: false, list: 50 },
      });
      await experiment('all read + retired + 60 late events');
    }, 600_000);

    /**
     * The statement timeout of the pool is 5 s. The costly shape would be one full scan of the periods for every
     * unread event (seen once on 5,000 periods, with a condition that is no longer in the statement: the fixture
     * `unread-count-periods-rescanned.txt`). Here the planner is kept from hash and merge joins, so every join is a
     * nested loop: the periods are still read once (it starts from them and reaches the events by the asset index, or
     * probes `asset_project_period_asset_idx` once per event), and the statement stays under a quarter of the timeout.
     */
    it('nested loops only: no scan of the periods per event, far under the statement timeout', async () => {
      const nestedOnly = ['enable_hashjoin = off', 'enable_mergejoin = off'];
      for (const user of USERS) {
        const name = `nested loops only: unread count, ${user}`;
        const plan = await explain(name, await countStatement(user), nestedOnly);
        expect(repeatedPeriodScans(plan), name).toEqual([]);
        expect(repeatedProjectScans(plan), name).toEqual([]);
        const ms = Number(/Execution Time: ([\d.]+) ms/.exec(plan.join('\n'))?.[1]);
        expect(ms, name).toBeLessThan(FORCED_PLAN_LIMIT_MS);
      }
    }, 600_000);
  },
);
