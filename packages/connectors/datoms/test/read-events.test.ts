import { Socket } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  SOURCE_EVENT_ENTITY_ASSET,
  SOURCE_EVENT_ENTITY_SITE,
  type SourceConnector,
  type SourceEventPage,
  type SourceEventWindow,
} from '@nexus/connectors-core';
import {
  BudgetTracker,
  DatomsApi,
  DatomsClient,
  InMemoryPageSizeStore,
  createDatomsConfig,
} from '@nexus/datoms-client';
import { DatomsConnector, createDatomsConnector } from '../src/index.js';

/**
 * D21-03c: `SourceConnector.readEvents` on the DATOMS connector. The worker reads events through the interface only
 * (it never imports the client); errors pass through unchanged; the abort signal stops the walk between pages.
 */

const T0 = Date.parse('2026-10-18T12:00:00.000Z');
const WINDOW: SourceEventWindow = {
  from: new Date('2026-10-18T00:00:00.000Z'),
  to: new Date('2026-10-18T12:00:00.000Z'),
};

async function readAll(c: SourceConnector, w = WINDOW, signal?: AbortSignal) {
  const pages: SourceEventPage[] = [];
  for await (const p of c.readEvents!(w, signal ? { signal } : {})) pages.push(p);
  return pages;
}

