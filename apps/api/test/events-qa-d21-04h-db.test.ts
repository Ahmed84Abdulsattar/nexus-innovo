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
import type { AccessContext } from '../src/common/auth/access-context.js';
import type { AuthPrincipal } from '../src/common/auth/request.js';
import { EventsService } from '../src/modules/events/events.service.js';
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
 * D21-04h QA (Q89, Q90; Ahmed 2026-12-07).
 * Q89: a "mark all read" marker is compared with `received_at`, never `occurred_at`, for the global marker, the
 * project markers and both together (the newer wins); a future `before` is clamped; the 30-day unread window still
 * uses `occurred_at`; the cap of 100 still applies. A randomised run checks that the bell, `unread=true`, the `read`
 * flag and the "already covered" check of mark-one always agree with an independent model.
 * Q90: `GET /v1/events?assetId=` (the "See all" link) returns exactly what `GET /v1/assets/{id}/events` (the card)
 * returns, for every caller, including an asset moved between projects.
 * Dev users (helpers/events-fixture.ts): admin (all, admin.projects.manage), leadership (all), project_manager
 * (A, C, R, P4), site_user (C, B), viewer (no events.read).
 */
describe.skipIf(testDatabaseAdminUrl === undefined)('D21-04h QA: Q89 and Q90 (PostgreSQL)', () => {
  let f: EventsFixture;
  let now = 0;
  let XA = '';
  let XB = '';
  let XC = '';
  let X = ''; // moved from A to B at T
  let Y = ''; // no project (admin only)
  let W = ''; // in R, retired (admin only)
  let T = new Date(0);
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
  /** Every page of the list (all categories) in the QA window. */
  const listAll = async (user: string, query = ''): Promise<EventItem[]> => {
    const items: EventItem[] = [];
    let cursor: string | null = null;
    do {
      const url: string = `/v1/events?${window}&limit=200${query}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
      const res = await f.get(url, user);
      expect(res.statusCode, res.body).toBe(200);
      const page: EventPage = eventPageSchema.parse(JSON.parse(res.body));
      items.push(...page.items);
      cursor = page.nextCursor;
    } while (cursor !== null);
    return items;
  };
  const pair = (e: { id: string; occurredAt: string }) => ({
    eventId: e.id,
    occurredAt: e.occurredAt,
  });
  const reset = async (user: string) => {
    const id = await f.userId(user);
    await f.admin.query('DELETE FROM events.read_marker WHERE user_id = $1', [id]);
    await f.admin.query('DELETE FROM events.event_read WHERE user_id = $1', [id]);
  };
  const setMarker = async (user: string, project: string | null, at: Date) => {
    await f.admin.query(
      `INSERT INTO events.read_marker (user_id, project_id, read_before) VALUES ($1, $2, $3)`,
      [await f.userId(user), project, at.toISOString()],
    );
  };
  const rowsOf = async (user: string): Promise<Set<string>> => {
    const { rows } = await f.admin.query<{ id: string }>(
      'SELECT event_id::text AS id FROM events.event_read WHERE user_id = $1',
      [await f.userId(user)],
    );
    return new Set(rows.map((r) => r.id));
  };
  const dropEvents = async (prefix: string) => {
    await f.admin.query('DELETE FROM events.event WHERE external_id LIKE $1', [`${prefix}%`]);
  };

  beforeAll(async () => {
    f = await createEventsFixture({ perProjectAccess: true }); // the scope rules, ADR 0024 keeps them
    now = f.now.getTime();
    XA = await f.addAsset({ project: A, name: 'QA-h A' });
    XB = await f.addAsset({ project: B, name: 'QA-h B' });
    XC = await f.addAsset({ project: C, name: 'QA-h C' });
    T = new Date(now - 3 * DAY);
    X = await f.addAsset({ project: A, name: 'QA-h moved' });
    await f.moveAsset(X, A, B, T);
    Y = await f.addAsset({ project: null, name: 'QA-h unassigned' });
    W = await f.addAsset({ project: R, name: 'QA-h retired project asset' });
    await f.admin.query('UPDATE core.project SET retired_at = now() WHERE id = $1', [R]);
    window = `from=${new Date(now - 40 * DAY).toISOString()}&to=${new Date(now + DAY).toISOString()}`;
  }, 180_000);
  afterAll(async () => {
    await f?.close();
  });

  describe('Q89: markers compare with received_at', () => {
    it('global older, project newer: the newer marker of the event project wins; a late event stays unread', async () => {
      await reset('project_manager');
      await dropEvents('m1-');
      const at = (ms: number) => new Date(now - ms);
      // Global marker 2 h ago, project A marker 1 h ago; C has no project marker.
      await setMarker('project_manager', null, at(2 * HOUR));
      await setMarker('project_manager', A, at(HOUR));
      const ev: Record<string, StoredEvent> = {
        aBetween: await f.addEvent({
          externalId: 'm1-aBetween',
          at: at(5 * HOUR),
          receivedAt: at(90 * 60_000),
          asset: XA,
        }),
        cBetween: await f.addEvent({
          externalId: 'm1-cBetween',
          at: at(5 * HOUR),
          receivedAt: at(90 * 60_000),
          asset: XC,
        }),
        aLate: await f.addEvent({
          externalId: 'm1-aLate',
          at: at(5 * HOUR), // happened before both markers
          receivedAt: at(30 * 60_000), // stored after both
          asset: XA,
        }),
        cOld: await f.addEvent({
          externalId: 'm1-cOld',
          at: at(30 * 60_000), // happened AFTER both markers
          receivedAt: at(3 * HOUR), // impossible in practice, but proves occurred_at plays no part
          asset: XC,
        }),
        aSite: await f.addEvent({
          externalId: 'm1-aSite',
          at: at(6 * HOUR),
          receivedAt: at(20 * 60_000),
          project: A,
          category: 'maintenance',
        }),
      };
      const unread = ['aLate', 'aSite', 'cBetween'];
      const items = (await listAll('project_manager')).filter((i) =>
        Object.values(ev).some((e) => e.id === i.id),
      );
      const nameOf = (id: string) => Object.keys(ev).find((k) => ev[k]?.id === id);
      expect(
        items
          .filter((i) => !i.read)
          .map((i) => nameOf(i.id))
          .sort(),
      ).toEqual(unread);
      expect(
        (await listAll('project_manager', '&unread=true')).map((i) => nameOf(i.id)).sort(),
      ).toEqual(unread);
      expect(await count('project_manager')).toEqual({ count: 3, capped: false, windowDays: 30 });
      expect(await count('project_manager', `?projectId=${A}`)).toEqual({
        count: 2,
        capped: false,
        windowDays: 30,
      });
      expect(await count('project_manager', `?projectId=${C}`)).toEqual({
        count: 1,
        capped: false,
        windowDays: 30,
      });
      // Mark one: a covered event gets no row; an uncovered one gets its row.
      expect(
        await mark('project_manager', { items: Object.values(ev).map((e) => pair(e)) }),
      ).toEqual({ marked: 5 });
      const rows = await rowsOf('project_manager');
      expect(
        Object.keys(ev)
          .filter((k) => rows.has(ev[k]?.id as string))
          .sort(),
      ).toEqual(unread);
      expect(await count('project_manager')).toEqual({ count: 0, capped: false, windowDays: 30 });
    });

    it('global newer, project older: the global marker wins for every project', async () => {
      await reset('project_manager');
      await dropEvents('m1-');
      await dropEvents('m2-');
      const at = (ms: number) => new Date(now - ms);
      await setMarker('project_manager', null, at(HOUR));
      await setMarker('project_manager', A, at(3 * HOUR));
      const aMid = await f.addEvent({
        externalId: 'm2-aMid',
        at: at(DAY),
        receivedAt: at(2 * HOUR),
        asset: XA,
      });
      const cMid = await f.addEvent({
        externalId: 'm2-cMid',
        at: at(DAY),
        receivedAt: at(2 * HOUR),
        asset: XC,
      });
      const aLate = await f.addEvent({
        externalId: 'm2-aLate',
        at: at(DAY),
        receivedAt: at(10 * 60_000),
        asset: XA,
      });
      const items = await listAll('project_manager');
      const read = (e: StoredEvent) => items.find((i) => i.id === e.id)?.read;
      expect([read(aMid), read(cMid), read(aLate)]).toEqual([true, true, false]);
      expect((await listAll('project_manager', '&unread=true')).map((i) => i.id)).toEqual([
        aLate.id,
      ]);
      expect(await count('project_manager')).toEqual({ count: 1, capped: false, windowDays: 30 });
    });

    it('a project marker alone covers only its project; other projects stay unread', async () => {
      await reset('site_user');
      await dropEvents('m2-');
      await dropEvents('m3-');
      const at = (ms: number) => new Date(now - ms);
      const res = await mark('site_user', {
        all: true,
        projectId: C,
        before: at(HOUR).toISOString(),
      });
      expect(Date.parse(res.readBefore as string)).toBe(now - HOUR);
      const c = await f.addEvent({
        externalId: 'm3-c',
        at: at(DAY),
        receivedAt: at(2 * HOUR),
        asset: XC,
      });
      const cLate = await f.addEvent({
        externalId: 'm3-cLate',
        at: at(DAY),
        receivedAt: at(30 * 60_000),
        asset: XC,
      });
      const b = await f.addEvent({
        externalId: 'm3-b',
        at: at(DAY),
        receivedAt: at(2 * HOUR),
        asset: XB,
      });
      const unread = (await listAll('site_user', '&unread=true')).map((i) => i.id).sort();
      expect(unread).toEqual([cLate.id, b.id].sort());
      expect(unread).not.toContain(c.id);
      expect(await count('site_user', `?projectId=${C}`)).toEqual({
        count: 1,
        capped: false,
        windowDays: 30,
      });
      expect(await count('site_user', `?projectId=${B}`)).toEqual({
        count: 1,
        capped: false,
        windowDays: 30,
      });
    });

    it('a future `before` is clamped to the time of the request: an event stored after it stays unread', async () => {
      await reset('leadership');
      await dropEvents('m3-');
      await dropEvents('m4-');
      const res = await mark('leadership', { all: true, before: '2100-01-01T00:00:00Z' });
      const marker = Date.parse(res.readBefore as string);
      expect(marker).toBeLessThanOrEqual(Date.now() + 1_000);
      expect(marker).toBeGreaterThan(Date.now() - 60_000);
      const late = await f.addEvent({
        externalId: 'm4-late',
        at: new Date(now - 2 * DAY),
        receivedAt: new Date(marker + 1_000),
        asset: XA,
      });
      expect(await count('leadership')).toEqual({ count: 1, capped: false, windowDays: 30 });
      expect((await listAll('leadership', '&unread=true')).map((i) => i.id)).toEqual([late.id]);
      // The marker never moves back: an older `before` answers the stored marker, and the late event stays unread.
      const back = await mark('leadership', {
        all: true,
        before: new Date(now - DAY).toISOString(),
      });
      expect(back.readBefore).toBe(res.readBefore);
      expect(await count('leadership')).toEqual({ count: 1, capped: false, windowDays: 30 });
    });

    it('a project marker created before Q89 keeps its meaning: what was stored by then is read', async () => {
      await reset('project_manager');
      await dropEvents('m4-');
      await dropEvents('m5-');
      // As an older client left it: the time of the click, an hour ago.
      await f.admin.query(
        `INSERT INTO events.read_marker (user_id, project_id, read_before) VALUES ($1, $2, now() - interval '1 hour')`,
        [await f.userId('project_manager'), A],
      );
      const storedBefore = await f.addEvent({
        externalId: 'm5-before',
        at: new Date(now - 2 * DAY),
        receivedAt: new Date(Date.now() - 2 * HOUR),
        asset: XA,
      });
      const storedAfter = await f.addEvent({
        externalId: 'm5-after',
        at: new Date(now - 2 * DAY),
        receivedAt: new Date(Date.now() - 10 * 60_000),
        asset: XA,
      });
      const items = await listAll('project_manager', `&projectId=${A}`);
      expect(items.find((i) => i.id === storedBefore.id)?.read).toBe(true);
      expect(items.find((i) => i.id === storedAfter.id)?.read).toBe(false);
      expect(await count('project_manager', `?projectId=${A}`)).toEqual({
        count: 1,
        capped: false,
        windowDays: 30,
      });
    });

    it('the 30-day unread window still uses occurred_at, whatever received_at says', async () => {
      await reset('project_manager');
      await dropEvents('m5-');
      await dropEvents('m6-');
      await setMarker('project_manager', null, new Date(now - DAY));
      // Both stored just now (after the marker); one happened 35 days ago, one 25 days ago.
      const outside = await f.addEvent({
        externalId: 'm6-outside',
        at: new Date(now - 35 * DAY),
        asset: XA,
      });
      const inside = await f.addEvent({
        externalId: 'm6-inside',
        at: new Date(now - 25 * DAY),
        asset: XA,
      });
      expect(await count('project_manager')).toEqual({ count: 1, capped: false, windowDays: 30 });
      const unread = (await listAll('project_manager', '&unread=true')).map((i) => i.id);
      expect(unread).toEqual([inside.id]);
      // Listed with a 40-day window, the event outside the unread window has no marker over it, so its flag says
      // unread although the bell and unread=true leave it out (the window applies to those two only; docs/10).
      const listed = await listAll('project_manager');
      expect(listed.find((i) => i.id === outside.id)?.read).toBe(false);
      expect(listed.find((i) => i.id === inside.id)?.read).toBe(false);
    });

    it('the cap of 100 still applies to events recorded late', async () => {
      await reset('site_user');
      await dropEvents('m6-');
      await setMarker('site_user', null, new Date(now - HOUR));
      // 120 bell events that happened 10 days ago (long before the marker) and were stored now.
      await f.admin.query(
        `INSERT INTO events.event (occurred_at, source_system, external_id, asset_id, category, title, message, payload)
         SELECT $1::timestamptz + make_interval(secs => g), 'datoms', 'm7-' || g, $2, 'fault', '', 'm', '{}'::jsonb
           FROM generate_series(1, 120) g`,
        [new Date(now - 10 * DAY).toISOString(), XB],
      );
      expect(await count('site_user')).toEqual({ count: 100, capped: true, windowDays: 30 });
      expect((await listAll('site_user', '&unread=true')).length).toBe(120);
      await mark('site_user', { all: true });
      expect(await count('site_user')).toEqual({ count: 0, capped: false, windowDays: 30 });
      await dropEvents('m7-');
    });
  });

  describe('Q89: bell, unread=true, the read flag and mark-one always agree (randomised, seeded)', () => {
    /** mulberry32: a small seeded generator, so a failure can be replayed with the same seed. */
    const rng = (seed: number) => () => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = seed;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const BELL = new Set(['fault', 'violation', 'maintenance']);
    const CATEGORIES = ['fault', 'violation', 'maintenance', 'activity', 'inspection'];
    const SCOPE: Record<string, string[]> = {
      admin: [A, B, C, R],
      leadership: [A, B, C],
      project_manager: [A, C],
      site_user: [B, C],
    };
    const ROUNDS = [
      { seed: 1, user: 'project_manager' },
      { seed: 2, user: 'site_user' },
      { seed: 3, user: 'leadership' },
      { seed: 4, user: 'admin' },
      { seed: 5, user: 'project_manager' },
      { seed: 6, user: 'site_user' },
      { seed: 7, user: 'admin' },
      { seed: 8, user: 'leadership' },
    ];

    it.each(ROUNDS)('seed $seed, $user', async ({ seed, user }) => {
      const rand = rng(seed);
      const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)] as T;
      await reset(user);
      await dropEvents('rnd-');
      const clock = Date.now();
      // 40 events: an asset of A, B or C, the moved asset (either side of T), an unassigned asset, an asset of the
      // retired project, or a site event of A, B or C. Happened up to 29 days ago (half of them in the last 6 days,
      // around the markers; 1 in 10 31 to 35 days ago, outside the unread window); stored at once or up to 3 days
      // late (never in the future).
      const targets: { asset?: string; project?: string }[] = [
        { asset: XA },
        { asset: XB },
        { asset: XC },
        { asset: X },
        { asset: Y },
        { asset: W },
        { project: A },
        { project: B },
        { project: C },
      ];
      for (let n = 0; n < 40; n += 1) {
        const spread = rand();
        const ago =
          spread < 0.1
            ? (31 + rand() * 4) * DAY
            : spread < 0.55
              ? rand() * 6 * DAY
              : rand() * 29 * DAY;
        const at = clock - ago;
        const late = rand() < 0.5 ? rand() * 60_000 : rand() * 3 * DAY;
        const received = Math.min(at + late, clock - 1_000);
        await f.addEvent({
          externalId: `rnd-${seed}-${n}`,
          at: new Date(at),
          receivedAt: new Date(received),
          category: pick(CATEGORIES),
          ...pick(targets),
        });
      }
      // Markers through the API (before = a random time in the last 5 days): sometimes global, sometimes per project.
      const markers = new Map<string | null, number>();
      if (rand() < 0.6) {
        const res = await mark(user, {
          all: true,
          before: new Date(clock - rand() * 5 * DAY).toISOString(),
        });
        markers.set(null, Date.parse(res.readBefore as string));
      }
      for (const project of SCOPE[user] as string[]) {
        if (rand() < 0.5) {
          const res = await mark(user, {
            all: true,
            projectId: project,
            before: new Date(clock - rand() * 5 * DAY).toISOString(),
          });
          markers.set(project, Date.parse(res.readBefore as string));
        }
      }
      // A few one-by-one reads of visible events (covered or not).
      const visible = await listAll(user);
      const singles = new Set<string>();
      const chosen = visible.filter(() => rand() < 0.2);
      if (chosen.length > 0) {
        await mark(user, { items: chosen.map((i) => pair(i)) });
        for (const i of chosen) singles.add(i.id);
      }

      // The independent model of docs/06 section 3 item 11 (Q89).
      const covered = (i: EventItem) => {
        const marker = Math.max(
          markers.get(null) ?? -Infinity,
          i.project ? (markers.get(i.project.id) ?? -Infinity) : -Infinity,
        );
        return Date.parse(i.receivedAt) <= marker;
      };
      const isRead = (i: EventItem) => covered(i) || singles.has(i.id);
      const inWindow = (i: EventItem) => Date.parse(i.occurredAt) >= Date.now() - 30 * DAY + HOUR;

      const items = await listAll(user);
      const mine = items.filter((i) => i.externalId.startsWith(`rnd-${seed}-`));
      expect(mine.length).toBeGreaterThan(0);
      // 1. The read flag follows the model.
      for (const i of mine) expect(i.read, `${i.externalId} read`).toBe(isRead(i));
      // 2. unread=true = the unread items within 30 days of occurred_at (every category).
      const unread = (await listAll(user, '&unread=true')).filter((i) =>
        i.externalId.startsWith(`rnd-${seed}-`),
      );
      const expectedUnread = mine.filter((i) => !isRead(i) && inWindow(i));
      expect(unread.map((i) => i.id).sort()).toEqual(expectedUnread.map((i) => i.id).sort());
      // 3. The bell = the same set, bell categories only; per project too.
      const bell = expectedUnread.filter((i) => BELL.has(i.category ?? ''));
      expect(bell.length).toBeLessThan(100);
      expect(await count(user)).toEqual({ count: bell.length, capped: false, windowDays: 30 });
      for (const project of SCOPE[user] as string[]) {
        if (project === R && user !== 'admin') continue;
        expect(await count(user, `?projectId=${project}`), `project ${project}`).toEqual({
          count: bell.filter((i) => i.project?.id === project).length,
          capped: false,
          windowDays: 30,
        });
      }
      // 4. Mark-one's "already covered" check: marking every listed event writes a row exactly for the events no
      //    marker covers (rows already there stay), and never for a covered one.
      const before = await rowsOf(user);
      for (let k = 0; k < items.length; k += 200) {
        const batch = items.slice(k, k + 200);
        expect(await mark(user, { items: batch.map((i) => pair(i)) })).toEqual({
          marked: batch.length,
        });
      }
      const after = await rowsOf(user);
      for (const i of mine) {
        expect(after.has(i.id), `${i.externalId} row`).toBe(!covered(i));
        if (singles.has(i.id) && !covered(i)) expect(before.has(i.id)).toBe(true);
        if (covered(i)) expect(before.has(i.id)).toBe(false);
      }
      expect(await count(user)).toEqual({ count: 0, capped: false, windowDays: 30 });
      expect(await listAll(user, '&unread=true')).toEqual([]);
    });
  });

  describe('Q90: "See all" (?assetId=) lists exactly what the asset card lists', () => {
    const ids = (page: EventPage) => page.items.map((i) => i.id);
    let ev: Record<string, StoredEvent> = {};

    beforeAll(async () => {
      await dropEvents('rnd-');
      ev = {
        beforeMove: await f.addEvent({
          externalId: 'q90-1',
          at: new Date(T.getTime() - HOUR),
          asset: X,
        }),
        atMove: await f.addEvent({ externalId: 'q90-2', at: T, asset: X }),
        afterMove: await f.addEvent({
          externalId: 'q90-3',
          at: new Date(T.getTime() + HOUR),
          asset: X,
        }),
      };
    });

    const both = (user: string) =>
      Promise.all([
        f.get(`/v1/events?assetId=${X}`, user),
        f.get(`/v1/assets/${X}/events`, user),
      ]).then((rs) =>
        rs.map((r) => {
          expect(r.statusCode, r.body).toBe(200);
          return eventPageSchema.parse(JSON.parse(r.body));
        }),
      );

    it.each([
      ['admin', ['afterMove', 'atMove', 'beforeMove']],
      ['leadership', ['afterMove', 'atMove', 'beforeMove']],
      ['project_manager', ['beforeMove']],
      ['site_user', ['afterMove', 'atMove']],
    ])(
      '%s: the default 7-day window of both routes gives the same events',
      async (user, expected) => {
        const [list, card] = await both(user);
        expect(ids(list as EventPage)).toEqual(ids(card as EventPage));
        const names = ids(list as EventPage).map((id) =>
          Object.keys(ev).find((k) => ev[k]?.id === id),
        );
        expect(names).toEqual(expected);
        expect((list as EventPage).asOf).toMatch(/Z$/);
        expect((card as EventPage).asOf).toMatch(/Z$/);
      },
    );

    it('a user of A and B (both periods) sees both sides of the move on both routes', async () => {
      const ctx = (projectIds: string[]): AuthPrincipal => ({
        oid: 'x',
        userId: '00000000-0000-4000-8000-0000000000fe',
        access: {
          userId: '00000000-0000-4000-8000-0000000000fe',
          roles: [],
          permissions: new Set(['events.read']),
          allProjects: false,
          projectIds: new Set(projectIds),
        } as AccessContext,
      });
      const service = f.app.get(EventsService);
      for (const [projects, expected] of [
        [
          [A, B],
          ['afterMove', 'atMove', 'beforeMove'],
        ],
        [[A], ['beforeMove']],
        [[B], ['afterMove', 'atMove']],
      ] as const) {
        const auth = ctx([...projects]);
        const list = await service.list(auth, {}, { limit: 50, assetId: X });
        const card = await service.list(
          auth,
          { assetId: await service.requireAsset(auth, X) },
          { limit: 50 },
        );
        expect(ids(list)).toEqual(ids(card));
        expect(
          ids(list).map((id) => Object.keys(ev).find((k) => ev[k]?.id === id)),
          projects.join(','),
        ).toEqual(expected);
        for (const i of list.items) expect(projects as readonly string[]).toContain(i.project?.id);
      }
    });

    it('out of scope: an asset of another project is 404 on both routes, with one body', async () => {
      const list = await f.get(`/v1/events?assetId=${XB}`, 'project_manager');
      const card = await f.get(`/v1/assets/${XB}/events`, 'project_manager');
      expect(list.statusCode).toBe(404);
      expect(card.statusCode).toBe(404);
      const body = (r: { body: string }) => {
        const b = JSON.parse(r.body) as Record<string, unknown>;
        delete b['correlationId'];
        return b;
      };
      expect(body(list)).toEqual(body(card));
      expect(list.body).not.toContain(XB);
    });
  });
});
