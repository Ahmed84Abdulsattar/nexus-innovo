import type { Database } from '@nexus/db';
import type { AccessContext } from '../../common/auth/access-context.js';
import { withProjectScope } from '../../common/auth/project-scope.js';
import { isAllProjectsAdmin } from '../device-card/device-card.repository.js';

/**
 * Which data issue reports a caller may see (ADR 0016; plan docs/sprints/Q64-data-issue.md DI-03, DI-04). The ONE
 * place of the rule: every read of `events.data_issue` starts from `visibleDataIssues`.
 *
 * - A report is visible when its stored `project_id` is in the caller's scope (`withProjectScope`) and the project is
 *   not retired. An all-projects admin (`admin.projects.manage` with all projects, Q66) also sees retired projects;
 *   leadership does not (the `/trend` and events rule).
 * - The project is the one stored with the report, never the asset's current project: a report filed for A stays
 *   with A after the asset moves to B (the ADR 0012 rule for site events).
 * - `GET /data-issues/mine` adds `reported_by = caller` on top: a reporter who lost a project no longer sees its
 *   reports, not even their own (default deny, R-03). The rows stay stored.
 *
 * This module never reads or writes the DATOMS events tables or their read state (ADR 0016, Q88); a test greps the
 * folder for their names (apps/api/test/data-issues-create.test.ts).
 */
export function seesRetiredProjects(access: AccessContext): boolean {
  return isAllProjectsAdmin(access);
}

/** `events.data_issue as d` joined to `core.project as pr`, limited to the caller's visible reports. */
export function visibleDataIssues(db: Database, access: AccessContext) {
  return withProjectScope(
    db
      .selectFrom('events.data_issue as d')
      .innerJoin('core.project as pr', 'pr.id', 'd.project_id')
      .$if(!seesRetiredProjects(access), (q) => q.where('pr.retired_at', 'is', null)),
    access,
    'd.project_id',
  );
}

/**
 * `core.project as pr` limited to the projects a caller may report on or see reports of: in scope, and not retired
 * unless the caller is an all-projects admin (the same rule as `visibleDataIssues`).
 */
export function reportableProjects(db: Database, access: AccessContext) {
  return withProjectScope(
    db
      .selectFrom('core.project as pr')
      .$if(!seesRetiredProjects(access), (q) => q.where('pr.retired_at', 'is', null)),
    access,
    'pr.id',
  );
}
