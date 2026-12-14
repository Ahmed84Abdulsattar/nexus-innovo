import type { CatalogueWarning } from '@nexus/shared';
import { describe, expect, it } from 'vitest';
import {
  InMemoryCatalogueRepository,
  runCatalogueSync,
  type AssetTypeRef,
  type CatalogueSettings,
  type SourceSite,
  type SourceSiteCatalogue,
} from '../src/index.js';

/**
 * D21-06e QA (pure, in memory): trying to break the site retire rule. Flapping lists, incomplete then complete walks,
 * the exact miss count, the cap boundary, reappearance, the `no_overlap` rule with id changes, first run on an empty
 * store, and error shapes. The SQL side is in `apps/worker/test/qa-d21-06e-sites-db.test.ts`.
 */

const types: AssetTypeRef[] = [
  { id: 't-dg', code: 'diesel_generator', sourceNames: ['DG Set'] },
  { id: 't-gen', code: 'generic', sourceNames: [] },
];

const settingsWith = (over: Partial<CatalogueSettings> = {}, cap = 1): CatalogueSettings => ({
  retireAfterMisses: 2,
  retireMaxFraction: 0.05,
  sites: { sitesEnabled: true, retireMaxSitesPerRun: cap },
  ...over,
});

const site = (id: string): SourceSite => ({ externalId: id, name: `Site ${id}` });
const complete = (ids: string[]): SourceSiteCatalogue => ({
  sites: ids.map(site),
  total: ids.length,
  complete: true,
  invalidRows: 0,
  capped: false,
});
const incomplete = (ids: string[]): SourceSiteCatalogue => ({
  ...complete(ids),
  total: ids.length + 1,
  complete: false,
  invalidRows: 1,
});

type Answer = SourceSiteCatalogue | Error | unknown;

/** A world whose asset walk is constant; site answers are served in order (the last repeats). */
function rig(answers: Answer[], settings: CatalogueSettings = settingsWith()) {
  const repo = new InMemoryCatalogueRepository(types);
  const warnings: CatalogueWarning[] = [];
  let calls = 0;
  let assetCalls = 0;
  let clock = Date.parse('2026-12-08T08:00:00Z');
  const connector = {
    sourceSystem: 'datoms',
    listAssets: () => {
      assetCalls++;
      return Promise.resolve({
        assets: [{ externalId: 'a1', name: 'A1', sourceTypeName: 'DG Set' }],
        total: 1,
        complete: true,
      });
    },
    listSites: (): Promise<SourceSiteCatalogue> => {
      calls++;
      const a = answers[Math.min(calls, answers.length) - 1];

      if (a instanceof Error || typeof a !== 'object' || a === null) return Promise.reject(a);
      return Promise.resolve(a as SourceSiteCatalogue);
    },
  };
  const run = async () => {
    clock += 60 * 60_000;
    const { details } = await runCatalogueSync({
      connector,
      repo,
      settings,
      onWarning: (w) => warnings.push(w),
      now: () => new Date((clock += 1_000)),
    });
    return details;
  };
  const retired = () =>
    [...repo.siteRecords.values()]
      .filter((s) => s.retiredAt !== null)
      .map((s) => s.externalId)
      .sort();
  return { repo, warnings, run, retired, calls: () => ({ sites: calls, assets: assetCalls }) };
}

describe('QA D21-06e: no_overlap with replaced ids (security re-check, coordinator 2026-12-14)', () => {
  // Expected to FAIL on 4c9b15c: the "known" test (firstSeenAt < baseline) moves with the baseline, so the new id
  // becomes "known" one run after it first appeared and the old site is retired on the 4th run. Flip to `it` once the
  // anchor fix (firstSeenAt <= min(due.lastSeenAt)) lands on D21-06e-sites-walk.
  it.fails(
    'one site replaced by a new id over 6 complete walks (misses 2, cap 1): the old site is never retired',
    async () => {
      const r = rig([complete(['1270']), complete(['9001'])]);
      for (let run = 1; run <= 6; run++) {
        const details = await r.run();
        expect(details.sites).toMatchObject({ complete: true, retired: 0 });
        expect(r.retired()).toEqual([]);
      }
      expect(r.warnings.filter((w) => w.code === 'site_retire_blocked')).not.toHaveLength(0);
    },
  );

  // Same root cause: every site id changes format at once (for example "12" -> "S-12"). With a cap that allows them
  // all, the old sites are retired one run after the no_overlap stop, and D21-06f would then retire their projects.
  it.fails(
    'every id changes format at once (cap 100): no old site is ever retired over 6 complete walks',
    async () => {
      const r = rig(
        [complete(['12', '34', '56']), complete(['S-12', 'S-34', 'S-56'])],
        settingsWith({}, 100),
      );
      for (let run = 1; run <= 6; run++) await r.run();
      expect(r.retired()).toEqual([]);
    },
  );

  it('a real removal with a stable neighbour still retires (the fix must not stop this)', async () => {
    // Known A and K; A disappears and a new N appears in the same walk. K is the overlap: A goes after 2 misses.
    const r = rig([complete(['A', 'K']), complete(['K', 'N'])]);
    await r.run();
    await r.run(); // miss 1
    const details = await r.run(); // miss 2
    expect(details.sites?.retired).toBe(1);
    expect(r.retired()).toEqual(['A']);
  });
});

