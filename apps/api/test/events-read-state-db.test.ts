import { testDatabaseAdminUrl } from '@nexus/db/testing';
import {
  eventPageSchema,
  markEventsReadResponseSchema,
  unreadCountSchema,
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
  NO_SUCH,
  R,
  createEventsFixture,
  type EventsFixture,
  type StoredEvent,
} from './helpers/events-fixture.js';

/**
 * D21-04b: GET /v1/events/unread-count, POST /v1/events/read and the unread filter (R-41; docs/06 section 3 item 11).
 * Q88 (Ahmed 2026-12-04): the bell counts `fault`, `violation` and `maintenance` only (`events.bell_categories`);
 * the list always shows every category. The tests run in order: each builds on the read state of the one before.
 */
describe.skipIf(testDatabaseAdminUrl === undefined)('events API, read state (PostgreSQL)', () => {
  let f: EventsFixture;
  const ev: Record<string, StoredEvent> = {};

  const count = async (user: string, query = ''): Promise<UnreadCount> => {
    const res = await f.get(`/v1/events/unread-count${query}`, user);
    expect(res.statusCode, res.body).toBe(200);
    return unreadCountSchema.parse(JSON.parse(res.body));
  };
  const mark = async (user: string, body: unknown): Promise<MarkEventsReadResponse> => {
    const res = await f.post('/v1/events/read', body, user);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    return markEventsReadResponseSchema.parse(JSON.parse(res.body));
  };
  const list = async (user: string, query = ''): Promise<EventPage> => {
    const res = await f.get(`/v1/events?limit=200${query}`, user);
    expect(res.statusCode, res.body).toBe(200);
    return eventPageSchema.parse(JSON.parse(res.body));
  };
  const pair = (e: StoredEvent | undefined) => ({ eventId: e?.id, occurredAt: e?.occurredAt });
  const name = (id: string): string => Object.keys(ev).find((k) => ev[k]?.id === id) ?? id;

  beforeAll(async () => {
    f = await createEventsFixture();
    const now = f.now.getTime();
    const XA = await f.addAsset({ project: A, name: 'DG A' });
    const XB = await f.addAsset({ project: B, name: 'DG B' });
    const XC = await f.addAsset({ project: C, name: 'DG C' });
    const at = (ms: number) => new Date(now - ms);
    ev['a1'] = await f.addEvent({ at: at(20 * HOUR), asset: XA, category: 'fault' });
    ev['a2'] = await f.addEvent({ at: at(2 * DAY), asset: XA, category: 'violation' });
    ev['a3'] = await f.addEvent({ at: at(20 * HOUR), asset: XA, category: 'activity' });
    ev['a4'] = await f.addEvent({ at: at(3 * DAY), project: A, category: 'maintenance' });
    ev['c1'] = await f.addEvent({ at: at(20 * HOUR), asset: XC, category: 'fault' });
    ev['b1'] = await f.addEvent({ at: at(20 * HOUR), asset: XB, category: 'fault' });
    ev['old'] = await f.addEvent({ at: at(40 * DAY), asset: XA, category: 'fault' }); // outside the 30-day window
    ev['ancient'] = await f.addEvent({ at: at(100 * DAY), asset: XA, category: 'fault' }); // no event_read partition
  }, 180_000);
  afterAll(async () => {
    await f?.close();
  });

  it('counts the visible unread events of the bell categories within 30 days, per user and per project', async () => {
    expect(await count('project_manager')).toEqual({ count: 4, capped: false }); // a1 a2 a4 c1 (not a3: activity)
    expect(await count('site_user')).toEqual({ count: 2, capped: false }); // c1 b1
    expect(await count('admin')).toEqual({ count: 5, capped: false });
    expect(await count('leadership')).toEqual({ count: 5, capped: false });
    expect(await count('project_manager', `?projectId=${A}`)).toEqual({ count: 3, capped: false });
    expect(await count('project_manager', `?projectId=${C}`)).toEqual({ count: 1, capped: false });
  });

  it('the list shows every category: unread=true includes activity events, and each item says it is unread', async () => {
    const page = await list('project_manager', '&unread=true');
    expect(page.items.map((i) => name(i.id)).sort()).toEqual(['a1', 'a2', 'a3', 'a4', 'c1']);
    expect(page.items.every((i) => i.read === false)).toBe(true);
    // unread=true is limited to events.unread_window_days even with a longer window.
    const long = await list(
      'project_manager',
      `&unread=true&from=${new Date(f.now.getTime() - 60 * DAY).toISOString()}`,
    );
    expect(long.items.map((i) => name(i.id))).not.toContain('old');
    const all = await list(
      'project_manager',
      `&from=${new Date(f.now.getTime() - 60 * DAY).toISOString()}`,
    );
    expect(all.items.map((i) => name(i.id))).toContain('old');
  });

  it('respects events.unread_window_days', async () => {
    await f.setSetting('events.unread_window_days', 1);
    try {
      expect(await count('leadership')).toEqual({ count: 3, capped: false }); // a1 c1 b1
    } finally {
      await f.setSetting('events.unread_window_days', 30);
    }
  });

  it('counts the categories of events.bell_categories; an invalid value falls back to fault, violation, maintenance', async () => {
    await f.setSetting('events.bell_categories', ['activity']);
    try {
      expect(await count('leadership')).toEqual({ count: 1, capped: false }); // a3
      await f.setSetting('events.bell_categories', 'everything');
      expect(await count('leadership')).toEqual({ count: 5, capped: false });
      await f.setSetting('events.bell_categories', []);
      expect(await count('leadership')).toEqual({ count: 5, capped: false });
    } finally {
      await f.setSetting('events.bell_categories', ['fault', 'violation', 'maintenance']);
    }
  });

  it('mark one: the count drops by one, only for that user; the list says read; marking again changes nothing', async () => {
    expect(await mark('project_manager', { items: [pair(ev['a1'])] })).toEqual({ marked: 1 });
    expect(await count('project_manager')).toEqual({ count: 3, capped: false });
    expect(await count('admin')).toEqual({ count: 5, capped: false }); // two users are independent
    const page = await list('project_manager');
    expect(page.items.find((i) => i.id === ev['a1']?.id)?.read).toBe(true);
    expect(page.items.find((i) => i.id === ev['a2']?.id)?.read).toBe(false);
    const unread = await list('project_manager', '&unread=true');
    expect(unread.items.map((i) => name(i.id))).not.toContain('a1');
    // Idempotent; the same pair twice in one body counts once.
    expect(await mark('project_manager', { items: [pair(ev['a1']), pair(ev['a1'])] })).toEqual({
      marked: 1,
    });
    expect(await count('project_manager')).toEqual({ count: 3, capped: false });
    const rows = await f.admin.query(
      `SELECT count(*)::int AS n FROM events.event_read WHERE event_id = $1`,
      [ev['a1']?.id],
    );
    expect(rows.rows[0].n).toBe(1);
  });

  it('ignores invisible, mismatched, unknown and too-old pairs silently (same answer, nothing written)', async () => {
    const before = (await f.admin.query(`SELECT count(*)::int AS n FROM events.event_read`)).rows[0]
      .n;
    // site_user cannot see A's events.
    expect(await mark('site_user', { items: [pair(ev['a2'])] })).toEqual({ marked: 0 });
    // A wrong time (one millisecond off) is not the event.
    const off = new Date(Date.parse(ev['a2']?.occurredAt as string) + 1).toISOString();
    expect(
      await mark('project_manager', { items: [{ eventId: ev['a2']?.id, occurredAt: off }] }),
    ).toEqual({
      marked: 0,
    });
    // An unknown id, and an event older than the read-state partitions (no 500).
    expect(
      await mark('project_manager', {
        items: [{ eventId: NO_SUCH, occurredAt: ev['a2']?.occurredAt }, pair(ev['ancient'])],
      }),
    ).toEqual({ marked: 0 });
    expect(
      (await f.admin.query(`SELECT count(*)::int AS n FROM events.event_read`)).rows[0].n,
    ).toBe(before);
    expect(await count('project_manager')).toEqual({ count: 3, capped: false });
    expect(await count('site_user')).toEqual({ count: 2, capped: false });
  });

  it('accepts the time with any offset, as long as it is the same instant', async () => {
    const at = new Date(Date.parse(ev['c1']?.occurredAt as string));
    const withOffset = new Date(at.getTime() + 4 * HOUR).toISOString().replace('Z', '+04:00');
    expect(
      await mark('site_user', { items: [{ eventId: ev['c1']?.id, occurredAt: withOffset }] }),
    ).toEqual({
      marked: 1,
    });
    expect(await count('site_user')).toEqual({ count: 1, capped: false });
    expect(await count('project_manager')).toEqual({ count: 3, capped: false });
  });

  it('mark all for one project moves that marker only', async () => {
    const res = await mark('project_manager', { all: true, projectId: A });
    expect(Math.abs(Date.parse(res.readBefore as string) - Date.now())).toBeLessThan(60_000);
    expect(await count('project_manager')).toEqual({ count: 1, capped: false }); // c1
    expect(await count('project_manager', `?projectId=${A}`)).toEqual({ count: 0, capped: false });
    expect(await count('site_user')).toEqual({ count: 1, capped: false });
    const page = await list('project_manager');
    expect(page.items.filter((i) => i.project?.id === A).every((i) => i.read)).toBe(true);
    expect(page.items.find((i) => i.id === ev['c1']?.id)?.read).toBe(false);
    // No per-event rows for "mark all".
    const rows = await f.admin.query(
      `SELECT count(*)::int AS n FROM events.event_read WHERE event_id = $1`,
      [ev['a2']?.id],
    );
    expect(rows.rows[0].n).toBe(0);
  });

  it('never moves a marker backwards, and clamps a future `before` to now', async () => {
    const first = await mark('project_manager', { all: true, projectId: A });
    const back = await mark('project_manager', {
      all: true,
      projectId: A,
      before: new Date(f.now.getTime() - 10 * DAY).toISOString(),
    });
    expect(back.readBefore).toBe(first.readBefore);
    const future = await mark('project_manager', { all: true, before: '2100-01-01T00:00:00Z' });
    expect(Date.parse(future.readBefore as string)).toBeLessThanOrEqual(Date.now() + 1_000);
    expect(await count('project_manager')).toEqual({ count: 0, capped: false });
    expect(await count('leadership')).toEqual({ count: 5, capped: false });
  });

  it('an event later than the marker is unread again until it is marked', async () => {
    const XA = (
      await f.admin.query<{ id: string }>(`SELECT id FROM core.asset WHERE name = 'DG A'`)
    ).rows[0]?.id;
    ev['late'] = await f.addEvent({
      at: new Date(Date.now() + 2 * 60_000),
      asset: XA,
      category: 'fault',
    });
    expect(await count('project_manager')).toEqual({ count: 1, capped: false });
    expect(await mark('project_manager', { items: [pair(ev['late'])] })).toEqual({ marked: 1 });
    expect(await count('project_manager')).toEqual({ count: 0, capped: false });
    // An event a marker already covers counts as marked, and gets no row.
    expect(await mark('project_manager', { items: [pair(ev['a2'])] })).toEqual({ marked: 1 });
    const rows = await f.admin.query(
      `SELECT count(*)::int AS n FROM events.event_read WHERE event_id = $1`,
      [ev['a2']?.id],
    );
    expect(rows.rows[0].n).toBe(0);
  });

  it('caps the count at 100 (capped: true)', async () => {
    const at = new Date(f.now.getTime() - HOUR).toISOString();
    await f.admin.query(
      `INSERT INTO events.event (occurred_at, source_system, external_id, project_id, category, title, message, payload)
       SELECT $1::timestamptz + make_interval(secs => g), 'datoms', 'cap-' || g, $2, 'fault', '', 'm', '{}'::jsonb
         FROM generate_series(1, 120) g`,
      [at, B],
    );
    expect(await count('admin')).toEqual({ count: 100, capped: true });
    expect(await count('site_user')).toEqual({ count: 100, capped: true });
    expect(await count('project_manager')).toEqual({ count: 0, capped: false });
  });

  describe('errors', () => {
    it('401 without a token and 403 for the viewer', async () => {
      expect((await f.get('/v1/events/unread-count', null)).statusCode).toBe(401);
      expect((await f.post('/v1/events/read', { all: true }, null)).statusCode).toBe(401);
      expect((await f.get('/v1/events/unread-count', 'viewer')).statusCode).toBe(403);
      expect((await f.post('/v1/events/read', { all: true }, 'viewer')).statusCode).toBe(403);
      expect(
        (
          await f.admin.query(
            `SELECT count(*)::int AS n FROM events.read_marker m JOIN access.app_user u ON u.id = m.user_id
                               WHERE u.id = $1`,
            [await f.userId('viewer')],
          )
        ).rows[0].n,
      ).toBe(0);
    });

    it('404 with one body for a project out of scope, unknown or retired (count and mark all)', async () => {
      await f.admin.query('UPDATE core.project SET retired_at = now() WHERE id = $1', [R]);
      const responses = [
        await f.get(`/v1/events/unread-count?projectId=${B}`, 'project_manager'),
        await f.get(`/v1/events/unread-count?projectId=${NO_SUCH}`, 'project_manager'),
        await f.get(`/v1/events/unread-count?projectId=${R}`, 'project_manager'),
        await f.post('/v1/events/read', { all: true, projectId: B }, 'project_manager'),
        await f.post('/v1/events/read', { all: true, projectId: NO_SUCH }, 'project_manager'),
        await f.post('/v1/events/read', { all: true, projectId: R }, 'project_manager'),
      ];
      const strip = (b: string) => {
        const body = JSON.parse(b) as Record<string, unknown>;
        delete body['correlationId'];
        return body;
      };
      for (const res of responses) expect(res.statusCode, res.body).toBe(404);
      for (const res of responses)
        expect(strip(res.body)).toEqual(strip(responses[0]?.body as string));
      const markers = await f.admin.query(
        `SELECT count(*)::int AS n FROM events.read_marker WHERE project_id = ANY($1::uuid[])`,
        [[B, NO_SUCH, R]],
      );
      expect(markers.rows[0].n).toBe(0);
    });

    it('422 for a body that is not exactly one of the two forms', async () => {
      const ok = pair(ev['a1']);
      const bad: unknown[] = [
        {},
        { items: [] },
        { items: Array.from({ length: 201 }, () => ok) },
        { items: [ok], all: true },
        { items: [ok], projectId: A },
        { items: [ok], before: '2026-01-01T00:00:00Z' },
        { all: false },
        { all: true, projectId: 'not-a-uuid' },
        { all: true, before: 'yesterday' },
        { all: true, before: '1999-01-01T00:00:00Z' },
        { all: true, userId: NO_SUCH },
        { items: [{ eventId: 'x', occurredAt: ok.occurredAt }] },
        { items: [{ eventId: ok.eventId }] },
        { items: [{ ...ok, extra: 1 }] },
      ];
      for (const body of bad) {
        const res = await f.post('/v1/events/read', body, 'project_manager');
        expect(res.statusCode, JSON.stringify(body).slice(0, 80)).toBe(422);
      }
      expect((await f.get('/v1/events/unread-count?projectId=nope', 'admin')).statusCode).toBe(422);
    });
  });
});
