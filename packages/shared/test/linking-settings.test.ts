import { describe, expect, it } from 'vitest';
import { DEFAULT_LINKING_SETTINGS, parseLinkingSettings } from '../src/linking-settings.js';

describe('parseLinkingSettings', () => {
  it('uses the safe defaults when nothing is stored', () => {
    expect(parseLinkingSettings({})).toEqual({ settings: DEFAULT_LINKING_SETTINGS, invalid: [] });
    expect(DEFAULT_LINKING_SETTINGS).toEqual({
      nameMatch: 'suggest',
      createProjectsForNewSites: false,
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
