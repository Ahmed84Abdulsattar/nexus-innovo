import { z } from 'zod';

/**
 * The `linking.*` settings of `core.setting` (ADR 0012 section 4.1), read by the worker's site linking
 * (S3-02) and the admin link-todo API.
 *
 * - `linking.name_match`: `off` | `suggest` | `auto`. Default and fallback `suggest`: a person confirms a
 *   name match, because a wrong automatic link would show equipment to the wrong project's users.
 * - `linking.create_projects_for_new_sites`: boolean. Default and fallback `false`.
 *
 * A missing or invalid value never throws and never loosens anything: it falls back to the safe default and
 * is reported in `invalid`, so the caller can log it (the stored value itself is not echoed).
 */
export const LINKING_NAME_MATCH_MODES = ['off', 'suggest', 'auto'] as const;
export type LinkingNameMatchMode = (typeof LINKING_NAME_MATCH_MODES)[number];

export const LINKING_SETTING_KEYS = [
  'linking.name_match',
  'linking.create_projects_for_new_sites',
] as const;

export const linkingNameMatchSchema = z.enum(LINKING_NAME_MATCH_MODES);

export interface LinkingSettings {
  nameMatch: LinkingNameMatchMode;
  createProjectsForNewSites: boolean;
}

export const DEFAULT_LINKING_SETTINGS: LinkingSettings = {
  nameMatch: 'suggest',
  createProjectsForNewSites: false,
};

export interface ParsedLinkingSettings {
  settings: LinkingSettings;
  /** Keys that were present but invalid (a missing key is not "invalid": the default applies silently). */
  invalid: string[];
}

export function parseLinkingSettings(
  values: Readonly<Record<string, unknown>>,
): ParsedLinkingSettings {
  const invalid: string[] = [];
  let nameMatch = DEFAULT_LINKING_SETTINGS.nameMatch;
  let createProjectsForNewSites = DEFAULT_LINKING_SETTINGS.createProjectsForNewSites;

  const rawMode = values['linking.name_match'];
  if (rawMode !== undefined) {
    const mode = linkingNameMatchSchema.safeParse(rawMode);
    if (mode.success) nameMatch = mode.data;
    else invalid.push('linking.name_match');
  }
  const rawCreate = values['linking.create_projects_for_new_sites'];
  if (rawCreate !== undefined) {
    if (typeof rawCreate === 'boolean') createProjectsForNewSites = rawCreate;
    else invalid.push('linking.create_projects_for_new_sites');
  }
  return { settings: { nameMatch, createProjectsForNewSites }, invalid };
}
