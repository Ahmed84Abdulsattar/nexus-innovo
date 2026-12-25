import { MODULE_SUMMARY_MAX_LINES, type ModuleKey, type ModuleSummary } from '@nexus/shared';
import type { AccessContext } from '../../common/auth/access-context.js';
import { clipText } from '../../common/text/clip-text.js';
import type { ModuleFeed } from './freshness.js';
import type { ModulesRepository } from './modules.repository.js';

/** Injection token of the list of summary providers (one per module that has a summary). */
export const MODULE_SUMMARY_PROVIDERS = Symbol('MODULE_SUMMARY_PROVIDERS');

/**
 * The small summary of one module for the panel under the map (05 section 9.9). Each feature module gives its own;
 * the `modules` service calls only the ones of the modules it lists for the caller, each on its own: one that
 * throws gives that box `state: "error"` and the others still answer.
 *
 * A summary holds only a figure the source reported or a plain count of reported rows, never a total, a ratio or
 * a score Nexus worked out. Its queries go through `withProjectScope` like any other project read.
 */
export interface ModuleSummaryProvider {
  readonly key: ModuleKey;
  /**
   * `feeds`: the module's own rows of `core.project_module` (at least one). `request`: what the summaries of one
   * overview request share.
   */
  summary(
    access: AccessContext,
    projectId: string,
    feeds: readonly ModuleFeed[],
    request: SummaryRequest,
  ): Promise<ModuleSummary>;
}

/**
 * One overview request. `once` runs `load` the first time a key is asked for and gives every later caller of the
 * same key the same promise, so two summaries that need the same rows cost one statement. It lives for one request
 * only (it is not a cache), and a failed load fails every summary that asked for it, each in its own box.
 */
export interface SummaryRequest {
  once<T>(key: string, load: () => Promise<T>): Promise<T>;
}

export function newSummaryRequest(): SummaryRequest {
  const loaded = new Map<string, Promise<unknown>>();
  return {
    once<T>(key: string, load: () => Promise<T>): Promise<T> {
      let pending = loaded.get(key) as Promise<T> | undefined;
      if (pending === undefined) {
        pending = load();
        loaded.set(key, pending);
      }
      return pending;
    },
  };
}

/** The newest data time of a module over its sources; null when none delivered yet. */
export function newestDataAt(feeds: readonly ModuleFeed[]): string | null {
  let newest: ModuleFeed | undefined;
  for (const feed of feeds) {
    if (feed.ageSeconds === null) continue;
    if (newest === undefined || feed.ageSeconds < (newest.ageSeconds as number)) newest = feed;
  }
  return newest?.lastDataAt ?? null;
}

/**
 * Equipment and energy: how many assets the source lists for the project now, and how many carry each status
 * label, exactly as stored (no idle or running logic, no made-up label). Both are plain counts of stored rows, so
 * `valueOrigin` is `counted`. At most six lines: the labels with the most assets first, then by label. An asset
 * with no stored status is in the headline only. `no_data` = assets are listed, no reading is stored yet.
 */
export class AssetCountSummaryProvider implements ModuleSummaryProvider {
  constructor(
    readonly key: 'equipment' | 'energy',
    private readonly repository: ModulesRepository,
  ) {}

  async summary(
    access: AccessContext,
    projectId: string,
    feeds: readonly ModuleFeed[],
    request: SummaryRequest,
  ): Promise<ModuleSummary> {
    const both = await request.once('asset-counts', () =>
      this.repository.assetCounts(access, projectId),
    );
    const counts = both[this.key];
    const asOf = newestDataAt(feeds);
    return {
      state: asOf === null ? 'no_data' : 'ok',
      headline: { value: counts.total, label: 'assets' },
      valueOrigin: 'counted',
      asOf,
      lines: [...counts.byStatus]
        .sort((a, b) => b.count - a.count || (a.label < b.label ? -1 : a.label > b.label ? 1 : 0))
        .slice(0, MODULE_SUMMARY_MAX_LINES)
        .map((line) => ({ label: clipText(line.label), value: line.count })),
    };
  }
}
