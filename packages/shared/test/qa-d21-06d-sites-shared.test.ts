import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  CATALOGUE_SITES_STATES,
  catalogueSyncDetailsSchema,
  catalogueWarningSchema,
  syncRunDetailsSchema,
} from '../src/sync-run.js';
import {
  DEPLOY_ONLY_SETTING_KEYS,
  parseAdminSettingValue,
  parseSiteCatalogueSettings,
  SITE_CATALOGUE_SETTING_KEYS,
} from '../src/settings.js';

/**
 * QA D21-06d: the shared site settings parser and the sites part of the catalogue sync details, as the worker
 * (D21-06e) will feed them: core.setting values as node-postgres returns jsonb, and details written by a buggy or
 * hostile caller (extra keys must never survive into integration.sync_run.details).
 */

describe('parseSiteCatalogueSettings with values as stored in core.setting (jsonb via pg)', () => {
  it('reads the migration seed (jsonb true and 1) as on and a cap of 1', () => {
    // node-postgres parses jsonb: 'true' -> true, '1' -> 1.
    const fromDb = JSON.parse(
      '{"catalogue.sites_enabled": true, "catalogue.retire_max_sites_per_run": 1}',
    ) as Record<string, unknown>;
    expect(parseSiteCatalogueSettings(fromDb)).toEqual({
      settings: { sitesEnabled: true, retireMaxSitesPerRun: 1, retireProjectAfterHours: 24 },
      invalid: [],
    });
  });

  it('a jsonb string "true" or "5" (hand-written by an operator) is invalid: sites off, cap 0 (fail closed), keys named', () => {
    const fromDb = JSON.parse(
      '{"catalogue.sites_enabled": "true", "catalogue.retire_max_sites_per_run": "5"}',
    ) as Record<string, unknown>;
    const r = parseSiteCatalogueSettings(fromDb);
    expect(r.settings).toEqual({
      sitesEnabled: false,
      retireMaxSitesPerRun: 0,
      retireProjectAfterHours: 24,
    });
    expect(r.invalid.sort()).toEqual([
      'catalogue.retire_max_sites_per_run',
      'catalogue.sites_enabled',
    ]);
    // Never the values.
    expect(JSON.stringify(r.invalid)).not.toMatch(/"5"|"true"/);
  });

  it('each key falls back on its own: a missing switch stays off while a valid cap is kept, and the other way round', () => {
    expect(parseSiteCatalogueSettings({ 'catalogue.retire_max_sites_per_run': 7 })).toEqual({
      settings: { sitesEnabled: false, retireMaxSitesPerRun: 7, retireProjectAfterHours: 24 },
      invalid: [],
    });
    expect(parseSiteCatalogueSettings({ 'catalogue.sites_enabled': true })).toEqual({
      settings: { sitesEnabled: true, retireMaxSitesPerRun: 1, retireProjectAfterHours: 24 },
      invalid: [],
    });
  });

  it('an own key holding undefined counts as missing, not invalid', () => {
    expect(
      parseSiteCatalogueSettings({
        'catalogue.sites_enabled': undefined,
        'catalogue.retire_max_sites_per_run': undefined,
      }),
    ).toEqual({
      settings: { sitesEnabled: false, retireMaxSitesPerRun: 1, retireProjectAfterHours: 24 },
      invalid: [],
    });
  });

  it('whole numbers written as 1e2, 100.0 or -0 are whole numbers; 0 is a valid cap (no site is ever retired)', () => {
    expect(
      parseSiteCatalogueSettings({
        'catalogue.retire_max_sites_per_run': JSON.parse('1e2') as number,
      }).settings.retireMaxSitesPerRun,
    ).toBe(100);
    expect(
      parseSiteCatalogueSettings({
        'catalogue.retire_max_sites_per_run': JSON.parse('100.0') as number,
      }).settings.retireMaxSitesPerRun,
    ).toBe(100);
    expect(
      parseSiteCatalogueSettings({ 'catalogue.retire_max_sites_per_run': -0 }).settings
        .retireMaxSitesPerRun === 0,
    ).toBe(true);
    expect(parseSiteCatalogueSettings({ 'catalogue.retire_max_sites_per_run': 0 })).toEqual({
      settings: { sitesEnabled: false, retireMaxSitesPerRun: 0, retireProjectAfterHours: 24 },
      invalid: [],
    });
    for (const bad of [1e3, 2 ** 53, -100, 100.5]) {
      const r = parseSiteCatalogueSettings({ 'catalogue.retire_max_sites_per_run': bad });
      expect(r.settings.retireMaxSitesPerRun, String(bad)).toBe(0);
      expect(r.invalid).toEqual(['catalogue.retire_max_sites_per_run']);
    }
  });

  it('ignores every other key and does not mutate its input', () => {
    const values = Object.freeze({
      'catalogue.sites_enabled': true,
      'catalogue.retire_max_sites_per_run': 2,
      'catalogue.retire_max_fraction': 0.5,
      'catalogue.retire_after_misses': 9,
      'Catalogue.Sites_Enabled': false,
    });
    expect(parseSiteCatalogueSettings(values)).toEqual({
      settings: { sitesEnabled: true, retireMaxSitesPerRun: 2, retireProjectAfterHours: 24 },
      invalid: [],
    });
  });

  it('both keys are deploy-only and the admin settings parser refuses them', () => {
    for (const key of SITE_CATALOGUE_SETTING_KEYS) {
      expect(DEPLOY_ONLY_SETTING_KEYS as readonly string[]).toContain(key);
      expect(parseAdminSettingValue(key, key.endsWith('enabled') ? false : 50).ok).toBe(false);
    }
  });
});

