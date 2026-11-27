import type { LinkingSettings } from '@nexus/shared';

/**
 * Site linking rules (ADR 0012 section 4.1), as one pure function. The storage layer gathers the facts (inside
 * the shared advisory lock) and applies the decision; nothing here touches a database, a DATOMS field name or
 * a clock, so every rule can be tested without either.
 *
 * Order (the first rule that applies wins):
 *  1. Identity: an active link for this (source system, site id) is the project. Not an auto-link.
 *  2. Exact name (`linking.name_match`): the candidates are the ACTIVE projects whose `core.normalise_name`
 *     equals the site's. Only a single candidate without an active link from the same source is usable.
 *     More than one candidate never links and never suggests (nobody can tell which one is meant): it is a
 *     to-do item for an admin.
 *  3. Otherwise no guessing: create a project only when `linking.create_projects_for_new_sites` is on AND there
 *     is no name candidate at all; else a to-do item.
 */

/** A site as the source reports it (the connector produces it; the name may be absent). */
export interface ReportedSite {
  externalId: string;
  name: string | null;
}

export interface SiteNameCandidate {
  projectId: string;
  /** The project already has an active link from the same source system (another site of that source). */
  blockedBySameSource: boolean;
}

export interface SiteFacts {
  /** The active link (`unlinked_at IS NULL`) of this site id, if any. */
  activeLink?: { projectId: string; projectRetired: boolean; linkRetired: boolean };
  /** Active projects whose normalised name equals the site's. Empty when the site has no name. */
  nameCandidates: readonly SiteNameCandidate[];
}

export type SiteTodoReason =
  /** One usable exact-name candidate, `name_match = suggest`: an admin confirms it (suggestion set). */
  | 'name_match'
  /** One exact-name candidate that already has a link from this source (suggestion set so the admin sees why). */
  | 'name_match_blocked'
  /** More than one exact-name candidate (no suggestion). */
  | 'ambiguous_name'
  /** The site's link points at a retired project; the worker never un-retires one (no suggestion). */
  | 'project_retired'
  /** The source gave no site name, so nothing can be matched or created (no suggestion). */
  | 'no_site_name'
  /** No match and creation is off (or name matching is off). */
  | 'site_not_linked';

export type SiteDecision =
  | { kind: 'identity'; projectId: string; reopenedLink: boolean }
  | { kind: 'auto_link'; projectId: string }
  | { kind: 'create' }
  | {
      kind: 'todo';
      reason: SiteTodoReason;
      suggestedProjectId?: string;
      candidateProjectIds?: readonly string[];
    };

export function decideSite(
  site: ReportedSite,
  facts: SiteFacts,
  settings: LinkingSettings,
): SiteDecision {
  const link = facts.activeLink;
  if (link) {
    if (link.projectRetired) return { kind: 'todo', reason: 'project_retired' };
    return { kind: 'identity', projectId: link.projectId, reopenedLink: link.linkRetired };
  }

  const name = site.name?.trim();
  if (!name) return { kind: 'todo', reason: 'no_site_name' };

  const candidates = facts.nameCandidates;
  if (candidates.length > 1) {
    return {
      kind: 'todo',
      reason: 'ambiguous_name',
      candidateProjectIds: candidates.map((c) => c.projectId),
    };
  }
  const only = candidates[0];
  if (only) {
    // Name matching off: the name is ignored, and a project of that name exists, so none is created either.
    if (settings.nameMatch === 'off') return { kind: 'todo', reason: 'site_not_linked' };
    if (only.blockedBySameSource) {
      return { kind: 'todo', reason: 'name_match_blocked', suggestedProjectId: only.projectId };
    }
    if (settings.nameMatch === 'auto') return { kind: 'auto_link', projectId: only.projectId };
    return { kind: 'todo', reason: 'name_match', suggestedProjectId: only.projectId };
  }

  if (settings.createProjectsForNewSites) return { kind: 'create' };
  return { kind: 'todo', reason: 'site_not_linked' };
}

/** What `resolveSites` did, as counts (`sync_run.details.linking`). */
export interface SiteLinkCounts {
  byIdentity: number;
  autoLinked: number;
  created: number;
  suggested: number;
  unmatched: number;
  reappeared: number;
}

export const emptySiteLinkCounts = (): SiteLinkCounts => ({
  byIdentity: 0,
  autoLinked: 0,
  created: 0,
  suggested: 0,
  unmatched: 0,
  reappeared: 0,
});

/** Adds the effect of one decision to the counts. */
export function countDecision(counts: SiteLinkCounts, d: SiteDecision): void {
  switch (d.kind) {
    case 'identity':
      counts.byIdentity++;
      if (d.reopenedLink) counts.reappeared++;
      break;
    case 'auto_link':
      counts.autoLinked++;
      break;
    case 'create':
      counts.created++;
      break;
    case 'todo':
      if (d.suggestedProjectId !== undefined) counts.suggested++;
      else counts.unmatched++;
      break;
  }
}

export interface SiteResolution {
  /** Site external id -> the project its assets belong to. Sites that are not linked are absent. */
  projectIdBySite: Map<string, string>;
  counts: SiteLinkCounts;
}

/** An asset to put on a project (new, or still without one). */
export interface AssetPlacement {
  externalId: string;
  projectId: string;
}
