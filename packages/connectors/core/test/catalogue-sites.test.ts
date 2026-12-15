import {
  catalogueSyncDetailsSchema,
  DEFAULT_SITE_CATALOGUE_SETTINGS,
  type CatalogueWarning,
} from '@nexus/shared';
import { describe, expect, it } from 'vitest';
import {
  InMemoryCatalogueRepository,
  runCatalogueSync,
  siteStepErrorCode,
  type AssetTypeRef,
  type CatalogueSettings,
  type ListSitesOptions,
  type SourceAsset,
  type SourceCatalogue,
  type SourceSite,
  type SourceSiteCatalogue,
} from '../src/index.js';

/**
 * D21-06e: the site step of the catalogue sync (pure, in memory). The SQL side is tested in
 * `apps/worker/test/d21-06e-sites-db.test.ts`.
 */

const types: AssetTypeRef[] = [
  { id: 't-dg', code: 'diesel_generator', sourceNames: ['DG Set'] },
  { id: 't-gen', code: 'generic', sourceNames: [] },
];

const base: CatalogueSettings = {
  retireAfterMisses: 2,
  retireMaxFraction: 0.05,
  sites: { sitesEnabled: true, retireMaxSitesPerRun: 1, retireProjectAfterHours: 24 },
};

const asset = (id: string, over: Partial<SourceAsset> = {}): SourceAsset => ({
  externalId: id,
  name: `Asset ${id}`,
  sourceTypeName: 'DG Set',
  ...over,
});

const assetWalk = (assets: SourceAsset[]): SourceCatalogue => ({
  assets,
  total: assets.length,
  complete: true,
});

const site = (id: string, over: Partial<SourceSite> = {}): SourceSite => ({
  externalId: id,
  name: `Site ${id}`,
  ...over,
});

/** A complete walk of these sites, as the client reports it. */
const complete = (sites: SourceSite[]): SourceSiteCatalogue => ({
  sites,
  total: sites.length,
  complete: true,
  invalidRows: 0,
  capped: false,
});

/** An error shaped like the client's (recognised by fields, never by import). */
function shaped(name: string, fields: Record<string, unknown>): Error {
  const e = new Error(`${name}: a message with a body that must never be stored`);
  Object.defineProperty(e, 'name', { value: name });
  return Object.assign(e, fields);
}
const forbidden = () =>
  shaped('DatomsApiError', {
    status: 403,
    kind: 'auth',
    authScope: 'endpoint',
    endpoint: 'sites.list',
  });
const unauthorized = () =>
  shaped('DatomsApiError', { status: 401, kind: 'auth', authScope: 'all', endpoint: 'sites.list' });
const rateLimited = () =>
  shaped('DatomsApiError', { status: 429, kind: 'rate_limited', endpoint: 'sites.list' });
const budgetSkipped = () => shaped('BudgetSkippedError', { waitMs: 60_000, reason: 'budget' });

type SitesAnswer =
  SourceSiteCatalogue | Error | ((o?: ListSitesOptions) => Promise<SourceSiteCatalogue>);

/**
 * One catalogue world: the asset walk stays the same, the site walks are served in order (the last repeats).
 * `sites: undefined` = a connector without a site list.
 */
function rig(answers: SitesAnswer[] | undefined, settings: CatalogueSettings = base) {
  const repo = new InMemoryCatalogueRepository(types);
  const warnings: CatalogueWarning[] = [];
  let assets = [asset('1', { sourceSite: { externalId: 'S1', name: 'Site S1' } })];
  let siteCalls = 0;
  let assetCalls = 0;
  let clock = Date.parse('2026-12-08T08:00:00Z');
  const connector = {
    sourceSystem: 'datoms',
    listAssets: () => {
      assetCalls++;
      return Promise.resolve(assetWalk(assets));
    },
    ...(answers
      ? {
          listSites: (o?: ListSitesOptions): Promise<SourceSiteCatalogue> => {
            siteCalls++;
            const a = answers[Math.min(siteCalls, answers.length) - 1]!;
            if (a instanceof Error) return Promise.reject(a);
            if (typeof a === 'function') return a(o);
            return Promise.resolve(a);
          },
        }
      : {}),
  };
  const run = (signal?: AbortSignal) => {
    clock += 60 * 60_000; // an hourly catalogue
    return runCatalogueSync({
      connector,
      repo,
      settings,
      onWarning: (w) => warnings.push(w),
      now: () => new Date((clock += 1_000)),
      ...(signal ? { signal } : {}),
    });
  };
  return {
    repo,
    warnings,
    run,
    calls: () => ({ sites: siteCalls, assets: assetCalls }),
    setAssets: (a: SourceAsset[]) => (assets = a),
  };
}