describe('QA D21-06e: miss counting', () => {
  it('flapping: a site listed every other complete walk is never retired (12 runs)', async () => {
    const r = rig(
      Array.from({ length: 12 }, (_, i) => (i % 2 === 0 ? complete(['A', 'B']) : complete(['A']))),
    );
    for (let i = 0; i < 12; i++) await r.run();
    expect(r.retired()).toEqual([]);
  });

  it('a site listed only by incomplete walks resets its misses (an incomplete walk that lists it is "seen")', async () => {
    const r = rig([
      complete(['A', 'B']),
      complete(['A']), // miss 1 of B
      incomplete(['A', 'B']), // B seen again (not complete, but last_seen moves)
      complete(['A']), // miss 1 again
    ]);
    for (let i = 0; i < 4; i++) await r.run();
    expect(r.retired()).toEqual([]);
    await r.run(); // miss 2 -> retired
    expect(r.retired()).toEqual(['B']);
  });

  it('incomplete walk then complete: only complete walks count, B goes after its 2nd COMPLETE miss', async () => {
    const r = rig([
      complete(['A', 'B']),
      incomplete(['A']),
      incomplete(['A']),
      complete(['A']),
      complete(['A']),
    ]);
    for (let i = 0; i < 4; i++) await r.run();
    expect(r.retired()).toEqual([]);
    expect((await r.run()).sites?.retired).toBe(1);
    expect(r.retired()).toEqual(['B']);
  });

  it('retire_after_misses = 3: missing from exactly 2 complete walks stays; the 3rd retires', async () => {
    const r = rig([complete(['A', 'B']), complete(['A'])], settingsWith({ retireAfterMisses: 3 }));
    await r.run();
    await r.run();
    await r.run();
    expect(r.retired()).toEqual([]);
    await r.run();
    expect(r.retired()).toEqual(['B']);
  });

  it('first run on an empty store: inserts, no warning, nothing retired; the next identical run is unchanged', async () => {
    const r = rig([complete(['A', 'B', 'C'])]);
    const first = await r.run();
    expect(first.sites).toMatchObject({ state: 'read', inserted: 3, retired: 0, complete: true });
    expect(r.warnings).toEqual([]);
    expect((await r.run()).sites).toMatchObject({ inserted: 0, updated: 0, unchanged: 3 });
    expect(r.calls()).toEqual({ sites: 2, assets: 2 });
  });

  it('a duplicate id makes the walk incomplete (a repeat never stands in for a missing site)', async () => {
    const dup: SourceSiteCatalogue = {
      sites: [site('A'), site('A')],
      total: 2,
      complete: true,
      invalidRows: 0,
      capped: false,
    };
    const r = rig([complete(['A', 'B']), dup, dup, dup]);
    for (let i = 0; i < 4; i++) await r.run();
    expect(r.retired()).toEqual([]);
    expect(r.warnings.map((w) => w.code)).toContain('sites_incomplete');
  });
});

describe('QA D21-06e: cap boundary and reappearance', () => {
  it('due == cap retires all of them; due == cap + 1 retires none (over_cap)', async () => {
    const atCap = rig([complete(['A', 'B', 'C', 'K']), complete(['K'])], settingsWith({}, 3));
    for (let i = 0; i < 3; i++) await atCap.run();
    expect(atCap.retired()).toEqual(['A', 'B', 'C']);

    const over = rig([complete(['A', 'B', 'C', 'K']), complete(['K'])], settingsWith({}, 2));
    for (let i = 0; i < 5; i++) await over.run();
    expect(over.retired()).toEqual([]);
    expect(over.warnings).toContainEqual({
      code: 'site_retire_blocked',
      wouldRetire: 3,
      maxPerRun: 2,
      reason: 'over_cap',
    });
  });

  it('a retired site that reappears needs a full 2 complete misses again before it is retired again', async () => {
    const r = rig([
      complete(['A', 'B']),
      complete(['A']),
      complete(['A']), // B retired
      complete(['A', 'B']), // B reappears
      complete(['A']), // miss 1 after reappearing: must NOT retire
      complete(['A']), // miss 2: retired again
    ]);
    for (let i = 0; i < 3; i++) await r.run();
    expect(r.retired()).toEqual(['B']);
    expect((await r.run()).sites).toMatchObject({ reappeared: 1 });
    expect(r.retired()).toEqual([]);
    await r.run();
    expect(r.retired()).toEqual([]);
    await r.run();
    expect(r.retired()).toEqual(['B']);
  });
});

describe('QA D21-06e: error shapes never stop the asset walk', () => {
  it.each([
    [
      'a network TypeError',
      Object.assign(new TypeError('fetch failed: secret-host:5432'), {}),
      'TypeError',
    ],
    ['a 503', Object.assign(new Error('HTTP 503 <html>body</html>'), { status: 503 }), 'Error:503'],
    ['a non-Error rejection', 'plain string with a Bearer abc token', 'Error'],
    [
      'an error with an odd name',
      Object.assign(new Error('x'), { name: 'Bad name; DROP TABLE' }),
      'Error',
    ],
  ])('%s: failed with a safe code, the asset walk goes on', async (_label, error, code) => {
    const r = rig([complete(['A', 'B']), error]);
    await r.run();
    const details = await r.run();
    expect(details.sites).toMatchObject({ state: 'failed', errorCode: code, retired: 0 });
    expect(details.seen).toBe(1);
    expect(JSON.stringify(details)).not.toMatch(/secret|Bearer|body|DROP/);
    expect(r.calls()).toEqual({ sites: 2, assets: 2 });
  });

  it('an endpoint 403 that names ANOTHER endpoint is failed, never sites_forbidden', async () => {
    const e = Object.assign(new Error('403'), {
      kind: 'auth',
      authScope: 'endpoint',
      endpoint: 'events.list',
      status: 403,
    });
    Object.defineProperty(e, 'name', { value: 'DatomsApiError' });
    const r = rig([e]);
    const details = await r.run();
    expect(details.sites).toMatchObject({ state: 'failed', errorCode: 'DatomsApiError:403' });
    expect(r.warnings.map((w) => w.code)).not.toContain('sites_forbidden');
  });
});
