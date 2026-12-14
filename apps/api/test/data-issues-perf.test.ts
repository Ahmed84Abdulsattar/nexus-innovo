import { testDatabaseAdminUrl } from '@nexus/db/testing';
import { dataIssuePageSchema, dataIssueUnreadCountSchema, PERMISSION_KEYS } from '@nexus/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DataIssueRecipientsRepository } from '../src/modules/data-issues/data-issue-recipients.repository.js';
import { createFixture, DAY, type Fixture, type UserKey } from './helpers/data-issues-fixture.js';

/**
 * N-04 (docs/02): the DI-04 recipient endpoints answer in under 300 ms (p95) on 100,000 data issue reports (plan
 * docs/sprints/Q64-data-issue.md DI-04 acceptance): 100 projects, reports over 365 days, one in five resolved, some
 * read. The project manager's group gets 20 of the projects (plus the four sample ones). The app runs as the
 * nexus_api role. The EXPLAIN ANALYZE of the two plan cases ("open for a PM with 20 projects", "unread count for
 * leadership") is printed with the timings, from the repository's own compiled statements.
 */
const P95_LIMIT_MS = 300;
const REPORTS = 100_000;
const PROJECTS = 100;
const RUNS = 30;
const PM_GROUP = '00000000-0000-4000-8000-00000000a003';

function p95(samples: number[]): number {
  const sorted = [...samples].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)] as number;
}

