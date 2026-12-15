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
  sites: { sitesEnabled: true, retireMaxSitesPerRun: cap, retireProjectAfterHours: 24 },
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
  // Failed on 4c9b15c (it.fails in 971af0a): the "known" test (firstSeenAt < baseline) moved with the baseline, so the
  // new id became "known" one run after it first appeared and the old site was retired on the 4th run. Fixed by 72a6bce
  // (firstSeenAt <= min(due.lastSeenAt)).
  it('one site replaced by a new id over 6 complete walks (misses 2, cap 1): the old site is never retired', async () => {
    const r = rig([complete(['1270']), complete(['9001'])]);
    for (let run = 1; run <= 6; run++) {
      const details = await r.run();
      expect(details.sites).toMatchObject({ complete: true, retired: 0 });
      expect(r.retired()).toEqual([]);
    }
    // no_overlap on every run once 1270 is due (runs 3 to 6), never a quiet stop.
    expect(
      r.warnings.filter((w) => w.code === 'site_retire_blocked' && w.reason === 'no_overlap'),
    ).toHaveLength(4);
  });

  // Same root cause: every site id changes format at once (for example "12" -> "S-12"). With a cap that allows them
  // all, the old sites were retired one run after the no_overlap stop, and D21-06f would then retire their projects.
  it('every id changes format at once (cap 100): no old site is ever retired over 6 complete walks', async () => {
    const r = rig(
      [complete(['12', '34', '56']), complete(['S-12', 'S-34', 'S-56'])],
      settingsWith({}, 100),
    );
    for (let run = 1; run <= 6; run++) await r.run();
    expect(r.retired()).toEqual([]);
  });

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

describe('QA D21-06e: the anchored overlap rule (72a6bce)', () => {
  it('several due sites with different last sightings: anchored on the EARLIEST one', async () => {
    // D1 last listed in run 1, D2 last listed in run 2; N first listed in run 2 (together with D2, after D1 went).
    // Due together in run 4: N was never seen with D1, so nothing is retired (no_overlap), not even D2.
    const r = rig(
      [complete(['D1', 'D2']), complete(['D2', 'N']), complete(['N']), complete(['N'])],
      settingsWith({}, 2),
    );
    for (let i = 0; i < 3; i++) await r.run();
    // Run 3: D1 due alone (D2 missed once). N is not known for D1.
    expect(r.retired()).toEqual([]);
    await r.run();
    expect(r.retired()).toEqual([]);
    expect(r.warnings.at(-1)).toMatchObject({
      code: 'site_retire_blocked',
      reason: 'no_overlap',
      wouldRetire: 2,
    });
  });

  it('several due sites, one stable neighbour known since the start: all due sites go together (within the cap)', async () => {
    const r = rig(
      [complete(['K', 'D1', 'D2']), complete(['K', 'D2']), complete(['K']), complete(['K'])],
      settingsWith({}, 2),
    );
    for (let i = 0; i < 3; i++) await r.run();
    expect(r.retired()).toEqual(['D1']); // run 3: D1 due (2 misses), D2 missed once
    await r.run();
    expect(r.retired()).toEqual(['D1', 'D2']);
  });

  it('a known site that went missing and came back still counts as known (first_seen_at is kept)', async () => {
    // A and K known in run 1. Run 2 lists only N (both missing). Run 3: K is back with N. A is due (missed 2 and 3)
    // and K, first seen with A, is the overlap: A is retired. K is never retired (it came back).
    const r = rig([complete(['A', 'K']), complete(['N']), complete(['K', 'N'])]);
    await r.run();
    await r.run();
    expect(r.retired()).toEqual([]);
    await r.run();
    expect(r.retired()).toEqual(['A']);
    expect(r.repo.siteRecords.get('K')!.firstSeenAt.getTime()).toBeLessThan(
      r.repo.siteRecords.get('N')!.firstSeenAt.getTime(),
    );
  });

  it('a site retired and listed again does NOT count as known in the run it reappears (conservative)', async () => {
    // K is retired in run 3 (A and S are the overlap). Run 4 lists only N (A and S miss 1). Run 5 lists K and N: A and
    // S are due, K reappears but was retired when the run started, so it is not an active known site: no_overlap.
    // Run 6: K is active again and was first seen in run 1 (before A's and S's last sighting): A and S are retired.
    const r = rig(
      [
        complete(['A', 'K', 'S']),
        complete(['A', 'S']),
        complete(['A', 'S']),
        complete(['N']),
        complete(['K', 'N']),
      ],
      settingsWith({}, 2),
    );
    for (let i = 0; i < 3; i++) await r.run();
    expect(r.retired()).toEqual(['K']);
    await r.run();
    const run5 = await r.run();
    expect(run5.sites).toMatchObject({ reappeared: 1, retired: 0 });
    expect(r.warnings.at(-1)).toMatchObject({ code: 'site_retire_blocked', reason: 'no_overlap' });
    await r.run();
    expect(r.retired()).toEqual(['A', 'S']);
  });

  it('equal timestamps: a new id inserted in the SAME run as the due site was last listed counts as known (<=)', async () => {
    // D and N are listed together in run 2 (same `at`), then D is gone for 2 complete walks: D is retired.
    const r = rig([complete(['D']), complete(['D', 'N']), complete(['N'])]);
    for (let i = 0; i < 3; i++) await r.run();
    expect(r.retired()).toEqual([]);
    const d = r.repo.siteRecords.get('D')!;
    const n = r.repo.siteRecords.get('N')!;
    expect(n.firstSeenAt.getTime()).toBe(d.lastSeenAt.getTime());
    await r.run();
    expect(r.retired()).toEqual(['D']);
  });

  it('one millisecond after: a new id first seen after the due site’s last sighting is not known', async () => {
    // D listed in run 1 alone; N first listed in run 2 (D already gone): never an overlap.
    const r = rig([complete(['D']), complete(['N'])]);
    for (let i = 0; i < 8; i++) await r.run();
    expect(r.retired()).toEqual([]);
  });

  it('impact: once an old site is stuck due (replaced id), with cap 1 no other site of the source ever retires', async () => {
    // 1270 replaced by 9001 (stuck: no_overlap). Later 9002 appears and 9001 disappears: due = {1270, 9001} = 2 > cap 1
    // (over_cap) on every run; 9001 is never retired and the run is partial forever. Fail-safe, but permanent until an
    // admin acts (there is no admin retire for a site record).
    const r = rig([
      complete(['1270']),
      complete(['9001']),
      complete(['9001']),
      complete(['9001', '9002']),
      complete(['9002']),
    ]);
    for (let i = 0; i < 10; i++) await r.run();
    expect(r.retired()).toEqual([]);
    const last = r.warnings.at(-1);
    expect(last).toMatchObject({ code: 'site_retire_blocked', reason: 'over_cap', wouldRetire: 2 });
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
