import { describe, expect, it } from 'vitest';
import {
  classifySettingKey,
  DEFAULT_SITE_CATALOGUE_SETTINGS,
  isAdminEditableSettingKey,
  parseSiteCatalogueSettings,
  SITE_CATALOGUE_SETTING_KEYS,
} from '../src/settings.js';

/** D21-06d: the two site settings of the catalogue sync (migration 0020). */
describe('parseSiteCatalogueSettings', () => {
  it('reads the seeded production values', () => {
    expect(
      parseSiteCatalogueSettings({
        'catalogue.sites_enabled': true,
        'catalogue.retire_max_sites_per_run': 1,
      }),
    ).toEqual({
      settings: { sitesEnabled: true, retireMaxSitesPerRun: 1, retireProjectAfterHours: 24 },
      invalid: [],
    });
  });

  it('accepts false and the whole range 0 to 100', () => {
    for (const n of [0, 1, 5, 100]) {
      expect(
        parseSiteCatalogueSettings({
          'catalogue.sites_enabled': false,
          'catalogue.retire_max_sites_per_run': n,
        }),
      ).toEqual({
        settings: { sitesEnabled: false, retireMaxSitesPerRun: n, retireProjectAfterHours: 24 },
        invalid: [],
      });
    }
  });

  it('fails closed when nothing is stored: no sites call, retire cap 1, nothing reported invalid', () => {
    expect(parseSiteCatalogueSettings({})).toEqual({
      settings: { sitesEnabled: false, retireMaxSitesPerRun: 1, retireProjectAfterHours: 24 },
      invalid: [],
    });
    expect(DEFAULT_SITE_CATALOGUE_SETTINGS).toEqual({
      sitesEnabled: false,
      retireMaxSitesPerRun: 1,
      retireProjectAfterHours: 24,
    });
    expect(Object.isFrozen(DEFAULT_SITE_CATALOGUE_SETTINGS)).toBe(true);
  });

  it.each([['true'], [1], [0], [null], [{}], [[true]]])(
    'turns an invalid catalogue.sites_enabled (%j) off and names the key only',
    (value) => {
      const r = parseSiteCatalogueSettings({
        'catalogue.sites_enabled': value,
        'catalogue.retire_max_sites_per_run': 3,
      });
      expect(r.settings).toEqual({
        sitesEnabled: false,
        retireMaxSitesPerRun: 3,
        retireProjectAfterHours: 24,
      });
      expect(r.invalid).toEqual(['catalogue.sites_enabled']);
    },
  );

  it.each([
    [-1],
    [101],
    [1.5],
    ['1'],
    [null],
    [Number.NaN],
    [Number.POSITIVE_INFINITY],
    [true],
    [[1]],
  ])(
    'fails closed to 0 for an invalid catalogue.retire_max_sites_per_run (%j) and names the key only',
    (value) => {
      const r = parseSiteCatalogueSettings({
        'catalogue.sites_enabled': true,
        'catalogue.retire_max_sites_per_run': value,
      });
      expect(r.settings).toEqual({
        sitesEnabled: true,
        retireMaxSitesPerRun: 0,
        retireProjectAfterHours: 24,
      });
      expect(r.invalid).toEqual(['catalogue.retire_max_sites_per_run']);
    },
  );

  it('catalogue.retire_project_after_hours: 24 to 720 hours, never less than the 24 Ahmed decided', () => {
    for (const hours of [24, 48, 720]) {
      const r = parseSiteCatalogueSettings({ 'catalogue.retire_project_after_hours': hours });
      expect(r).toMatchObject({ settings: { retireProjectAfterHours: hours }, invalid: [] });
    }
    for (const value of [0, 1, 23, 721, 24.5, '24', null, true]) {
      const r = parseSiteCatalogueSettings({ 'catalogue.retire_project_after_hours': value });
      expect(r.settings.retireProjectAfterHours, JSON.stringify(value)).toBe(720);
      expect(r.invalid).toEqual(['catalogue.retire_project_after_hours']);
    }
  });

  it('ignores inherited keys (a prototype value is never read as a setting)', () => {
    const values = Object.create({
      'catalogue.sites_enabled': true,
      'catalogue.retire_max_sites_per_run': 50,
    }) as Record<string, unknown>;
    expect(parseSiteCatalogueSettings(values)).toEqual({
      settings: { sitesEnabled: false, retireMaxSitesPerRun: 1, retireProjectAfterHours: 24 },
      invalid: [],
    });
  });

  it('all keys are deploy-only: never editable through the API (Q53)', () => {
    for (const key of SITE_CATALOGUE_SETTING_KEYS) {
      expect(classifySettingKey(key)).toBe('deploy_only');
      expect(isAdminEditableSettingKey(key)).toBe(false);
    }
  });
});
