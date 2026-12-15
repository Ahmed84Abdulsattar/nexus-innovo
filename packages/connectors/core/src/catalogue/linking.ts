import type { LinkingSettings } from '@nexus/shared';

/**
 * Site linking rules (ADR 0012 section 4.1), as one pure function. The storage layer gathers the facts (inside
 * the shared advisory lock) and applies the decision; nothing here touches a database, a DATOMS field name or
 * a clock, so every rule can be tested without either.
 *
 * Order (the first rule that applies wins):
 *  1. Identity: an active link for this (source system, site id) is the project. Not an auto-link. A retired link of
 *     a site whose site record is retired is the exception (Q102): it stays retired, a `site_retired` to-do item.
 *  2. A dismissed to-do item (`ignored`) blocks every automatic link and creation.
 *  3. A site name that is not a valid project name, or no name at all, is a to-do item.
 *  4. Another pending site of the same source with the same normalised name, or more than one project with that
 *     name, is `ambiguous_name`: never linked, never created.
 *  5. Exact name (`linking.name_match`): the candidates are the ACTIVE projects whose `core.normalise_name`
 *     equals the site's. Only a single candidate without an active link from the same source is usable.
 *     `auto` links only when the site was never unlinked by an admin, the project was not renamed after the
 *     site was first seen (a rename could have pointed the name at the site) and this is not the first time the
 *     site is seen (its to-do item is written first, a later run links); otherwise it suggests.
 *  6. Otherwise no guessing: create a project only when `linking.create_projects_for_new_sites` is on AND there
 *     is no name candidate at all AND the site was never unlinked; else a to-do item.
 *
 * A site whose record is retired (the source's site list no longer lists it, only an asset still names it) is never
 * linked or created automatically either. A site with NO record is not a retired one: without a site list (DATOMS
 * 403) every rule works on the asset-reported sites alone.
 */

/** A site as the source reports it (the connector produces it; the name may be absent). */
export interface ReportedSite {
  externalId: string;
  name: string | null;
  /**
   * The site type and position as the source's site list gave them in this run: set together, null when the source
   * records none (D21-06f). Absent when this run's site list did not list the site: then nothing is known about them,
   * and stored values stay.
   */
  listed?: ListedSiteFields;
  /** The site's record (`core.source_site`) is retired: the site list stopped listing it. Absent: no, or no record. */
  recordRetired?: boolean;
}

export interface ListedSiteFields {
  siteTypeId: string | null;
  siteTypeName: string | null;
  /** Both coordinates or neither. */
  latitude: number | null;
  longitude: number | null;
}

export interface SiteNameCandidate {
  projectId: string;
  /** The project already has an active link from the same source system (another site of that source). */
  blockedBySameSource: boolean;
  /** The project's name was last changed at or after the site's to-do item was created (absent: false). */
  renamedAfterSiteSeen?: boolean;
}

export interface SiteFacts {
  /** The active link (`unlinked_at IS NULL`) of this site id, if any. */
  activeLink?: { projectId: string; projectRetired: boolean; linkRetired: boolean };
  /** Active projects whose normalised name equals the site's. Empty when the site has no name. */
  nameCandidates: readonly SiteNameCandidate[];
  /** An admin unlinked this exact site from a project at some time (the link row stays as history). */
  previouslyUnlinked?: boolean;
  /** Another pending site of this source (this walk, or an open to-do item) has the same normalised name. */
  duplicatePending?: boolean;
  /** Status of the site's to-do item, read under the lock. */
  todoStatus?: 'open' | 'linked' | 'ignored';
  /** The site has no to-do item yet: this is the first time the worker sees it. Nothing is linked or created automatically then. */
  firstSighting?: boolean;
  /** The source's site name is present but not a valid project name (`projectNameSchema`). */
  nameInvalid?: boolean;
}

