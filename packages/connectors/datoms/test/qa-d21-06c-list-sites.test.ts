import { describe, expect, it } from 'vitest';
import type { SourceConnector } from '@nexus/connectors-core';
import {
  BudgetTracker,
  DatomsApi,
  DatomsClient,
  InMemoryPageSizeStore,
  createDatomsConfig,
} from '@nexus/datoms-client';
import { DatomsConnector } from '../src/index.js';

/**
 * QA for D21-06c: every incomplete reason, the cap and the invalid-row count pass through the seam unchanged, and the
 * seam result never invents a total.
 */

const T0 = Date.parse('2026-12-07T12:00:00.000Z');

function connectorWith(handler: (page: number) => { status?: number; body: unknown }) {
  const config = createDatomsConfig(
    { baseUrl: 'https://datoms.test/v4', orgId: '20283', token: 'QA-FAKE-TOKEN', live: true },
    { extraAllowedHosts: ['datoms.test'] },
  );
  const pages: number[] = [];
  const fetchImpl = (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    const p = Number(url.searchParams.get('page'));
    pages.push(p);
    const r = handler(p);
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
  return { connector, pages };
}

const body = (
  ids: string[],
  pagination: Record<string, unknown> | undefined,
): { body: unknown } => ({
  body: { success: true, data: ids.map((id) => ({ id })), pagination },
});
const pg = (page: number, totalPages: number, total: number, limit = 1000) => ({
  page,
  total_pages: totalPages,
  total,
  limit,
});

describe('QA D21-06c: the seam passes the walk through', () => {
  it.each([
    ['missing_pagination', () => body(['1'], undefined), undefined],
    ['limit_mismatch', () => body(['1'], pg(1, 1, 1, 20)), undefined],
    ['page_mismatch', () => body(['1'], pg(2, 1, 1)), undefined],
    [
      'total_changed',
      (p: number) => (p === 1 ? body(['1'], pg(1, 2, 2)) : body(['2'], pg(2, 2, 3))),
      2,
    ],
    ['pages_short', (p: number) => (p === 1 ? body(['1'], pg(1, 3, 3)) : body([], pg(2, 3, 3))), 3],
  ] as const)('%s reaches the worker as incompleteReason', async (reason, handler, total) => {
    const { connector } = connectorWith(handler);
    const out = await connector.listSites!();
    expect(out.complete).toBe(false);
    expect(out.incompleteReason).toBe(reason);
    if (total === undefined) expect(out).not.toHaveProperty('total');
    else expect(out.total).toBe(total);
  });

  it('capped and invalid rows pass through; a capped walk has no incompleteReason', async () => {
    const capped = connectorWith(() => body(['1'], pg(1, 6, 5001)));
    expect(await capped.connector.listSites!()).toEqual({
      sites: [{ externalId: '1' }],
      total: 5001,
      complete: false,
      invalidRows: 0,
      capped: true,
    });
    const invalid = connectorWith(() => body(['1', 'bad id'], pg(1, 1, 2)));
    expect(await invalid.connector.listSites!()).toEqual({
      sites: [{ externalId: '1' }],
      total: 2,
      complete: false,
      invalidRows: 1,
      capped: false,
    });
  });

  it('a duplicate and a missing row are incomplete at the seam too', async () => {
    const dup = connectorWith(() => body(['1', '1'], pg(1, 1, 2)));
    expect((await dup.connector.listSites!()).complete).toBe(false);
    const missing = connectorWith(() => body(['1'], pg(1, 1, 2)));
    expect((await missing.connector.listSites!()).complete).toBe(false);
  });

  it('a 403 reaches the worker endpoint-scoped, recognised by name, after one call', async () => {
    const forbidden = connectorWith(() => ({
      status: 403,
      body: { success: false, error: { code: 'FORBIDDEN' } },
    }));
    await expect(forbidden.connector.listSites!()).rejects.toMatchObject({
      name: 'DatomsApiError',
      authScope: 'endpoint',
      endpoint: 'sites.list',
    });
    expect(forbidden.pages).toEqual([1]);
  });
});
