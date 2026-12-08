import type { SourceEvent } from '@nexus/connectors-core';
import type { Database, DB } from '@nexus/db';
import { categoryIdListSchema } from '@nexus/shared';
import type { Kysely, Transaction } from 'kysely';
import { entityLookup, type EventLink, type EventPrivacyLists } from './events-rules.js';

type Reader = Kysely<DB> | Transaction<DB>;

export const PRIVACY_REVIEWED_KEY = 'privacy.location_reviewed_category_ids';
export const PRIVACY_WITHHELD_KEY = 'privacy.location_withheld_category_ids';

/**
 * The two privacy lists, read once per run (D21-03e). Unlike the live poll (which refuses to run without a valid
 * withheld list), an events run goes on: an unreadable list is `null`, and `eventLocationDecision` then shows no
 * position and treats every asset as a withheld category, so the events are stored with the most text removed (fail
 * closed). `onInvalid` gets the setting NAME only.
 */
export async function loadEventPrivacy(
  db: Database,
  onInvalid?: (setting: string) => void,
): Promise<EventPrivacyLists> {
  const rows = await db
    .selectFrom('core.setting')
    .select(['key', 'value'])
    .where('key', 'in', [PRIVACY_REVIEWED_KEY, PRIVACY_WITHHELD_KEY])
    .execute();
  const values = new Map<string, unknown>(rows.map((r) => [r.key, r.value]));
  const read = (key: string): ReadonlySet<string> | null => {
    const parsed = categoryIdListSchema.safeParse(values.get(key));
    if (parsed.success) return new Set(parsed.data);
    onInvalid?.(key);
    return null;
  };
  return { reviewed: read(PRIVACY_REVIEWED_KEY), withheld: read(PRIVACY_WITHHELD_KEY) };
}

/**
 * A site's active link: its project, since when it is linked, and when DATOMS retired the site (if it did). A site
 * event links to the project only if it occurred while this link stood (security review L4).
 */
export interface SiteLink {
  projectId: string;
  linkedAtMs: number;
  retiredAtMs: number | null;
}

/** The links found for one page: asset ids and site links, by external id (Maps, never object keys). */
export interface ResolvedEntities {
  assets: ReadonlyMap<string, { assetId: string; categoryId: string | null }>;
  sites: ReadonlyMap<string, SiteLink>;
}

/**
 * Resolves the entities of one page with at most two queries (ADR 0015 section 4; identity only, never a name match):
 * - assets: `core.asset` by (source system, external id), retired included, with `source_type_id` (the category);
 * - sites: the ACTIVE `core.project_source` link (`unlinked_at IS NULL`) of the same source system, with `linked_at`
 *   and `retired_at`; `linkOf` uses it only for events that occurred while the link stood. An old, since-unlinked link
 *   is never used: it may have been a mistake (a wrong name match), so those events stay unresolved (fail closed).
 */
export async function resolveEntities(
  db: Reader,
  sourceSystem: string,
  events: readonly SourceEvent[],
): Promise<ResolvedEntities> {
  const assetIds = new Set<string>();
  const siteIds = new Set<string>();
  for (const e of events) {
    const lookup = entityLookup(e);
    if (lookup?.kind === 'asset') assetIds.add(lookup.externalId);
    else if (lookup?.kind === 'site') siteIds.add(lookup.externalId);
  }
  const assets = new Map<string, { assetId: string; categoryId: string | null }>();
  const sites = new Map<string, SiteLink>();
  if (assetIds.size > 0) {
    const rows = await db
      .selectFrom('core.asset')
      .select(['id', 'external_id', 'source_type_id'])
      .where('source_system', '=', sourceSystem)
      .where('external_id', 'in', [...assetIds])
      .execute();
    for (const r of rows) {
      assets.set(r.external_id, { assetId: r.id, categoryId: r.source_type_id ?? null });
    }
  }
  if (siteIds.size > 0) {
    const rows = await db
      .selectFrom('core.project_source')
      .select(['external_id', 'project_id', 'linked_at', 'retired_at'])
      .where('source_system', '=', sourceSystem)
      .where('unlinked_at', 'is', null)
      .where('external_id', 'in', [...siteIds])
      .execute();
    for (const r of rows) {
      sites.set(r.external_id, {
        projectId: r.project_id,
        linkedAtMs: new Date(r.linked_at).getTime(),
        retiredAtMs: r.retired_at === null ? null : new Date(r.retired_at).getTime(),
      });
    }
  }
  return { assets, sites };
}

/** The link of one event from the page's resolved entities. */
export function linkOf(event: SourceEvent, resolved: ResolvedEntities): EventLink {
  const lookup = entityLookup(event);
  if (lookup?.kind === 'asset') {
    const a = resolved.assets.get(lookup.externalId);
    if (a) return { kind: 'asset', assetId: a.assetId, categoryId: a.categoryId };
  } else if (lookup?.kind === 'site') {
    const site = resolved.sites.get(lookup.externalId);
    if (site !== undefined && siteLinkStood(site, event.occurredAt.getTime())) {
      return { kind: 'site', projectId: site.projectId };
    }
  }
  return { kind: 'none' };
}

/** Did the site link stand when the event occurred? Linked at or before it, and the site not retired by then. */
export function siteLinkStood(site: SiteLink, occurredAtMs: number): boolean {
  return (
    site.linkedAtMs <= occurredAtMs &&
    (site.retiredAtMs === null || occurredAtMs < site.retiredAtMs)
  );
}
