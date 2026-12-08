import { describe, expect, it } from 'vitest';
import type { SourceConnector, SourceEventPage, SourceEventWindow } from '@nexus/connectors-core';
import {
  FakeConnector,
  eventPage,
  fakeEvent,
  fakeSourceError,
  scriptEvents,
  type FakeSourceErrorKind,
} from '../src/index.js';

/** D21-03c: the fake connector serves scripted event windows and errors, and honours the abort signal. */

const H = 3_600_000;
const T0 = Date.parse('2026-10-18T12:00:00.000Z');
const win = (hoursBack: number, hours = 1): SourceEventWindow => ({
  from: new Date(T0 - hoursBack * H),
  to: new Date(T0 - (hoursBack - hours) * H),
});

async function read(c: SourceConnector, w: SourceEventWindow, signal?: AbortSignal) {
  const pages: SourceEventPage[] = [];
  for await (const p of c.readEvents!(w, signal ? { signal } : {})) pages.push(p);
  return pages;
}

describe('FakeConnector: events', () => {
  it('a connector without an events script has no readEvents (an optional part of the interface)', () => {
    const c: SourceConnector = new FakeConnector();
    expect(c.readEvents).toBeUndefined();
  });

  it('serves scripted pages per window and records every read', async () => {
    const a = fakeEvent({ externalId: 'a' });
    const b = fakeEvent({ externalId: 'b', category: 'inspection' });
    const c = new FakeConnector({
      events: [
        { match: (w) => w.from.getTime() === T0 - 2 * H, steps: [eventPage([a]), eventPage([b])] },
      ],
    });
    const pages = await read(c, win(2));
    expect(pages.flatMap((p) => p.events.map((e) => e.externalId))).toEqual(['a', 'b']);
    // Another window: one empty page.
    expect(await read(c, win(1))).toEqual([{ ...eventPage([]), readTo: win(1).to, last: true }]);
    expect(c.eventReads.map((r) => [r.window.from.toISOString(), r.pages, r.stoppedEarly])).toEqual(
      [
        ['2026-10-18T10:00:00.000Z', 2, false],
        ['2026-10-18T11:00:00.000Z', 1, false],
      ],
    );
    expect(c.eventCalls).toBe(3);
  });

  it.each<[FakeSourceErrorKind, Record<string, unknown>]>([
    [
      'forbidden',
      {
        name: 'DatomsApiError',
        status: 403,
        kind: 'auth',
        authScope: 'endpoint',
        endpoint: 'events.list',
      },
    ],
    ['unauthorized', { name: 'DatomsApiError', status: 401, kind: 'auth', authScope: 'all' }],
    ['rate_limited', { name: 'DatomsApiError', status: 429, kind: 'rate_limited' }],
    [
      'budget_skipped',
      { name: 'BudgetSkippedError', waitMs: 600_000, reason: 'budget', attempts: 0 },
    ],
    [
      'retry_after_skip',
      {
        name: 'BudgetSkippedError',
        reason: 'DATOMS Retry-After above the cap',
        attempts: 1,
      },
    ],
    [
      'window_too_slow',
      { name: 'DatomsWindowTooSlowError', status: 504, endpoint: 'events.list', timedOut: false },
    ],
    [
      'timed_out',
      { name: 'DatomsWindowTooSlowError', status: 0, timedOut: true, endpoint: 'events.list' },
    ],
    ['walk_incomplete', { name: 'DatomsEventsWalkIncompleteError', reason: 'page_mismatch' }],
    ['server', { name: 'DatomsApiError', status: 502, kind: 'server' }],
  ])('throws a %s error shaped like the DATOMS client', async (kind, shape) => {
    const c = new FakeConnector({ events: () => fakeSourceError(kind) });
    const err = await read(c, win(1)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).toMatchObject(shape);
    expect(c.eventReads[0]).toMatchObject({ pages: 0, error: shape['name'] });
    expect(c.eventCalls).toBe((err as { attempts: number }).attempts);
  });

  it('eventCalls counts real attempts: a page that took 2 requests, then a retried 502', async () => {
    const c = new FakeConnector({
      events: () => [eventPage([fakeEvent()], { attempts: 2 }), fakeSourceError('server')],
    });
    await expect(read(c, win(1))).rejects.toMatchObject({ name: 'DatomsApiError', attempts: 2 });
    expect(c.eventCalls).toBe(4);
  });

  it('fakeSourceError takes the attempts, reason and pagesRead of the case', () => {
    expect(
      fakeSourceError('walk_incomplete', 'events.list', {
        reason: 'page_cap',
        pagesRead: 100,
        attempts: 0,
      }),
    ).toMatchObject({
      reason: 'page_cap',
      pagesRead: 100,
      attempts: 0,
      message: 'DATOMS events walk incomplete: page_cap',
    });
    // Without a reason the default case keeps its own message.
    expect(fakeSourceError('walk_incomplete')).toMatchObject({
      reason: 'page_mismatch',
      message: 'DATOMS events walk incomplete: page_mismatch',
    });
  });

  it('maxPages: more scripted pages than allowed is an incomplete walk (page_cap), with no extra request', async () => {
    const c = new FakeConnector({
      events: () => [eventPage([fakeEvent()]), eventPage([fakeEvent()]), eventPage([fakeEvent()])],
    });
    const seen: SourceEventPage[] = [];
    const err = await (async () => {
      for await (const p of c.readEvents!(win(1), { maxPages: 2 })) seen.push(p);
    })().catch((e: unknown) => e);
    expect(seen).toHaveLength(2);
    expect(err).toMatchObject({
      name: 'DatomsEventsWalkIncompleteError',
      reason: 'page_cap',
      pagesRead: 2,
      attempts: 0,
    });
    expect(c.eventCalls).toBe(2);
    expect(c.eventReads[0]).toMatchObject({ pages: 2, error: 'DatomsEventsWalkIncompleteError' });
  });

  it('readTo: the requested `to` by default, then the smallest scripted one so far (re-check N1)', async () => {
    const w = win(1);
    const early = new Date(w.to.getTime() - 60_000);
    const c = new FakeConnector({
      events: () => [eventPage([]), eventPage([], { readTo: early }), eventPage([])],
    });
    const pages = await read(c, w);
    expect(pages.map((p) => p.readTo.getTime())).toEqual([
      w.to.getTime(),
      early.getTime(),
      early.getTime(),
    ]);
  });

  it('startPage: the read starts at that page of the scripted window; past the end, one empty last page', async () => {
    const a = fakeEvent();
    const b = fakeEvent();
    const c = new FakeConnector({
      events: () => [eventPage([fakeEvent()]), eventPage([a]), eventPage([b])],
    });
    const seen: SourceEventPage[] = [];
    for await (const p of c.readEvents!(win(1), { startPage: 2, maxPages: 5 })) seen.push(p);
    expect(seen.map((p) => p.events)).toEqual([[a], [b]]);
    expect(seen.map((p) => p.last)).toEqual([false, true]);
    expect(c.eventReads[0]).toMatchObject({ startPage: 2, pages: 2 });
    const past: SourceEventPage[] = [];
    for await (const p of c.readEvents!(win(1), { startPage: 9 })) past.push(p);
    expect(past).toHaveLength(1);
    expect(past[0]).toMatchObject({ events: [], last: true });
    for (const startPage of [0, 101, 1.5]) {
      await expect(
        (async () => {
          for await (const _p of c.readEvents!(win(1), { startPage })) void _p;
        })(),
      ).rejects.toBeInstanceOf(RangeError);
    }
  });

  it('maxPages outside 1 to 100 is a RangeError, like the real client', async () => {
    const c = new FakeConnector({ events: () => [eventPage([])] });
    for (const maxPages of [0, 101, 1.5]) {
      await expect(
        (async () => {
          for await (const _p of c.readEvents!(win(1), { maxPages })) void _p;
        })(),
      ).rejects.toBeInstanceOf(RangeError);
    }
    expect(c.eventCalls).toBe(0);
  });

  it('a capped page ends the walk even when the caller keeps reading', async () => {
    const c = new FakeConnector({
      events: () => [eventPage([fakeEvent()], { totalCapped: true }), eventPage([fakeEvent()])],
    });
    const pages = await read(c, win(24, 24));
    expect(pages).toHaveLength(1);
    expect(c.eventCalls).toBe(1);
    expect(c.eventReads[0]).toMatchObject({ pages: 1, stoppedEarly: false });
  });

  it('a 403 from the Asset List is not endpoint-scoped (it pauses everything)', () => {
    expect(fakeSourceError('forbidden', 'assets.list')).toMatchObject({ authScope: 'all' });
  });

  it('an error after some pages: the pages come first, then the error', async () => {
    const c = new FakeConnector({
      events: () => [eventPage([fakeEvent()]), fakeSourceError('window_too_slow')],
    });
    const seen: SourceEventPage[] = [];
    const err = await (async () => {
      for await (const p of c.readEvents!(win(1))) seen.push(p);
    })().catch((e: unknown) => e);
    expect(seen).toHaveLength(1);
    expect(err).toMatchObject({ name: 'DatomsWindowTooSlowError' });
    expect(c.eventCalls).toBe(2);
  });

  it('totalCapped: the caller stops at once; the read is marked as stopped early', async () => {
    const c = new FakeConnector({
      events: scriptEvents([
        {
          steps: [eventPage([fakeEvent()], { totalCapped: true }), eventPage([fakeEvent()])],
          times: 1,
        },
      ]),
    });
    for await (const p of c.readEvents!(win(24, 24))) {
      expect(p.totalCapped).toBe(true);
      break;
    }
    expect(c.eventReads[0]).toMatchObject({ pages: 1, stoppedEarly: true });
    expect(c.eventCalls).toBe(1);
    // `times: 1` used up: the next read of any window gets an empty page.
    expect(await read(c, win(24, 24))).toEqual([
      { ...eventPage([]), readTo: win(24, 24).to, last: true },
    ]);
  });

  it('`last`: the final scripted page (or a capped one) is the last; a script may set it', async () => {
    const c = new FakeConnector({
      events: () => [eventPage([fakeEvent()]), eventPage([fakeEvent()])],
    });
    expect((await read(c, win(1))).map((p) => p.last)).toEqual([false, true]);
    const set = new FakeConnector({
      events: () => [eventPage([fakeEvent()], { last: false })],
    });
    expect((await read(set, win(1))).map((p) => p.last)).toEqual([false]);
    const beforeError = new FakeConnector({
      events: () => [eventPage([fakeEvent()]), fakeSourceError('server')],
    });
    const seen: boolean[] = [];
    await expect(
      (async () => {
        for await (const p of beforeError.readEvents!(win(1))) seen.push(p.last);
      })(),
    ).rejects.toMatchObject({ name: 'DatomsApiError' });
    expect(seen).toEqual([false]);
  });

  it('the abort signal is honoured between pages: no further page is requested', async () => {
    const ac = new AbortController();
    const c = new FakeConnector({
      events: () => [eventPage([fakeEvent()]), eventPage([fakeEvent()]), eventPage([fakeEvent()])],
    });
    const seen: SourceEventPage[] = [];
    const err = await (async () => {
      for await (const p of c.readEvents!(win(1), { signal: ac.signal })) {
        seen.push(p);
        ac.abort();
      }
    })().catch((e: unknown) => e);
    expect(seen).toHaveLength(1);
    expect(err).toMatchObject({ name: 'AbortError' });
    expect(c.eventCalls).toBe(1);
  });

  it('page counts default to zero (attempts to 1) and fakeEvent gives every required field', () => {
    const e = fakeEvent({ message: null });
    expect(e).toMatchObject({ ruleName: null, message: null, ruleParams: [] });
    expect(eventPage([e], { invalid: 2 })).toEqual({
      events: [e],
      totalCapped: false,
      invalid: 2,
      paramsDropped: 0,
      attempts: 1,
    });
  });
});

describe('FakeConnector: catalogue and readings', () => {
  it('serves the given catalogue and batches', async () => {
    const c = new FakeConnector({
      catalogue: { assets: [{ externalId: '1' }], total: 1, complete: true },
      latest: () => [{ readings: [], noData: ['1'], invalid: [] }],
    });
    expect(await c.listAssets()).toMatchObject({ total: 1, complete: true });
    const batches = [];
    for await (const b of c.readLatest({ mode: 'fleet' })) batches.push(b);
    expect(batches).toEqual([{ readings: [], noData: ['1'], invalid: [] }]);
    expect(await new FakeConnector().listAssets()).toEqual({
      assets: [],
      total: 0,
      complete: true,
    });
  });
});