const codes = (ws: CatalogueWarning[]) => ws.map((w) => w.code);

describe('site step: when it runs', () => {
  it('a connector without a site list has no site step and no details.sites', async () => {
    const r = rig(undefined);
    const { details } = await r.run();
    expect(details.sites).toBeUndefined();
    expect(details.inserted).toBe(1);
  });

  it('catalogue.sites_enabled = false: disabled, no call; absent settings fail closed the same way', async () => {
    const off = rig([complete([site('A')])], {
      ...base,
      sites: { sitesEnabled: false, retireMaxSitesPerRun: 1, retireProjectAfterHours: 24 },
    });
    expect((await off.run()).details.sites).toMatchObject({ state: 'disabled', listed: 0 });
    expect(off.calls().sites).toBe(0);
    expect(DEFAULT_SITE_CATALOGUE_SETTINGS.sitesEnabled).toBe(false);
    const absent = rig([complete([site('A')])], { retireAfterMisses: 2, retireMaxFraction: 0.05 });
    expect((await absent.run()).details.sites?.state).toBe('disabled');
    expect(absent.calls().sites).toBe(0);
  });

  it('one site list call per run, before the asset walk; the details parse and hold counts only', async () => {
    const order: string[] = [];
    const repo = new InMemoryCatalogueRepository(types);
    const { details } = await runCatalogueSync({
      connector: {
        sourceSystem: 'datoms',
        listSites: () => {
          order.push('sites');
          return Promise.resolve(complete([site('A', { latitude: 25.1, longitude: 55.2 })]));
        },
        listAssets: () => {
          order.push('assets');
          return Promise.resolve(assetWalk([asset('1')]));
        },
      },
      repo,
      settings: base,
    });
    expect(order).toEqual(['sites', 'assets']);
    const parsed = catalogueSyncDetailsSchema.parse(details);
    expect(parsed.sites).toEqual({
      state: 'read',
      listed: 1,
      total: 1,
      complete: true,
      inserted: 1,
      updated: 0,
      unchanged: 0,
      reappeared: 0,
      retired: 0,
      invalid: 0,
    });
    expect(JSON.stringify(details.sites)).not.toMatch(/Site A|25\.1|55\.2|"A"/);
  });
});

