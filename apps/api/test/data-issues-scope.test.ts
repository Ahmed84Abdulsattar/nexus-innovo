import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { testDatabaseAdminUrl } from '@nexus/db/testing';
import {
  dataIssueListQuerySchema,
  dataIssuePageSchema,
  dataIssueUnreadCountSchema,
  markDataIssuesReadResponseSchema,
  PERMISSION_KEYS,
  type PermissionKey,
} from '@nexus/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AuthPrincipal } from '../src/common/auth/request.js';
import { DataIssueRecipientsService } from '../src/modules/data-issues/data-issue-recipients.service.js';
import {
  A,
  B,
  C,
  createFixture,
  DAY,
  type Fixture,
  NO_SUCH,
  problemBody,
  R,
  type UserKey,
} from './helpers/data-issues-fixture.js';

/**
 * DI-04 scope matrix (plan docs/sprints/Q64-data-issue.md DI-04 "Tests"; ADR 0016): who receives which report, on
 * all four recipient endpoints, as the nexus_api role. A report belongs to the project it was filed under, never the
 * asset's current project (ADR 0012 rule). Every refusal of a project or a report is the one "Not found." body.
 */
describe.skipIf(testDatabaseAdminUrl === undefined)(
  'data issues: recipients scope matrix (PostgreSQL)',
  () => {
    let f: Fixture;
    let service: DataIssueRecipientsService;
    const r: Record<string, string> = {};
    let reporter: string;
    let scopedAdmin: AuthPrincipal;
    let pmOfB: AuthPrincipal;
    let noProjects: AuthPrincipal;

    beforeAll(async () => {
      f = await createFixture({ perProjectAccess: true }); // the scope rules, ADR 0024 keeps them
      service = f.app.get(DataIssueRecipientsService);
      reporter = await f.addUser('Reporter of the matrix');
      const assetA = await f.addAsset(A, 'DG A');
      const moved = await f.addAsset(A, 'DG moved A to B');
      r['A'] = await f.addReport({ project: A, asset: assetA, by: reporter });
      r['B'] = await f.addReport({ project: B, by: reporter });
      r['C'] = await f.addReport({ project: C, by: reporter });
      r['R'] = await f.addReport({ project: R, by: reporter });
      r['M'] = await f.addReport({ project: A, asset: moved, by: reporter });
      // The asset moves to B after the report was filed for A: the report stays with A's recipients.
      await f.admin.query('UPDATE core.asset SET project_id = $2 WHERE id = $1', [moved, B]);

      const adminPermissions = new Set<PermissionKey>(PERMISSION_KEYS);
      const pmPermissions = await f.rolePermissions('project_manager');
      scopedAdmin = f.principal(await f.addUser('Scoped admin'), {
        roles: ['admin'],
        permissions: adminPermissions,
        allProjects: false,
        projectIds: new Set([A, R]),
      });
      pmOfB = f.principal(await f.addUser('PM of B'), {
        roles: ['project_manager'],
        permissions: pmPermissions,
        allProjects: false,
        projectIds: new Set([B]),
      });
      noProjects = f.principal(await f.addUser('PM of nothing'), {
        roles: ['project_manager'],
        permissions: pmPermissions,
        allProjects: false,
        projectIds: new Set(),
      });
    }, 180_000);

    afterAll(async () => {
      await f?.close();
    });

    const names = (ids: string[]): string[] =>
      ids.map((id) => Object.keys(r).find((k) => r[k] === id) ?? id).sort();

    const EXPECTED: Record<'admin' | 'leadership' | 'project_manager', string[]> = {
      admin: ['A', 'B', 'C', 'M', 'R'],
      leadership: ['A', 'B', 'C', 'M'],
      project_manager: ['A', 'C', 'M'],
    };

    describe('signed-in recipients (HTTP)', () => {
      it.each(Object.entries(EXPECTED))(
        '%s sees exactly its set, with each project in its scope',
        async (user, expected) => {
          const res = await f.req('GET', '/v1/data-issues?status=all&limit=100', user as UserKey);
          expect(res.statusCode, res.body).toBe(200);
          expect(res.headers['cache-control']).toBe('no-store');
          const page = dataIssuePageSchema.parse(res.json());
          expect(names(page.items.map((i) => i.id))).toEqual(expected);
          // The moved asset's report is listed under A (the stored project), never B.
          expect(page.items.find((i) => i.id === r['M'])?.project.id).toBe(A);
        },
      );

      it.each(Object.entries(EXPECTED))(
        '%s counts exactly its set as unread',
        async (user, expected) => {
          const res = await f.req('GET', '/v1/data-issues/unread-count', user as UserKey);
          expect(res.statusCode, res.body).toBe(200);
          expect(dataIssueUnreadCountSchema.parse(res.json())).toEqual({
            count: expected.length,
            capped: false,
            windowDays: 30,
          });
        },
      );

      it('PATCH: a visible report changes, an invisible one is 404 with the one body and stays as it is', async () => {
        const notFound: string[] = [];
        for (const [user, expected] of Object.entries(EXPECTED)) {
          for (const key of Object.keys(r)) {
            const id = r[key] as string;
            const res = await f.req('PATCH', `/v1/data-issues/${id}`, user as UserKey, {
              status: 'resolved',
            });
            if (expected.includes(key)) {
              expect(res.statusCode, `${user} ${key}`).toBe(200);
              const back = await f.req('PATCH', `/v1/data-issues/${id}`, user as UserKey, {
                status: 'open',
              });
              expect(back.statusCode).toBe(200);
            } else {
              expect(res.statusCode, `${user} ${key}`).toBe(404);
              notFound.push(problemBody(res));
            }
          }
        }
        // Unknown id and a non-UUID path: the same body.
        notFound.push(
          problemBody(
            await f.req('PATCH', `/v1/data-issues/${NO_SUCH}`, 'admin', { status: 'resolved' }),
          ),
        );
        notFound.push(
          problemBody(
            await f.req('PATCH', '/v1/data-issues/not-a-uuid', 'admin', { status: 'resolved' }),
          ),
        );
        expect(new Set(notFound).size).toBe(1);
        const { rows } = await f.admin.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM events.data_issue WHERE status <> 'open'`,
        );
        expect(rows[0]?.n).toBe(0);
      });

      it('mark read with every id marks only the visible ones, for the caller only', async () => {
        // The PATCH test above changed these reports, which marked them read for whoever changed them (Q210).
        await f.admin.query('DELETE FROM events.data_issue_read');
        const all = Object.values(r);
        for (const [user, expected] of Object.entries(EXPECTED)) {
          const res = await f.req('POST', '/v1/data-issues/read', user as UserKey, { ids: all });
          expect(res.statusCode, res.body).toBe(200);
          expect(markDataIssuesReadResponseSchema.parse(res.json())).toEqual({
            marked: expected.length,
            more: false,
          });
          const { rows } = await f.admin.query<{ id: string }>(
            'SELECT data_issue_id AS id FROM events.data_issue_read WHERE user_id = $1',
            [f.userIds[user as UserKey]],
          );
          expect(names(rows.map((x) => x.id))).toEqual(expected);
          const count = await f.req('GET', '/v1/data-issues/unread-count', user as UserKey);
          expect(count.json()).toEqual({ count: 0, capped: false, windowDays: 30 });
        }
      });
    });

    describe('callers without a dev user (the service with a hand-made access context)', () => {
      const list = async (who: AuthPrincipal): Promise<string[]> => {
        const page = await service.list(who, dataIssueListQuerySchema.parse({ status: 'all' }));
        return names(page.items.map((i) => i.id));
      };

      it('a scoped admin (admin.projects.manage, A and the retired R): A only, never the retired project', async () => {
        expect(await list(scopedAdmin)).toEqual(['A', 'M']);
        expect((await service.unreadCount(scopedAdmin, undefined)).count).toBe(2);
        await expect(service.unreadCount(scopedAdmin, R)).rejects.toMatchObject({ status: 404 });
      });

      it("the project manager of B: B's report only, not the report filed for A about the asset now in B", async () => {
        expect(await list(pmOfB)).toEqual(['B']);
        expect((await service.unreadCount(pmOfB, undefined)).count).toBe(1);
        await expect(
          service.update(pmOfB, r['M'] as string, { status: 'resolved' }, { actor: null }),
        ).rejects.toMatchObject({ status: 404 });
        expect(
          await service.markRead(pmOfB, { ids: [r['M'] as string, r['A'] as string] }),
        ).toEqual({ marked: 0, more: false });
        expect(await service.markRead(pmOfB, { all: true })).toEqual({ marked: 1, more: false });
      });

      it('a recipient with no project sees and counts nothing (never "no filter")', async () => {
        expect(await list(noProjects)).toEqual([]);
        expect(await service.unreadCount(noProjects, undefined)).toEqual({
          count: 0,
          capped: false,
          windowDays: 30,
        });
        expect(await service.markRead(noProjects, { all: true })).toEqual({
          marked: 0,
          more: false,
        });
      });
    });

    describe('401, 403 and the one 404 body', () => {
      const endpoints: [string, 'GET' | 'POST' | 'PATCH', string, unknown][] = [
        ['list', 'GET', '/v1/data-issues', undefined],
        ['count', 'GET', '/v1/data-issues/unread-count', undefined],
        ['read', 'POST', '/v1/data-issues/read', { all: true }],
        ['patch', 'PATCH', `/v1/data-issues/${NO_SUCH}`, { status: 'resolved' }],
      ];

      it.each(endpoints)(
        '%s: 401 without a token, 403 for site_user and viewer',
        async (_n, method, url, payload) => {
          expect((await f.req(method, url, null, payload)).statusCode).toBe(401);
          for (const user of ['site_user', 'viewer'] as const) {
            const res = await f.req(method, url, user, payload);
            expect(res.statusCode, user).toBe(403);
          }
        },
      );

      it('PATCH is 403 for site_user and viewer even on a report of their project, and nothing changes', async () => {
        for (const user of ['site_user', 'viewer'] as const) {
          const res = await f.req('PATCH', `/v1/data-issues/${r['C']}`, user, {
            status: 'resolved',
          });
          expect(res.statusCode).toBe(403);
        }
        const { rows } = await f.admin.query<{ status: string }>(
          'SELECT status FROM events.data_issue WHERE id = $1',
          [r['C']],
        );
        expect(rows[0]?.status).toBe('open');
      });

      it('projectId unknown, out of scope or retired (non-admin) is 404 with one body on list, count and read', async () => {
        // The body without its correlationId, plus the headers a client could tell apart (security review L2).
        const bodies: string[] = [];
        const shape = (res: Awaited<ReturnType<Fixture['req']>>): string =>
          JSON.stringify([
            res.statusCode,
            problemBody(res),
            res.headers['content-type'],
            res.headers['cache-control'] ?? null,
          ]);
        const cases: [string, UserKey][] = [
          [NO_SUCH, 'project_manager'],
          [B, 'project_manager'],
          [R, 'project_manager'],
          [R, 'leadership'],
          [NO_SUCH, 'admin'],
        ];
        for (const [project, user] of cases) {
          for (const res of [
            await f.req('GET', `/v1/data-issues?projectId=${project}`, user),
            await f.req('GET', `/v1/data-issues/unread-count?projectId=${project}`, user),
            await f.req('POST', '/v1/data-issues/read', user, { all: true, projectId: project }),
          ]) {
            expect(res.statusCode, `${user} ${project}`).toBe(404);
            expect(res.headers['content-type']).toContain('application/problem+json');
            bodies.push(shape(res));
          }
        }
        // ... the same body and headers as a PATCH of an invisible report, an unknown id and a path that is no UUID.
        for (const id of [r['B'], NO_SUCH, 'not-a-uuid']) {
          bodies.push(
            shape(
              await f.req('PATCH', `/v1/data-issues/${id}`, 'project_manager', {
                status: 'resolved',
              }),
            ),
          );
        }
        expect(new Set(bodies).size).toBe(1);
        // The all-projects admin reads the retired project's reports.
        const res = await f.req('GET', `/v1/data-issues?projectId=${R}&status=all`, 'admin');
        expect(res.statusCode).toBe(200);
        expect(names(dataIssuePageSchema.parse(res.json()).items.map((i) => i.id))).toEqual(['R']);
      });

      it('an assetId filter only narrows the visible set: an invisible asset lists nothing, never 404', async () => {
        const { rows } = await f.admin.query<{ asset_id: string }>(
          'SELECT asset_id FROM events.data_issue WHERE id = $1',
          [r['M']],
        );
        const moved = rows[0]?.asset_id as string;
        const pm = await f.req(
          'GET',
          `/v1/data-issues?status=all&assetId=${moved}`,
          'project_manager',
        );
        expect(names(dataIssuePageSchema.parse(pm.json()).items.map((i) => i.id))).toEqual(['M']);
        const unknown = await f.req('GET', `/v1/data-issues?assetId=${NO_SUCH}`, 'project_manager');
        expect(unknown.statusCode).toBe(200);
        expect(dataIssuePageSchema.parse(unknown.json()).items).toEqual([]);
        expect(
          (
            await service.list(
              pmOfB,
              dataIssueListQuerySchema.parse({ status: 'all', assetId: moved }),
            )
          ).items,
        ).toEqual([]);
      });
    });

    describe('kept apart from DATOMS events (ADR 0016, Q88)', () => {
      it('the events unread count is the same before and after 50 reports are created', async () => {
        await f.admin.query(
          `SELECT core.create_range_partitions('events.event', 'month', current_date - 40, 3)`,
        );
        await f.admin.query(
          `SELECT core.create_range_partitions('events.event_read', 'month', current_date - 40, 3)`,
        );
        for (let i = 0; i < 3; i += 1) {
          await f.admin.query(
            `INSERT INTO events.event (occurred_at, source_system, external_id, project_id, category, source_state, title)
             VALUES (now() - make_interval(mins => $1::int), 'datoms', $2, $3, 'fault', 'violation', 'Fault')`,
            [10 + i, `di-04-event-${i}`, A],
          );
        }
        await f.setSetting('data_issue.max_per_user_per_hour', 100);
        await f.setSetting('data_issue.max_per_user_per_day', 1000);
        const before: Record<string, unknown> = {};
        for (const user of ['admin', 'leadership', 'project_manager', 'site_user'] as const) {
          const res = await f.req('GET', '/v1/events/unread-count', user);
          expect(res.statusCode).toBe(200);
          before[user] = res.json();
        }
        expect(before['project_manager']).toEqual({ count: 3, capped: false, windowDays: 30 });
        for (let i = 0; i < 50; i += 1) {
          const res = await f.req('POST', '/v1/data-issues', i % 2 ? 'site_user' : 'leadership', {
            projectId: C,
            context: 'project',
            description: `Isolation ${i}`,
          });
          expect(res.statusCode, res.body).toBe(201);
        }
        for (const user of ['admin', 'leadership', 'project_manager', 'site_user'] as const) {
          expect((await f.req('GET', '/v1/events/unread-count', user)).json()).toEqual(
            before[user],
          );
        }
        // ... while the data issue count did see them (the project manager received all 50).
        const own = await f.req('GET', '/v1/data-issues/unread-count', 'project_manager');
        expect(own.json()).toEqual({ count: 50, capped: false, windowDays: 30 });
        const lead = await f.req('GET', '/v1/data-issues/unread-count', 'leadership');
        expect(lead.json()).toEqual({ count: 25, capped: false, windowDays: 30 }); // its own 25 are never counted
        // And the events list shows no report.
        const events = await f.req(
          'GET',
          `/v1/events?from=${new Date(f.now.getTime() - DAY).toISOString()}&limit=100`,
          'admin',
        );
        expect(events.json<{ items: unknown[] }>().items).toHaveLength(3);
      });

      it('the events module never names the data issue tables (and the reverse is checked in DI-03)', () => {
        const dir = fileURLToPath(new URL('../src/modules/events/', import.meta.url));
        for (const file of readdirSync(dir)) {
          const source = readFileSync(`${dir}${file}`, 'utf8');
          expect(source, file).not.toMatch(/data_issue/);
        }
      });
    });
  },
);
