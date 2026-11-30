import { z } from 'zod';

/**
 * The `linking.*` settings of `core.setting` (ADR 0012 section 4.1), read by the worker's site linking
 * (S3-02) and the admin link-todo API.
 *
 * - `linking.name_match`: `off` | `suggest` | `auto`. Default and fallback `suggest`: a person confirms a
 *   name match, because a wrong automatic link would show equipment to the wrong project's users.
 * - `linking.create_projects_for_new_sites`: boolean. Default and fallback `false`.
 *
 * - `linking.max_projects_created_per_run`: integer 0 to 1000, default and fallback 10. At most this many projects
 *   are created from sites in one catalogue run; the rest become to-do items and a warning (a wrong source
 *   cannot flood the portfolio with projects).
 *
 * A missing or invalid value never throws and never loosens anything: it falls back to the safe default and
 * is reported in `invalid`, so the caller can log it (the stored value itself is not echoed).
 */
export const LINKING_NAME_MATCH_MODES = ['off', 'suggest', 'auto'] as const;
export type LinkingNameMatchMode = (typeof LINKING_NAME_MATCH_MODES)[number];

export const LINKING_SETTING_KEYS = [
  'linking.name_match',
  'linking.create_projects_for_new_sites',
  'linking.max_projects_created_per_run',
] as const;

export const linkingNameMatchSchema = z.enum(LINKING_NAME_MATCH_MODES);

export interface LinkingSettings {
  nameMatch: LinkingNameMatchMode;
  createProjectsForNewSites: boolean;
  maxProjectsCreatedPerRun: number;
}

export const DEFAULT_LINKING_SETTINGS: LinkingSettings = {
  nameMatch: 'suggest',
  createProjectsForNewSites: false,
  maxProjectsCreatedPerRun: 10,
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
  let maxProjectsCreatedPerRun = DEFAULT_LINKING_SETTINGS.maxProjectsCreatedPerRun;
  const rawMax = values['linking.max_projects_created_per_run'];
  if (rawMax !== undefined) {
    if (typeof rawMax === 'number' && Number.isInteger(rawMax) && rawMax >= 0 && rawMax <= 1000) {
      maxProjectsCreatedPerRun = rawMax;
    } else {
      invalid.push('linking.max_projects_created_per_run');
    }
  }
  return { settings: { nameMatch, createProjectsForNewSites, maxProjectsCreatedPerRun }, invalid };
}
