import {
  isModuleKey,
  MODULE_FEATURE_FLAGS,
  MODULE_PERMISSIONS,
  type FeedKind,
  type ModuleKey,
  type PermissionKey,
  type ProjectLiveFields,
} from '@nexus/shared';

/**
 * The freshness rule of a module feed (05 section 7.1; ADR 0013 rule 2, made general). Pure: no database and no
 * clock. The worker stores only a time (`core.project_module.last_data_at`); stale and live are worked out here,
 * every time an answer is built, from the age the database reports for that time.
 */

/** One row of `core.project_module`, as the API reads it. */
export interface ModuleFeed {
  moduleKey: ModuleKey;
  sourceSystem: string;
  /** `core.source_system.name`. */
  sourceName: string;
  feedKind: FeedKind;
  /** The feed's own interval as the worker wrote it. Null = no interval known (docs/06 section 3 item 20, rule 3). */
  pollIntervalSeconds: number | null;
  /** Null = connected, no data yet. */
  lastDataAt: string | null;
  /** `now() - last_data_at` in seconds, by the database's clock. Null exactly when `lastDataAt` is null. */
  ageSeconds: number | null;
}

/**
 * The stale limit of a feed in seconds: `max(display.stale_after_seconds, 2 x the feed's poll interval)`. With no
 * interval known, `display.stale_after_seconds` alone.
 */
export function staleLimitSeconds(
  staleAfterSeconds: number,
  pollIntervalSeconds: number | null,
): number {
  if (pollIntervalSeconds === null || !Number.isFinite(pollIntervalSeconds)) {
    return staleAfterSeconds;
  }
  return Math.max(staleAfterSeconds, 2 * pollIntervalSeconds);
}

/** Only a live feed can make a pin blink (05 section 7.1). */
export function countsForLive(feed: Pick<ModuleFeed, 'feedKind'>): boolean {
  return feed.feedKind === 'live';
}

/**
 * Stale = a live feed whose data is older than the limit ("greater than": at the limit exactly it is not stale).
 * Never stale: a catalogue or a static feed, and a feed with no data yet (that is "no data", not "old data").
 */
export function isStale(
  feed: Pick<ModuleFeed, 'feedKind' | 'pollIntervalSeconds' | 'ageSeconds'>,
  staleAfterSeconds: number,
): boolean {
  if (!countsForLive(feed) || feed.ageSeconds === null) return false;
  return feed.ageSeconds > staleLimitSeconds(staleAfterSeconds, feed.pollIntervalSeconds);
}

/** Reporting now: a live feed that has delivered data and is not stale. */
export function isReportingNow(
  feed: Pick<ModuleFeed, 'feedKind' | 'pollIntervalSeconds' | 'ageSeconds'>,
  staleAfterSeconds: number,
): boolean {
  return countsForLive(feed) && feed.ageSeconds !== null && !isStale(feed, staleAfterSeconds);
}

/**
 * The live fields of a project, from its feeds (pass only the feeds the caller may see, `visibleFeeds`).
 *   - `live`: at least one live feed is reporting now;
 *   - `lastDataAt`: the newest data time over the live feeds, null when none ever delivered;
 *   - `liveSources`: the names of the sources that are reporting now, each once, sorted. Empty when not live.
 */
export function liveFields(
  feeds: readonly ModuleFeed[],
  staleAfterSeconds: number,
): ProjectLiveFields {
  let newest: ModuleFeed | undefined;
  const sources = new Set<string>();
  for (const feed of feeds) {
    if (!countsForLive(feed) || feed.ageSeconds === null) continue;
    if (newest === undefined || feed.ageSeconds < (newest.ageSeconds as number)) newest = feed;
    if (isReportingNow(feed, staleAfterSeconds)) sources.add(feed.sourceName);
  }
  return {
    live: sources.size > 0,
    lastDataAt: newest?.lastDataAt ?? null,
    liveSources: [...sources].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
  };
}

/**
 * The feeds a caller may see: the module's feature flag is on (a module without a flag is always on; a flag with no
 * row is off) and the caller holds the module's permission (`cctv` needs `cctv.view`). Default deny.
 */
export function visibleFeeds<T extends Pick<ModuleFeed, 'moduleKey'>>(
  feeds: readonly T[],
  flags: ReadonlyMap<string, boolean>,
  permissions: ReadonlySet<PermissionKey>,
): T[] {
  return feeds.filter((feed) => {
    const flag = MODULE_FEATURE_FLAGS[feed.moduleKey];
    if (flag !== null && flags.get(flag) !== true) return false;
    return permissions.has(MODULE_PERMISSIONS[feed.moduleKey]);
  });
}

const FEED_KIND_SET: ReadonlySet<string> = new Set<FeedKind>(['live', 'catalogue', 'static']);

/** The compact row the SQL of `moduleFeedsJson` builds (short keys: it is repeated for every project of a page). */
interface RawFeed {
  k?: unknown;
  c?: unknown;
  n?: unknown;
  f?: unknown;
  p?: unknown;
  t?: unknown;
  a?: unknown;
}

/**
 * Reads the rows of `core.project_module` as the database returned them. A row whose module key or feed kind this
 * build does not know (a migration ahead of the code) is left out: it is never listed under a made-up name.
 */
export function parseFeeds(raw: unknown): ModuleFeed[] {
  if (!Array.isArray(raw)) return [];
  const feeds: ModuleFeed[] = [];
  for (const item of raw as RawFeed[]) {
    if (typeof item !== 'object' || item === null) continue;
    const { k, c, n, f, p, t, a } = item;
    if (typeof k !== 'string' || !isModuleKey(k)) continue;
    if (typeof f !== 'string' || !FEED_KIND_SET.has(f)) continue;
    if (typeof c !== 'string' || typeof n !== 'string') continue;
    const dated = typeof t === 'string' && typeof a === 'number' && Number.isFinite(a);
    feeds.push({
      moduleKey: k,
      sourceSystem: c,
      sourceName: n,
      feedKind: f as FeedKind,
      pollIntervalSeconds: typeof p === 'number' && Number.isFinite(p) ? p : null,
      lastDataAt: dated ? t : null,
      ageSeconds: dated ? a : null,
    });
  }
  return feeds;
}
