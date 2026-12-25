import { MODULE_SUMMARY_MAX_LINES, type ModuleKey, type ModuleSummary } from '@nexus/shared';
import type { AccessContext } from '../../common/auth/access-context.js';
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
  /** `feeds`: the module's own rows of `core.project_module` (at least one). */
  summary(
    access: AccessContext,
    projectId: string,
    feeds: readonly ModuleFeed[],
  ): Promise<ModuleSummary>;
}

/** Longest label a line carries: a status label is stored text, so one over-long value cannot fail the answer. */
const MAX_LABEL = 500;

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
  ): Promise<ModuleSummary> {
    const counts = await this.repository.assetCounts(access, projectId, this.key === 'energy');
    const asOf = newestDataAt(feeds);
    return {
      state: asOf === null ? 'no_data' : 'ok',
      headline: { value: counts.total, label: 'assets' },
      valueOrigin: 'counted',
      asOf,
      lines: [...counts.byStatus]
        .sort((a, b) => b.count - a.count || (a.label < b.label ? -1 : a.label > b.label ? 1 : 0))
        .slice(0, MODULE_SUMMARY_MAX_LINES)
        .map((line) => ({ label: line.label.slice(0, MAX_LABEL), value: line.count })),
    };
  }
}
