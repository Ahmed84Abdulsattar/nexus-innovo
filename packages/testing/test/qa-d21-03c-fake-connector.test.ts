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
    const p1 = eventPage([fakeEvent()], { invalid: 3, paramsDropped: 2 });
    const p2 = eventPage([], { totalCapped: true });
    const c = new FakeConnector({ events: () => [p1, p2] });
    expect(await read(c, win(1))).toEqual([p1, p2]);
    expect(c.eventReads[0]).toMatchObject({ pages: 2, stoppedEarly: false });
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
