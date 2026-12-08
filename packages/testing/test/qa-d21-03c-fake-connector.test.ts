import { describe, expect, it } from 'vitest';
import type { SourceConnector, SourceEventPage, SourceEventWindow } from '@nexus/connectors-core';
import {
  FakeConnector,
  eventPage,
  fakeEvent,
  fakeSourceError,
  scriptEvents,
} from '../src/index.js';

/** QA for D21-03c: `FakeConnector` behaves as its doc comment says (scripted windows, errors, abort, records). */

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

describe('QA FakeConnector', () => {
  it('a function script sees a copy of the window and the 1-based call number', async () => {
    const seen: [string, number][] = [];
    const c = new FakeConnector({
      events: (w, call) => {
        seen.push([w.from.toISOString(), call]);
        return [eventPage([])];
      },
    });
    const w = win(2);
    await read(c, w);
    await read(c, win(1));
    expect(seen).toEqual([
      ['2026-10-18T10:00:00.000Z', 1],
      ['2026-10-18T11:00:00.000Z', 2],
    ]);
    // Changing the caller's Date after the read does not change what was recorded.
    w.from.setTime(0);
    expect(c.eventReads[0]!.window.from.toISOString()).toBe('2026-10-18T10:00:00.000Z');
  });

  it('rules: the first matching rule with uses left answers; then the next; then one empty page', async () => {
    const a = fakeEvent({ externalId: 'a' });
    const b = fakeEvent({ externalId: 'b' });
    const c = new FakeConnector({
      events: scriptEvents([
        { match: (w) => w.from.getTime() === T0 - 2 * H, steps: [eventPage([a])], times: 1 },
        { steps: [eventPage([b])], times: 1 },
      ]),
    });
    const ids = async (w: SourceEventWindow) =>
      (await read(c, w)).flatMap((p) => p.events.map((e) => e.externalId));
    expect(await ids(win(2))).toEqual(['a']);
    expect(await ids(win(2))).toEqual(['b']); // rule 1 used up, rule 2 matches any window
    expect(await ids(win(2))).toEqual([]); // both used up: one empty page
    expect(c.eventCalls).toBe(3);
  });

  it('an error thrown before any page: one source call, no page, the read records the error name', async () => {
    const c = new FakeConnector({ events: () => fakeSourceError('forbidden') });
    await expect(read(c, win(1))).rejects.toMatchObject({
      name: 'DatomsApiError',
      authScope: 'endpoint',
    });
    expect(c.eventCalls).toBe(1);
    expect(c.eventReads[0]).toMatchObject({
      pages: 0,
      error: 'DatomsApiError',
      stoppedEarly: false,
    });
  });

  it('an aborted signal before the read: no source call, AbortError, also for an error script', async () => {
    const pages = new FakeConnector({ events: () => [eventPage([fakeEvent()])] });
    await expect(read(pages, win(1), AbortSignal.abort())).rejects.toMatchObject({
      name: 'AbortError',
    });
    expect(pages.eventCalls).toBe(0);
    const failing = new FakeConnector({ events: () => fakeSourceError('window_too_slow') });
    await expect(read(failing, win(1), AbortSignal.abort())).rejects.toMatchObject({
      name: 'AbortError',
    });
    expect(failing.eventCalls).toBe(0);
    expect(failing.eventReads[0]!.error).toBe('AbortError');
  });

  it('error shapes: 429 is not an auth error; a 504 carries no authScope; budget skip has a reason', () => {
    expect(fakeSourceError('rate_limited')).not.toHaveProperty('authScope');
    expect(fakeSourceError('window_too_slow')).not.toHaveProperty('authScope');
    expect(fakeSourceError('budget_skipped')).toMatchObject({
      name: 'BudgetSkippedError',
      reason: expect.any(String),
    });
    // Recognised by name, like the real client's errors (the worker never imports the client).
    for (const k of [
      'forbidden',
      'unauthorized',
      'rate_limited',
      'budget_skipped',
      'window_too_slow',
      'server',
    ] as const) {
      const e = fakeSourceError(k);
      expect(e).toBeInstanceOf(Error);
      expect(e.name).not.toBe('Error');
    }
    // A 403 from List Sites is endpoint-scoped too; from the bulk endpoint it is shared.
    expect(fakeSourceError('forbidden', 'sites.list')).toMatchObject({ authScope: 'endpoint' });
    expect(fakeSourceError('forbidden', 'telemetry.bulk')).toMatchObject({ authScope: 'all' });
  });

  it('pages are yielded as scripted, unchanged (totalCapped, invalid and paramsDropped pass through)', async () => {
    // Updated after the security re-check (N1): every yielded page now also carries `readTo` (the requested `to`
    // when the script gives none), like the real client.
    const p1 = eventPage([fakeEvent()], { invalid: 3, paramsDropped: 2 });
    const p2 = eventPage([], { totalCapped: true });
    const c = new FakeConnector({ events: () => [p1, p2] });
    const w = win(1);
    expect(await read(c, w)).toEqual([
      { ...p1, readTo: w.to, last: false },
      { ...p2, readTo: w.to, last: true },
    ]);
    expect(c.eventReads[0]).toMatchObject({ pages: 2, stoppedEarly: false });
  });

  // -------------------------------------------------------------------------------------------------------------
  // Re-QA after the two security rounds (2026-12-07): attempts, budget skips, maxPages and readTo.
  // -------------------------------------------------------------------------------------------------------------

  it('eventCalls adds each page attempts and each error attempts (budget_skipped 0, retry_after_skip 1)', async () => {
    const cases: [Error, number][] = [
      [fakeSourceError('budget_skipped'), 0],
      [fakeSourceError('retry_after_skip'), 1],
      [fakeSourceError('timed_out'), 1],
      [fakeSourceError('window_too_slow'), 1],
      [fakeSourceError('server'), 2],
      [fakeSourceError('rate_limited'), 2],
      [fakeSourceError('forbidden'), 1],
      [new Error('no attempts field'), 1],
    ];
    for (const [error, attempts] of cases) {
      const c = new FakeConnector({
        events: () => [eventPage([fakeEvent()], { attempts: 2 }), error],
      });
      await expect(read(c, win(1))).rejects.toBe(error);
      expect(c.eventCalls).toBe(2 + attempts);
      expect(c.eventReads[0]).toMatchObject({ pages: 1, error: error.name, stoppedEarly: false });
    }
  });

  it('budget_skipped and retry_after_skip are both BudgetSkippedError; only the attempts tell them apart', () => {
    const budget = fakeSourceError('budget_skipped');
    const retry = fakeSourceError('retry_after_skip');
    expect(budget).toMatchObject({ name: 'BudgetSkippedError', attempts: 0, reason: 'budget' });
    expect(retry).toMatchObject({ name: 'BudgetSkippedError', attempts: 1 });
    expect((retry as { reason?: string }).reason).toMatch(/Retry-After/);
    // The case's fields can be overridden (as the real client sets them per page).
    expect(fakeSourceError('server', 'events.list', { attempts: 1 })).toMatchObject({
      attempts: 1,
    });
  });

  it('maxPages: out of range is a RangeError before any read is recorded or any call counted', async () => {
    const c = new FakeConnector({ events: () => [eventPage([fakeEvent()])] });
    for (const maxPages of [0, 101, 1.5, Number.NaN]) {
      await expect(
        (async () => {
          for await (const _ of c.readEvents!(win(1), { maxPages })) void _;
        })(),
      ).rejects.toBeInstanceOf(RangeError);
    }
    expect(c.eventReads).toHaveLength(0);
    expect(c.eventCalls).toBe(0);
  });

  it('maxPages: the pages allowed are yielded, then page_cap with attempts 0 and no extra call', async () => {
    const c = new FakeConnector({
      events: () => [eventPage([fakeEvent()]), eventPage([fakeEvent()]), eventPage([fakeEvent()])],
    });
    const pages: SourceEventPage[] = [];
    const err = await (async () => {
      for await (const p of c.readEvents!(win(1), { maxPages: 2 })) pages.push(p);
    })().catch((e: unknown) => e);
    expect(pages).toHaveLength(2);
    expect(err).toMatchObject({
      name: 'DatomsEventsWalkIncompleteError',
      reason: 'page_cap',
      pagesRead: 2,
      attempts: 0,
    });
    expect(c.eventCalls).toBe(2);
    // Exactly maxPages scripted pages is a complete walk.
    const exact = new FakeConnector({ events: () => [eventPage([]), eventPage([])] });
    for await (const _ of exact.readEvents!(win(1), { maxPages: 2 })) void _;
    expect(exact.eventReads[0]!.error).toBeUndefined();
  });

  it('with no maxPages the fake caps at 100 pages, like the real client (F3)', async () => {
    const c = new FakeConnector({
      events: () => Array.from({ length: 101 }, () => eventPage([])),
    });
    const pages: SourceEventPage[] = [];
    const err = await (async () => {
      for await (const p of c.readEvents!(win(1))) pages.push(p);
    })().catch((e: unknown) => e);
    expect(pages).toHaveLength(100);
    expect(err).toMatchObject({
      name: 'DatomsEventsWalkIncompleteError',
      reason: 'page_cap',
      pagesRead: 100,
      attempts: 0,
      message: 'DATOMS events walk incomplete: page_cap',
    });
    expect(c.eventCalls).toBe(100);
    // Exactly 100 scripted pages is a complete walk.
    const exact = new FakeConnector({
      events: () => Array.from({ length: 100 }, () => eventPage([])),
    });
    expect(await read(exact, win(1))).toHaveLength(100);
  });

  it('readTo: a scripted readTo later than the requested `to` is ignored; earlier ones keep the minimum', async () => {
    const w = win(1);
    const later = new Date(w.to.getTime() + 60_000);
    const early = new Date(w.to.getTime() - 120_000);
    const mid = new Date(w.to.getTime() - 60_000);
    const c = new FakeConnector({
      events: () => [
        eventPage([], { readTo: later }),
        eventPage([], { readTo: early }),
        eventPage([], { readTo: mid }),
        eventPage([]),
      ],
    });
    const pages = await read(c, w);
    expect(pages.map((p) => p.readTo.toISOString())).toEqual([
      w.to.toISOString(),
      early.toISOString(),
      early.toISOString(),
      early.toISOString(),
    ]);
    // Each page gets its own Date: changing one does not change the next.
    pages[1]!.readTo.setTime(0);
    expect(pages[2]!.readTo.toISOString()).toBe(early.toISOString());
  });

  it('fakeEvent ids are unique, and overrides win', () => {
    const a = fakeEvent();
    const b = fakeEvent();
    expect(a.externalId).not.toBe(b.externalId);
    expect(fakeEvent({ entityType: 'site', entityExternalId: '1270' })).toMatchObject({
      entityType: 'site',
      entityExternalId: '1270',
    });
  });
});