describe('site step: records', () => {
  it('inserts, then a re-run writes nothing; a change is written on change only', async () => {
    const first = [
      site('A', {
        siteTypeId: '12',
        siteTypeName: 'Water Treatment Plant',
        latitude: 18.5,
        longitude: 73.8,
      }),
      site('B'),
    ];
    const r = rig([
      complete(first),
      complete(first),
      complete([first[0]!, { ...first[1]!, name: 'Site B renamed' }]),
    ]);
    expect((await r.run()).details.sites).toMatchObject({ inserted: 2, updated: 0, unchanged: 0 });
    const a = r.repo.siteRecords.get('A')!;
    expect(a).toMatchObject({
      name: 'Site A',
      siteTypeId: '12',
      siteTypeName: 'Water Treatment Plant',
      latitude: 18.5,
      longitude: 73.8,
      retiredAt: null,
      writes: 1,
    });
    const firstSeen = a.firstSeenAt;

    const again = (await r.run()).details.sites!;
    expect(again).toMatchObject({ inserted: 0, updated: 0, unchanged: 2, complete: true });
    expect(r.repo.siteRecords.get('A')!.writes).toBe(1);
    // last_seen_at moves every run that lists the site; first_seen_at never.
    expect(r.repo.siteRecords.get('A')!.lastSeenAt.getTime()).toBeGreaterThan(firstSeen.getTime());
    expect(r.repo.siteRecords.get('A')!.firstSeenAt).toEqual(firstSeen);

    const renamed = (await r.run()).details.sites!;
    expect(renamed).toMatchObject({ updated: 1, unchanged: 1 });
    expect(r.repo.siteRecords.get('B')!.name).toBe('Site B renamed');
    expect(r.repo.siteRecords.get('A')!.writes).toBe(1);
  });

  it('an absent name keeps the stored one; a null type or position pair clears the record (as reported)', async () => {
    const r = rig([
      complete([
        site('A', { siteTypeId: '7', siteTypeName: 'Plant', latitude: 25.2, longitude: 55.3 }),
      ]),
      complete([{ externalId: 'A' }]),
    ]);
    await r.run();
    expect((await r.run()).details.sites).toMatchObject({ updated: 1 });
    expect(r.repo.siteRecords.get('A')).toMatchObject({
      name: 'Site A',
      siteTypeId: null,
      siteTypeName: null,
      latitude: null,
      longitude: null,
    });
  });

  it('a position with more decimals than numeric(9,6) is not a change on every run', async () => {
    const s = site('A', { latitude: 25.123456789, longitude: 55.987654321 });
    const r = rig([complete([s])]);
    await r.run();
    expect((await r.run()).details.sites).toMatchObject({ updated: 0, unchanged: 1 });
  });

  it('a retired record that is listed again comes back (reappeared)', async () => {
    const r = rig([complete([site('A'), site('B')])]);
    await r.run();
    r.repo.siteRecords.get('B')!.retiredAt = new Date('2026-12-01T00:00:00Z');
    const { details } = await r.run();
    expect(details.sites).toMatchObject({ reappeared: 1, unchanged: 2 });
    expect(r.repo.siteRecords.get('B')!.retiredAt).toBeNull();
  });
});

