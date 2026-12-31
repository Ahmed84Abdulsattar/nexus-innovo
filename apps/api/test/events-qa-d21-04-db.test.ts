import { testDatabaseAdminUrl } from '@nexus/db/testing';
import {
  eventPageSchema,
  markEventsReadResponseSchema,
  unreadCountSchema,
  type EventItem,
  type EventPage,
  type MarkEventsReadResponse,
  type UnreadCount,
} from '@nexus/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  A,
  B,
  C,
  DAY,
  HOUR,
  R,
  createEventsFixture,
  type EventsFixture,
  type StoredEvent,
} from './helpers/events-fixture.js';

/**
 * D21-04g QA: the scope matrix of the READ-STATE endpoints (unread count and mark-read) per role, on the same kinds
 * of data as the list matrix: an asset moved from A to B, an asset with no project, a retired project, a retired
 * asset, site events of A, B and the retired project, an unresolved event and an event older than the unread window.
 * Plus: unread=false, keyset ties on equal times, Q88 (activity floods never fill the bell), the global marker never
 * moving back, and redaction of `operator` / `unit` for withheld and unknown categories.
 * Dev users (helpers/events-fixture.ts): admin (all, admin.projects.manage), leadership (all), project_manager
 * (P1..P4 = A, C, R, P4), site_user (C, B), viewer (no events.read).
 */
