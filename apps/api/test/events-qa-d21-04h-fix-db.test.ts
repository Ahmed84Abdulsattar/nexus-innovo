import { testDatabaseAdminUrl } from '@nexus/db/testing';
import {
  EVENTS_AS_OF_MARGIN_SECONDS,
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
  EventReadLimiter,
  MAX_EVENT_READS_PER_USER,
  MAX_EVENT_WRITES_PER_USER,
} from '../src/modules/events/event-read-limiter.js';
import {
  A,
  C,
  DAY,
  HOUR,
  createEventsFixture,
  type EventsFixture,
} from './helpers/events-fixture.js';

/**
 * D21-04h QA re-check of the security fixes (fffa46f):
 * - L1: `asOf` is the read time minus EVENTS_AS_OF_MARGIN_SECONDS. The web's "Mark all read" moves the marker to asOf,
 *   then posts the shown unread events the marker does not cover one by one (`markSeen`). Replayed here against the
 *   real API: afterwards nothing shown is unread, and an event stored after the list was read stays unread.
 * - L3: "Mark these read" posts only `items`: such posts never create or move a marker.
 * - L5 and its re-check (a500715): the three reads share a per-user limit (4) and `POST /events/read` has its own (2);
 *   one full limit never blocks the other.
 */
describe.skipIf(testDatabaseAdminUrl === undefined)(
  'D21-04h QA: security fixes (PostgreSQL)',
  () => {
    let f: EventsFixture;
    let XA = '';
    let XC = '';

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
    const list = async (user: string, query = ''): Promise<EventPage> => {
      const res = await f.get(`/v1/events?limit=200${query}`, user);
      expect(res.statusCode, res.body).toBe(200);
      return eventPageSchema.parse(JSON.parse(res.body));
    };
    const markers = async (user: string) =>
      (
        await f.admin.query<{ project_id: string | null; t: string }>(
          `SELECT project_id, read_before::text AS t FROM events.read_marker WHERE user_id = $1 ORDER BY project_id`,
          [await f.userId(user)],
        )
      ).rows;
    /** The web's markSeen (apps/web/src/api/queries/useEvents.ts), step by step, against the real API. */
    const markSeen = async (user: string, page: EventPage, projectId?: string) => {
      const moved = await mark(user, {
        all: true,
        ...(projectId ? { projectId } : {}),
        before: page.asOf,
      });
      const readBefore = moved.readBefore as string;
      const todo = page.items.filter(
        (e: EventItem) =>
          !e.read && !(e.receivedAt <= readBefore && (!projectId || e.project?.id === projectId)),
      );
      if (todo.length > 0) {
        await mark(user, { items: todo.map((e) => ({ eventId: e.id, occurredAt: e.occurredAt })) });
      }
      return { readBefore, oneByOne: todo.map((e) => e.id) };
    };

    beforeAll(async () => {
      f = await createEventsFixture();
      XA = await f.addAsset({ project: A, name: 'QA-fix A' });
      XC = await f.addAsset({ project: C, name: 'QA-fix C' });
    }, 180_000);
    afterAll(async () => {
      await f?.close();
    });

    it('L1: after "Mark all read" nothing shown stays unread; the margin events were marked one by one', async () => {
      const now = Date.now();
      const old = await f.addEvent({
        at: new Date(now - DAY),
        receivedAt: new Date(now - HOUR),
        asset: XA,
      });
      // Stored 30 s and 90 s ago: inside the 120 s margin, shown on the list.
      const margin1 = await f.addEvent({
        at: new Date(now - 2 * HOUR), // DATOMS recorded it late too
        receivedAt: new Date(now - 30_000),
        asset: XA,
      });
      const margin2 = await f.addEvent({
        at: new Date(now - 10 * 60_000),
        receivedAt: new Date(now - 90_000),
        asset: XC,
      });
      const page = await list('project_manager');
      expect(Date.parse(page.asOf)).toBeLessThanOrEqual(
        Date.now() - EVENTS_AS_OF_MARGIN_SECONDS * 1000,
      );
      expect(page.items.map((i) => i.id).sort()).toEqual([old.id, margin1.id, margin2.id].sort());
      const { readBefore, oneByOne } = await markSeen('project_manager', page);
      expect(readBefore).toBe(page.asOf);
      expect(oneByOne.sort()).toEqual([margin1.id, margin2.id].sort());
      expect(await count('project_manager')).toEqual({ count: 0, capped: false, windowDays: 30 });
      expect((await list('project_manager', '&unread=true')).items).toEqual([]);
      // Stored after the list was read (and after the marker): unread, as Q89 wants.
      const later = await f.addEvent({ at: new Date(now - 3 * HOUR), asset: XA });
      expect((await list('project_manager', '&unread=true')).items.map((i) => i.id)).toEqual([
        later.id,
      ]);
      expect(await count('project_manager')).toEqual({ count: 1, capped: false, windowDays: 30 });
    });

    it('L1 with a project list: only that project is covered; its margin events are marked one by one', async () => {
      const now = Date.now();
      const inA = await f.addEvent({
        at: new Date(now - HOUR),
        receivedAt: new Date(now - 20_000),
        asset: XA,
      });
      const inC = await f.addEvent({
        at: new Date(now - HOUR),
        receivedAt: new Date(now - 20_000),
        asset: XC,
      });
      const page = await list('site_user', `&projectId=${C}`);
      expect(page.items.map((i) => i.id)).toContain(inC.id);
      const { oneByOne } = await markSeen('site_user', page, C);
      expect(oneByOne).toContain(inC.id);
      expect(await count('site_user', `?projectId=${C}`)).toEqual({
        count: 0,
        capped: false,
        windowDays: 30,
      });
      // The project manager's own state is untouched by the site user, and A was never part of the site user's list.
      const pmUnread = (await list('project_manager', '&unread=true')).items.map((i) => i.id);
      expect(pmUnread).toContain(inA.id);
      expect(pmUnread).toContain(inC.id);
    });

    it('L3: posting `items` only ("Mark these read") never creates or moves a marker', async () => {
      const before = await markers('leadership');
      expect(before).toEqual([]);
      const page = await list('leadership', `&assetId=${XA}`);
      const unread = page.items.filter((i) => !i.read);
      expect(unread.length).toBeGreaterThan(0);
      for (let k = 0; k < unread.length; k += 200) {
        await mark('leadership', {
          items: unread.slice(k, k + 200).map((e) => ({ eventId: e.id, occurredAt: e.occurredAt })),
        });
      }
      expect(await markers('leadership')).toEqual([]);
      // The asset's events are read; the other project's events are still unread (no marker covered them).
      expect((await list('leadership', `&assetId=${XA}&unread=true`)).items).toEqual([]);
      expect(
        (await list('leadership', `&projectId=${C}&unread=true`)).items.length,
      ).toBeGreaterThan(0);
      // With an existing marker, items posts leave its value alone.
      await mark('leadership', {
        all: true,
        projectId: C,
        before: new Date(Date.now() - DAY).toISOString(),
      });
      const set = await markers('leadership');
      await mark('leadership', {
        items: page.items.map((e) => ({ eventId: e.id, occurredAt: e.occurredAt })),
      });
      expect(await markers('leadership')).toEqual(set);
    });

    it('L5 (a500715): reads and writes have separate per-user limits; a full read limit never blocks a write', async () => {
      const limiter = f.app.get(EventReadLimiter);
      const id = await f.userId('admin');
      let release: () => void = () => undefined;
      const held = new Promise<void>((resolve) => (release = resolve));
      const reads = Array.from({ length: MAX_EVENT_READS_PER_USER }, () =>
        limiter.run(id, () => held),
      );
      try {
        const refused = await f.get('/v1/events', 'admin');
        expect(refused.statusCode).toBe(429);
        expect(refused.headers['retry-after']).toBe('2');
        const res = await f.post('/v1/events/read', { all: true }, 'admin');
        expect(res.statusCode, res.body).toBe(200);
      } finally {
        release();
        await Promise.all(reads);
      }
      expect(limiter.running(id)).toBe(0);
    });

    it('L5 (a500715): a full write limit refuses POST /events/read with 429 but never blocks a read', async () => {
      const limiter = f.app.get(EventReadLimiter);
      const id = await f.userId('admin');
      let release: () => void = () => undefined;
      const held = new Promise<void>((resolve) => (release = resolve));
      const writes = Array.from({ length: MAX_EVENT_WRITES_PER_USER }, () =>
        limiter.write(id, () => held),
      );
      try {
        const refused = await f.post('/v1/events/read', { all: true }, 'admin');
        expect(refused.statusCode).toBe(429);
        expect(refused.headers['retry-after']).toBe('2');
        expect(refused.headers['content-type']).toMatch(/application\/problem\+json/);
        expect((await f.get('/v1/events/unread-count', 'admin')).statusCode).toBe(200);
        // Another user is not affected.
        expect((await f.post('/v1/events/read', { all: true }, 'leadership')).statusCode).toBe(200);
      } finally {
        release();
        await Promise.all(writes);
      }
      expect(limiter.writing(id)).toBe(0);
      expect((await f.post('/v1/events/read', { all: true }, 'admin')).statusCode).toBe(200);
    });
  },
);
