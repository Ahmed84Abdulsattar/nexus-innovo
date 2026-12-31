import { testDatabaseAdminUrl } from '@nexus/db/testing';
import { dataIssueListQuerySchema } from '@nexus/shared';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { DataIssueRecipientsService } from '../src/modules/data-issues/data-issue-recipients.service.js';
import { createFixture, DAY, type Fixture, HOUR, MINUTE } from './helpers/data-issues-fixture.js';
import {
  A,
  C,
  D,
  getPage,
  grant,
  ids,
  insertAt,
  markRead,
  patchStatus,
  revoke,
  utcMicros,
  waitForProject,
  walk,
} from './qa-di-04-fixture.js';

/**
 * QA DI-04: the recipients' list while it is being paged (docs/sprints/Q64-data-issue.md DI-04 endpoint 1): reports
 * with the same `reported_at`, changes between two pages, and the edges of the window on `reportedAt`.
 */
describe.skipIf(testDatabaseAdminUrl === undefined)(
  'QA DI-04: paging and the window (PostgreSQL)',
  () => {
    let f: Fixture;
    let reporter: string;

    beforeAll(async () => {
      f = await createFixture({ perProjectAccess: true }); // the scope rules, ADR 0024 keeps them
      reporter = await f.addUser('QA reporter');
    }, 180_000);
    afterAll(async () => {
      await f?.close();
    });
    beforeEach(async () => {
      await f.admin.query('TRUNCATE events.data_issue_read, events.data_issue');
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    /** Every stored report, newest first, as PostgreSQL orders it. */
    const storedOrder = async (): Promise<string[]> =>
      (
        await f.admin.query<{ id: string }>(
          'SELECT id FROM events.data_issue ORDER BY reported_at DESC, id DESC',
        )
      ).rows.map((r) => r.id);

    it.each([1, 2, 7, 22, 23, 24, 100])(
      'the same reported_at, limit %i: every report once, in (reportedAt, id) order',
      async (limit) => {
        const t = Date.now() - HOUR;
        // 19 at one instant over two projects, and neighbours microseconds (the same millisecond) away.
        await insertAt(f, D, reporter, Array(10).fill(utcMicros(t, 500)) as string[]);
        await insertAt(f, A, reporter, Array(9).fill(utcMicros(t, 500)) as string[]);
        await insertAt(
          f,
          D,
          reporter,
          [499, 501, 0, 999].map((us) => utcMicros(t, us)),
        );
        const expected = await storedOrder();
        expect(expected).toHaveLength(23);
        expect(ids(await walk(f, 'project_manager', '', limit))).toEqual(expected);
        expect(ids(await walk(f, 'project_manager', '&unread=true&status=all', limit))).toEqual(
          expected,
        );
      },
    );

    describe('changes between two pages', () => {
      /** Ten open reports one minute apart, newest first. */
      const ten = async (): Promise<string[]> => {
        const t = Date.now() - HOUR;
        return insertAt(
          f,
          D,
          reporter,
          Array.from({ length: 10 }, (_, i) => utcMicros(t - i * MINUTE, 123)),
        );
      };
      const set = async (id: string | undefined, status: 'open' | 'resolved'): Promise<void> => {
        const res = await patchStatus(f, 'admin', id ?? '', { status });
        expect(res.statusCode, res.body).toBe(200);
      };

      it('a report sent meanwhile moves nothing: the old pages stay complete, a fresh list starts with it', async () => {
        const expected = await ten();
        const sent: string[] = [];
        const seen = await walk(f, 'project_manager', '', 3, async () => {
          const res = await f.req('POST', '/v1/data-issues', 'site_user', {
            projectId: C,
            context: 'project',
            description: `Sent while paging ${sent.length}`,
          });
          expect(res.statusCode, res.body).toBe(201);
          sent.push(res.json<{ id: string }>().id);
        });
        expect(ids(seen)).toEqual(expected);
        expect(sent).toHaveLength(3);
        const fresh = await getPage(f, 'project_manager', '?limit=3');
        expect(ids(fresh.items)).toEqual([...sent].reverse());
      });

      it('status=open: a listed report, the cursor report itself and a later one are resolved: no skip, no repeat', async () => {
        const all = await ten();
        const seen = await walk(f, 'project_manager', '&status=open', 3, async (page) => {
          if (page !== 1) return;
          // [0] was listed, [2] is the row the cursor points at, [5] has not been listed yet.
          for (const i of [0, 2, 5]) await set(all[i], 'resolved');
        });
        expect(ids(seen)).toEqual(all.filter((_, i) => i !== 5));
      });

      it('status=all: a resolve and a reopen between pages keep the place of each report', async () => {
        const all = await ten();
        const seen = await walk(f, 'project_manager', '&status=all', 4, async (page) => {
          if (page === 1) {
            await set(all[3], 'resolved');
            await set(all[6], 'resolved');
          } else {
            await set(all[6], 'open');
            await set(all[9], 'resolved');
          }
        });
        expect(ids(seen)).toEqual(all);
        // Each page shows the state at its own time.
        expect([3, 6, 9].map((i) => seen[i]?.status)).toEqual(['open', 'resolved', 'resolved']);
      });

      it('status=resolved is ordered by reportedAt: a resolve between pages repeats and skips nothing', async () => {
        const all = await ten();
        for (const id of all.slice(0, 8)) await set(id, 'resolved');
        const seen = await walk(f, 'project_manager', '&status=resolved', 3, async (page) => {
          if (page === 1) await set(all[9], 'resolved');
        });
        expect(ids(seen)).toEqual([...all.slice(0, 8), all[9]]);
      });

      it('unread=true while each page is marked read: the whole set once (an offset would skip half)', async () => {
        const all = await ten();
        const seen = await walk(f, 'project_manager', '&unread=true', 3, async (_, items) => {
          expect(await markRead(f, 'project_manager', { ids: ids(items) })).toEqual({
            marked: 3,
            more: false,
          });
        });
        expect(ids(seen)).toEqual(all);
      });

      it('a project taken away between pages: its reports stop at the next page, the cursor still works', async () => {
        const t = Date.now() - HOUR;
        const times = (shift: number): string[] =>
          Array.from({ length: 5 }, (_, i) => utcMicros(t - (2 * i + shift) * MINUTE));
        const inA = await insertAt(f, A, reporter, times(0));
        const inD = await insertAt(f, D, reporter, times(1));
        try {
          const seen = await walk(f, 'project_manager', '', 4, async (page) => {
            if (page !== 1) return;
            await revoke(f, D);
            await waitForProject(f, 'project_manager', D, false);
          });
          expect(ids(seen)).toEqual([inA[0], inD[0], inA[1], inD[1], inA[2], inA[3], inA[4]]);
        } finally {
          await grant(f, D);
          await waitForProject(f, 'project_manager', D, true);
        }
      });
    });

    describe('the window on reportedAt', () => {
      const iso = (ms: number): string => new Date(ms).toISOString();
      const list = async (query: string): Promise<string[]> =>
        ids((await getPage(f, 'project_manager', `?status=all${query}`)).items);

      it('`from` is inclusive, `to` is exclusive, and an empty window is 422', async () => {
        const t = Date.now() - HOUR;
        const [at] = await insertAt(f, A, reporter, [utcMicros(t)]);
        expect(await list(`&from=${iso(t)}`)).toEqual([at]);
        expect(await list(`&from=${iso(t)}&to=${iso(t + 1)}`)).toEqual([at]);
        expect(await list(`&from=${iso(t + 1)}`)).toEqual([]);
        expect(await list(`&to=${iso(t)}`)).toEqual([]);
        expect(await list(`&to=${iso(t + 1)}`)).toEqual([at]);
        const url = `/v1/data-issues?from=${iso(t)}&to=${iso(t)}`;
        expect((await f.req('GET', url, 'project_manager')).statusCode).toBe(422);
      });

      it('two windows that meet at a listed `reportedAt` (microseconds) hold every report exactly once', async () => {
        const t = Date.now() - HOUR;
        await insertAt(
          f,
          A,
          reporter,
          [0, 122, 123, 124, 999].map((us) => utcMicros(t, us)),
        );
        await insertAt(f, A, reporter, [utcMicros(t - 1, 999), utcMicros(t + 1, 0)]);
        const all = (await getPage(f, 'project_manager', '?status=all')).items;
        expect(all).toHaveLength(7);
        for (const { reportedAt } of all) {
          const newer = await list(`&from=${reportedAt}`);
          const older = await list(`&to=${reportedAt}`);
          expect([...newer, ...older], reportedAt).toEqual(ids(all));
        }
      });

      it('the same instant written with another offset is the same window, also for a cursor', async () => {
        const t = Date.now() - HOUR;
        const all = await insertAt(f, A, reporter, [utcMicros(t + 2), utcMicros(t)]);
        const dubai = encodeURIComponent(iso(t + 4 * HOUR).replace('Z', '+04:00'));
        const first = await getPage(f, 'project_manager', `?limit=1&from=${iso(t)}`);
        expect(ids(first.items)).toEqual([all[0]]);
        const next = `?limit=1&from=${dubai}&cursor=${first.nextCursor}`;
        const second = await getPage(f, 'project_manager', next);
        expect(ids(second.items)).toEqual([all[1]]);
        expect(second.window).toEqual(first.window);
      });

      it('400 days is allowed, one millisecond more is 422; only `to` means the 30 days before it', async () => {
        const to = Date.now() - HOUR;
        const status = async (from: number): Promise<number> =>
          (await f.req('GET', `/v1/data-issues?from=${iso(from)}&to=${iso(to)}`, 'project_manager'))
            .statusCode;
        expect(await status(to - 400 * DAY)).toBe(200);
        expect(await status(to - 400 * DAY - 1)).toBe(422);
        const [edge] = await insertAt(f, A, reporter, [
          utcMicros(to - 30 * DAY),
          utcMicros(to - 30 * DAY - 1, 999),
        ]);
        expect(await list(`&to=${iso(to)}`)).toEqual([edge]);
      });

      it.each([
        ['two hours slow', -2 * HOUR],
        ['two hours fast', 2 * HOUR],
      ])("the default window is the database clock's, with the API's clock %s", async (_, skew) => {
        const service = f.app.get(DataIssueRecipientsService);
        const who = f.principal(reporter, {
          roles: ['project_manager'],
          permissions: await f.rolePermissions('project_manager'),
          allProjects: false,
          projectIds: new Set([A]),
        });
        const clock = async (): Promise<number> => {
          const { rows } = await f.admin.query<{ t: string }>(
            'SELECT extract(epoch FROM clock_timestamp()) * 1000 AS t',
          );
          return Number(rows[0]?.t);
        };
        // Stamped by the database itself: it must be listed at once.
        const { rows } = await f.admin.query<{ id: string }>(
          `INSERT INTO events.data_issue (project_id, context, description, reported_by)
           VALUES ($1, 'project', 'Just now', $2) RETURNING id`,
          [A, f.userIds['admin']],
        );
        const before = await clock();
        vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + skew });
        const page = await service.list(who, dataIssueListQuerySchema.parse({}));
        const unread = await service.unreadCount(who, undefined);
        vi.useRealTimers();
        const after = await clock();
        const to = Date.parse(page.window.to);
        expect(to).toBeGreaterThanOrEqual(Math.floor(before));
        expect(to).toBeLessThanOrEqual(Math.ceil(after) + 1);
        expect(to - Date.parse(page.window.from)).toBe(30 * DAY);
        expect(ids(page.items)).toEqual([rows[0]?.id]);
        expect(unread).toEqual({ count: 1, capped: false, windowDays: 30 });
      });
    });
  },
);
