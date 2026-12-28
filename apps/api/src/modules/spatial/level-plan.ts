import type { LevelPlan, LevelPlanMissingReason } from '@nexus/shared';
import type { AccessContext } from '../../common/auth/access-context.js';

/**
 * A level's 2D plan in the buildings answer (`plan` and `planMissing`, ADR 0025 and ADR 0026 decision 7).
 *
 * THE SEAM FOR P2-28 AND P2-50. The link from a level to a 2D view is the table `bim.floor_plan`, which comes with
 * P2-28 (migration 0030), and the worker fills it in P2-50. Until both are merged the API has nothing to read, so
 * {@link NoPlanLinks} is the reader in use: no version has been read, and every level of a building with a current
 * model version answers `not_read_yet`. The task that adds the table writes a `PlanLinkReader` over it (one scoped
 * query for the whole project, never one per level) and binds it to `PLAN_LINK_READER` in spatial.module.ts.
 * Nothing else changes: {@link levelPlanOf} already knows all three reasons.
 */
export interface PlanLinks {
  /** The model versions whose 2D views the worker has read (also when it found none). */
  readVersionIds: ReadonlySet<string>;
  /** The 2D view that the model's own data ties to a level, by level id. A level with none has no entry. */
  byLevelId: ReadonlyMap<string, LevelPlan>;
}

export interface PlanLinkReader {
  /** The plan links of one project, inside the caller's project scope (`withProjectScope`). */
  plansOfProject(access: AccessContext, projectId: string): Promise<PlanLinks>;
}

export const PLAN_LINK_READER = Symbol('PLAN_LINK_READER');

const NO_LINKS: PlanLinks = { readVersionIds: new Set(), byLevelId: new Map() };

/** The reader until `bim.floor_plan` exists: nothing has been read. It runs no query. */
export class NoPlanLinks implements PlanLinkReader {
  plansOfProject(): Promise<PlanLinks> {
    return Promise.resolve(NO_LINKS);
  }
}

export interface LevelPlanAnswer {
  plan: LevelPlan | null;
  planMissing: LevelPlanMissingReason | null;
}

/**
 * `plan` and `planMissing` of one level. Exactly one of the two is null.
 * - `no_model`: the level's building has no model with a current version.
 * - a plan: the link names a view of that current version. A link to an older version is not a plan of this one.
 * - `no_2d_view_for_level`: the views of the current version were read, and none is tied to this level.
 * - `not_read_yet`: there is a current version, and its views have not been read.
 */
export function levelPlanOf(
  currentVersionId: string | null,
  levelId: string,
  links: PlanLinks,
): LevelPlanAnswer {
  if (currentVersionId === null) return { plan: null, planMissing: 'no_model' };
  const plan = links.byLevelId.get(levelId);
  if (plan !== undefined && plan.versionId === currentVersionId) return { plan, planMissing: null };
  return {
    plan: null,
    planMissing: links.readVersionIds.has(currentVersionId)
      ? 'no_2d_view_for_level'
      : 'not_read_yet',
  };
}
