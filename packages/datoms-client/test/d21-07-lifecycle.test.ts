import { describe, expect, it } from 'vitest';
import {
  BudgetTracker,
  DatomsApi,
  DatomsClient,
  InMemoryPageSizeStore,
  assetListForLifecycle,
  assetListQuery,
  createFixtureConfig,
  createFixtureFetch,
  deactivatedAssetIds,
  isDeactivatedLifecycle,
  type RawAssetList,
} from '../src/index.js';
import { fakeFetch, fixture, rig, syntheticAssets } from './helpers.js';

/**
 * D21-07 (Q80, Ahmed 2026-12-04): the Asset List is walked with `lifecycle_status=all`, so deactivated assets stay in
 * the catalogue (shown as reported) and are never retired for being deactivated.
 */

describe('D21-07: the walk lists deactivated assets', () => {
  it('every Asset List request asks for all lifecycle states', () => {
    expect(assetListQuery(2, 1000)).toBe('/assets?page=2&limit=1000&lifecycle_status=all');
  });

  it('a walk with deactivated assets is complete and keeps their label as reported', async () => {
    const rows = syntheticAssets(3).map((a, i) => ({
      ...a,
      lifecycle_status: i === 1 ? 'inactive' : 'active',
    }));
    const f = fakeFetch(() => ({
      body: {
        success: true,
        data: rows,
        pagination: { total: 3, page: 1, limit: 1000, total_pages: 1 },
      },
    }));
    const out = await rig(f.impl).api.collectAssets();
    expect(out.complete).toBe(true);
    expect(out.assets.map((a) => a.lifecycleStatus)).toEqual(['active', 'inactive', 'active']);
    expect(f.calls[0]!.path).toContain('lifecycle_status=all');
  });

  it('only the exact label `inactive` means deactivated', () => {
    expect(isDeactivatedLifecycle('inactive')).toBe(true);
    for (const other of ['active', 'Inactive', 'INACTIVE', ' inactive', '', null, undefined]) {
      expect(isDeactivatedLifecycle(other), String(other)).toBe(false);
    }
  });
});

describe('D21-07: the fixture server answers like DATOMS', () => {
  const list = (): RawAssetList => {
    const body = structuredClone(fixture<RawAssetList>('assets-list-legacy-22.json').body);
    body.data[0]!.lifecycle_status = 'inactive';
    return body;
  };

  it('default = active only; `inactive` = deactivated only; `all` = both, with matching totals', () => {
    const body = list();
    const active = assetListForLifecycle(body, null);
    expect(active.data).toHaveLength(21);
    expect(active.pagination.total).toBe(21);
    expect(assetListForLifecycle(body, 'active').data).toHaveLength(21);
    expect(assetListForLifecycle(body, 'inactive').data.map((r) => r.id)).toEqual(['43644']);
    expect(assetListForLifecycle(body, 'all')).toBe(body);
    expect(deactivatedAssetIds(body)).toEqual(new Set(['43644']));
  });

  it('the default fixtures (every asset active) give the same 22 assets with or without the filter', async () => {
    const api = new DatomsApi({
      client: new DatomsClient(createFixtureConfig(), createFixtureFetch()),
      budget: new BudgetTracker({ fleetSize: 22, maxShare: 0.1 }),
      pageSizes: new InMemoryPageSizeStore(),
    });
    const walk = await api.collectAssets();
    expect(walk).toMatchObject({ total: 22, complete: true });
    const fleetIds: string[] = [];
    for await (const p of api.walkFleet(undefined, 22))
      fleetIds.push(...p.readings.map((r) => r.externalAssetId));
    expect(fleetIds).toHaveLength(22);
  });
});