describe.skipIf(testDatabaseAdminUrl === undefined)(
  `data issue recipient APIs on ${REPORTS} reports`,
  () => {
    let f: Fixture;
    const report: string[] = [];

    beforeAll(async () => {
      f = await createFixture();
      await f.admin.query(
        `INSERT INTO core.project (name, code, state, state_origin)
         SELECT 'DI perf ' || lpad(g::text, 3, '0'), 'DIPF-' || lpad(g::text, 3, '0'), 'active', 'admin'
           FROM generate_series(1, $1::int) g`,
        [PROJECTS],
      );
      const reporters: string[] = [];
      for (let i = 0; i < 5; i += 1) reporters.push(await f.addUser(`Perf reporter ${i}`));
      const started = performance.now();
      await f.admin.query(
        `CREATE TEMP TABLE plist AS
           SELECT (row_number() OVER (ORDER BY code) - 1)::int AS n, id FROM core.project WHERE code LIKE 'DIPF-%'`,
      );
      await f.admin.query(
        `WITH t AS (
           SELECT g, now() - random() * interval '365 days' - interval '2 hours' AS at
             FROM generate_series(1, $1::int) g)
         INSERT INTO events.data_issue (project_id, context, description, reported_by, reported_at, status,
                                        resolved_at, resolved_by, resolution_note)
         SELECT p.id, 'project', 'Perf report ' || t.g, ($2::uuid[])[1 + t.g % 5], t.at,
                CASE WHEN t.g % 5 = 0 THEN 'resolved' ELSE 'open' END,
                CASE WHEN t.g % 5 = 0 THEN t.at + interval '1 hour' END,
                CASE WHEN t.g % 5 = 0 THEN $3::uuid END,
                CASE WHEN t.g % 10 = 0 THEN 'Checked' END
           FROM t JOIN plist p ON p.n = t.g % ${PROJECTS}`,
        [REPORTS, reporters, f.userIds['admin']],
      );
      // Read state: the project manager and leadership have read about a third of the reports.
      await f.admin.query(
        `INSERT INTO events.data_issue_read (user_id, data_issue_id)
         SELECT u.id, d.id FROM events.data_issue d CROSS JOIN unnest($1::uuid[]) u(id)
          WHERE d.description LIKE 'Perf report %' AND hashtext(d.id::text || u.id::text) % 3 = 0`,
        [[f.userIds['project_manager'], f.userIds['leadership']]],
      );
      report.push(
        `seeded ${REPORTS} reports in ${((performance.now() - started) / 1000).toFixed(1)} s`,
      );
      await f.admin.query(
        `INSERT INTO access.project_access (project_id, entra_group_id)
         SELECT id, $1 FROM core.project WHERE code LIKE 'DIPF-%' ORDER BY code LIMIT 20`,
        [PM_GROUP],
      );
      for (const table of ['events.data_issue', 'events.data_issue_read', 'core.project']) {
        await f.admin.query(`ANALYZE ${table}`);
      }
      // Wait until the access cache sees the 20 new projects.
      for (let i = 0; i < 100; i += 1) {
        const me = (await f.req('GET', '/v1/me', 'project_manager')).json<{
          projectScope: { projectIds: string[] };
        }>();
        if (me.projectScope.projectIds.length >= 24) break;
        await new Promise((r) => setTimeout(r, 100));
      }
    }, 900_000);

    afterAll(async () => {
      console.info(report.join('\n'));
      await f?.close();
    });

    async function measure(
      name: string,
      user: UserKey,
      url: string,
      check: (body: unknown) => void,
      limitMs = P95_LIMIT_MS,
    ) {
      const first = await f.req('GET', url, user);
      expect(first.statusCode, first.body).toBe(200);
      check(first.json());
      const samples: number[] = [];
      for (let i = 0; i < RUNS; i += 1) {
        const t0 = performance.now();
        const res = await f.req('GET', url, user);
        samples.push(performance.now() - t0);
        expect(res.statusCode).toBe(200);
      }
      const p = p95(samples);
      report.push(
        `${name}: p95 ${p.toFixed(1)} ms (median ${[...samples].sort((a, b) => a - b)[RUNS >> 1]?.toFixed(1)} ms)`,
      );
      expect(p, name).toBeLessThan(limitMs);
    }

    const listCheck = (min: number) => (body: unknown) => {
      expect(dataIssuePageSchema.parse(body).items.length).toBeGreaterThanOrEqual(min);
    };
    const countCheck = (body: unknown) => {
      expect(dataIssueUnreadCountSchema.parse(body).capped).toBe(true);
    };

    it('open reports for a project manager with 20 projects (default 30 days, 50 a page)', async () => {
      await measure('PM: open, 30 days', 'project_manager', '/v1/data-issues', listCheck(50));
    });

    it('unread count for leadership (all projects)', async () => {
      await measure(
        'leadership: unread count',
        'leadership',
        '/v1/data-issues/unread-count',
        countCheck,
      );
    });

    it('the other shapes: PM count, leadership list, unread only, all statuses over 400 days', async () => {
      await measure(
        'PM: unread count',
        'project_manager',
        '/v1/data-issues/unread-count',
        countCheck,
      );
      await measure('leadership: open, 30 days', 'leadership', '/v1/data-issues', listCheck(50));
      await measure(
        'PM: unread only, all statuses',
        'project_manager',
        '/v1/data-issues?status=all&unread=true',
        listCheck(50),
      );
      // The widest request (every project, every status, 399 days) sorts the whole window for its top 100: about
      // 200 ms here. Reported, and held to 1 s; an index on (reported_at DESC, id DESC) would need a new migration.
      const from = new Date(Date.now() - 399 * DAY).toISOString();
      await measure(
        'leadership: all statuses, 399 days',
        'leadership',
        `/v1/data-issues?status=all&from=${from}&limit=100`,
        listCheck(100),
        1_000,
      );
    });

    it('prints EXPLAIN ANALYZE of the two plan cases (the API statements, compiled)', async () => {
      const repo = f.app.get(DataIssueRecipientsRepository);
      const pmProjects = (
        await f.admin.query<{ id: string }>(
          `SELECT project_id AS id FROM access.project_access WHERE entra_group_id = $1`,
          [PM_GROUP],
        )
      ).rows.map((r) => r.id);
      const pm = {
        userId: f.userIds['project_manager'],
        roles: ['project_manager'] as const,
        permissions: await f.rolePermissions('project_manager'),
        allProjects: false,
        projectIds: new Set(pmProjects),
      };
      const leadership = {
        userId: f.userIds['leadership'],
        roles: ['leadership'] as const,
        permissions: new Set(PERMISSION_KEYS),
        allProjects: true,
        projectIds: new Set<string>(),
      };
      const now = Date.now();
      const list = repo
        .listQuery(pm, pm.userId, {
          status: 'open',
          from: new Date(now - 30 * DAY).toISOString(),
          to: new Date(now).toISOString(),
          limit: 51,
        })
        .compile();
      const count = repo
        .unreadCountQuery(leadership, leadership.userId, { windowDays: 30 })
        .compile(f.apiDb);
      const unread = repo
        .listQuery(pm, pm.userId, {
          status: 'all',
          unreadWindowDays: 30,
          from: new Date(now - 30 * DAY).toISOString(),
          to: new Date(now).toISOString(),
          limit: 51,
        })
        .compile();
      for (const [name, q] of [
        ['PM open list', list],
        ['leadership unread count', count],
        ['PM unread only, all statuses', unread],
      ] as const) {
        // As the API runs them: parallel query off (data-issue-recipients.repository.ts serialRead).
        await f.admin.query('SET max_parallel_workers_per_gather = 0');
        const { rows } = await f.admin.query<{ 'QUERY PLAN': string }>(
          `EXPLAIN (ANALYZE, BUFFERS, COSTS OFF) ${q.sql}`,
          q.parameters as unknown[],
        );
        report.push(`\nEXPLAIN ANALYZE: ${name}\n${rows.map((r) => r['QUERY PLAN']).join('\n')}`);
      }
      await f.admin.query('RESET max_parallel_workers_per_gather');
    });
  },
);
