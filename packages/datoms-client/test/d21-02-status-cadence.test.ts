import { describe, expect, it } from 'vitest';
import { BudgetTracker, mapAssetListPage, type RawAssetList } from '../src/index.js';
import { fakeFetch, fixture, rig, syntheticAssets } from './helpers.js';

/**
 * D21-02 (Q54, Ahmed 2026-12-04): the asset status is read from the Asset List every 60 s. One walk is one
 * request per 1,000 assets against 60 requests per rolling minute per API key and organisation; it must stay
 * within budget at the 20,000-asset design target (CLAUDE.md), together with the hourly catalogue walk.
 */

const FLEET = 20_000;
const PAGE = 1_000;

/** A paged Asset List of `total` assets (ids 1000...). */
function listServer(total: number) {
  const assets = syntheticAssets(total);
  return fakeFetch((call) => {
    const url = new URL(`https://x${call.path}`);
    const page = Number(url.searchParams.get('page'));
    const limit = Number(url.searchParams.get('limit'));
    return {
      body: {
        success: true,
        data: assets.slice((page - 1) * limit, page * limit),
        pagination: { total, page, limit, total_pages: Math.ceil(total / limit) },
      },
      headers: {
        'X-RateLimit-Limit': '60',
        'X-RateLimit-Remaining': '59',
        'X-RateLimit-Reset': '60',
      },
    };
  });
}

/** The most list requests in any rolling 60 s window of the recorded calls. */
function peakPerMinute(ats: number[]): number {
  let peak = 0;
  for (const end of ats)
    peak = Math.max(peak, ats.filter((a) => a > end - 60_000 && a <= end).length);
  return peak;
}

// Seven walks of 20,000 rows each are mapped and validated: about 1 s alone, longer on a loaded machine.
describe('D21-02: status every 60 s at 20,000 assets', { timeout: 60_000 }, () => {
  it('a walk a minute plus the hourly catalogue walk stays under the list limit, with no wait and no slow-down', async () => {
    const f = listServer(FLEET);
    const r = rig(f.impl, { fleetSize: FLEET });
    const start = r.clock.t;
    // Minute 0: the asset-state walk and the hourly catalogue walk right after it (the worst minute).
    expect((await r.api.collectAssets(PAGE)).complete).toBe(true);
    r.clock.t += 1_000;
    expect((await r.api.collectAssets(PAGE)).complete).toBe(true);
    // Then one asset-state walk a minute (the next starts at least 60 s after the previous start).
    for (let m = 1; m <= 5; m++) {
      r.clock.t = start + m * 60_000;
      const walk = await r.api.collectAssets(PAGE);
      expect(walk.assets).toHaveLength(FLEET);
    }
    expect(r.waits).toEqual([]); // the budget never had to hold a request back
    const ats = r.callStore.records.map((x) => x.at);
    expect(ats).toHaveLength(7 * 20);
    expect(peakPerMinute(ats)).toBe(40); // 40 of 60 (67%), under the 90% line of 54
    expect(r.callStore.records.every((x) => x.credits === 0)).toBe(true); // no bulk credits
    // 20 of 60 in a normal minute: the list walks never slow the bulk poll down (80% threshold).
    expect(r.budget.slowdownFactor()).toBe(1);
  });

  it('under the 0.1 share of local runs (cap 6 a minute) one walk a minute fits up to 5,000 assets', () => {
    const t = Date.parse('2026-12-04T12:00:00Z');
    const b = new BudgetTracker({ fleetSize: 5_000, maxShare: 0.1, now: () => t });
    for (let page = 0; page < 5; page++) {
      expect(b.check(0, 'assets').allowed).toBe(true);
      b.record(t, 0, 1, 'assets');
    }
    // A sixth page (6,000 assets) in the same minute passes 90% of 6: it waits for the window, never goes over.
    expect(b.check(0, 'assets')).toMatchObject({ allowed: false, waitMs: 60_000 });
  });
});

describe('D21-02: synthetic status values in the default fixture', () => {
  /** "Status by category" of the 21 Oct 2026 reference (test data only; product code names no label). */
  const LABELS: Record<string, string[]> = {
    '18': ['running', 'stopped', 'disconnected', 'offline'],
    '71': ['connected', 'disconnected', 'offline'],
    '79': ['connected', 'disconnected', 'offline'],
    '93': ['connected', 'disconnected', 'offline'],
  };

  it('are marked synthetic, valid for each category, and cover all five labels', () => {
    const f = fixture<RawAssetList>('assets-list-legacy-22.json');
    expect(f.meta['synthetic']).toMatchObject({ fields: ['data[].status'], task: 'D21-02' });
    const assets = mapAssetListPage(f.body).assets;
    expect(assets).toHaveLength(22);
    for (const a of assets) {
      expect(LABELS[a.sourceTypeId ?? '']!, a.externalId).toContain(a.sourceStatus);
    }
    expect(new Set(assets.map((a) => a.sourceStatus))).toEqual(
      new Set(['running', 'stopped', 'connected', 'disconnected', 'offline']),
    );
  });

  it('the real recording of 2026-10-22 is not marked synthetic', () => {
    expect(fixture('assets-list-page1.json').meta['synthetic']).toBeUndefined();
  });
});