describe('site step: safe retire', () => {
  const ab = complete([site('A'), site('B')]);
  const a = complete([site('A')]);

  it('a site missing from 2 complete walks is retired with its active link, never deleted', async () => {
    const r = rig([ab, a, a, a]);
    r.repo.links.set('B', { projectId: 'p-b', retired: false, method: 'created' });
    await r.run();
    // Miss 1: not yet.
    expect((await r.run()).details.sites?.retired).toBe(0);
    expect(r.repo.siteRecords.get('B')!.retiredAt).toBeNull();
    // Miss 2: retired.
    const { details } = await r.run();
    expect(details.sites).toMatchObject({ retired: 1, complete: true });
    expect(r.repo.siteRecords.get('B')!.retiredAt).not.toBeNull();
    expect(r.repo.siteRecords.has('B')).toBe(true);
    expect(r.repo.links.get('B')).toMatchObject({ retired: true, projectId: 'p-b' });
    // Already retired: nothing more.
    expect((await r.run()).details.sites?.retired).toBe(0);
  });

  it('incomplete walks, 403s and failures retire nothing and count no miss', async () => {
    const incomplete: SourceSiteCatalogue = { ...a, complete: false, total: 3, invalidRows: 1 };
    const r = rig([ab, incomplete, forbidden(), budgetSkipped(), incomplete, a]);
    await r.run();
    for (let i = 0; i < 4; i++) expect((await r.run()).details.sites?.retired).toBe(0);
    // The first complete miss is miss 1 only: the incomplete and failed runs are not complete site walks.
    const { details } = await r.run();
    expect(details.sites).toMatchObject({ complete: true, retired: 0 });
    expect(r.repo.siteRecords.get('B')!.retiredAt).toBeNull();
    expect(codes(r.warnings)).toContain('sites_incomplete');
  });

  it('more due than catalogue.retire_max_sites_per_run: none retired, site_retire_blocked (over_cap)', async () => {
    const abc = complete([site('A'), site('B'), site('C')]);
    const r = rig([abc, a, a]);
    await r.run();
    await r.run();
    const { details } = await r.run();
    expect(details.sites?.retired).toBe(0);
    expect(r.warnings).toContainEqual({
      code: 'site_retire_blocked',
      wouldRetire: 2,
      maxPerRun: 1,
      reason: 'over_cap',
    });
    expect([...r.repo.siteRecords.values()].every((s) => s.retiredAt === null)).toBe(true);
    // The cap is a setting: 2 lets both go.
    const wide = rig([abc, a, a], {
      ...base,
      sites: { sitesEnabled: true, retireMaxSitesPerRun: 2, retireProjectAfterHours: 24 },
    });
    await wide.run();
    await wide.run();
    expect((await wide.run()).details.sites?.retired).toBe(2);
  });

  it('catalogue.retire_max_sites_per_run = 0 retires nothing', async () => {
    const r = rig([ab, a, a], {
      ...base,
      sites: { sitesEnabled: true, retireMaxSitesPerRun: 0, retireProjectAfterHours: 24 },
    });
    await r.run();
    await r.run();
    expect((await r.run()).details.sites?.retired).toBe(0);
    expect(codes(r.warnings)).toContain('site_retire_blocked');
  });

  it('M1: a complete walk of 0 sites while active records exist retires nothing and records site_retire_blocked', async () => {
    const one = complete([site('A')]);
    const empty = complete([]);
    const r = rig([one, empty, empty, empty, empty]);
    await r.run();
    for (let i = 0; i < 4; i++) {
      const { details } = await r.run();
      expect(details.sites).toMatchObject({ state: 'read', complete: true, listed: 0, retired: 0 });
    }
    expect(r.repo.siteRecords.get('A')!.retiredAt).toBeNull();
    const blocked = r.warnings.filter((w) => w.code === 'site_retire_blocked');
    expect(blocked).toHaveLength(4);
    expect(blocked[0]).toEqual({
      code: 'site_retire_blocked',
      wouldRetire: 1,
      maxPerRun: 1,
      reason: 'empty_walk',
    });
  });

  it('M1: two sites, two empty walks: the last active site of a source is never retired', async () => {
    const r = rig([ab, complete([]), complete([]), complete([]), complete([])], {
      ...base,
      sites: { sitesEnabled: true, retireMaxSitesPerRun: 100, retireProjectAfterHours: 24 },
    });
    await r.run();
    for (let i = 0; i < 4; i++) await r.run();
    expect([...r.repo.siteRecords.values()].filter((s) => s.retiredAt === null)).toHaveLength(2);
  });

  it('Q131: an empty walk is no miss and does not reset the count', async () => {
    const full = complete([site('A'), site('B')]);
    const without = complete([site('B')]);
    const empty = complete([]);
    const once = rig([full, empty, empty, without, empty]);
    for (let run = 1; run <= 5; run++) expect((await once.run()).details.sites?.retired).toBe(0);
    const twice = rig([full, without, empty, empty, without]);
    for (let run = 1; run <= 4; run++) expect((await twice.run()).details.sites?.retired).toBe(0);
    expect((await twice.run()).details.sites?.retired).toBe(1);
  });

  it('an empty walk with no site records is a valid, quiet answer', async () => {
    const r = rig([complete([])]);
    const { details } = await r.run();
    expect(details.sites).toMatchObject({ state: 'read', complete: true, listed: 0 });
    expect(r.warnings).toEqual([]);
  });

  it('retire_after_misses = 1 retires on the first complete miss (still capped and never the last site)', async () => {
    const r = rig([ab, a], { ...base, retireAfterMisses: 1 });
    await r.run();
    expect((await r.run()).details.sites?.retired).toBe(1);
  });

  it('L1: walks that list only NEW ids never retire the last known site (no_overlap)', async () => {
    // One known site 1270; every later complete walk lists only N1. The baseline moves forward each run, but N1 was
    // never seen together with 1270, so it never counts as known: 1270 is never retired and no_overlap repeats on
    // every due run (runs 2 to 5; the re-check of L1 found run 3 retired it when "known" followed the baseline).
    const r = rig([complete([site('1270')]), complete([site('N1')])]); // the last answer repeats
    await r.run(); // run 0
    await r.run(); // run 1: miss 1, not due yet
    for (let run = 2; run <= 5; run++) {
      r.warnings.length = 0;
      const { details } = await r.run();
      expect(details.sites, `run ${run}`).toMatchObject({ complete: true, retired: 0 });
      expect(r.repo.siteRecords.get('1270')!.retiredAt, `run ${run}`).toBeNull();
      expect(r.warnings, `run ${run}`).toEqual([
        { code: 'site_retire_blocked', wouldRetire: 1, maxPerRun: 1, reason: 'no_overlap' },
      ]);
    }
    // A and B seen together, then B gone (with or without a new id listed): B is still retired after 2 misses.
    const ok = rig([
      complete([site('A'), site('B')]),
      complete([site('A'), site('N1')]),
      complete([site('A'), site('N1')]),
    ]);
    await ok.run();
    expect((await ok.run()).details.sites?.retired).toBe(0);
    expect((await ok.run()).details.sites?.retired).toBe(1);
    expect(ok.repo.siteRecords.get('B')!.retiredAt).not.toBeNull();
  });

  it('a retirement in a run whose asset walk then fails stays on record in the failed run details', async () => {
    const r = rig([complete([site('A'), site('B')]), complete([site('A')])]);
    await r.run();
    await r.run(); // miss 1
    r.repo.markSeen = () => Promise.reject(new Error('asset write failed'));
    await expect(r.run()).rejects.toThrow('asset write failed');
    const failed = r.repo.runs.at(-1)!;
    expect(failed.status).toBe('failed');
    expect(r.repo.siteRecords.get('B')!.retiredAt).not.toBeNull();
    expect(failed.details).toMatchObject({
      complete: false,
      seen: 0,
      retired: 0,
      sites: { state: 'read', complete: true, retired: 1 },
    });
    expect(failed.itemsWritten).toBe(1);
    expect(catalogueSyncDetailsSchema.parse(failed.details)).toEqual(failed.details);
    // A failed run never counts as a complete site walk: the next run starts its own count.
    expect(await r.repo.loadSiteRetireBaseline('datoms', 2)).toBeDefined();
    expect(await r.repo.loadSiteRetireBaseline('datoms', 3)).toBeUndefined();
  });

  it('a failed site step followed by a failed asset walk: the failed run records the failed step', async () => {
    const r = rig([complete([site('A')])]);
    r.repo.loadSiteRecords = () => Promise.reject(new Error('db down'));
    r.repo.loadAssets = () => Promise.reject(new Error('db down'));
    await expect(r.run()).rejects.toThrow('db down');
    // The site step turns its own database error into a failed step, so the run fails in the asset walk.
    expect(r.repo.runs.at(-1)!.details?.sites).toMatchObject({ state: 'failed' });
  });

  it('L2: the store re-checks the miss rule per row (a site seen since the baseline is never retired)', async () => {
    const r = rig([complete([site('A')])]);
    await r.run();
    const seen = r.repo.siteRecords.get('A')!.lastSeenAt;
    expect(await r.repo.retireSites('datoms', ['A'], new Date(), seen)).toBe(0);
    expect(r.repo.siteRecords.get('A')!.retiredAt).toBeNull();
    expect(
      await r.repo.retireSites('datoms', ['A'], new Date(), new Date(seen.getTime() + 1)),
    ).toBe(1);
  });
});

