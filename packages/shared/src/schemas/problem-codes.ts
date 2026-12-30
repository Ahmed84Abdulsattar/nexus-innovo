import { z } from 'zod';

/**
 * The codes phase 2 adds (docs/proposals/phase2/openapi-phase2.yaml `ProblemCodePhase2`; a test keeps the two equal),
 * in the order of the contract. Phase 2 routes also answer with the phase 1 codes `data_busy` and `project_retired`.
 */
export const PHASE2_PROBLEM_CODES = [
  // bim: model access
  'model_host_unavailable', // 503: Autodesk gave no token within the timeout
  'model_access_rate_limited', // 429: more than MODEL_ACCESS_MAX_PER_USER_PER_MINUTE calls; carries Retry-After
  // manpower: measure=headcount with a bucket other than day
  'headcount_not_summable', // 422
  // cctv
  'camera_retired',
  'cctv_playback_disabled', // 422
  'cctv_session_limit', // 429
  'cctv_ticket_rate_limited', // 429
  'cctv_gateway_unavailable', // 503
  // client timings (P2-36a): more than CLIENT_TIMINGS_MAX_PER_USER_PER_MINUTE calls; carries Retry-After
  'client_timings_rate_limited', // 429
] as const;
export const phase2ProblemCodeSchema = z.enum(PHASE2_PROBLEM_CODES);
export type Phase2ProblemCode = z.infer<typeof phase2ProblemCodeSchema>;

/**
 * Stable, machine-readable codes in the `code` field of a problem body (docs/10 "Errors"). The web tells 409 (and
 * some 422) cases apart by `code`, never by parsing `detail`, which is text for people and may change. A code is
 * never renamed or reused for another case; a new case gets a new code (additive, docs/10 Versioning).
 */
export const PROBLEM_CODES = [
  // Any admin write: the data was busy (statement timeout, lock not available, deadlock); nothing changed, retry.
  'data_busy',
  // /admin/link-todo confirm and dismiss
  'link_todo_not_open',
  'link_todo_no_suggestion',
  'link_todo_suggestion_stale',
  'link_todo_already_linked',
  'link_todo_not_site', // 422
  // /admin/source-sites/{id}/retire: the site is not missing by the worker's own miss rule (D21-06j)
  'source_site_not_missing',
  // the same route: the link in force is not the one `expectedProjectId` says (Q330)
  'source_site_project_changed',
  // /admin/projects/{id}/sources (and link-todo confirm, which links through the same code)
  'source_system_unavailable', // 422
  // the source's rows are models, not sites: never linked by hand (P2-50c F3, Q723)
  'source_system_not_linkable', // 422
  'source_already_linked',
  'source_link_unlinked',
  'source_feed_taken',
  // /admin/projects
  'project_retired',
  'project_name_taken',
  'project_code_taken',
  'project_has_created_link',
  'asset_retired',
  'asset_project_changed',
  'unknown_district', // 422
  'unknown_time_zone', // 422
  // /admin/users, /admin/group-roles, /admin/project-access
  'cannot_deactivate_self',
  'last_admin',
  'last_admin_group_mapping',
  'role_already_held',
  'group_role_exists',
  'project_access_exists',
  'unknown_role', // 422
  // POST /data-issues: the caller sent more reports than data_issue.max_per_user_per_hour or _per_day allow (429,
  // with Retry-After). Nothing was stored.
  'data_issue_rate_limited', // 429
  // Any signed-in route: a valid token of a guest (B2B) account; Nexus is for Innovo employees only (P2-SEC, Q781)
  'guest_account_refused', // 401
  ...PHASE2_PROBLEM_CODES,
] as const;

export const problemCodeSchema = z.enum(PROBLEM_CODES);
export type ProblemCode = z.infer<typeof problemCodeSchema>;