/** A connector over a fake fetch (the client and its budget as in production). */
function connectorWith(handler: (page: number) => { status?: number; body: unknown }) {
  const config = createDatomsConfig(
    { baseUrl: 'https://datoms.test/v4', orgId: '20283', token: 'TEST-TOKEN', live: true },
    { extraAllowedHosts: ['datoms.test'] },
  );
  const paths: string[] = [];
  const fetchImpl = (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    paths.push(url.pathname + url.search);
    const r = handler(Number(url.searchParams.get('page')));
    return new Response(JSON.stringify(r.body), {
      status: r.status ?? 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
  const api = new DatomsApi({
    client: new DatomsClient(config, fetchImpl),
    budget: new BudgetTracker({ fleetSize: 500, maxShare: 1, maxShareCeiling: 1, now: () => T0 }),
    pageSizes: new InMemoryPageSizeStore(),
    now: () => T0,
    sleep: () => Promise.resolve(),
    retry: { random: () => 0.5 },
  });
  const connector: SourceConnector = new DatomsConnector(api);
  return { connector, paths };
}

const listPage = (page: number, totalPages: number, ids: string[]) => ({
  body: {
    success: true,
    data: ids.map((id) => ({
      id,
      category: 'fault',
      trigger_type: 'violation',
      entity_type: 'asset',
      entity_id: '43512',
      generated_at: '2026-10-18T11:00:00.000Z',
      recorded_at: '2026-10-18T11:00:01.000Z',
      rule_template_name: null,
      message: '',
      rule_params: [],
    })),
    pagination: {
      page,
      limit: 1000,
      total: totalPages,
      total_pages: totalPages,
      total_capped: false,
    },
  },
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('DatomsConnector.readEvents', () => {
  it('fixture mode: the factory serves the synthetic events through the interface, with no network at all', async () => {
    const connect = vi.spyOn(Socket.prototype, 'connect');
    vi.stubGlobal('fetch', () => {
      throw new Error('no network in fixture mode');
    });
    const { connector, mode } = createDatomsConnector({
      env: { DATOMS_LIVE: 'false' },
      maxShare: 1,
      maxShareCeiling: 1,
    });
    expect(mode).toBe('fixtures');
    expect(typeof connector.readEvents).toBe('function');
    const pages = await readAll(connector);
    expect(pages).toHaveLength(2);
    const events = pages.flatMap((p) => p.events);
    expect(events).toHaveLength(16);
    expect(pages.reduce((n, p) => n + p.paramsDropped, 0)).toBe(1);
    expect(pages.every((p) => p.totalCapped === false && p.invalid === 0)).toBe(true);
    // Nexus names only, values as reported.
    expect(events[0]).toEqual({
      externalId: '8412093',
      occurredAt: new Date('2026-10-18T11:53:20.000Z'),
      recordedAt: new Date('2026-10-18T11:53:24.000Z'),
      category: 'violation',
      triggerType: 'violation',
      entityType: SOURCE_EVENT_ENTITY_ASSET,
      entityExternalId: '43510',
      ruleName: 'Temperature Greater Than Threshold L1',
      message: 'Chamber 1 Temperature Greater Than Threshold L1 for more than 5 Minutes',
      ruleParams: [{ param: 'temp', value: 4.8, operator: 'gt', threshold: 4, unit: '°C' }],
    });
    expect(events.some((e) => e.entityType === SOURCE_EVENT_ENTITY_SITE)).toBe(true);
    expect(connect).not.toHaveBeenCalled();
  });

  it('fixture mode: other event files through the `fixtures` option (capped, 403)', async () => {
    const capped = createDatomsConnector({
      env: {},
      maxShare: 1,
      maxShareCeiling: 1,
      fixtures: { eventPages: ['events-list-capped.json'] },
    }).connector;
    expect((await readAll(capped))[0]!.totalCapped).toBe(true);
    const refused = createDatomsConnector({
      env: {},
      maxShare: 1,
      maxShareCeiling: 1,
      fixtures: { eventPages: ['events-403.json'] },
    }).connector;
    await expect(readAll(refused)).rejects.toMatchObject({
      name: 'DatomsApiError',
      kind: 'auth',
      authScope: 'endpoint',
      endpoint: 'events.list',
    });
  });

  it('reads every page of the window with the same fixed window', async () => {
    const { connector, paths } = connectorWith((p) => listPage(p, 3, [`e${p}`]));
    const pages = await readAll(connector);
    expect(pages.map((p) => p.events[0]!.externalId)).toEqual(['e1', 'e2', 'e3']);
    expect(paths).toHaveLength(3);
    expect(new Set(paths.map((p) => new URL(`https://x${p}`).searchParams.get('to'))).size).toBe(1);
  });

  it('errors pass through unchanged: 504, 403 and 401 keep their name and fields', async () => {
    const slow = connectorWith(() => ({ status: 504, body: {} }));
    await expect(readAll(slow.connector)).rejects.toMatchObject({
      name: 'DatomsWindowTooSlowError',
      status: 504,
    });
    expect(slow.paths).toHaveLength(1); // not retried
    const forbidden = connectorWith(() => ({ status: 403, body: {} }));
    await expect(readAll(forbidden.connector)).rejects.toMatchObject({
      name: 'DatomsApiError',
      authScope: 'endpoint',
    });
    const unauthorized = connectorWith(() => ({ status: 401, body: {} }));
    await expect(readAll(unauthorized.connector)).rejects.toMatchObject({
      name: 'DatomsApiError',
      authScope: 'all',
    });
    const bad = connectorWith(() => listPage(1, 1, []));
    await expect(
      readAll(bad.connector, { from: new Date(T0), to: new Date(T0 - 1) }),
    ).rejects.toMatchObject({ name: 'DatomsEventsWindowError' });
    expect(bad.paths).toHaveLength(0);
  });

  it('each page reports the HTTP requests it took (a 503 then a 200 is 2 attempts)', async () => {
    let first = true;
    const { connector, paths } = connectorWith((p) => {
      if (p === 2 && first) {
        first = false;
        return { status: 503, body: {} };
      }
      return listPage(p, 2, [`e${p}`]);
    });
    const pages = await readAll(connector);
    expect(pages.map((p) => p.attempts)).toEqual([1, 2]);
    // No window echo: readTo is the requested `to`.
    expect(pages.map((p) => p.readTo)).toEqual([WINDOW.to, WINDOW.to]);
    expect(paths).toHaveLength(3);
  });

  it('maxPages passes through: a longer window ends in DatomsEventsWalkIncompleteError (page_cap)', async () => {
    const { connector, paths } = connectorWith((p) => listPage(p, 3, [`e${p}`]));
    const seen: SourceEventPage[] = [];
    const err = await (async () => {
      for await (const p of connector.readEvents!(WINDOW, { maxPages: 2 })) seen.push(p);
    })().catch((e: unknown) => e);
    expect(seen).toHaveLength(2);
    expect(err).toMatchObject({ name: 'DatomsEventsWalkIncompleteError', reason: 'page_cap' });
    expect(paths).toHaveLength(2);
  });

  it('startPage passes through: a resumed walk asks for that page first (D21-03f re-check 3 M1)', async () => {
    const { connector, paths } = connectorWith((p) => listPage(p, 4, [`e${p}`]));
    const seen: SourceEventPage[] = [];
    for await (const p of connector.readEvents!(WINDOW, { startPage: 3 })) seen.push(p);
    expect(paths.map((p) => Number(new URL(`https://x${p}`).searchParams.get('page')))).toEqual([
      3, 4,
    ]);
    expect(seen.map((p) => p.events[0]!.externalId)).toEqual(['e3', 'e4']);
    expect(seen.at(-1)!.last).toBe(true);
  });

  it('readTo passes through: a `to` clamped to now by DATOMS comes back as readTo (re-check N1)', async () => {
    const poll = { from: new Date(T0 - 15 * 60_000), to: new Date(T0 + 60_000) };
    const clamped = new Date(T0 - 2_000);
    const { connector } = connectorWith((p) => {
      const page = listPage(p, 1, []);
      return {
        body: {
          ...page.body,
          pagination: { ...page.body.pagination, total: 0, total_pages: 0 },
          window: { from: poll.from.toISOString(), to: clamped.toISOString() },
        },
      };
    });
    const pages = await readAll(connector, poll);
    expect(pages).toHaveLength(1);
    expect(pages[0]!.readTo).toEqual(clamped);
  });

  it('a capped page is the last page of the walk (no further request)', async () => {
    const { connector, paths } = connectorWith((p) => {
      const page = listPage(p, 3, [`e${p}`]);
      return {
        body: { ...page.body, pagination: { ...page.body.pagination, total_capped: true } },
      };
    });
    const pages = await readAll(connector);
    expect(pages).toHaveLength(1);
    expect(pages[0]!.totalCapped).toBe(true);
    expect(paths).toHaveLength(1);
  });

  it('the abort signal is honoured between pages: no further request after an abort', async () => {
    const ac = new AbortController();
    const { connector, paths } = connectorWith((p) => listPage(p, 5, [`e${p}`]));
    const seen: SourceEventPage[] = [];
    const err = await (async () => {
      for await (const p of connector.readEvents!(WINDOW, { signal: ac.signal })) {
        seen.push(p);
        ac.abort();
      }
    })().catch((e: unknown) => e);
    expect(seen).toHaveLength(1);
    expect(err).toMatchObject({ name: 'AbortError' });
    expect(paths).toHaveLength(1);
  });

  it('the handle slows the events job on the events quota only', async () => {
    const handle = createDatomsConnector({ env: {}, maxShare: 0.1, maxShareCeiling: 0.1 });
    expect(handle.slowdownFactor('events')).toBe(1);
    // Two calls at share 0.1: 2 of the 3 a 5-minute window allows (67%, below the 80% slow-down) ...
    await readAll(handle.connector);
    expect(handle.slowdownFactor('events')).toBe(1);
    // ... a third read of the window is refused by the budget (90% of 3 is 2.7): a budget skip, no request.
    await expect(readAll(handle.connector)).rejects.toMatchObject({ name: 'BudgetSkippedError' });
    expect(handle.usage().find((u) => u.name === 'events-requests-5m')!.used).toBe(2);
    expect(handle.slowdownFactor('bulk')).toBe(1);
  });
});
