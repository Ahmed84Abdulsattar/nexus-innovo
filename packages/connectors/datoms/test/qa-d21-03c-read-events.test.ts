import { describe, expect, it } from 'vitest';
import type { SourceEventPage, SourceEventWindow } from '@nexus/connectors-core';
import type { DatomsApi, MappedEventsPage } from '@nexus/datoms-client';
import { DatomsConnector } from '../src/index.js';

/** QA for D21-03c: `DatomsConnector.readEvents` passes the window and signal through to `DatomsApi.listEvents`. */

const WINDOW: SourceEventWindow = {
  from: new Date('2026-10-18T00:00:00.000Z'),
  to: new Date('2026-10-18T12:00:00.000Z'),
};

function mappedPage(id: string, extra: Partial<MappedEventsPage> = {}): MappedEventsPage {
  return {
    events: [
      {
        externalId: id,
        occurredAt: new Date('2026-10-18T11:00:00.000Z'),
        ruleName: null,
        message: '',
        ruleParams: [],
      },
    ],
    totalCapped: false,
    invalid: 1,
    paramsDropped: 2,
    pagination: { total: 2, page: 1, limit: 1000, totalPages: 2, totalCapped: false },
    window: { from: WINDOW.from, to: WINDOW.to },
    windowUnreadable: false,
    ...extra,
  };
}

function stubApi(pages: MappedEventsPage[] | Error) {
  const calls: { window: unknown; options: unknown }[] = [];
  const api = {
    async *listEvents(window: unknown, options: unknown) {
      calls.push({ window, options });
      if (pages instanceof Error) throw pages;
      for (const p of pages) yield p;
    },
  } as unknown as DatomsApi;
  return { api, calls };
}

async function readAll(c: DatomsConnector, signal?: AbortSignal): Promise<SourceEventPage[]> {
  const out: SourceEventPage[] = [];
  for await (const p of c.readEvents(WINDOW, signal ? { signal } : {})) out.push(p);
  return out;
}

describe('QA DatomsConnector.readEvents', () => {
  it('passes the window through unchanged (same instants, no rounding or shifting) and the signal', async () => {
    const { api, calls } = stubApi([mappedPage('a')]);
    const ac = new AbortController();
    await readAll(new DatomsConnector(api), ac.signal);
    expect(calls).toHaveLength(1);
    const w = calls[0]!.window as SourceEventWindow;
    expect(w.from.getTime()).toBe(WINDOW.from.getTime());
    expect(w.to.getTime()).toBe(WINDOW.to.getTime());
    expect((calls[0]!.options as { signal?: AbortSignal }).signal).toBe(ac.signal);
  });

  it('without a signal it passes no signal key at all', async () => {
    const { api, calls } = stubApi([mappedPage('a')]);
    await readAll(new DatomsConnector(api));
    expect(calls[0]!.options).toEqual({});
  });

  it('yields only the SourceEventPage fields: no DATOMS pagination or window echo leaks out', async () => {
    // Updated after the security review: `attempts` (M1) and `readTo` (re-check N1) are now part of
    // SourceEventPage and pass through unchanged; `pagination` and the `window` echo still do not.
    const readTo1 = new Date('2026-10-18T11:58:00.000Z');
    const readTo2 = new Date('2026-10-18T11:57:00.000Z');
    const { api } = stubApi([
      { ...mappedPage('a'), attempts: 1, readTo: readTo1 } as MappedEventsPage,
      {
        ...mappedPage('b', { totalCapped: true }),
        attempts: 2,
        readTo: readTo2,
      } as MappedEventsPage,
    ]);
    const pages = await readAll(new DatomsConnector(api));
    expect(pages).toHaveLength(2);
    for (const p of pages) {
      expect(Object.keys(p).sort()).toEqual([
        'attempts',
        'events',
        'invalid',
        'last',
        'paramsDropped',
        'readTo',
        'totalCapped',
      ]);
    }
    expect(
      pages.map((p) => [
        p.events[0]!.externalId,
        p.totalCapped,
        p.invalid,
        p.paramsDropped,
        p.attempts,
        p.readTo.toISOString(),
      ]),
    ).toEqual([
      ['a', false, 1, 2, 1, readTo1.toISOString()],
      ['b', true, 1, 2, 2, readTo2.toISOString()],
    ]);
  });

  it('maxPages passes through when given, and is left out when not', async () => {
    const { api, calls } = stubApi([mappedPage('a')]);
    const c = new DatomsConnector(api);
    for await (const _ of c.readEvents(WINDOW, { maxPages: 7 })) void _;
    for await (const _ of c.readEvents(WINDOW)) void _;
    expect(calls[0]!.options).toEqual({ maxPages: 7 });
    expect(calls[1]!.options).toEqual({});
  });

  it('errors keep their attempts and reason (the job counts calls and decides by reason)', async () => {
    const boom = Object.assign(new Error('x'), {
      name: 'DatomsEventsWalkIncompleteError',
      reason: 'pages_short',
      pagesRead: 3,
      attempts: 2,
    });
    const { api } = stubApi(boom);
    const err = await readAll(new DatomsConnector(api)).catch((e: unknown) => e);
    expect(err).toBe(boom);
    expect(err).toMatchObject({ reason: 'pages_short', pagesRead: 3, attempts: 2 });
  });

  it('an error from the client is the same object (name and fields intact)', async () => {
    const boom = Object.assign(new Error('x'), { name: 'DatomsWindowTooSlowError', status: 504 });
    const { api } = stubApi(boom);
    await expect(readAll(new DatomsConnector(api))).rejects.toBe(boom);
  });

  it('stopping early returns the client generator too (no further page is pulled)', async () => {
    let pulled = 0;
    const api = {
      async *listEvents() {
        for (let i = 0; i < 5; i++) {
          pulled++;
          yield mappedPage(`e${i}`);
        }
      },
    } as unknown as DatomsApi;
    const pages = new DatomsConnector(api).readEvents(WINDOW)[Symbol.asyncIterator]();
    await pages.next();
    await pages.return?.(undefined);
    expect(pulled).toBe(1);
  });
});
