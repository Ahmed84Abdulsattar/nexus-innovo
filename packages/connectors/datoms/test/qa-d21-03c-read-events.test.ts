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
    const { api } = stubApi([mappedPage('a'), mappedPage('b', { totalCapped: true })]);
    const pages = await readAll(new DatomsConnector(api));
    expect(pages).toHaveLength(2);
    for (const p of pages) {
      expect(Object.keys(p).sort()).toEqual(['events', 'invalid', 'paramsDropped', 'totalCapped']);
    }
    expect(
      pages.map((p) => [p.events[0]!.externalId, p.totalCapped, p.invalid, p.paramsDropped]),
    ).toEqual([
      ['a', false, 1, 2],
      ['b', true, 1, 2],
    ]);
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