describe.skipIf(testDatabaseAdminUrl === undefined)(
  'D21-04 QA: read state by role (PostgreSQL)',
  () => {
    let f: EventsFixture;
    const ev: Record<string, StoredEvent> = {};
    let X = '';
    let window = '';

    const count = async (user: string, query = ''): Promise<UnreadCount> => {
      const res = await f.get(`/v1/events/unread-count${query}`, user);
      expect(res.statusCode, res.body).toBe(200);
      return unreadCountSchema.parse(JSON.parse(res.body));
    };
    const mark = async (user: string, body: unknown): Promise<MarkEventsReadResponse> => {
      const res = await f.post('/v1/events/read', body, user);
      expect(res.statusCode, res.body).toBe(200);
      return markEventsReadResponseSchema.parse(JSON.parse(res.body));
    };
    const list = async (user: string, query = '', limit = 200): Promise<EventPage> => {
      const res = await f.get(`/v1/events?${window}&limit=${limit}${query}`, user);
      expect(res.statusCode, res.body).toBe(200);
      return eventPageSchema.parse(JSON.parse(res.body));
    };
    const names = (items: EventItem[]): string[] =>
      items
        .map((i) => Object.keys(ev).find((k) => ev[k]?.id === i.id) ?? `?${i.externalId}`)
        .sort();
    const pair = (e: StoredEvent | undefined) => ({ eventId: e?.id, occurredAt: e?.occurredAt });

    beforeAll(async () => {
      f = await createEventsFixture({ perProjectAccess: true }); // the scope rules, ADR 0024 keeps them
      const now = f.now.getTime();
      const ago = (ms: number) => new Date(now - ms);
      const T = ago(3 * DAY);
      X = await f.addAsset({ project: A, name: 'QA moved' });
      await f.moveAsset(X, A, B, T);
      ev['e1'] = await f.addEvent({
        at: new Date(T.getTime() - HOUR),
        asset: X,
        category: 'fault',
      });
      ev['e2'] = await f.addEvent({ at: T, asset: X, category: 'violation' });
      ev['e3'] = await f.addEvent({
        at: new Date(T.getTime() + HOUR),
        asset: X,
        category: 'activity',
      });
      const Y = await f.addAsset({ project: null, name: 'QA unassigned' });
      ev['e5'] = await f.addEvent({ at: ago(2 * DAY), asset: Y, category: 'fault' });
      const W = await f.addAsset({ project: R, name: 'QA retired project asset' });
      ev['e7'] = await f.addEvent({ at: ago(DAY), asset: W, category: 'fault' });
      ev['s3'] = await f.addEvent({ at: ago(DAY), project: R, category: 'fault' });
      await f.admin.query('UPDATE core.project SET retired_at = now() WHERE id = $1', [R]);
      const Q = await f.addAsset({ project: C, name: 'QA retired asset' });
      ev['e11'] = await f.addEvent({ at: ago(DAY), asset: Q, category: 'fault' });
      await f.admin.query('UPDATE core.asset SET retired_at = now() WHERE id = $1', [Q]);
      ev['s1'] = await f.addEvent({ at: ago(DAY), project: A, category: 'maintenance' });
      ev['s2'] = await f.addEvent({ at: ago(DAY), project: B, category: 'activity' });
      ev['u1'] = await f.addEvent({ at: ago(DAY), category: 'fault' }); // unresolved
      // A site event whose project is not in core.project (events.event has no foreign key): nobody sees it.
      ev['o1'] = await f.addEvent({
        at: ago(DAY),
        project: '00000000-0000-4000-8000-0000000000ff',
        category: 'fault',
      });
      const XC = await f.addAsset({ project: C, name: 'QA C' });
      ev['c1'] = await f.addEvent({ at: ago(2 * HOUR), asset: XC, category: 'violation' });
      ev['old'] = await f.addEvent({ at: ago(35 * DAY), asset: XC, category: 'fault' });
      window = `from=${ago(40 * DAY).toISOString()}&to=${new Date(now + HOUR).toISOString()}`;
    }, 180_000);
    afterAll(async () => {
      await f?.close();
    });

    const SEES: Record<string, string[]> = {
      admin: ['c1', 'e1', 'e11', 'e2', 'e3', 'e5', 'e7', 'old', 's1', 's2', 's3'],
      leadership: ['c1', 'e1', 'e11', 'e2', 'e3', 'old', 's1', 's2'],
      project_manager: ['c1', 'e1', 'e11', 'old', 's1'],
      site_user: ['c1', 'e11', 'e2', 'e3', 'old', 's2'],
    };
    // Bell (Q88): fault, violation, maintenance only; within 30 days (not `old`); never unresolved.
    const BELL: Record<string, number> = {
      admin: 8, // e1 e2 e5 e7 e11 s1 s3 c1
      leadership: 5, // e1 e2 e11 s1 c1
      project_manager: 4, // e1 e11 s1 c1
      site_user: 3, // e2 e11 c1
    };

    it.each(Object.keys(SEES))(
      '%s: the list holds exactly the visible events (retired asset kept, unresolved never)',
      async (user) => {
        const page = await list(user);
        expect(names(page.items)).toEqual(SEES[user]);
        expect(page.items.every((i) => i.read === false)).toBe(true);
      },
    );

    // P1-PERF-20K: the retired rule became a filter (event-scope.ts, `inLiveProject`). Page by page, with and
    // without `unread=true` (nothing is read yet, so the unread list is the same events but `old`, which is outside
    // the 30 days of the unread window): exactly the visible events, each once, newest first.
    it.each(['leadership', 'project_manager'])(
      '%s: the list by cursor, two a page, plain and unread: exactly the visible events, once each, newest first',
      async (user) => {
        for (const query of ['', '&unread=true']) {
          const seen: EventItem[] = [];
          let cursor: string | null = null;
          let pages = 0;
          do {
            const page: EventPage = await list(
              user,
              `${query}${cursor ? `&cursor=${cursor}` : ''}`,
              2,
            );
            expect(page.items.length, `${user} ${query}`).toBeLessThanOrEqual(2);
            seen.push(...page.items);
            cursor = page.nextCursor;
            pages += 1;
          } while (cursor !== null && pages < 20);
          expect(cursor, `${user} ${query}: the walk ended`).toBeNull();
          const visible = SEES[user] as string[];
          expect(names(seen), `${user} ${query}`).toEqual(
            query === '' ? visible : visible.filter((n) => n !== 'old'),
          );
          expect(new Set(seen.map((i) => i.id)).size, `${user} ${query}`).toBe(seen.length);
          const order = seen.map((i) => `${i.occurredAt} ${i.id}`);
          expect([...order].sort().reverse(), `${user} ${query}: newest first`).toEqual(order);
        }
      },
    );

    it("a site event of a project that does not exist is in nobody's list or count", async () => {
      for (const user of Object.keys(SEES)) {
        const page = await list(user);
        expect(
          page.items.map((i) => i.id),
          user,
        ).not.toContain(ev['o1']?.id);
        expect(await count(user), user).toEqual({
          count: BELL[user],
          capped: false,
          windowDays: 30,
        });
        expect(await mark(user, { items: [pair(ev['o1'])] }), user).toEqual({ marked: 0 });
      }
    });

    it.each(Object.keys(BELL))('%s: the bell counts only its visible bell events', async (user) => {
      expect(await count(user)).toEqual({ count: BELL[user], capped: false, windowDays: 30 });
    });

    it('viewer (no events.read): 403 on all four endpoints', async () => {
      for (const res of [
        await f.get('/v1/events', 'viewer'),
        await f.get(`/v1/assets/${X}/events`, 'viewer'),
        await f.get('/v1/events/unread-count', 'viewer'),
        await f.post('/v1/events/read', { items: [pair(ev['c1'])] }, 'viewer'),
        await f.post('/v1/events/read', { all: true }, 'viewer'),
      ]) {
        expect(res.statusCode, res.body).toBe(403);
      }
      expect(
        (await f.admin.query(`SELECT count(*)::int AS n FROM events.read_marker`)).rows[0].n,
      ).toBe(0);
    });

    it('mark-read of an event outside the caller period, project or scope is ignored', async () => {
      const cases: [string, string][] = [
        ['site_user', 'e1'], // moved asset, A period: site_user is in B
        ['project_manager', 'e2'], // moved asset, B period
        ['project_manager', 's2'], // site event of B
        ['leadership', 'e5'], // unassigned time: all-projects admin only
        ['leadership', 'e7'], // retired project
        ['project_manager', 's3'], // site event of the retired project
        ['admin', 'u1'], // unresolved: nobody
      ];
      for (const [user, name] of cases) {
        expect(await mark(user, { items: [pair(ev[name])] }), `${user} ${name}`).toEqual({
          marked: 0,
        });
      }
      expect(
        (await f.admin.query(`SELECT count(*)::int AS n FROM events.event_read`)).rows[0].n,
      ).toBe(0);
      for (const user of Object.keys(BELL)) {
        expect(await count(user)).toEqual({ count: BELL[user], capped: false, windowDays: 30 });
      }
    });

    it('mark one per role drops only that user count; unread=false still lists it as read', async () => {
      expect(await mark('project_manager', { items: [pair(ev['e1'])] })).toEqual({ marked: 1 });
      expect(await mark('admin', { items: [pair(ev['e5'])] })).toEqual({ marked: 1 });
      expect(await mark('site_user', { items: [pair(ev['e11'])] })).toEqual({ marked: 1 });
      expect(await count('project_manager')).toEqual({ count: 3, capped: false, windowDays: 30 });
      expect(await count('admin')).toEqual({ count: 7, capped: false, windowDays: 30 });
      expect(await count('site_user')).toEqual({ count: 2, capped: false, windowDays: 30 });
      expect(await count('leadership')).toEqual({ count: 5, capped: false, windowDays: 30 });

      const all = await list('project_manager', '&unread=false');
      expect(names(all.items)).toEqual(SEES['project_manager']);
      expect(all.items.find((i) => i.id === ev['e1']?.id)?.read).toBe(true);
      const unread = await list('project_manager', '&unread=true');
      expect(names(unread.items)).toEqual(['c1', 'e11', 's1']); // not e1 (read), not old (outside 30 days)
    });

    it('mark all for one project (site_user, B) covers the moved asset after the move and B site events only', async () => {
      await mark('site_user', { all: true, projectId: B });
      expect(await count('site_user')).toEqual({ count: 1, capped: false, windowDays: 30 }); // c1
      const page = await list('site_user');
      const read = Object.fromEntries(page.items.map((i) => [names([i])[0], i.read]));
      expect(read).toMatchObject({ e2: true, e3: true, s2: true, e11: true, c1: false });
      // Another user's view of the same events is unchanged.
      expect(await count('leadership')).toEqual({ count: 5, capped: false, windowDays: 30 });
      // A project out of scope, or retired for a non-admin, is 404; the admin may mark a retired project.
      expect(
        (await f.post('/v1/events/read', { all: true, projectId: A }, 'site_user')).statusCode,
      ).toBe(404);
      expect(
        (await f.post('/v1/events/read', { all: true, projectId: R }, 'project_manager'))
          .statusCode,
      ).toBe(404);
      await mark('admin', { all: true, projectId: R });
      expect(await count('admin')).toEqual({ count: 5, capped: false, windowDays: 30 }); // e7 s3 now read
    });

    it('the global marker clamps a future `before` to now and never moves back', async () => {
      const first = await mark('leadership', { all: true, before: '2100-01-01T00:00:00Z' });
      expect(Date.parse(first.readBefore as string)).toBeLessThanOrEqual(Date.now() + 1_000);
      expect(await count('leadership')).toEqual({ count: 0, capped: false, windowDays: 30 });
      const back = await mark('leadership', {
        all: true,
        before: new Date(f.now.getTime() - 10 * DAY).toISOString(),
      });
      expect(back.readBefore).toBe(first.readBefore);
      expect(await count('leadership')).toEqual({ count: 0, capped: false, windowDays: 30 });
      const unread = await list('leadership', '&unread=true');
      expect(unread.items).toEqual([]);
    });

    it('Q88: a flood of activity events never reaches the bell; the list still shows them', async () => {
      await f.admin.query(
        `INSERT INTO events.event (occurred_at, source_system, external_id, project_id, category, title, message, payload)
       SELECT $1::timestamptz + make_interval(secs => g), 'datoms', 'qa-flood-' || g, $2, 'activity', '', 'm',
              '{"entityType":"site"}'::jsonb
         FROM generate_series(1, 150) g`,
        [new Date(f.now.getTime() - 5 * HOUR).toISOString(), C],
      );
      expect(await count('project_manager')).toEqual({ count: 3, capped: false, windowDays: 30 });
      const page = await list('project_manager', `&projectId=${C}&category=activity`);
      expect(page.items.length).toBe(150);
    });

    it('keyset ties: events at the same instant come once each, ordered by id descending', async () => {
      const at = new Date(f.now.getTime() - 7 * HOUR);
      const XC = (
        await f.admin.query<{ id: string }>(`SELECT id FROM core.asset WHERE name = 'QA C'`)
      ).rows[0]?.id as string;
      for (let n = 0; n < 7; n += 1) {
        await f.addEvent({ at, asset: XC, category: 'tie', externalId: `qa-tie-${n}` });
      }
      const seen: EventItem[] = [];
      let cursor: string | null = null;
      let pages = 0;
      do {
        const res: EventPage = await list(
          'site_user',
          `&category=tie${cursor ? `&cursor=${cursor}` : ''}`,
          2,
        );
        seen.push(...res.items);
        cursor = res.nextCursor;
        pages += 1;
      } while (cursor !== null && pages < 10);
      expect(seen.length).toBe(7);
      expect(new Set(seen.map((i) => i.id)).size).toBe(7);
      const ids = seen.map((i) => i.id);
      expect([...ids].sort().reverse()).toEqual(ids);
    });

    it('withheld and unknown categories: operator and unit are null too, and both withheld flags are set', async () => {
      const at = new Date(f.now.getTime() - 9 * HOUR);
      const params = [
        { param: 'lat', value: 25.2, operator: 'gt', threshold: 25, unit: 'deg' },
        { param: 'nx_temp', value: 4.8, operator: 'gt', threshold: 4, unit: '°C' },
      ];
      const car = await f.addAsset({ project: C, name: 'QA car', typeId: '67', typeName: 'Car' });
      const unknown = await f.addAsset({
        project: C,
        name: 'QA unknown',
        typeId: null,
        typeName: null,
      });
      const dg = await f.addAsset({ project: C, name: 'QA DG reviewed' });
      ev['car'] = await f.addEvent({ at, asset: car, category: 'qa-red', ruleParams: params });
      ev['unk'] = await f.addEvent({ at, asset: unknown, category: 'qa-red', ruleParams: params });
      ev['plain'] = await f.addEvent({
        at,
        asset: dg,
        category: 'qa-red',
        message: null,
        ruleName: null,
      });
      const page = await list('admin', '&category=qa-red');
      const by = (k: string) => page.items.find((i) => i.id === ev[k]?.id) as EventItem;
      for (const k of ['car', 'unk']) {
        const item = by(k);
        expect(item, k).toMatchObject({
          message: null,
          ruleTemplateName: null,
          messageWithheld: true,
          ruleNameWithheld: true,
          positionWithheld: true,
        });
        expect(
          item.ruleParams.map((p) => p.param),
          k,
        ).toEqual(['nx_temp']);
        // Numbers are kept as reported; text (operator, unit) is withheld for these categories.
        expect(item.ruleParams[0], k).toMatchObject({
          value: 4.8,
          threshold: 4,
          operator: null,
          unit: null,
        });
      }
      // A reviewed category whose message and rule name DATOMS did not send: null, and NOT flagged as withheld (the
      // web shows "—", never "Hidden for privacy").
      expect(by('plain')).toMatchObject({
        message: null,
        ruleTemplateName: null,
        messageWithheld: false,
        ruleNameWithheld: false,
        positionWithheld: false,
      });
    });
  },
);
