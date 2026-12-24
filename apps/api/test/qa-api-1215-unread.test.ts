import { createDatabase, type Database } from '@nexus/db';
import { testDatabaseAdminUrl } from '@nexus/db/testing';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AuditWriter } from '../src/common/audit/audit-writer.js';
import type { AuthPrincipal } from '../src/common/auth/request.js';
import { DataIssueRecipientsRepository } from '../src/modules/data-issues/data-issue-recipients.repository.js';
import { DataIssueRecipientsService } from '../src/modules/data-issues/data-issue-recipients.service.js';
import { DataIssuesRepository } from '../src/modules/data-issues/data-issues.repository.js';
import { createFixture, DAY, type Fixture, HOUR } from './helpers/data-issues-fixture.js';
import {
  A,
  C,
  D,
  E,
  getCount,
  getPage,
  grant,
  ids,
  insertAt,
  markRead,
  patchStatus,
  R,
  type Recipient,
  revoke,
  utcMicros,
  waitForProject,
  walk,
} from './qa-di-04-fixture.js';

/**
 * QA API-answers-1215, Q121: the unread list without `from` and the unread count hold the same set, for several values
 * of `data_issue.unread_window_days`. First over HTTP with reports near the edge, then with a stopped clock, so a
 * report can stand exactly on it.
 */
const WINDOWS = [1, 7, 30, 31, 90, 365];
const SETTING = 'data_issue.unread_window_days';

