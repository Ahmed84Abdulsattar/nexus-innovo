import { describe, expect, it } from 'vitest';
import {
  catalogueSitesDetailsSchema,
  catalogueSyncDetailsSchema,
  catalogueWarningSchema,
  syncRunDetailsSchema,
} from '../src/sync-run.js';

/** D21-06d: the site step of the catalogue sync in `integration.sync_run.details` (counts and codes only). */
const base = {
  job: 'catalogue_sync',
  seen: 22,
  total: 22,
  complete: true,
  inserted: 0,
  updated: 0,
  unchanged: 22,
  reappeared: 0,
  missed: 0,
  retired: 0,
  linkTodos: 0,
  warnings: [],
} as const;

const sites = {
  state: 'read',
  listed: 3,
  total: 3,
  complete: true,
  inserted: 1,
  updated: 1,
  unchanged: 1,
  reappeared: 0,
  retired: 0,
  invalid: 0,
} as const;

const linking = {
  sites: 3,
  byIdentity: 1,
  autoLinked: 0,
  created: 0,
  suggested: 0,
  unmatched: 2,
  reappeared: 0,
  assetsPlaced: 0,
  assetsKept: 0,
};

describe('catalogue sync details: sites (D21-06)', () => {
  it('keeps reading a run written before D21-06 (no sites, no fieldsFed, no projectsRetired)', () => {
    const r = catalogueSyncDetailsSchema.parse({ ...base, linking });
    expect(r.sites).toBeUndefined();
    expect(r.linking?.fieldsFed).toBeUndefined();
    expect(r.linking?.projectsRetired).toBeUndefined();
  });

  it('reads the sites counts and the new linking counts, through the job union too', () => {
    const details = {
      ...base,
      linking: { ...linking, fieldsFed: 2, projectsRetired: 1 },
      sites,
    };
    expect(catalogueSyncDetailsSchema.parse(details)).toEqual(details);
    expect(syncRunDetailsSchema.parse(details)).toEqual(details);
  });

  it('reads the retired project ids (at most 100) and the project warnings (a count of at least 1)', () => {
    const ids = Array.from({ length: 101 }, (_, i) => `p${i}`);
    const details = {
      ...base,
      linking: { ...linking, projectsRetired: 101, retiredProjectIds: ids.slice(0, 100) },
      warnings: ['projects_retired', 'project_write_busy'].map((code) => ({ code, count: 2 })),
    };
    expect(syncRunDetailsSchema.parse(details)).toEqual(details);
    const tooMany = { ...details, linking: { ...details.linking, retiredProjectIds: ids } };
    expect(catalogueSyncDetailsSchema.safeParse(tooMany).success).toBe(false);
    for (const code of ['projects_retired', 'project_write_busy']) {
      const zero = { ...details, warnings: [{ code, count: 0 }] };
      expect(catalogueSyncDetailsSchema.safeParse(zero).success).toBe(false);
    }
  });

  it.each(['read', 'forbidden', 'disabled', 'failed'])('accepts the state %s', (state) => {
    expect(catalogueSitesDetailsSchema.parse({ ...sites, state }).state).toBe(state);
  });

  it('refuses an unknown state, a negative or fractional count', () => {
    expect(catalogueSitesDetailsSchema.safeParse({ ...sites, state: 'ok' }).success).toBe(false);
    expect(catalogueSitesDetailsSchema.safeParse({ ...sites, listed: -1 }).success).toBe(false);
    expect(catalogueSitesDetailsSchema.safeParse({ ...sites, retired: 0.5 }).success).toBe(false);
    expect(
      catalogueSyncDetailsSchema.safeParse({ ...base, linking: { ...linking, fieldsFed: -1 } })
        .success,
    ).toBe(false);
  });

  it('takes a null total, and an error code (never a message) for a failed step', () => {
    const failed = {
      ...sites,
      state: 'failed',
      listed: 0,
      total: null,
      complete: false,
      errorCode: 'DatomsApiError:503',
    };
    expect(catalogueSitesDetailsSchema.parse(failed)).toEqual(failed);
    for (const errorCode of ['', 'connect ECONNREFUSED 10.0.0.1:443 (see body)', 'x'.repeat(65)]) {
      expect(
        catalogueSitesDetailsSchema.safeParse({ ...failed, errorCode }).success,
        errorCode,
      ).toBe(false);
    }
  });

  it('carries no site names, ids or positions: unknown keys are dropped', () => {
    const parsed = catalogueSitesDetailsSchema.parse({
      ...sites,
      names: ['GHAFWOODS'],
      latitude: 25.1,
      externalIds: ['1270'],
    });
    expect(Object.keys(parsed).sort()).toEqual(
      [
        'complete',
        'inserted',
        'invalid',
        'listed',
        'reappeared',
        'retired',
        'state',
        'total',
        'unchanged',
        'updated',
      ].sort(),
    );
  });
});

describe('catalogue warnings: sites (D21-06)', () => {
  it('accepts sites_forbidden, sites_incomplete and site_retire_blocked', () => {
    expect(catalogueWarningSchema.parse({ code: 'sites_forbidden' })).toEqual({
      code: 'sites_forbidden',
    });
    expect(catalogueWarningSchema.parse({ code: 'sites_incomplete', listed: 2, total: 3 })).toEqual(
      {
        code: 'sites_incomplete',
        listed: 2,
        total: 3,
      },
    );
    expect(
      catalogueWarningSchema.parse({ code: 'sites_incomplete', listed: 0, total: null }).code,
    ).toBe('sites_incomplete');
    expect(
      catalogueWarningSchema.parse({ code: 'site_retire_blocked', wouldRetire: 2, maxPerRun: 1 }),
    ).toEqual({
      code: 'site_retire_blocked',
      wouldRetire: 2,
      maxPerRun: 1,
    });
  });

  it('refuses a malformed site warning', () => {
    expect(
      catalogueWarningSchema.safeParse({
        code: 'site_retire_blocked',
        wouldRetire: 0,
        maxPerRun: 1,
      }).success,
    ).toBe(false);
    expect(
      catalogueWarningSchema.safeParse({ code: 'sites_incomplete', listed: -1, total: 3 }).success,
    ).toBe(false);
    expect(catalogueWarningSchema.safeParse({ code: 'sites_unknown' }).success).toBe(false);
  });
});
