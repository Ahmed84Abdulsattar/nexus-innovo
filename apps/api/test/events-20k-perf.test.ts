import type { Database } from '@nexus/db';
import { createTestDatabase, testDatabaseAdminUrl, type TestDatabase } from '@nexus/db/testing';
import { eventPageSchema, unreadCountSchema } from '@nexus/shared';
import type { CompiledQuery } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { DB } from '../src/common/db/database.module.js';
import { EventsRepository } from '../src/modules/events/events.repository.js';
import { ReadStateRepository } from '../src/modules/events/read-state.repository.js';
import { createDbApp, type DbApp } from './helpers/db-app.js';
import { repeatedPeriodScans, sharedBuffers } from './helpers/plan-checks.js';

/**
 * The bell (unread count and unread list) at the design target of the platform (CLAUDE.md): 500 projects, 20,000
 * assets and as many project periods, 1,000,000 events over 180 days. `events-perf.test.ts` has the same shapes on
 * 100 projects x 50 assets; this file asks what changes when the periods are four times as many (P1-PERF-20K).
 *
 * Opt-in: it runs only with PERF_SCALE_20K=true (CI sets it in the api-perf part), with
 * `pnpm --filter @nexus/api test:perf`. Two users: leadership (all projects) and the project manager (20 projects).
 */
const P95_LIMIT_MS = 300;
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
        const listPlan = await explain(`${when}: unread list, ${user}`, await listStatement(user));
        expect(repeatedPeriodScans(listPlan), `${when}: unread list, ${user}`).toEqual([]);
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
    async function addLateEvents(
      tag: string,
      n: number,
      projectIds: readonly string[],
    ): Promise<void> {
      await admin.query(
        `INSERT INTO events.event (occurred_at, source_system, external_id, asset_id, category, source_state, title,
                                   message, payload)
         SELECT now() - interval '1 day' - (g % 20) * interval '1 day' - g * interval '1 minute', 'datoms',
                'sc-late-' || $1 || '-' || g, a.id, (ARRAY['fault','violation','maintenance'])[1 + g % 3], 'violation',
                'Late rule', 'Late event', '{"entityType":"asset","ruleParams":[]}'::jsonb
           FROM generate_series(1, $2::int) g
           JOIN LATERAL (SELECT a.id FROM core.asset a WHERE a.project_id = ($3::uuid[])[1 + g % cardinality($3::uuid[])]
                          ORDER BY a.external_id OFFSET g % 7 LIMIT 1) a ON true`,
        [tag, n, projectIds],
      );
    }

    it('nothing read: both stop early', async () => {
      await bell('nothing read', {
        leadership: { count: 100, capped: true, list: 50 },
        project_manager: { count: 100, capped: true, list: 50 },
      });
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
    }, 600_000);

    it('then 60 late events in the 20 projects, no ANALYZE', async () => {
      await addLateEvents('late', 60, pmProjects);
      await bell('all read + retired + 60 late events', {
        leadership: { count: 60, capped: false, list: 50 },
        project_manager: { count: 60, capped: false, list: 50 },
      });
    }, 600_000);

    // INVESTIGATION (P1-PERF-20K, trimmed before the end): how the period join behaves when the planner is pushed.
    it('investigation: the period join under forced plans, with and without a covering index', async () => {
      const count = await countStatement('leadership');
      const from = /e\.occurred_at >= (\$\d+)::timestamptz/.exec(count.sql)?.[1] as string;
      const bounded = {
        ...count,
        sql: count.sql.replaceAll(
          'r.occurred_at = e.occurred_at)',
          `r.occurred_at = e.occurred_at AND r.occurred_at >= ${from}::timestamptz)`,
        ),
      };
      expect(bounded.sql).not.toBe(count.sql);
      const nestedOnly = ['enable_hashjoin = off', 'enable_mergejoin = off'];
      const noSeq = [...nestedOnly, 'enable_seqscan = off'];
      const noIndex = [
        ...nestedOnly,
        'enable_indexscan = off',
        'enable_bitmapscan = off',
        'enable_indexonlyscan = off',
      ];
      const round = async (label: string): Promise<void> => {
        await explain(`INVESTIGATION ${label}: as is`, count);
        await explain(`INVESTIGATION ${label}: nested loops only`, count, nestedOnly);
        await explain(`INVESTIGATION ${label}: nested loops only, no seq scan`, count, noSeq);
        await explain(`INVESTIGATION ${label}: bound`, bounded);
        await explain(`INVESTIGATION ${label}: bound, nested loops only`, bounded, nestedOnly);
      };
      await round('today');
      // What one full scan of the periods costs, and one index probe: the price of one surviving event either way.
      const oneAsset = (
        await admin.query<{ asset_id: string }>(
          `SELECT asset_id FROM core.asset_project_period LIMIT 1`,
        )
      ).rows[0]?.asset_id;
      const probe: CompiledQuery = {
        sql: `SELECT pp.project_id FROM core.asset_project_period pp
               WHERE pp.asset_id = $1::uuid AND now() >= pp.valid_from AND (pp.valid_to IS NULL OR now() < pp.valid_to)`,
        parameters: [oneAsset],
        query: count.query,
        queryId: count.queryId,
      };
      await explain('INVESTIGATION one period lookup: as is', probe);
      await explain('INVESTIGATION one period lookup: no index', probe, noIndex.slice(2));
      await admin.query(
        `CREATE INDEX asset_project_period_cover_idx ON core.asset_project_period (asset_id, valid_from)
           INCLUDE (project_id, valid_to)`,
      );
      await admin.query('VACUUM ANALYZE core.asset_project_period');
      await round('covering index');
      await explain('INVESTIGATION covering index: one period lookup', probe);
    }, 900_000);
  },
);