describe.skipIf(testDatabaseAdminUrl === undefined)('QA 1215: the unread window', () => {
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
    await f.setSetting(SETTING, 30);
  });

  it.each(WINDOWS)(
    'window of %i days: own, read, resolved, reopened, retired and foreign reports on both sides of the edge',
    async (days) => {
      const t = Date.now();
      // Three inside (the last a minute inside the edge), then two outside (the first a second outside).
      const times = [
        utcMicros(t - 60_000, 7),
        utcMicros(t - (days * DAY) / 2, 7),
        utcMicros(t - days * DAY + 60_000, 7),
        utcMicros(t - days * DAY - 1_000),
        utcMicros(t - days * DAY - 3 * DAY),
      ];
      const by = (project: string, who: string) => insertAt(f, project, who, times);
      const plain = await by(A, reporter);
      const own = await by(A, f.userIds.project_manager);
      const shared = await by(C, reporter);
      const read = await by(D, reporter);
      const resolved = await by(E, reporter);
      const reopened = await by(A, reporter);
      const foreign = await by(E, reporter);
      const retired = await by(R, reporter);
      await f.setSetting(SETTING, days);

      expect(await markRead(f, 'project_manager', { ids: read })).toMatchObject({ marked: 5 });
      for (const id of [...resolved, ...reopened]) {
        expect((await patchStatus(f, 'admin', id, { status: 'resolved' })).statusCode).toBe(200);
      }
      for (const id of reopened) {
        expect((await patchStatus(f, 'admin', id, { status: 'open' })).statusCode).toBe(200);
      }

      // Written by hand: the project manager sees P1 (A), P2 (C) and P4 (D), not P6 (E); P3 (R) is retired. The admin
      // reopened `reopened`, so has read it (Q210).
      const want: Record<Recipient, string[][]> = {
        project_manager: [plain, shared, reopened],
        leadership: [plain, own, shared, read, reopened, foreign],
        admin: [plain, own, shared, read, foreign, retired],
      };
      for (const user of ['project_manager', 'leadership', 'admin'] as const) {
        const expected = want[user].flatMap((made) => made.slice(0, 3)).sort();
        const listed = await walk(f, user, '&unread=true', 4);
        expect(ids(listed).sort(), user).toEqual(expected);
        expect(listed.every((i) => !i.read && i.status === 'open')).toBe(true);
        expect(await getCount(f, user), user).toEqual({
          count: expected.length,
          capped: false,
          windowDays: days,
        });
        const { window } = await getPage(f, user, '?unread=true');
        expect(Date.parse(window.to) - Date.parse(window.from), user).toBe(days * DAY);
      }
      // Resolved ones are unread too with `status=all`; the count is of open ones.
      const all = ids(await walk(f, 'leadership', '&unread=true&status=all', 50));
      expect(all.sort()).toEqual(
        [...want.leadership, resolved].flatMap((made) => made.slice(0, 3)).sort(),
      );
      // Marking everything read empties both, and marks only what was in the window.
      expect(await markRead(f, 'project_manager', { all: true })).toEqual({
        marked: 9,
        more: false,
      });
      expect(await getCount(f, 'project_manager')).toMatchObject({ count: 0 });
      expect((await getPage(f, 'project_manager', '?unread=true')).items).toEqual([]);
    },
  );

  it.each(['0', '366', '"60"', 'null', '1.5', '-5'])(
    'an invalid setting %s: the list and the count fall back to 30 days together',
    async (value) => {
      await f.admin.query('UPDATE core.setting SET value = $2::jsonb WHERE key = $1', [
        SETTING,
        value,
      ]);
      expect((await getCount(f, 'admin')).windowDays).toBe(30);
      const { window } = await getPage(f, 'admin', '?unread=true');
      expect(Date.parse(window.to) - Date.parse(window.from)).toBe(30 * DAY);
    },
  );

  it('a project taken away between two pages: the next page has none of its reports, and the count agrees', async () => {
    const t = Date.now();
    await f.setSetting(SETTING, 60);
    const at = (shift: number): string[] =>
      Array.from({ length: 6 }, (_, i) => utcMicros(t - (i + 1) * 9 * DAY - shift));
    const a = await insertAt(f, A, reporter, at(0));
    const c = await insertAt(f, C, reporter, at(HOUR));
    const first = await getPage(f, 'project_manager', '?unread=true&limit=3');
    expect(ids(first.items)).toEqual([a[0], c[0], a[1]]);
    await revoke(f, A);
    try {
      await waitForProject(f, 'project_manager', A, false);
      const next = await getPage(
        f,
        'project_manager',
        `?unread=true&limit=100&cursor=${first.nextCursor}`,
      );
      expect(ids(next.items)).toEqual(c.slice(1));
      expect(next.window).toEqual(first.window);
      expect(await getCount(f, 'project_manager')).toMatchObject({ count: 6, windowDays: 60 });
    } finally {
      await grant(f, A);
      await waitForProject(f, 'project_manager', A, true);
    }
  });

  it('a window made shorter between two pages: the next page holds only what the count still counts', async () => {
    const t = Date.now();
    await f.setSetting(SETTING, 90);
    const times = [1, 5, 40, 80].map((n) => utcMicros(t - n * DAY));
    const made = await insertAt(f, A, reporter, times);
    const first = await getPage(f, 'project_manager', '?unread=true&limit=1');
    await f.setSetting(SETTING, 7);
    const next = await getPage(
      f,
      'project_manager',
      `?unread=true&limit=100&cursor=${first.nextCursor}`,
    );
    expect([...ids(first.items), ...ids(next.items)]).toEqual(made.slice(0, 2));
    expect(await getCount(f, 'project_manager')).toMatchObject({ count: 2, windowDays: 7 });
  });

  describe('with a stopped database clock', () => {
    let db: Database;
    let service: DataIssueRecipientsService;
    let admin: AuthPrincipal;

    const CLOCK = Math.floor(Date.now() / 1000) * 1000 - HOUR + 123;
    const stopAt = (micros: number) =>
      f.admin.query('UPDATE qa_clock.t SET at = $1::timestamptz', [utcMicros(CLOCK, micros)]);

    beforeAll(async () => {
      // `now()` of sessions opened from here on reads this row: the schema stands before pg_catalog in their path.
      await f.admin.query(`
        CREATE SCHEMA qa_clock;
        CREATE TABLE qa_clock.t (at timestamptz NOT NULL);
        INSERT INTO qa_clock.t VALUES (pg_catalog.now());
        CREATE FUNCTION qa_clock.now() RETURNS timestamptz LANGUAGE sql STABLE AS 'SELECT at FROM qa_clock.t';
        GRANT USAGE ON SCHEMA qa_clock TO nexus_api;
        GRANT SELECT ON qa_clock.t TO nexus_api;
        DO $$ BEGIN
          EXECUTE format('ALTER DATABASE %I SET search_path = qa_clock, pg_catalog, public', current_database());
        END $$`);
      db = createDatabase({
        url: f.db.adminUrl,
        applicationName: 'nexus-qa-clock',
        sessionRole: 'nexus_api',
        poolMax: 2,
      });
      service = new DataIssueRecipientsService(
        db,
        new DataIssueRecipientsRepository(db),
        new DataIssuesRepository(db),
        new AuditWriter(db),
      );
      admin = f.principal(f.userIds.admin, {
        roles: [],
        permissions: await f.rolePermissions('admin'),
        allProjects: true,
        projectIds: new Set(),
      });
    });
    afterAll(async () => {
      await db?.destroy();
    });

    const both = async (): Promise<{ listed: string[]; count: number }> => {
      const page = await service.list(admin, { status: 'open', unread: 'true', limit: 100 });
      const { count } = await service.unreadCount(admin, undefined);
      return { listed: ids(page.items), count };
    };

    it.each(WINDOWS)(
      'window of %i days: a microsecond before the edge is in neither, 2 ms after it is in both',
      async (days) => {
        await f.setSetting(SETTING, days);
        await stopAt(0);
        const edge = CLOCK - days * DAY;
        const made = await insertAt(f, A, reporter, [
          utcMicros(CLOCK), // sent at this very moment
          utcMicros(edge + 2),
          utcMicros(edge - 1, 999),
        ]);
        expect(await both()).toEqual({ listed: made.slice(0, 2), count: 2 });
      },
    );

    it.each([
      [0, 0],
      [400, 400],
      [400, 900],
    ])(
      'B1 (fixed): a report on the edge of the window is counted and listed (clock +%i us, report +%i us)',
      async (clock, report) => {
        await stopAt(clock);
        const made = await insertAt(f, A, reporter, [utcMicros(CLOCK - 30 * DAY, report)]);
        expect(await both()).toEqual({ listed: made, count: 1 });
      },
    );

    /** Every page of the unread list, by the cursor alone; each page has the window of the first. */
    const pages = async (
      limit: number,
      first: { from?: string; to?: string } = {},
      /** The web names the first page's window on every later page; another client may send the cursor alone. */
      nameWindow = false,
    ) => {
      const query = { status: 'open', unread: 'true', limit } as const;
      let page = await service.list(admin, { ...query, ...first });
      const { window } = page;
      const listed = ids(page.items);
      while (page.nextCursor !== null) {
        page = await service.list(admin, {
          ...query,
          cursor: page.nextCursor,
          ...(nameWindow ? window : {}),
        });
        expect(page.window).toEqual(window);
        listed.push(...ids(page.items));
      }
      return { listed, window };
    };

    it.each([1, 2, 3, 4, 100])(
      'B1: both sides of the edge, page by page (limit %i): the list holds what the count counts',
      async (limit) => {
        await stopAt(400);
        const edge = CLOCK - 30 * DAY;
        const made = await insertAt(f, A, reporter, [
          utcMicros(CLOCK),
          utcMicros(edge, 900),
          utcMicros(edge, 401),
          utcMicros(edge, 400), // the exact limit: the last one inside
          utcMicros(edge, 399),
          utcMicros(edge - 1, 900),
        ]);
        const { listed, window } = await pages(limit);
        expect(listed).toEqual(made.slice(0, 4));
        expect((await pages(limit, {}, true)).listed).toEqual(made.slice(0, 4));
        expect((await both()).count).toBe(4);
        // The answer's window is the one of before: the rounded clock and 30 days before it.
        expect(window).toEqual({
          from: new Date(edge + 1).toISOString(),
          to: new Date(CLOCK + 1).toISOString(),
        });
      },
    );

    it('B1: a `from` the caller sent is kept exactly, on the next page too', async () => {
      await stopAt(400);
      const from = CLOCK - 5 * DAY;
      const made = await insertAt(f, A, reporter, [
        utcMicros(CLOCK),
        utcMicros(from),
        utcMicros(from - 1, 999),
      ]);
      for (const limit of [1, 100]) {
        for (const nameWindow of [false, true]) {
          const { listed } = await pages(limit, { from: new Date(from).toISOString() }, nameWindow);
          expect(listed, `${limit} ${nameWindow}`).toEqual(made.slice(0, 2));
        }
      }
    });

    it('B1: a `from` the caller sent that equals the default is still kept exactly, on every page', async () => {
      await stopAt(400);
      const edge = CLOCK - 30 * DAY;
      const made = await insertAt(f, A, reporter, [
        utcMicros(CLOCK),
        utcMicros(edge + 1),
        utcMicros(edge, 900), // the count holds it; the caller's own window does not
      ]);
      const own = {
        from: new Date(edge + 1).toISOString(),
        to: new Date(CLOCK + 1).toISOString(),
      };
      for (const limit of [1, 100]) {
        for (const nameWindow of [false, true]) {
          const { listed } = await pages(limit, own, nameWindow);
          expect(listed, `${limit} ${nameWindow}`).toEqual(made.slice(0, 2));
        }
      }
      expect((await both()).count).toBe(3);
    });
  });
});
