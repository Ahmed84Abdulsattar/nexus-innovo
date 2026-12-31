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
  EventReadLimiter,
  MAX_EVENT_READS_PER_USER,
  MAX_EVENT_WRITES_PER_USER,
} from '../src/modules/events/event-read-limiter.js';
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
 * the list always shows every category. Q89 (Ahmed 2026-12-07): a marker covers the events Nexus had stored
 * (`received_at`), so an event DATOMS records late stays unread. The tests run in order: each builds on the read state
 * of the one before.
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
    f = await createEventsFixture({ perProjectAccess: true }); // the scope rules, ADR 0024 keeps them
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
    expect(await count('project_manager')).toEqual({ count: 4, capped: false, windowDays: 30 }); // a1 a2 a4 c1 (not a3: activity)
    expect(await count('site_user')).toEqual({ count: 2, capped: false, windowDays: 30 }); // c1 b1
    expect(await count('admin')).toEqual({ count: 5, capped: false, windowDays: 30 });
    expect(await count('leadership')).toEqual({ count: 5, capped: false, windowDays: 30 });
    expect(await count('project_manager', `?projectId=${A}`)).toEqual({
      count: 3,
      capped: false,
      windowDays: 30,
    });
    expect(await count('project_manager', `?projectId=${C}`)).toEqual({
      count: 1,
      capped: false,
      windowDays: 30,
    });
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
      expect(await count('leadership')).toEqual({ count: 3, capped: false, windowDays: 1 }); // a1 c1 b1
    } finally {
      await f.setSetting('events.unread_window_days', 30);
    }
  });

  it('returns the stored window it counted (windowDays, Q113): 60 and 120 days, and 30 when the value is invalid', async () => {
    try {
      await f.setSetting('events.unread_window_days', 60);
      // `old` (40 days ago) is inside a 60-day window; `ancient` (100 days) is not.
      expect(await count('leadership')).toEqual({ count: 6, capped: false, windowDays: 60 });
      await f.setSetting('events.unread_window_days', 120);
      // `ancient` is inside 120 days but before the asset's first period (it joined project A 60 days ago).
      expect(await count('leadership')).toEqual({ count: 6, capped: false, windowDays: 120 });
      expect(await count('project_manager', `?projectId=${A}`)).toEqual({
        count: 4, // a1 a2 a4 old
        capped: false,
        windowDays: 120,
      });
      // An invalid stored value counts with the default and says so.
      await f.setSetting('events.unread_window_days', 0);
      expect(await count('leadership')).toEqual({ count: 5, capped: false, windowDays: 30 });
    } finally {
      await f.setSetting('events.unread_window_days', 30);
    }
  });

  it('counts the categories of events.bell_categories; an invalid value falls back to fault, violation, maintenance', async () => {
    await f.setSetting('events.bell_categories', ['activity']);
    try {
      expect(await count('leadership')).toEqual({ count: 1, capped: false, windowDays: 30 }); // a3
      await f.setSetting('events.bell_categories', 'everything');
      expect(await count('leadership')).toEqual({ count: 5, capped: false, windowDays: 30 });
      await f.setSetting('events.bell_categories', []);
      expect(await count('leadership')).toEqual({ count: 5, capped: false, windowDays: 30 });
    } finally {
      await f.setSetting('events.bell_categories', ['fault', 'violation', 'maintenance']);
    }
  });

  it('mark one: the count drops by one, only for that user; the list says read; marking again changes nothing', async () => {
    expect(await mark('project_manager', { items: [pair(ev['a1'])] })).toEqual({ marked: 1 });
    expect(await count('project_manager')).toEqual({ count: 3, capped: false, windowDays: 30 });
    expect(await count('admin')).toEqual({ count: 5, capped: false, windowDays: 30 }); // two users are independent
    const page = await list('project_manager');
    expect(page.items.find((i) => i.id === ev['a1']?.id)?.read).toBe(true);
    expect(page.items.find((i) => i.id === ev['a2']?.id)?.read).toBe(false);
    const unread = await list('project_manager', '&unread=true');
    expect(unread.items.map((i) => name(i.id))).not.toContain('a1');
    // Idempotent; the same pair twice in one body counts once.
    expect(await mark('project_manager', { items: [pair(ev['a1']), pair(ev['a1'])] })).toEqual({
      marked: 1,
    });
    expect(await count('project_manager')).toEqual({ count: 3, capped: false, windowDays: 30 });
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
    expect(await count('project_manager')).toEqual({ count: 3, capped: false, windowDays: 30 });
    expect(await count('site_user')).toEqual({ count: 2, capped: false, windowDays: 30 });
  });

  it('accepts the time with any offset, as long as it is the same instant', async () => {
    const at = new Date(Date.parse(ev['c1']?.occurredAt as string));
    const withOffset = new Date(at.getTime() + 4 * HOUR).toISOString().replace('Z', '+04:00');
    expect(
      await mark('site_user', { items: [{ eventId: ev['c1']?.id, occurredAt: withOffset }] }),
    ).toEqual({
      marked: 1,
    });
    expect(await count('site_user')).toEqual({ count: 1, capped: false, windowDays: 30 });
    expect(await count('project_manager')).toEqual({ count: 3, capped: false, windowDays: 30 });
  });

  it('mark all for one project moves that marker only', async () => {
    const res = await mark('project_manager', { all: true, projectId: A });
    expect(Math.abs(Date.parse(res.readBefore as string) - Date.now())).toBeLessThan(60_000);
    expect(await count('project_manager')).toEqual({ count: 1, capped: false, windowDays: 30 }); // c1
    expect(await count('project_manager', `?projectId=${A}`)).toEqual({
      count: 0,
      capped: false,
      windowDays: 30,
    });
    expect(await count('site_user')).toEqual({ count: 1, capped: false, windowDays: 30 });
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
    expect(await count('project_manager')).toEqual({ count: 0, capped: false, windowDays: 30 });
    expect(await count('leadership')).toEqual({ count: 5, capped: false, windowDays: 30 });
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
    expect(await count('project_manager')).toEqual({ count: 1, capped: false, windowDays: 30 });
    expect(await mark('project_manager', { items: [pair(ev['late'])] })).toEqual({ marked: 1 });
    expect(await count('project_manager')).toEqual({ count: 0, capped: false, windowDays: 30 });
    // An event a marker already covers counts as marked, and gets no row.
    expect(await mark('project_manager', { items: [pair(ev['a2'])] })).toEqual({ marked: 1 });
    const rows = await f.admin.query(
      `SELECT count(*)::int AS n FROM events.event_read WHERE event_id = $1`,
      [ev['a2']?.id],
    );
    expect(rows.rows[0].n).toBe(0);
  });

  // Q89 (Ahmed 2026-12-07): a marker covers what Nexus had STORED (received_at), not what had happened (occurred_at).
  it('an event DATOMS records late (happened before the marker, stored after it) is unread (Q89)', async () => {
    const XA = (
      await f.admin.query<{ id: string }>(`SELECT id FROM core.asset WHERE name = 'DG A'`)
    ).rows[0]?.id;
    const marker = (
      await f.admin.query<{ t: Date }>(
        `SELECT read_before AS t FROM events.read_marker WHERE user_id = $1 AND project_id IS NULL`,
        [await f.userId('project_manager')],
      )
    ).rows[0]?.t as Date;
    expect(await count('project_manager')).toEqual({ count: 0, capped: false, windowDays: 30 });
    // Happened 5 hours before the marker; Nexus stores it now (the default received_at).
    ev['recordedLate'] = await f.addEvent({
      at: new Date(marker.getTime() - 5 * HOUR),
      asset: XA,
      category: 'fault',
    });
    expect(await count('project_manager')).toEqual({ count: 1, capped: false, windowDays: 30 });
    expect(await count('project_manager', `?projectId=${A}`)).toEqual({
      count: 1,
      capped: false,
      windowDays: 30,
    });
    const unread = await list('project_manager', '&unread=true');
    expect(unread.items.map((i) => name(i.id))).toEqual(['recordedLate']);
    const item = (await list('project_manager')).items.find((i) => i.id === ev['recordedLate']?.id);
    expect(item?.read).toBe(false);
    expect(Date.parse(item?.receivedAt as string)).toBeGreaterThan(marker.getTime());
    // Read one by one like any other event: it gets its own row (no marker covers it).
    expect(await mark('project_manager', { items: [pair(ev['recordedLate'])] })).toEqual({
      marked: 1,
    });
    expect(await count('project_manager')).toEqual({ count: 0, capped: false, windowDays: 30 });
    const rows = await f.admin.query(
      `SELECT count(*)::int AS n FROM events.event_read WHERE event_id = $1`,
      [ev['recordedLate']?.id],
    );
    expect(rows.rows[0].n).toBe(1);
  });

  it('"mark all read" with `before` = the list\'s asOf (120 s before the read) leaves events stored after it unread (Q89, L1)', async () => {
    const XB = (
      await f.admin.query<{ id: string }>(`SELECT id FROM core.asset WHERE name = 'DG B'`)
    ).rows[0]?.id;
    // Everything stored so far was stored more than the margin ago.
    await f.admin.query(
      `UPDATE events.event SET received_at = received_at - interval '10 minutes'`,
    );
    // Stored a minute before the list is read: listed, but inside the 120 s margin (its storing transaction could
    // have committed after the read), so "mark all read" does not cover it.
    ev['insideMargin'] = await f.addEvent({
      at: new Date(Date.now() - 2 * HOUR),
      receivedAt: new Date(Date.now() - 60_000),
      asset: XB,
      category: 'fault',
    });
    const readAt = Date.now();
    const seen = await list('leadership');
    expect(seen.items.map((i) => name(i.id))).toContain('insideMargin');
    expect(seen.asOf).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/);
    // asOf = the database's now() minus EVENTS_AS_OF_MARGIN_SECONDS (120 s).
    expect(Math.abs(readAt - 120_000 - Date.parse(seen.asOf))).toBeLessThan(30_000);
    // A window older than the unread window reads no rows, and still answers asOf.
    const empty = await list(
      'leadership',
      `&unread=true&from=${new Date(f.now.getTime() - 60 * DAY).toISOString()}&to=${new Date(f.now.getTime() - 40 * DAY).toISOString()}`,
    );
    expect(empty.items).toEqual([]);
    expect(Date.parse(empty.asOf)).toBeGreaterThanOrEqual(Date.parse(seen.asOf));
    // Stored after the list was read; it happened 3 hours ago, so it sorts among the events the user saw.
    ev['afterView'] = await f.addEvent({
      at: new Date(Date.now() - 3 * HOUR),
      receivedAt: new Date(Date.parse(seen.asOf) + 1_000),
      asset: XB,
      category: 'violation',
    });
    const res = await mark('leadership', { all: true, before: seen.asOf });
    expect(res.readBefore).toBe(seen.asOf);
    expect(await count('leadership')).toEqual({ count: 2, capped: false, windowDays: 30 });
    expect((await list('leadership', '&unread=true')).items.map((i) => name(i.id))).toEqual([
      'insideMargin',
      'afterView',
    ]);
  });

  it('a marker written before Q89 keeps a sensible meaning: what Nexus had stored by then is read', async () => {
    // A marker an hour old, as an older client left it; the user has none so far.
    const site = await f.userId('site_user');
    expect(
      (await f.admin.query(`SELECT 1 FROM events.read_marker WHERE user_id = $1`, [site])).rowCount,
    ).toBe(0);
    const XB = (
      await f.admin.query<{ id: string }>(`SELECT id FROM core.asset WHERE name = 'DG B'`)
    ).rows[0]?.id;
    const before = await count('site_user'); // b1, insideMargin and afterView (c1 was read one by one)
    expect(before).toEqual({ count: 3, capped: false, windowDays: 30 });
    await f.admin.query(
      `INSERT INTO events.read_marker (user_id, project_id, read_before) VALUES ($1, NULL, now() - interval '1 hour')`,
      [site],
    );
    const hourAgo = Date.now() - HOUR;
    ev['storedBefore'] = await f.addEvent({
      at: new Date(hourAgo - 2 * DAY),
      receivedAt: new Date(hourAgo - 10 * 60_000),
      asset: XB,
      category: 'fault',
    });
    ev['storedAfter'] = await f.addEvent({
      at: new Date(hourAgo - 2 * DAY),
      receivedAt: new Date(hourAgo + 10 * 60_000),
      asset: XB,
      category: 'fault',
    });
    // b1, insideMargin and afterView were stored after the old marker too, so they stay unread.
    expect(await count('site_user')).toEqual({ count: 4, capped: false, windowDays: 30 });
    const unread = (await list('site_user', '&unread=true')).items.map((i) => name(i.id)).sort();
    expect(unread).toEqual(['afterView', 'b1', 'insideMargin', 'storedAfter']);
    // Marking `storedBefore` one by one: a marker covers it, so it is read and gets no row.
    expect(await mark('site_user', { items: [pair(ev['storedBefore'])] })).toEqual({ marked: 1 });
    const rows = await f.admin.query(
      `SELECT count(*)::int AS n FROM events.event_read WHERE event_id = $1`,
      [ev['storedBefore']?.id],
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
    expect(await count('admin')).toEqual({ count: 100, capped: true, windowDays: 30 });
    expect(await count('site_user')).toEqual({ count: 100, capped: true, windowDays: 30 });
    expect(await count('project_manager')).toEqual({ count: 0, capped: false, windowDays: 30 });
  });

  describe('errors', () => {
    /** The user's markers and per-event rows, to show a refused write changed nothing. */
    const readState = async (userId: string) => ({
      markers: (
        await f.admin.query(
          `SELECT project_id, read_before::text FROM events.read_marker WHERE user_id = $1 ORDER BY project_id NULLS FIRST`,
          [userId],
        )
      ).rows,
      reads: (
        await f.admin.query(`SELECT count(*)::int AS n FROM events.event_read WHERE user_id = $1`, [
          userId,
        ])
      ).rows[0].n,
    });

    it('L5: a fifth concurrent event read of one user is 429 with Retry-After; other users are not affected', async () => {
      const limiter = f.app.get(EventReadLimiter);
      const pm = await f.userId('project_manager');
      // Re-check Low-2: the web alone makes 3 at once (bell + project and asset recent events), so 4 must pass.
      expect(MAX_EVENT_READS_PER_USER).toBe(4);
      let release: () => void = () => undefined;
      const held = new Promise<void>((resolve) => (release = resolve));
      const running = Array.from({ length: 3 }, () => limiter.run(pm, () => held));
      try {
        // The fourth read still runs.
        expect((await f.get('/v1/events/unread-count', 'project_manager')).statusCode).toBe(200);
        running.push(limiter.run(pm, () => held));
        // A write has its own counter, so the reads never block it.
        await expect(limiter.write(pm, () => Promise.resolve('written'))).resolves.toBe('written');
        for (const url of [
          '/v1/events',
          '/v1/events/unread-count',
          `/v1/assets/${(await f.admin.query<{ id: string }>(`SELECT id FROM core.asset WHERE name = 'DG A'`)).rows[0]?.id}/events`,
        ]) {
          const res = await f.get(url, 'project_manager');
          expect(res.statusCode, url).toBe(429);
          expect(res.headers['retry-after']).toBe('2');
          expect(res.headers['content-type']).toMatch(/application\/problem\+json/);
        }
        expect((await f.get('/v1/events/unread-count', 'admin')).statusCode).toBe(200);
      } finally {
        release();
        await Promise.all(running);
      }
      expect(limiter.running(pm)).toBe(0);
      expect((await f.get('/v1/events/unread-count', 'project_manager')).statusCode).toBe(200);
    });

    it('Nit-1: a third concurrent POST /events/read of one user is 429 with Retry-After and changes nothing', async () => {
      const limiter = f.app.get(EventReadLimiter);
      const pm = await f.userId('project_manager');
      expect(MAX_EVENT_WRITES_PER_USER).toBe(2);
      let release: () => void = () => undefined;
      const held = new Promise<void>((resolve) => (release = resolve));
      const running = [limiter.write(pm, () => held), limiter.write(pm, () => held)];
      const before = await readState(pm);
      try {
        for (const body of [{ all: true }, { items: [pair(ev['a1'])] }]) {
          const res = await f.post('/v1/events/read', body, 'project_manager');
          expect(res.statusCode, res.body).toBe(429);
          expect(res.headers['retry-after']).toBe('2');
          expect(res.headers['content-type']).toMatch(/application\/problem\+json/);
        }
        // Reads have their own counter; other users are not affected.
        expect((await f.get('/v1/events/unread-count', 'project_manager')).statusCode).toBe(200);
        expect((await f.post('/v1/events/read', { all: true }, 'admin')).statusCode).toBe(200);
        expect(await readState(pm)).toEqual(before);
      } finally {
        release();
        await Promise.all(running);
      }
      expect(limiter.writing(pm)).toBe(0);
    });

    it('L5: a read the database cancels at the statement timeout (57014) is 503 with Retry-After, never 500', async () => {
      // The API's settings read waits for this lock until the pool's 5 s statement_timeout cancels it.
      await f.admin.query('BEGIN');
      try {
        await f.admin.query('LOCK TABLE core.setting IN ACCESS EXCLUSIVE MODE');
        const res = await f.get('/v1/events/unread-count', 'project_manager');
        expect(res.statusCode, res.body).toBe(503);
        expect(res.headers['retry-after']).toBe('10');
        expect(JSON.parse(res.body)).toMatchObject({
          status: 503,
          detail: 'The data is busy. Try again shortly.',
        });
      } finally {
        await f.admin.query('ROLLBACK');
      }
      expect(f.app.get(EventReadLimiter).running(await f.userId('project_manager'))).toBe(0);
    }, 30_000);

    it('Nit-1: a POST /events/read the database cancels at the statement timeout (57014) is the same 503, never 500', async () => {
      const pm = await f.userId('project_manager');
      const before = await readState(pm);
      // "Mark all read" writes events.read_marker; it waits for this lock until the 5 s statement_timeout.
      await f.admin.query('BEGIN');
      try {
        await f.admin.query('LOCK TABLE events.read_marker IN ACCESS EXCLUSIVE MODE');
        const res = await f.post('/v1/events/read', { all: true }, 'project_manager');
        expect(res.statusCode, res.body).toBe(503);
        expect(res.headers['retry-after']).toBe('10');
        expect(res.headers['content-type']).toMatch(/application\/problem\+json/);
        expect(JSON.parse(res.body)).toMatchObject({
          status: 503,
          detail: 'The data is busy. Try again shortly.',
        });
      } finally {
        await f.admin.query('ROLLBACK');
      }
      expect(f.app.get(EventReadLimiter).writing(pm)).toBe(0);
      expect(await readState(pm)).toEqual(before);
    }, 30_000);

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

/**
 * P2-EVENTS-READ review Low 1: the exact edges of the two conditions `event-scope.ts` rewrote (docs/06 section 6,
 * "Weak shape 3"), on a fresh database so nothing else is unread: a project marker covers `received_at <= read_before`
 * (`>=` in the NOT EXISTS, never `>`), and the read-row test repeats the window on `r.occurred_at` without losing an
 * event that lies exactly on `from`.
 */
describe.skipIf(testDatabaseAdminUrl === undefined)(
  'events API, read-state edges (PostgreSQL)',
  () => {
    let f: EventsFixture;
    const user = 'project_manager';

    beforeAll(async () => {
      f = await createEventsFixture(); // ADR 0024: every signed-in user sees every project
    }, 180_000);
    afterAll(async () => {
      await f?.close();
    });

    const unreadIds = async (query: string): Promise<{ id: string; read: boolean }[]> => {
      const res = await f.get(`/v1/events?limit=200&unread=true${query}`, user);
      expect(res.statusCode, res.body).toBe(200);
      return eventPageSchema
        .parse(JSON.parse(res.body))
        .items.map((i) => ({ id: i.id, read: i.read }));
    };
    const count = async (query = ''): Promise<UnreadCount> => {
      const res = await f.get(`/v1/events/unread-count${query}`, user);
      expect(res.statusCode, res.body).toBe(200);
      return unreadCountSchema.parse(JSON.parse(res.body));
    };

    it('a project marker at T covers an event stored at exactly T, not one stored 1 ms later', async () => {
      const asset = await f.addAsset({ project: A, name: 'DG edge A' });
      const t = new Date(f.now.getTime() - 2 * HOUR); // whole milliseconds
      const at = new Date(f.now.getTime() - 3 * HOUR);
      const e = await f.addEvent({ at, receivedAt: t, asset, category: 'fault' });
      const e2 = await f.addEvent({
        at,
        receivedAt: new Date(t.getTime() + 1),
        asset,
        category: 'fault',
      });
      const res = await f.post(
        '/v1/events/read',
        { all: true, projectId: A, before: t.toISOString() },
        user,
      );
      expect(res.statusCode, res.body).toBe(200);
      expect(markEventsReadResponseSchema.parse(JSON.parse(res.body)).readBefore).toBe(
        t.toISOString().replace('Z', '000Z'),
      );
      // Without a project filter no received_at floor applies (other projects have no marker): only the NOT EXISTS.
      expect(await unreadIds('')).toEqual([{ id: e2.id, read: false }]);
      expect(await unreadIds(`&projectId=${A}`)).toEqual([{ id: e2.id, read: false }]);
      const all = await f.get(`/v1/events?limit=200&projectId=${A}`, user);
      const items = eventPageSchema.parse(JSON.parse(all.body)).items;
      expect(items.find((i) => i.id === e.id)?.read).toBe(true);
      expect(items.find((i) => i.id === e2.id)?.read).toBe(false);
      expect(await count(`?projectId=${A}`)).toEqual({ count: 1, capped: false, windowDays: 30 });
      expect(await count()).toEqual({ count: 1, capped: false, windowDays: 30 });
    });

    it('an event read one by one at exactly `from` stays read in a window of 1 ms; an unread one at the same time shows', async () => {
      const asset = await f.addAsset({ project: B, name: 'DG edge B' });
      const o = new Date(f.now.getTime() - 5 * HOUR); // whole milliseconds
      const e = await f.addEvent({ at: o, asset, category: 'fault' });
      const window = `&from=${o.toISOString()}&to=${new Date(o.getTime() + 1).toISOString()}`;
      const marked = await f.post(
        '/v1/events/read',
        { items: [{ eventId: e.id, occurredAt: e.occurredAt }] },
        user,
      );
      expect(marked.statusCode, marked.body).toBe(200);
      expect(markEventsReadResponseSchema.parse(JSON.parse(marked.body)).marked).toBe(1);
      expect(await unreadIds(window)).toEqual([]);
      // Control: an unread event at the same instant is listed, so the empty list above is the read row, not the window.
      const e1 = await f.addEvent({ at: o, asset, category: 'fault' });
      expect(await unreadIds(window)).toEqual([{ id: e1.id, read: false }]);
    });
  },
);
