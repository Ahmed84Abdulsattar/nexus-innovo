import { testDatabaseAdminUrl } from '@nexus/db/testing';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createFixture,
  DAY,
  type Fixture,
  HOUR,
  MINUTE,
  NO_SUCH,
} from './helpers/data-issues-fixture.js';
import {
  A,
  B,
  C,
  D,
  E,
  getCount,
  getPage,
  grant,
  ids,
  insertAt,
  markRead,
  oracleUnread,
  patchStatus,
  R,
  type Recipient,
  RECIPIENTS,
  revoke,
  utcMicros,
  waitForProject,
  walk,
} from './qa-di-04-fixture.js';

/**
 * QA DI-04: the unread count and the list with `unread=true` name the same set, through every change that can move a
 * report in or out of it; and mark read (`ids` and `all`) marks that set, no more and no less.
 */
describe.skipIf(testDatabaseAdminUrl === undefined)(
  'QA DI-04: unread count, unread list and mark read (PostgreSQL)',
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

    const readIdsOf = async (user: Recipient): Promise<string[]> => {
      const { rows } = await f.admin.query<{ id: string }>(
        'SELECT data_issue_id AS id FROM events.data_issue_read WHERE user_id = $1',
        [f.userIds[user]],
      );
      return rows.map((r) => r.id);
    };

    describe('count = list with unread=true = the stored rows', () => {
      let pmProjects: string[];

      /** For every recipient role, over every project and per project: one set, below the cap. Returns the sizes. */
      const agree = async (step: string): Promise<Record<Recipient, number>> => {
        const sizes = {} as Record<Recipient, number>;
        for (const user of RECIPIENTS) {
          const projects = user === 'project_manager' ? pmProjects : null;
          const expected = (await oracleUnread(f, user, projects, user === 'admin')).sort();
          const listed = await walk(f, user, '&unread=true', 100);
          expect(ids(listed).sort(), `${step}: ${user} list`).toEqual(expected);
          expect(listed.every((i) => !i.read && i.status === 'open')).toBe(true);
          expect(await getCount(f, user), `${step}: ${user} count`).toEqual({
            count: expected.length,
            capped: false,
            windowDays: 30,
          });
          for (const project of new Set(listed.map((i) => i.project.id))) {
            const inProject = listed.filter((i) => i.project.id === project);
            expect(await getCount(f, user, `?projectId=${project}`), `${step}: ${user}`).toEqual({
              count: inProject.length,
              capped: false,
              windowDays: 30,
            });
            const one = await getPage(f, user, `?unread=true&limit=100&projectId=${project}`);
            expect(ids(one.items)).toEqual(ids(inProject));
          }
          sizes[user] = expected.length;
        }
        return sizes;
      };

      it('stays one set after mark read, resolve, reopen, a scope change, a retired project and mark all', async () => {
        pmProjects = [A, C, D];
        const t = Date.now();
        const made: Record<string, string[]> = {};
        for (const p of [A, B, C, D, E, R]) {
          made[p] = await insertAt(f, p, reporter, [
            utcMicros(t - MINUTE, 7),
            utcMicros(t - DAY),
            utcMicros(t - 30 * DAY + HOUR), // just inside the unread window
            utcMicros(t - 30 * DAY - HOUR), // just outside
          ]);
          // One from each recipient: unread for the others, never for the sender.
          for (const user of RECIPIENTS) {
            await insertAt(f, p, f.userIds[user], [utcMicros(t - 2 * HOUR)]);
          }
        }
        const first = (p: string): string => made[p]?.[0] as string;
        const second = (p: string): string => made[p]?.[1] as string;
        // Per project: 3 of the reporter inside the window, 2 of the other recipients.
        expect(await agree('start')).toEqual({ admin: 30, leadership: 25, project_manager: 15 });

        await markRead(f, 'project_manager', { ids: [first(A), second(A), first(C)] });
        await markRead(f, 'leadership', { ids: [first(A)] });
        expect(await agree('mark read')).toEqual({
          admin: 30,
          leadership: 24,
          project_manager: 12,
        });

        // Resolve one that leadership and the project manager had read, and one nobody had.
        for (const id of [first(A), first(D)]) {
          const res = await patchStatus(f, 'admin', id, { status: 'resolved', note: 'Done' });
          expect(res.statusCode).toBe(200);
        }
        expect(await agree('resolve')).toEqual({ admin: 28, leadership: 23, project_manager: 11 });

        // Reopen both. Who had read it keeps it read, for everyone else it is unread again (Q122). The admin, who
        // resolved and reopened them, has read both (Q210).
        for (const id of [first(A), first(D)]) {
          expect((await patchStatus(f, 'admin', id, { status: 'open' })).statusCode).toBe(200);
        }
        expect(await agree('reopen')).toEqual({ admin: 28, leadership: 24, project_manager: 12 });

        // The project manager loses C and gets B.
        try {
          await revoke(f, C);
          await grant(f, B);
          await waitForProject(f, 'project_manager', C, false);
          await waitForProject(f, 'project_manager', B, true);
          pmProjects = [A, B, D];
          expect((await agree('scope change')).project_manager).toBe(13);
          // A report of the lost project can no longer be changed or marked.
          const res = await patchStatus(f, 'project_manager', first(C), { status: 'resolved' });
          expect(res.statusCode).toBe(404);
          expect(await markRead(f, 'project_manager', { ids: [second(C)] })).toEqual({
            marked: 0,
            more: false,
          });
        } finally {
          await grant(f, C);
          await revoke(f, B);
          await waitForProject(f, 'project_manager', C, true);
          await waitForProject(f, 'project_manager', B, false);
        }
        pmProjects = [A, C, D];
        // As before: the read state of C was kept, and nothing was marked while C was out of scope.
        expect((await agree('scope restored')).project_manager).toBe(12);

        await f.admin.query('UPDATE core.project SET retired_at = now() WHERE id = $1', [D]);
        try {
          expect(await agree('D retired')).toEqual({
            admin: 28,
            leadership: 19,
            project_manager: 7,
          });
        } finally {
          await f.admin.query('UPDATE core.project SET retired_at = NULL WHERE id = $1', [D]);
        }

        for (const user of RECIPIENTS) await markRead(f, user, { all: true });
        expect(await agree('mark all')).toEqual({ admin: 0, leadership: 0, project_manager: 0 });
      });

      it('at the cap: 99 is exact, 100 and more are "100, capped" while the list pages through all of them', async () => {
        const at = utcMicros(Date.now() - HOUR);
        await insertAt(f, D, reporter, Array(99).fill(at) as string[]);
        expect(await getCount(f, 'project_manager')).toEqual({
          count: 99,
          capped: false,
          windowDays: 30,
        });
        await insertAt(f, D, reporter, Array(38).fill(at) as string[]);
        expect(await getCount(f, 'project_manager')).toEqual({
          count: 100,
          capped: true,
          windowDays: 30,
        });
        expect(new Set(ids(await walk(f, 'project_manager', '&unread=true', 100))).size).toBe(137);
        // Back below the cap the number is exact again.
        const { items } = await getPage(f, 'project_manager', '?unread=true&limit=100');
        expect((await markRead(f, 'project_manager', { ids: ids(items) })).marked).toBe(100);
        expect(await getCount(f, 'project_manager')).toEqual({
          count: 37,
          capped: false,
          windowDays: 30,
        });
      });

      it.each([60, 365, 7])(
        'the unread list without `from` covers the unread window (%s days), like the count (Q121)',
        async (days) => {
          const t = Date.now();
          const at = (n: number): string => utcMicros(t - n * DAY);
          // Newest first: 1 day old, just inside the window, just outside it.
          const made = await insertAt(f, A, reporter, [
            at(1),
            utcMicros(t - days * DAY + HOUR),
            utcMicros(t - days * DAY - HOUR),
          ]);
          await f.setSetting('data_issue.unread_window_days', days);
          try {
            expect(await getCount(f, 'project_manager')).toEqual({
              count: 2,
              capped: false,
              windowDays: days,
            });
            const page = await getPage(f, 'project_manager', '?unread=true');
            expect(ids(page.items)).toEqual(made.slice(0, 2));
            const span = (w: { from: string; to: string }): number =>
              (Date.parse(w.to) - Date.parse(w.from)) / DAY;
            expect(span(page.window)).toBe(days);
            // `to` alone: the unread window before it.
            const to = new Date(t - 12 * HOUR).toISOString();
            const before = await getPage(f, 'project_manager', `?unread=true&to=${to}`);
            expect(before.window.to).toBe(to);
            expect(span(before.window)).toBe(days);
            // Not only unread: still 30 days; with `from`: exactly what was asked for.
            for (const q of ['', '?unread=false', '?status=all']) {
              expect(span((await getPage(f, 'project_manager', q)).window), q).toBe(30);
            }
            const from = new Date(t - 2 * DAY).toISOString();
            const asked = await getPage(f, 'project_manager', `?unread=true&from=${from}`);
            expect(asked.window.from).toBe(from);
            expect(ids(asked.items)).toEqual(made.slice(0, 1));
          } finally {
            await f.setSetting('data_issue.unread_window_days', 30);
          }
        },
      );

      it('the longest range is still 400 days, and a cursor keeps the window of its first page (Q121)', async () => {
        const t = Date.now();
        const made = await insertAt(f, A, reporter, [
          utcMicros(t - DAY),
          utcMicros(t - 40 * DAY),
          utcMicros(t - 50 * DAY),
        ]);
        const status = async (q: string): Promise<number> =>
          (await f.req('GET', `/v1/data-issues?unread=true${q}`, 'project_manager')).statusCode;
        await f.setSetting('data_issue.unread_window_days', 365);
        try {
          const ago = (n: number): string => new Date(t - n * DAY).toISOString();
          expect(await status(`&from=${ago(401)}`)).toBe(422);
          expect(await status(`&from=${ago(400)}&to=${ago(0)}`)).toBe(200);

          await f.setSetting('data_issue.unread_window_days', 60);
          const first = await getPage(f, 'project_manager', '?unread=true&limit=1');
          const cursor = first.nextCursor as string;
          expect(ids(first.items)).toEqual([made[0]]);
          // The setting changes between two pages: the cursor's window stays, and it is bound to it.
          await f.setSetting('data_issue.unread_window_days', 90);
          const second = await getPage(
            f,
            'project_manager',
            `?unread=true&limit=1&cursor=${cursor}`,
          );
          expect(second.window).toEqual(first.window);
          expect(ids(second.items)).toEqual([made[1]]);
          expect(await status(`&cursor=${cursor}&from=${ago(60)}`)).toBe(422);
          const all = await f.req('GET', `/v1/data-issues?cursor=${cursor}`, 'project_manager');
          expect(all.statusCode).toBe(422);
        } finally {
          await f.setSetting('data_issue.unread_window_days', 30);
        }
      });

      it('no reports yet: an empty list, 0 and not capped, and nothing to mark', async () => {
        for (const user of RECIPIENTS) {
          const page = await getPage(f, user, '?status=all');
          expect(page).toMatchObject({ items: [], nextCursor: null });
          expect(await getCount(f, user)).toEqual({ count: 0, capped: false, windowDays: 30 });
          expect(await markRead(f, user, { all: true })).toEqual({ marked: 0, more: false });
        }
      });
    });

    describe('mark read', () => {
      it('ids: a mix of unread, read, duplicated, resolved, old, own, invisible, retired and unknown ids', async () => {
        const t = Date.now();
        const add = async (p: string, by: string, ms = t - MINUTE): Promise<string> =>
          (await insertAt(f, p, by, [utcMicros(ms)]))[0] as string;
        const unread = await add(A, reporter);
        const alreadyRead = await add(A, reporter);
        const resolved = await f.addReport({ project: C, by: reporter, resolvedBy: 'admin' });
        const old = await add(D, reporter, t - 90 * DAY);
        const own = await add(A, f.userIds['project_manager']);
        const invisible = await add(B, reporter);
        const retired = await add(R, reporter);
        const readAt = async (): Promise<string[]> =>
          (
            await f.admin.query<{ t: string }>(
              'SELECT read_at::text AS t FROM events.data_issue_read WHERE data_issue_id = $1',
              [alreadyRead],
            )
          ).rows.map((r) => r.t);
        await markRead(f, 'project_manager', { ids: [alreadyRead] });
        const before = await readAt();

        const sent = [unread, unread.toUpperCase(), alreadyRead, resolved, old, own];
        const res = await f.req('POST', '/v1/data-issues/read', 'project_manager', {
          ids: [NO_SUCH, invisible, ...sent, retired, ...sent],
        });
        expect(res.statusCode).toBe(200);
        expect(res.json()).toEqual({ marked: 4, more: false });
        expect((await readIdsOf('project_manager')).sort()).toEqual(
          [unread, alreadyRead, resolved, old, own].sort(),
        );
        // The first read time is kept, and nobody else's state changed.
        expect(before).toHaveLength(1);
        expect(await readAt()).toEqual(before);
        expect(await readIdsOf('leadership')).toEqual([]);
        // Leadership: unread, alreadyRead, own (of the project manager), invisible. Admin: the retired one too.
        expect((await getCount(f, 'leadership')).count).toBe(4);
        expect((await getCount(f, 'admin')).count).toBe(5);
      });

      it('an id sent while it was invisible is not marked in advance: it is unread once the project is granted', async () => {
        const hidden = await insertAt(f, B, reporter, [utcMicros(Date.now() - MINUTE)]);
        expect(await markRead(f, 'project_manager', { ids: hidden })).toEqual({
          marked: 0,
          more: false,
        });
        try {
          await grant(f, B);
          await waitForProject(f, 'project_manager', B, true);
          const { items } = await getPage(f, 'project_manager', '?unread=true');
          expect(ids(items)).toEqual(hidden);
          expect(await getCount(f, 'project_manager')).toEqual({
            count: 1,
            capped: false,
            windowDays: 30,
          });
        } finally {
          await revoke(f, B);
          await waitForProject(f, 'project_manager', B, false);
        }
      });

      it('200 ids, all the same one, mark it once', async () => {
        const [id] = await insertAt(f, A, reporter, [utcMicros(Date.now() - MINUTE)]);
        expect(await markRead(f, 'project_manager', { ids: Array(200).fill(id) })).toEqual({
          marked: 1,
          more: false,
        });
      });

      /** The client's loop: call until `more` is false. Fails when it does not end. */
      const loop = async (between?: () => Promise<void>): Promise<number[]> => {
        const marked: number[] = [];
        for (let n = 0; n < 20; n += 1) {
          const res = await markRead(f, 'project_manager', { all: true });
          marked.push(res.marked);
          if (!res.more) return marked;
          await between?.();
        }
        throw new Error('`more` never became false');
      };

      it('all: the loop ends and marks each report once, with reports it must never mark still there', async () => {
        const t = Date.now();
        const times = (n: number): string[] =>
          Array.from({ length: n }, (_, i) => utcMicros(t - HOUR, i % 1_000));
        await insertAt(f, A, reporter, times(1_100));
        await insertAt(f, C, reporter, times(950));
        const never = [
          ...(await insertAt(f, A, f.userIds['project_manager'], times(5))), // own
          await f.addReport({ project: A, by: reporter, resolvedBy: 'admin' }),
          ...(await insertAt(f, A, reporter, [utcMicros(t - 31 * DAY)])), // outside the window
          ...(await insertAt(f, B, reporter, times(5))), // invisible
          ...(await insertAt(f, R, reporter, times(5))), // of a retired project
        ];
        let calls = 0;
        const marked = await loop(async () => {
          calls += 1;
          // A report that arrives after the first call is marked by a later one.
          if (calls === 1) await insertAt(f, A, reporter, [utcMicros(Date.now())]);
        });
        expect(marked).toEqual([1_000, 1_000, 51]);
        expect(await getCount(f, 'project_manager')).toEqual({
          count: 0,
          capped: false,
          windowDays: 30,
        });
        const read = new Set(await readIdsOf('project_manager'));
        expect(read.size).toBe(2_051);
        expect(never.filter((id) => read.has(id))).toEqual([]);
      });

      it('all: exactly 1,000 unread is one call with more = false', async () => {
        const at = utcMicros(Date.now() - HOUR);
        await insertAt(f, A, reporter, Array(1_000).fill(at) as string[]);
        expect(await loop()).toEqual([1_000]);
      });

      it('all: two tabs of one user at once both end, and together mark each report once', async () => {
        const at = utcMicros(Date.now() - HOUR);
        await insertAt(f, A, reporter, Array(2_500).fill(at) as string[]);
        const both = await Promise.all([loop(), loop()]);
        expect(both.flat().reduce((sum, n) => sum + n, 0)).toBe(2_500);
        expect(await getCount(f, 'project_manager')).toEqual({
          count: 0,
          capped: false,
          windowDays: 30,
        });
      });
    });
  },
);