export type SiteTodoReason =
  /** One usable exact-name candidate: an admin confirms it (suggestion set). */
  | 'name_match'
  /** One exact-name candidate that already has a link from this source (suggestion set so the admin sees why). */
  | 'name_match_blocked'
  /** More than one exact-name candidate, or another pending site with the same name (no suggestion). */
  | 'ambiguous_name'
  /**
   * The site's record is retired (the site list no longer lists it) while an asset still names it: its retired link
   * stays retired, and nothing is created for it (Q102; no suggestion).
   */
  | 'site_retired'
  /**
   * The site is gone and nothing else is linked, but its project still has equipment of another site, so it is not
   * retired (Q130). Written by `retireProjects`, never by `decideSite`.
   */
  | 'project_has_equipment'
  /** The site's link points at a retired project; the worker never un-retires one (no suggestion). */
  | 'project_retired'
  /** The source gave no site name, so nothing can be matched or created (no suggestion). */
  | 'no_site_name'
  /** The site name is not a valid project name (control characters, too long). */
  | 'invalid_site_name'
  /** An admin unlinked this site before: the worker never links or creates for it again on its own. */
  | 'previously_unlinked'
  /** An admin dismissed the item: nothing is linked or created automatically. */
  | 'dismissed'
  /** No match and creation is off (or name matching is off, or the creation cap of the run was reached). */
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
    // Before the project: once the project is retired too, the item keeps its reason (and stays dismissed if it was).
    if (site.recordRetired && link.linkRetired) return { kind: 'todo', reason: 'site_retired' };
    if (link.projectRetired) return { kind: 'todo', reason: 'project_retired' };
    return { kind: 'identity', projectId: link.projectId, reopenedLink: link.linkRetired };
  }
  if (facts.todoStatus === 'ignored') return { kind: 'todo', reason: 'dismissed' };
  if (facts.nameInvalid) return { kind: 'todo', reason: 'invalid_site_name' };

  const name = site.name?.trim();
  if (!name) return { kind: 'todo', reason: 'no_site_name' };
  if (facts.duplicatePending) return { kind: 'todo', reason: 'ambiguous_name' };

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
    if (settings.nameMatch === 'auto') {
      if (facts.previouslyUnlinked) return { kind: 'todo', reason: 'previously_unlinked' };
      if (!only.renamedAfterSiteSeen && !facts.firstSighting && !site.recordRetired) {
        return { kind: 'auto_link', projectId: only.projectId };
      }
    }
    return { kind: 'todo', reason: 'name_match', suggestedProjectId: only.projectId };
  }

  if (settings.createProjectsForNewSites) {
    if (facts.previouslyUnlinked) return { kind: 'todo', reason: 'previously_unlinked' };
    if (site.recordRetired) return { kind: 'todo', reason: 'site_retired' };
    if (facts.firstSighting) return { kind: 'todo', reason: 'site_not_linked' };
    return { kind: 'create' };
  }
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

/** A link the worker made in this run (listed in `sync_run.details.linking.links`, capped). */
export interface MadeLink {
  siteExternalId: string;
  projectId: string;
  method: 'auto_name' | 'created';
}

export interface SiteResolution {
  /** Site external id -> the project its assets belong to. Sites that are not linked are absent. */
  projectIdBySite: Map<string, string>;
  counts: SiteLinkCounts;
  /** Links made in this run. */
  links?: MadeLink[];
  /** Sites that would have created a project but hit `linking.max_projects_created_per_run`. */
  creationsCapped?: number;
}

/** What a step that writes `core.project` did, one project at a time. */
export interface ProjectWriteResult {
  /** The projects written (committed). */
  ids: string[];
  /** Projects the database's owner trigger refused. */
  refused: number;
  /** Projects another session held (lock timeout or deadlock): the next run tries again. */
  busy: number;
}

export const emptyProjectWrites = (): ProjectWriteResult => ({ ids: [], refused: 0, busy: 0 });

export const emptySiteResolution = (): SiteResolution => ({
  projectIdBySite: new Map(),
  counts: emptySiteLinkCounts(),
  links: [],
  creationsCapped: 0,
});

/** An asset to put on a project (new, or still without one). */
export interface AssetPlacement {
  externalId: string;
  projectId: string;
  /** The site the project was resolved from: the placement locks this site's active link row. */
  siteExternalId: string;
}
