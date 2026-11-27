import { describe, expect, it } from 'vitest';
import { DEFAULT_LINKING_SETTINGS, parseLinkingSettings } from '../src/linking-settings.js';

describe('parseLinkingSettings', () => {
  it('uses the safe defaults when nothing is stored', () => {
    expect(parseLinkingSettings({})).toEqual({ settings: DEFAULT_LINKING_SETTINGS, invalid: [] });
    expect(DEFAULT_LINKING_SETTINGS).toEqual({
      nameMatch: 'suggest',
      createProjectsForNewSites: false,
      maxProjectsCreatedPerRun: 10,
    });
  });

  it('accepts each mode and the boolean', () => {
    for (const mode of ['off', 'suggest', 'auto'] as const) {
      expect(parseLinkingSettings({ 'linking.name_match': mode }).settings.nameMatch).toBe(mode);
    }
    expect(
      parseLinkingSettings({ 'linking.create_projects_for_new_sites': true }).settings
        .createProjectsForNewSites,
    ).toBe(true);
  });

  it('falls back (never to a looser value) and reports an invalid value', () => {
    const parsed = parseLinkingSettings({
      'linking.name_match': 'AUTO',
      'linking.create_projects_for_new_sites': 'true',
    });
    expect(parsed.settings).toEqual(DEFAULT_LINKING_SETTINGS);
    expect(parsed.invalid).toEqual(['linking.name_match', 'linking.create_projects_for_new_sites']);
    expect(parseLinkingSettings({ 'linking.name_match': null }).invalid).toEqual([
      'linking.name_match',
    ]);
  });
});

describe('linking.max_projects_created_per_run', () => {
  it('accepts an integer from 0 to 1000 and falls back to 10 otherwise', () => {
    const cap = (v: unknown) => parseLinkingSettings({ 'linking.max_projects_created_per_run': v });
    expect(cap(0).settings.maxProjectsCreatedPerRun).toBe(0);
    expect(cap(1000).settings.maxProjectsCreatedPerRun).toBe(1000);
    for (const bad of [-1, 1001, 2.5, '5', null]) {
      expect(cap(bad).settings.maxProjectsCreatedPerRun).toBe(10);
      expect(cap(bad).invalid).toEqual(['linking.max_projects_created_per_run']);
    }
  });
});