describe('site step: errors never stop the asset walk', () => {
  it('403 (endpoint-scoped): forbidden + sites_forbidden every run, nothing written, the asset walk goes on', async () => {
    const r = rig([forbidden()]);
    const first = await r.run();
    expect(first.details.sites).toEqual({
      state: 'forbidden',
      listed: 0,
      total: null,
      complete: false,
      inserted: 0,
      updated: 0,
      unchanged: 0,
      reappeared: 0,
      retired: 0,
      invalid: 0,
    });
    expect(first.details).toMatchObject({ inserted: 1, complete: true });
    expect(r.repo.assets.has('1')).toBe(true);
    expect(r.repo.siteRecords.size).toBe(0);
    expect(r.repo.runs.at(-1)?.status).toBe('partial');
    await r.run();
    expect(codes(r.warnings).filter((c) => c === 'sites_forbidden')).toHaveLength(2);
    expect(r.calls()).toEqual({ sites: 2, assets: 2 });
  });

  it('401 is the shared auth failure: the run fails (the job trips the shared pause)', async () => {
    const r = rig([unauthorized()]);
    await expect(r.run()).rejects.toMatchObject({ name: 'DatomsApiError', status: 401 });
    expect(r.repo.runs.at(-1)?.status).toBe('failed');
    expect(r.calls().assets).toBe(0);
  });

  it.each([
    ['a 429', rateLimited(), 'DatomsApiError:429'],
    ['a budget skip', budgetSkipped(), 'BudgetSkippedError'],
    ['a 502', shaped('DatomsApiError', { status: 502, kind: 'server' }), 'DatomsApiError:502'],
    ['a network error', shaped('DatomsNetworkError', { code: 'ECONNRESET' }), 'DatomsNetworkError'],
  ])('%s: failed with a code only, the asset walk goes on', async (_label, error, code) => {
    const r = rig([complete([site('A')]), error]);
    await r.run();
    const { details } = await r.run();
    expect(details.sites).toMatchObject({
      state: 'failed',
      complete: false,
      retired: 0,
      errorCode: code,
    });
    expect(JSON.stringify(details)).not.toContain('must never be stored');
    expect(details).toMatchObject({ complete: true, seen: 1 });
    expect(r.repo.siteRecords.get('A')!.retiredAt).toBeNull();
    // L3: a warning, so the run is partial and the alert rules see it.
    expect(details.warnings).toEqual([{ code: 'sites_failed', errorCode: code }]);
    expect(r.repo.runs.at(-1)?.status).toBe('partial');
    expect(catalogueSyncDetailsSchema.parse(details)).toEqual(details);
  });

  it('a database error in the site step is a failed step, not a failed run', async () => {
    const r = rig([complete([site('A')])]);
    r.repo.upsertSites = () =>
      Promise.reject(shaped('error', { code: '57014', message: 'password=secret host=db' }));
    const { details } = await r.run();
    expect(details.sites).toMatchObject({ state: 'failed', errorCode: 'error' });
    expect(details.warnings).toEqual([{ code: 'sites_failed', errorCode: 'error' }]);
    expect(JSON.stringify(details)).not.toMatch(/secret|57014/);
    expect(details.inserted).toBe(1);
  });

  it('I1: an endpoint-scoped refusal of ANOTHER endpoint inside listSites is a failed step, not sites_forbidden', async () => {
    const assets403 = shaped('DatomsApiError', {
      status: 403,
      kind: 'auth',
      authScope: 'endpoint',
      endpoint: 'assets.list',
    });
    const r = rig([assets403]);
    const { details } = await r.run();
    expect(details.sites).toMatchObject({ state: 'failed', errorCode: 'DatomsApiError:403' });
    expect(codes(r.warnings)).toEqual(['sites_failed']);
    // The site list's own 403, with or without an endpoint name, is forbidden.
    for (const e of [forbidden(), shaped('X', { kind: 'auth', authScope: 'endpoint' })]) {
      const f = rig([e]);
      expect((await f.run()).details.sites?.state).toBe('forbidden');
    }
  });

  it('abort between pages: the run stops (nothing else is written)', async () => {
    const ctl = new AbortController();
    const r = rig([
      (o) => {
        ctl.abort(new Error('lock lost'));
        o?.signal?.throwIfAborted();
        return Promise.resolve(complete([site('A')]));
      },
    ]);
    await expect(r.run(ctl.signal)).rejects.toThrow('lock lost');
    expect(r.calls().assets).toBe(0);
    expect(r.repo.siteRecords.size).toBe(0);
  });

  it('siteStepErrorCode keeps a name and an HTTP status only', () => {
    expect(siteStepErrorCode(rateLimited())).toBe('DatomsApiError:429');
    expect(siteStepErrorCode(shaped('bad name with spaces', { status: 999 }))).toBe('Error');
    expect(siteStepErrorCode('a string')).toBe('Error');
    expect(siteStepErrorCode(shaped('BudgetSkippedError', { status: '429' }))).toBe(
      'BudgetSkippedError',
    );
  });
});
