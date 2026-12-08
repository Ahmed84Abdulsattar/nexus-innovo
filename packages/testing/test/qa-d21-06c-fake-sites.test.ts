import { describe, expect, it } from 'vitest';
import type { SourceSite } from '@nexus/connectors-core';
import { FakeConnector, type FakeSitesWalk } from '../src/index.js';

/**
 * QA for D21-06c: the fake connector's default `complete` follows the client's rule (docs/07 section 2.4): not capped,
 * no incomplete reason, no invalid row, and both the rows served and the unique ids equal `total`. Random scripted
 * walks with duplicates, missing rows and wrong totals never give a false "complete".
 */

function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('QA D21-06c: FakeConnector.listSites completeness', () => {
  it('2,000 random walks: complete exactly when the client rule says so, and never with a duplicate or a gap', async () => {
    let completes = 0;
    for (let seed = 1; seed <= 2000; seed++) {
      const rnd = prng(seed);
      const pool = Math.floor(rnd() * 8) + 1;
      const pageCount = Math.floor(rnd() * 4);
      const pages: SourceSite[][] = [];
      let rows = 0;
      for (let p = 0; p < pageCount; p++) {
        const n = Math.floor(rnd() * 4);
        const page: SourceSite[] = [];
        for (let i = 0; i < n; i++) {
          // Mostly distinct ids, sometimes a repeat from the small pool.
          const id = rnd() < 0.2 ? `dup-${Math.floor(rnd() * pool)}` : `s-${seed}-${p}-${i}`;
          page.push({ externalId: id });
          rows++;
        }
        pages.push(page);
      }
      const walk: FakeSitesWalk = { pages };
      const r = rnd();
      if (r < 0.3) walk.total = rows + (rnd() < 0.5 ? 1 : -1);
      else if (r < 0.5) walk.total = rows;
      if (rnd() < 0.1) walk.invalidRows = 1;
      if (rnd() < 0.1) walk.capped = true;
      if (rnd() < 0.1) walk.incompleteReason = 'total_changed';

      const c = new FakeConnector({ sites: walk });
      const out = await c.listSites!();
      const total = walk.total ?? rows;
      const unique = new Set(pages.flat().map((s) => s.externalId)).size;
      const rule =
        !(walk.capped ?? false) &&
        walk.incompleteReason === undefined &&
        (walk.invalidRows ?? 0) === 0 &&
        rows === total &&
        unique === total;
      expect(out.complete, `seed ${seed}`).toBe(rule);
      expect(out.sites).toHaveLength(unique);
      expect(c.siteCalls, `seed ${seed}`).toBe(pageCount);
      if (out.complete) {
        completes++;
        expect(unique, `seed ${seed}`).toBe(rows);
        expect(out.sites.length).toBe(out.total);
      }
    }
    expect(completes).toBeGreaterThan(100);
  });

  it('an empty walk (no rows, total 0) is complete, as in the client', async () => {
    const out = await new FakeConnector({ sites: { pages: [[]], total: 0 } }).listSites!();
    expect(out).toEqual({ sites: [], total: 0, complete: true, invalidRows: 0, capped: false });
  });
});