describe('catalogue sync details: sites, as the worker will write them', () => {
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
    listed: 0,
    total: 0,
    complete: true,
    inserted: 0,
    updated: 0,
    unchanged: 0,
    reappeared: 0,
    retired: 0,
    invalid: 0,
  } as const;

  it('can record the M1 stop: a complete walk of 0 sites while records exist, and the last active site (wouldRetire <= maxPerRun)', () => {
    const details = {
      ...base,
      sites,
      warnings: [
        { code: 'site_retire_blocked', wouldRetire: 3, maxPerRun: 1 },
        { code: 'site_retire_blocked', wouldRetire: 1, maxPerRun: 1 },
      ],
    };
    expect(syncRunDetailsSchema.parse(details)).toEqual(details);
  });

  it('a 403, a disabled switch and a failure parse with zero counts and no total', () => {
    for (const state of CATALOGUE_SITES_STATES.filter((s) => s !== 'read')) {
      const d = {
        ...base,
        sites: { ...sites, state, total: null, complete: false },
        warnings: state === 'forbidden' ? [{ code: 'sites_forbidden' }] : [],
      };
      expect(catalogueSyncDetailsSchema.parse(d).sites?.state).toBe(state);
    }
  });

  it('strips site names, ids and positions smuggled into warnings, the sites step and linking, through the job union', () => {
    const hostile = {
      ...base,
      sites: { ...sites, siteNames: ['GHAFWOODS'], latitude: 25.2 },
      linking: {
        sites: 1,
        byIdentity: 1,
        autoLinked: 0,
        created: 0,
        suggested: 0,
        unmatched: 0,
        reappeared: 0,
        assetsPlaced: 0,
        assetsKept: 0,
        fieldsFed: 1,
        projectsRetired: 0,
        fedPositions: [{ lat: 25.2, lon: 55.3 }],
      },
      warnings: [
        {
          code: 'site_retire_blocked',
          wouldRetire: 2,
          maxPerRun: 1,
          externalIds: ['4127', '4130'],
        },
        { code: 'sites_incomplete', listed: 1, total: 2, names: ['Pune WTP'] },
        { code: 'sites_forbidden', message: 'HTTP 403 body' },
      ],
    };
    const text = JSON.stringify(syncRunDetailsSchema.parse(hostile));
    for (const leak of [
      'GHAFWOODS',
      '25.2',
      '55.3',
      '4127',
      '4130',
      'Pune',
      'HTTP 403 body',
      'siteNames',
      'fedPositions',
      'externalIds',
    ]) {
      expect(text, leak).not.toContain(leak);
    }
  });

  it('refuses an error code that is a message or a body, not a code', () => {
    for (const errorCode of ['Pune WTP', 'site 4127 failed', '{"error":1}', 'x'.repeat(65), '']) {
      expect(
        catalogueSyncDetailsSchema.safeParse({
          ...base,
          sites: { ...sites, state: 'failed', complete: false, errorCode },
        }).success,
        errorCode,
      ).toBe(false);
    }
  });

  it('negative or fractional fieldsFed / projectsRetired are refused', () => {
    const linking = {
      sites: 1,
      byIdentity: 1,
      autoLinked: 0,
      created: 0,
      suggested: 0,
      unmatched: 0,
      reappeared: 0,
      assetsPlaced: 0,
      assetsKept: 0,
    };
    for (const extra of [
      { fieldsFed: -1 },
      { fieldsFed: 0.5 },
      { projectsRetired: -1 },
      { projectsRetired: 1.5 },
    ]) {
      expect(
        catalogueSyncDetailsSchema.safeParse({ ...base, linking: { ...linking, ...extra } })
          .success,
        JSON.stringify(extra),
      ).toBe(false);
    }
  });

  it('accepts warnings in any mix with the older catalogue warnings', () => {
    const w = [{ code: 'sites_forbidden' }, { code: 'sites_incomplete', listed: 0, total: null }];
    for (const x of w) expect(catalogueWarningSchema.safeParse(x).success).toBe(true);
  });
});

describe('no hard-coded sites, site types or labels (rule 3)', () => {
  it('settings.ts and sync-run.ts name no fixture site, site type or position', () => {
    for (const file of ['../src/settings.ts', '../src/sync-run.ts']) {
      const src = readFileSync(fileURLToPath(new URL(file, import.meta.url)), 'utf8');
      for (const needle of [
        /GHAFWOODS/i,
        /Pune/i,
        /Chakan/i,
        /Water Treatment/i,
        /\b1270\b/,
        /\b4127\b/,
        /\b4130\b/,
        /\bcategory_(id|name)\b/,
      ]) {
        expect(src, `${file} ${String(needle)}`).not.toMatch(needle);
      }
    }
  });
});
