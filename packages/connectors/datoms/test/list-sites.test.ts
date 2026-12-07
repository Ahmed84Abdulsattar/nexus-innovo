import { Socket } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SourceConnector } from '@nexus/connectors-core';
import {
  BudgetTracker,
  DatomsApi,
  DatomsClient,
  InMemoryPageSizeStore,
  createDatomsConfig,
} from '@nexus/datoms-client';
import { DatomsConnector, createDatomsConnector } from '../src/index.js';

/**
 * D21-06c: `SourceConnector.listSites` on the DATOMS connector. The worker reads sites through the interface only (it
 * never imports the client); errors pass through unchanged; the abort signal stops the walk between pages.
 */

const T0 = Date.parse('2026-12-07T12:00:00.000Z');

const row = (id: string) => ({
  id,
  name: `Site ${id}`,
  category_id: 12,
  category_name: 'Water Treatment Plant',
  latitude: 18.52,
  longitude: 73.857,
});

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

const page = (p: number, totalPages: number, total: number, ids: string[]) => ({
  body: {
    success: true,
    data: ids.map(row),
    pagination: { total, page: p, limit: 1000, total_pages: totalPages },
  },
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('DatomsConnector.listSites', () => {
  it('fixture mode: the factory serves the synthetic sites through the interface, with no network at all', async () => {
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
    const out = await connector.listSites!();
    expect(out).toMatchObject({ total: 6, invalidRows: 1, complete: false, capped: false });
    expect(out.sites).toHaveLength(5);
    // Nexus names only, values as reported; GHAFWOODS has nothing but its id and name.
    expect(out.sites.find((s) => s.externalId === '4127')).toEqual({
      externalId: '4127',
      name: 'Pune WTP',
      siteTypeId: '12',
      siteTypeName: 'Water Treatment Plant',
      latitude: 18.52,
      longitude: 73.857,
    });
    expect(out.sites.find((s) => s.externalId === '1270')).toEqual({
      externalId: '1270',
      name: 'GHAFWOODS',
    });
    expect(connect).not.toHaveBeenCalled();
  });

  it('fixture mode: the empty and 403 files through the `fixtures` option', async () => {
    const empty = createDatomsConnector({
      env: {},
      maxShare: 1,
      maxShareCeiling: 1,
      fixtures: { sitePages: ['sites-list-empty.json'] },
    }).connector;
    expect(await empty.listSites!()).toEqual({
      sites: [],
      total: 0,
      complete: true,
      invalidRows: 0,
      capped: false,
    });
    const refused = createDatomsConnector({
      env: {},
      maxShare: 1,
      maxShareCeiling: 1,
      fixtures: { sitePages: ['sites-403.json'] },
    }).connector;
    await expect(refused.listSites!()).rejects.toMatchObject({
      name: 'DatomsApiError',
      status: 403,
      kind: 'auth',
      authScope: 'endpoint',
      endpoint: 'sites.list',
    });
  });

  it('a complete two-page walk', async () => {
    const { connector, paths } = connectorWith((p) =>
      p === 1 ? page(1, 2, 3, ['1', '2']) : page(2, 2, 3, ['3']),
    );
    const out = await connector.listSites!();
    expect(out).toMatchObject({ total: 3, complete: true, invalidRows: 0, capped: false });
    expect(out.sites.map((s) => s.externalId)).toEqual(['1', '2', '3']);
    expect(paths).toEqual([
      '/v4/orgs/20283/sites?page=1&limit=1000',
      '/v4/orgs/20283/sites?page=2&limit=1000',
    ]);
    // The connector's result carries only the seam's fields.
    expect(Object.keys(out).sort()).toEqual([
      'capped',
      'complete',
      'invalidRows',
      'sites',
      'total',
    ]);
  });

  it('security review L4: the incomplete reason passes through as a code', async () => {
    const { connector } = connectorWith((p) => ({
      body: {
        success: true,
        data: [row('1')],
        pagination: { total: 1, page: p + 1, limit: 1000, total_pages: 1 },
      },
    }));
    const out = await connector.listSites!();
    expect(out).toMatchObject({ complete: false, incompleteReason: 'page_mismatch', sites: [] });
  });

  it('errors pass through unchanged, recognised by name (401 is the global auth error)', async () => {
    const { connector } = connectorWith(() => ({
      status: 401,
      body: { success: false, error: { code: 'UNAUTHORIZED' } },
    }));
    await expect(connector.listSites!()).rejects.toMatchObject({
      name: 'DatomsApiError',
      kind: 'auth',
      authScope: 'all',
    });
  });

  it('the abort signal stops the walk between pages', async () => {
    const ctrl = new AbortController();
    const { connector, paths } = connectorWith((p) => {
      ctrl.abort(new Error('leader lost'));
      return page(p, 2, 2, [String(p)]);
    });
    await expect(connector.listSites!({ signal: ctrl.signal })).rejects.toThrow('leader lost');
    expect(paths).toHaveLength(1);
  });
});
