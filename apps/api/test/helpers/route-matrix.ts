import { RequestMethod } from '@nestjs/common';
import type { PermissionKey, RoleCode } from '@nexus/shared';
import type { AccessPolicy } from '../../src/common/auth/access-policy.js';
import type { Principal } from './role-users.js';
import type { RegisteredHandler } from './routes.js';

/**
 * The permission matrix of S7-04 (docs/14 "Permission matrix").
 *
 * The routes are not listed by hand for the matrix: `scanHandlers` reads them from the running Nest app (and the
 * matrix test compares them with Fastify's own route table). This file says how to call each route with valid
 * input (`ROUTE_SPECS`) and, written out by hand from docs/08 section 3 and docs/10, which decorator each route
 * must carry and which seeded roles may call it (`ROUTE_ACCESS`), plus the seeded roles themselves
 * (`SEEDED_ROLES`). A registered route missing from either table fails, and so does an entry whose route is gone.
 *
 * What each caller should get is derived from the route's decorator and the caller's roles as the database
 * holds them (`expectedOutcome`). The hand tables stop that from being circular: a weakened decorator, a changed
 * role seed or a new role that reaches an admin route all fail against them.
 */

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export interface MatrixRequest {
  method: HttpMethod;
  url: string;
  payload?: object;
}

/** The ids a request is built with. */
export interface MatrixIds {
  /** A project the caller may read (allowed call) or one outside its scope (out-of-scope call). */
  project: string;
  /** A physical asset of `project`. */
  asset: string;
  /** An asset event of `asset`, with its exact `occurredAt`. */
  event: { id: string; occurredAt: string };
  /** A data issue report about `asset` in `project`, sent by the scratch user (DI-04). */
  report: string;
  /** The project the admin writes go to: a scratch project, or one outside the caller's scope. */
  adminProject: string;
  /** An asset the admin may (re)assign: a scratch asset, or one outside the caller's scope. */
  adminAsset: string;
}

/** Shared helpers and scratch rows for the routes that change data (admin writes). */
export interface MatrixContext {
  q: <T = Record<string, unknown>>(text: string, ...args: unknown[]) => Promise<T[]>;
  /** A new number on every call (unique names). */
  next: () => number;
  /** A user that only the admin routes change; never one of the callers. */
  scratchUserId: string;
  /** A made-up Entra group that only the admin routes map and grant. */
  scratchGroupId: string;
  /** A project that only the admin routes change (granted to the scoped admin). */
  scratchProjectId: string;
  /** An asset of the scratch project. */
  scratchAssetId: string;
  /** A seeded role without `admin.users.manage`, granted and revoked by the admin routes. */
  grantableRole: string;
}

export interface RouteSpec {
  /** The 2xx status of an allowed call. */
  ok: 200 | 201 | 204;
  /** Builds a valid request (it may first prepare rows, e.g. the grant a DELETE removes). */
  request: (ids: MatrixIds, ctx: MatrixContext) => MatrixRequest | Promise<MatrixRequest>;
  /**
   * The route reads or changes one project's (or asset's) data, named in the path, the query or the body: the
   * same call with ids outside the caller's scope must look exactly like one with unknown ids (404 unless
   * `outOfScope` says otherwise), never 403 or data.
   */
  scoped?: boolean;
  /** For a scoped list filter: out of scope is an empty 200, not 404. Returns a problem or null. */
  outOfScope?: { status: 200; check: (body: string) => string | null };
  /**
   * docs/10 says the route is admin-wide, not project-scoped ("the only role that can call it sees every
   * project"). Its body is not leak-checked; the matrix test checks instead that every seeded role that may call
   * it sees all projects. Migration 0022 (Q115) enforces the rule in the database, and the API drops admin-wide
   * keys from a user without all projects.
   */
  adminWide?: string;
  /** A rule of the handler on top of the permission: only a role with all projects (docs/10), else this status. */
  allProjectsOnly?: 403 | 404;
}

const get = (url: string): MatrixRequest => ({ method: 'GET', url });

/** A site model of the project with a current `aps_viewable` version, made once per project (P2-38). */
async function matrixModel(project: string, c: MatrixContext): Promise<string> {
  // The "unknown ids" call names a project that is not there: no model can be made in it, so the model id is
  // unknown too (the project id as it is; any UUID that is no model does).
  const [known] = await c.q('SELECT 1 FROM core.project WHERE id = $1', project);
  if (!known) return project;
  const [model] = await c.q<{ id: string }>(
    `INSERT INTO bim.model (project_id, kind, name, source_system, external_id)
       VALUES ($1, 'site', 'S7-04 matrix model', 'bim', $2)
     ON CONFLICT (source_system, external_id) DO UPDATE SET name = EXCLUDED.name
     RETURNING id`,
    project,
    `s7-04-matrix-model-${project}`,
  );
  if (!model) throw new Error('The matrix model was not made.');
  await c.q(
    `INSERT INTO bim.model_version (model_id, project_id, version_no, source_version_id, delivery, provider_ref,
                                    status, ready_at)
       VALUES ($1, $2, 1, 's7-04-matrix-version', 'aps_viewable',
               '{"urn":"dXJuOnRlc3Q","region":"EMEA"}'::jsonb, 'ready', now())
     ON CONFLICT (model_id, version_no) DO NOTHING`,
    model.id,
    project,
  );
  return model.id;
}
const post = (url: string, payload?: object): MatrixRequest => ({
  method: 'POST',
  url,
  ...(payload ? { payload } : {}),
});
const iso = (msAgo: number): string => new Date(Date.now() - msAgo).toISOString();
export const explorerBody = (assets: string[]): object => ({
  series: assets.map((assetId) => ({ assetId, parameter: 'kw' })),
  from: iso(6 * 3_600_000),
  to: iso(0),
});
/**
 * The parameter key the matrix's data issue reports name (DI-03). The matrix test gives the assets of A and B a
 * `telemetry.asset_parameter` row of this key, so the in-scope report passes the parameter check (step 3) and a B
 * report is refused by scope, not by a missing key.
 */
export const DATA_ISSUE_KEY = 's7_04_report_hz';
/**
 * A fixed list window that holds every report of the run. The answer echoes its window, and the default one comes
 * from the clock, so two calls would differ by milliseconds.
 */
const DATA_ISSUE_WINDOW = `from=${iso(86_400_000)}&to=${iso(-86_400_000)}`;
/** The description of every report the matrix expects to be refused (none may ever be stored). */
export const DATA_ISSUE_NEVER = 'S7-04 never stored';
/**
 * A valid POST /v1/data-issues body (createDataIssueBodySchema). A unique description per call, so the DI-03
 * duplicate guard (the same report by the same user within 60 s answers 200) never turns a 201 into a 200.
 */
export const dataIssueBody = (project: string, asset: string, n: number): object => ({
  projectId: project,
  assetId: asset,
  parameterKey: DATA_ISSUE_KEY,
  context: 'device_card',
  description: `S7-04 report ${n}: the reading looks wrong.`,
});
const emptyItems = (body: string): string | null => {
  const items = (JSON.parse(body) as { items?: unknown[] }).items;
  return Array.isArray(items) && items.length === 0
    ? null
    : `items not empty: ${body.slice(0, 120)}`;
};

/** A fresh admin source link of the scratch project (for the link PATCH and unlink routes). */
export async function scratchLink(ctx: MatrixContext): Promise<string> {
  const [row] = await ctx.q<{ id: string }>(
    `INSERT INTO core.project_source (project_id, source_system, external_id, link_method, linked_by)
       VALUES ($1, 'datoms', $2, 'admin', $3) RETURNING id`,
    ctx.scratchProjectId,
    `s7-04-link-${ctx.next()}`,
    ctx.scratchUserId,
  );
  return (row as { id: string }).id;
}

/**
 * Puts the scratch asset back into the scratch project: a remove by an earlier caller leaves it unassigned, and
 * an unassigned asset is visible only to an all-projects admin (Q66), so the next caller would get 404.
 */
async function resetScratchAsset(ctx: MatrixContext): Promise<void> {
  await ctx.q(
    `UPDATE core.asset SET project_id = $1 WHERE id = $2 AND project_id IS DISTINCT FROM $1`,
    ctx.scratchProjectId,
    ctx.scratchAssetId,
  );
}

/** A fresh open `site` link-todo item; `suggested` names a project whose name matches exactly. */
async function linkTodo(ctx: MatrixContext, suggested: boolean): Promise<string> {
  const n = ctx.next();
  let projectId: string | null = null;
  const name = `S7-04 confirm ${n}`;
  if (suggested) {
    const [p] = await ctx.q<{ id: string }>(
      `INSERT INTO core.project (name) VALUES ($1) RETURNING id`,
      name,
    );
    projectId = (p as { id: string }).id;
  }
  const [row] = await ctx.q<{ id: string }>(
    `INSERT INTO integration.link_todo (source_system, entity_type, external_id, payload, suggested_project_id)
       VALUES ('datoms', 'site', $1, $2::jsonb, $3) RETURNING id`,
    `s7-04-site-todo-${n}`,
    JSON.stringify({ reason: 'name_match', siteExternalId: `s7-04-site-todo-${n}`, name }),
    projectId,
  );
  return (row as { id: string }).id;
}

/** A fresh source site that its source stopped listing: missing from the last two complete site lists (D21-06j). */
async function missingSite(ctx: MatrixContext): Promise<string> {
  // Two complete runs an hour ago; the scheduled jobs do not run in these tests, so they stay the last ones.
  await ctx.q(
    `INSERT INTO integration.sync_run (source_system, job, started_at, finished_at, status, details)
       SELECT 'datoms', 'catalogue_sync', now() - interval '1 hour', now(), 'ok',
              '{"sites":{"complete":true,"listed":1}}'::jsonb FROM generate_series(1, 2)`,
  );
  const [row] = await ctx.q<{ id: string }>(
    `INSERT INTO core.source_site (source_system, external_id, first_seen_at, last_seen_at)
       VALUES ('datoms', $1, now() - interval '2 days', now() - interval '2 days') RETURNING id`,
    `s7-04-site-${ctx.next()}`,
  );
  return (row as { id: string }).id;
}

const ADMIN_WIDE_ACCESS =
  'docs/10 "Admin changes": admin-wide and not project-scoped (access.* data has no project scope)';
const ADMIN_WIDE_AUDIT = 'docs/10 GET /admin/audit: admin-wide, audit.log has no project column';
const ADMIN_WIDE_INTEGRATIONS =
  'Q115: admin.integrations is admin-wide (sync_run details and link to-dos name every project)';

/**
 * How to call every route of the API. Keys are `METHOD path` as Nest registers them (without `/v1`).
 * Add the entry in the same PR as the route: the matrix test fails until it is here.
 */
export const ROUTE_SPECS: Record<string, RouteSpec> = {
  // ---- Public and any signed-in user ----
  'GET /health/live': { ok: 200, request: () => get('/health/live') },
  'GET /health/ready': { ok: 200, request: () => get('/health/ready') },
  'GET /me': { ok: 200, request: () => get('/v1/me') },
  'GET /config': { ok: 200, request: () => get('/v1/config') },
  // P2-36a: a timing mark names no project, so there is no out-of-scope call.
  'POST /client-timings': {
    ok: 204,
    request: () =>
      post('/v1/client-timings', {
        marks: [
          {
            mark: 'model.first_visible',
            ms: 2_400,
            delivery: 'aps_viewable',
            cache: 'cold',
            network: '4g',
            device: 'desktop',
            app: '0.0.0',
          },
        ],
      }),
  },

  // ---- Portfolio and project pages ----
  'GET /projects': { ok: 200, request: () => get('/v1/projects?limit=500') },
  'GET /projects/summary': { ok: 200, request: () => get('/v1/projects/summary') },
  'GET /projects/:projectId': {
    ok: 200,
    scoped: true,
    request: (d) => get(`/v1/projects/${d.project}`),
  },
  'GET /projects/:projectId/modules': {
    ok: 200,
    scoped: true,
    request: (d) => get(`/v1/projects/${d.project}/modules`),
  },
  'GET /projects/:projectId/overview': {
    ok: 200,
    scoped: true,
    request: (d) => get(`/v1/projects/${d.project}/overview`),
  },
  'GET /projects/:projectId/equipment': {
    ok: 200,
    scoped: true,
    request: (d) => get(`/v1/projects/${d.project}/equipment`),
  },
  'GET /projects/:projectId/equipment/summary': {
    ok: 200,
    scoped: true,
    request: (d) => get(`/v1/projects/${d.project}/equipment/summary`),
  },
  'GET /projects/:projectId/energy/summary': {
    ok: 200,
    scoped: true,
    request: (d) => get(`/v1/projects/${d.project}/energy/summary`),
  },
  'GET /projects/:projectId/energy/assets': {
    ok: 200,
    scoped: true,
    request: (d) => get(`/v1/projects/${d.project}/energy/assets`),
  },
  'GET /projects/:projectId/assets': {
    ok: 200,
    scoped: true,
    request: (d) => get(`/v1/projects/${d.project}/assets`),
  },

  // ---- Site layout (P2-09): behind the feature flag project.bim, which the matrix test turns on ----
  'GET /projects/:projectId/buildings': {
    ok: 200,
    scoped: true,
    request: (d) => get(`/v1/projects/${d.project}/buildings`),
  },
  'GET /projects/:projectId/models': {
    ok: 200,
    scoped: true,
    request: (d) => get(`/v1/projects/${d.project}/models`),
  },
  'GET /projects/:projectId/zones': {
    ok: 200,
    scoped: true,
    request: (d) => get(`/v1/projects/${d.project}/zones`),
  },
  // Model access (P2-38): a model of the project with a current version. The test app's model host is a stub.
  'POST /projects/:projectId/models/:modelId/access': {
    ok: 200,
    scoped: true,
    request: async (d, c) =>
      post(`/v1/projects/${d.project}/models/${await matrixModel(d.project, c)}/access`),
  },

  // ---- Device card, history, explorer ----
  'GET /assets/:assetId': { ok: 200, scoped: true, request: (d) => get(`/v1/assets/${d.asset}`) },
  'GET /assets/:assetId/trend': {
    ok: 200,
    scoped: true,
    request: (d) => get(`/v1/assets/${d.asset}/trend?parameter=kw&range=day`),
  },
  'GET /assets/:assetId/parameters': {
    ok: 200,
    scoped: true,
    request: (d) => get(`/v1/assets/${d.asset}/parameters`),
  },
  'POST /explorer/query': {
    ok: 200,
    scoped: true,
    request: (d) => post('/v1/explorer/query', explorerBody([d.asset])),
  },
  'POST /explorer/export': {
    ok: 200,
    scoped: true,
    request: (d) => post('/v1/explorer/export', explorerBody([d.asset])),
  },

  // ---- Events (ADR 0015) ----
  'GET /events': {
    ok: 200,
    scoped: true,
    request: (d) => get(`/v1/events?projectId=${d.project}&assetId=${d.asset}`),
  },
  'GET /events/unread-count': {
    ok: 200,
    scoped: true,
    request: (d) => get(`/v1/events/unread-count?projectId=${d.project}`),
  },
  'POST /events/read': {
    ok: 200,
    scoped: true,
    request: (d) => post('/v1/events/read', { all: true, projectId: d.project }),
  },
  'GET /assets/:assetId/events': {
    ok: 200,
    scoped: true,
    request: (d) => get(`/v1/assets/${d.asset}/events`),
  },

  // ---- Data issue reports, the reporter's side (DI-03, ADR 0016) ----
  // Each caller stores at most one report here (the out-of-scope calls are 404 and store nothing), far below the
  // DI-03 limits (10 per hour, 30 per day); the description is unique per call (duplicate guard, see dataIssueBody).
  'POST /data-issues': {
    ok: 201,
    scoped: true,
    request: (d, c) => post('/v1/data-issues', dataIssueBody(d.project, d.asset, c.next())),
  },
  // Not `scoped`: the request names no project or asset, so there is no out-of-scope call. Its scope rule (only
  // reports of projects the caller still sees, own ones included) is checked by the leak check: the matrix test
  // stores a report of every caller in project B, and the foreign set holds the ids of B's reports.
  'GET /data-issues/mine': { ok: 200, request: () => get('/v1/data-issues/mine') },

  // ---- Data issue reports, the recipients' side (DI-04) ----
  'GET /data-issues': {
    ok: 200,
    scoped: true,
    request: (d) => get(`/v1/data-issues?projectId=${d.project}&status=all`),
  },
  'GET /data-issues/unread-count': {
    ok: 200,
    scoped: true,
    request: (d) => get(`/v1/data-issues/unread-count?projectId=${d.project}`),
  },
  'POST /data-issues/read': {
    ok: 200,
    scoped: true,
    request: (d) => post('/v1/data-issues/read', { all: true, projectId: d.project }),
  },
  // The first allowed caller resolves it; for the next ones it is the documented same-status no-op (200).
  'PATCH /data-issues/:id': {
    ok: 200,
    scoped: true,
    request: (d) => ({
      method: 'PATCH',
      url: `/v1/data-issues/${d.report}`,
      payload: { status: 'resolved' },
    }),
  },

  // ---- Admin: audit ----
  'GET /admin/audit': {
    ok: 200,
    adminWide: ADMIN_WIDE_AUDIT,
    request: () => get('/v1/admin/audit'),
  },

  // ---- Admin: users, group mappings, project access (S2-06) ----
  'GET /admin/users': {
    ok: 200,
    adminWide: ADMIN_WIDE_ACCESS,
    request: () => get('/v1/admin/users'),
  },
  'GET /admin/users/:userId': {
    ok: 200,
    adminWide: ADMIN_WIDE_ACCESS,
    request: (_d, c) => get(`/v1/admin/users/${c.scratchUserId}`),
  },
  'PATCH /admin/users/:userId': {
    ok: 200,
    adminWide: ADMIN_WIDE_ACCESS,
    request: (_d, c) => ({
      method: 'PATCH',
      url: `/v1/admin/users/${c.scratchUserId}`,
      payload: { isActive: true },
    }),
  },
  'POST /admin/users/:userId/roles': {
    ok: 201,
    adminWide: ADMIN_WIDE_ACCESS,
    request: async (_d, c) => {
      await c.q(
        `DELETE FROM access.user_role WHERE user_id = $1 AND role_code = $2`,
        c.scratchUserId,
        c.grantableRole,
      );
      return post(`/v1/admin/users/${c.scratchUserId}/roles`, { roleCode: c.grantableRole });
    },
  },
  'DELETE /admin/users/:userId/roles/:roleCode': {
    ok: 204,
    adminWide: ADMIN_WIDE_ACCESS,
    request: async (_d, c) => {
      await c.q(
        `INSERT INTO access.user_role (user_id, role_code) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
        c.scratchUserId,
        c.grantableRole,
      );
      return {
        method: 'DELETE',
        url: `/v1/admin/users/${c.scratchUserId}/roles/${c.grantableRole}`,
      };
    },
  },
  'GET /admin/group-roles': {
    ok: 200,
    adminWide: ADMIN_WIDE_ACCESS,
    request: () => get('/v1/admin/group-roles'),
  },
  'POST /admin/group-roles': {
    ok: 201,
    adminWide: ADMIN_WIDE_ACCESS,
    request: async (_d, c) => {
      await c.q(`DELETE FROM access.group_role WHERE entra_group_id = $1`, c.scratchGroupId);
      return post('/v1/admin/group-roles', {
        groupId: c.scratchGroupId,
        roleCode: c.grantableRole,
        groupName: 'S7-04 scratch group',
      });
    },
  },
  'DELETE /admin/group-roles/:groupId/:roleCode': {
    ok: 204,
    adminWide: ADMIN_WIDE_ACCESS,
    request: async (_d, c) => {
      await c.q(
        `INSERT INTO access.group_role (entra_group_id, role_code) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
        c.scratchGroupId,
        c.grantableRole,
      );
      return {
        method: 'DELETE',
        url: `/v1/admin/group-roles/${c.scratchGroupId}/${c.grantableRole}`,
      };
    },
  },
  'GET /admin/project-access': {
    ok: 200,
    adminWide: ADMIN_WIDE_ACCESS,
    request: (d) => get(`/v1/admin/project-access?projectId=${d.adminProject}`),
  },
  'POST /admin/project-access': {
    ok: 201,
    adminWide: ADMIN_WIDE_ACCESS,
    request: async (d, c) => {
      await c.q(
        `DELETE FROM access.project_access WHERE entra_group_id = $1 AND project_id = $2`,
        c.scratchGroupId,
        d.adminProject,
      );
      return post('/v1/admin/project-access', {
        projectId: d.adminProject,
        groupId: c.scratchGroupId,
      });
    },
  },
  'DELETE /admin/project-access/:id': {
    ok: 204,
    adminWide: ADMIN_WIDE_ACCESS,
    request: async (_d, c) => {
      await c.q(
        `INSERT INTO access.project_access (project_id, entra_group_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
        c.scratchProjectId,
        c.scratchGroupId,
      );
      const [row] = await c.q<{ id: string }>(
        `SELECT id FROM access.project_access WHERE project_id = $1 AND entra_group_id = $2`,
        c.scratchProjectId,
        c.scratchGroupId,
      );
      return { method: 'DELETE', url: `/v1/admin/project-access/${(row as { id: string }).id}` };
    },
  },

  // ---- Admin: integrations and data quality (S3-06, ADR 0012) ----
  'GET /admin/integrations/health': {
    adminWide: ADMIN_WIDE_INTEGRATIONS,
    ok: 200,
    request: () => get('/v1/admin/integrations/health'),
  },
  'GET /admin/integrations/runs': {
    adminWide: ADMIN_WIDE_INTEGRATIONS,
    ok: 200,
    request: () => get('/v1/admin/integrations/runs?job=live_poll'),
  },
  'GET /admin/integrations/sources': {
    adminWide: ADMIN_WIDE_INTEGRATIONS,
    ok: 200,
    request: () => get('/v1/admin/integrations/sources'),
  },
  'GET /admin/source-sites': {
    adminWide: ADMIN_WIDE_INTEGRATIONS,
    ok: 200,
    allProjectsOnly: 403,
    request: () => get('/v1/admin/source-sites'),
  },
  'POST /admin/source-sites/:id/retire': {
    adminWide: ADMIN_WIDE_INTEGRATIONS,
    ok: 200,
    allProjectsOnly: 403,
    request: async (_d, c) => post(`/v1/admin/source-sites/${await missingSite(c)}/retire`, {}),
  },
  'GET /admin/link-todo': {
    adminWide: ADMIN_WIDE_INTEGRATIONS,
    ok: 200,
    allProjectsOnly: 403,
    request: () => get('/v1/admin/link-todo'),
  },
  'POST /admin/link-todo/:id/confirm': {
    adminWide: ADMIN_WIDE_INTEGRATIONS,
    ok: 201,
    allProjectsOnly: 403,
    request: async (_d, c) => post(`/v1/admin/link-todo/${await linkTodo(c, true)}/confirm`),
  },
  'POST /admin/link-todo/:id/dismiss': {
    adminWide: ADMIN_WIDE_INTEGRATIONS,
    ok: 200,
    allProjectsOnly: 403,
    request: async (_d, c) => post(`/v1/admin/link-todo/${await linkTodo(c, false)}/dismiss`, {}),
  },

  // ---- Admin: projects, sources, assets (S3-09) ----
  'GET /admin/assets': {
    ok: 200,
    scoped: true,
    outOfScope: { status: 200, check: emptyItems },
    request: (d) => get(`/v1/admin/assets?projectId=${d.adminProject}`),
  },
  'GET /admin/districts': { ok: 200, request: () => get('/v1/admin/districts') },
  'GET /admin/projects': { ok: 200, request: () => get('/v1/admin/projects?status=all') },
  'POST /admin/projects': {
    ok: 201,
    allProjectsOnly: 403,
    request: (_d, c) => post('/v1/admin/projects', { name: `S7-04 created ${c.next()}` }),
  },
  'GET /admin/projects/:projectId': {
    ok: 200,
    scoped: true,
    request: (d) => get(`/v1/admin/projects/${d.adminProject}`),
  },
  'PATCH /admin/projects/:projectId': {
    ok: 200,
    scoped: true,
    request: (d, c) => ({
      method: 'PATCH',
      url: `/v1/admin/projects/${d.adminProject}`,
      payload: { address: `S7-04 address ${c.next()}` },
    }),
  },
  'GET /admin/projects/:projectId/sources': {
    ok: 200,
    scoped: true,
    request: (d) => get(`/v1/admin/projects/${d.adminProject}/sources`),
  },
  'POST /admin/projects/:projectId/sources': {
    ok: 201,
    scoped: true,
    allProjectsOnly: 404,
    request: (d, c) =>
      post(`/v1/admin/projects/${d.adminProject}/sources`, {
        sourceSystem: 'datoms',
        externalId: `s7-04-site-${c.next()}`,
      }),
  },
  'PATCH /admin/projects/:projectId/sources/:linkId': {
    ok: 200,
    scoped: true,
    request: async (d, c) => ({
      method: 'PATCH',
      url: `/v1/admin/projects/${d.adminProject}/sources/${await scratchLink(c)}`,
      payload: { feedsFields: false },
    }),
  },
  'POST /admin/projects/:projectId/sources/:linkId/unlink': {
    ok: 200,
    scoped: true,
    request: async (d, c) =>
      post(`/v1/admin/projects/${d.adminProject}/sources/${await scratchLink(c)}/unlink`, {}),
  },
  'POST /admin/projects/:projectId/assets': {
    ok: 200,
    scoped: true,
    request: async (d, c) => {
      await resetScratchAsset(c);
      return post(`/v1/admin/projects/${d.adminProject}/assets`, { assetIds: [d.adminAsset] });
    },
  },
  'POST /admin/projects/:projectId/assets/remove': {
    ok: 200,
    scoped: true,
    request: async (d, c) => {
      await resetScratchAsset(c);
      return post(`/v1/admin/projects/${d.adminProject}/assets/remove`, {
        assetIds: [d.adminAsset],
      });
    },
  },
};

// ---------------------------------------------------------------------------------------------
// The hand-written half (not derived from the decorators): docs/08 section 3 and docs/10.
// ---------------------------------------------------------------------------------------------

/** Access decorator of a route: `@Public`, `@AnySignedIn` or the keys of `@RequirePermission`. */
export type RouteAccessKind = 'public' | 'any-signed-in' | PermissionKey[];

export interface RouteAccess {
  access: RouteAccessKind;
  /** The seeded roles that may call it (docs/08 section 3). */
  roles: readonly RoleCode[];
}

const EVERY_ROLE = ['admin', 'leadership', 'project_manager', 'site_user', 'viewer'] as const;
const ADMIN_ONLY = ['admin'] as const;
const EXPLORER_ROLES = ['admin', 'leadership', 'project_manager'] as const;
const RECIPIENT_ROLES = ['admin', 'leadership', 'project_manager'] as const;
const HISTORY_ROLES = ['admin', 'leadership', 'project_manager', 'site_user'] as const;
const p = (key: PermissionKey, roles: readonly RoleCode[]): RouteAccess => ({
  access: [key],
  roles,
});

/**
 * Every route, by hand: its decorator as docs/10 lists it and the roles docs/08 section 3 gives that permission.
 * A route added to the app without a row here fails; so does a decorator with other keys than these, and a role
 * seed that gives a route to other roles.
 */
export const ROUTE_ACCESS: Record<string, RouteAccess> = {
  'GET /health/live': { access: 'public', roles: EVERY_ROLE },
  'GET /health/ready': { access: 'public', roles: EVERY_ROLE },
  'GET /me': { access: 'any-signed-in', roles: EVERY_ROLE },
  'GET /config': { access: 'any-signed-in', roles: EVERY_ROLE },
  'POST /client-timings': { access: 'any-signed-in', roles: EVERY_ROLE },

  'GET /projects': p('portfolio.read', EVERY_ROLE),
  'GET /projects/summary': p('portfolio.read', EVERY_ROLE),
  'GET /projects/:projectId': p('project.read', EVERY_ROLE),
  'GET /projects/:projectId/modules': p('project.read', EVERY_ROLE),
  'GET /projects/:projectId/overview': p('project.read', EVERY_ROLE),
  'GET /projects/:projectId/equipment': p('asset.read', EVERY_ROLE),
  'GET /projects/:projectId/equipment/summary': p('project.read', EVERY_ROLE),
  'GET /projects/:projectId/energy/summary': p('project.read', EVERY_ROLE),
  'GET /projects/:projectId/energy/assets': p('asset.read', EVERY_ROLE),
  'GET /projects/:projectId/assets': p('asset.read', EVERY_ROLE),
  'GET /projects/:projectId/buildings': p('project.read', EVERY_ROLE),
  'GET /projects/:projectId/models': p('project.read', EVERY_ROLE),
  'GET /projects/:projectId/zones': p('project.read', EVERY_ROLE),
  'POST /projects/:projectId/models/:modelId/access': p('project.read', EVERY_ROLE),

  'GET /assets/:assetId': p('asset.read', EVERY_ROLE),
  'GET /assets/:assetId/trend': p('telemetry.history', HISTORY_ROLES),
  'GET /assets/:assetId/parameters': p('explorer.use', EXPLORER_ROLES),
  'POST /explorer/query': p('explorer.use', EXPLORER_ROLES),
  'POST /explorer/export': p('explorer.export', EXPLORER_ROLES),

  'GET /events': p('events.read', HISTORY_ROLES),
  'GET /events/unread-count': p('events.read', HISTORY_ROLES),
  'POST /events/read': p('events.read', HISTORY_ROLES),
  'GET /assets/:assetId/events': p('events.read', HISTORY_ROLES),

  'POST /data-issues': p('data_issue.report', EVERY_ROLE),
  'GET /data-issues/mine': p('data_issue.report', EVERY_ROLE),
  'GET /data-issues': p('data_issue.read', RECIPIENT_ROLES),
  'GET /data-issues/unread-count': p('data_issue.read', RECIPIENT_ROLES),
  'POST /data-issues/read': p('data_issue.read', RECIPIENT_ROLES),
  // Q118 (Ahmed, 2026-12-14): both permissions.
  'PATCH /data-issues/:id': {
    access: ['data_issue.read', 'data_issue.resolve'],
    roles: RECIPIENT_ROLES,
  },

  'GET /admin/audit': p('audit.read', ADMIN_ONLY),

  'GET /admin/users': p('admin.users.manage', ADMIN_ONLY),
  'GET /admin/users/:userId': p('admin.users.manage', ADMIN_ONLY),
  'PATCH /admin/users/:userId': p('admin.users.manage', ADMIN_ONLY),
  'POST /admin/users/:userId/roles': p('admin.users.manage', ADMIN_ONLY),
  'DELETE /admin/users/:userId/roles/:roleCode': p('admin.users.manage', ADMIN_ONLY),
  'GET /admin/group-roles': p('admin.users.manage', ADMIN_ONLY),
  'POST /admin/group-roles': p('admin.users.manage', ADMIN_ONLY),
  'DELETE /admin/group-roles/:groupId/:roleCode': p('admin.users.manage', ADMIN_ONLY),
  'GET /admin/project-access': p('admin.users.manage', ADMIN_ONLY),
  'POST /admin/project-access': p('admin.users.manage', ADMIN_ONLY),
  'DELETE /admin/project-access/:id': p('admin.users.manage', ADMIN_ONLY),

  'GET /admin/integrations/health': p('admin.integrations', ADMIN_ONLY),
  'GET /admin/integrations/runs': p('admin.integrations', ADMIN_ONLY),
  'GET /admin/integrations/sources': p('admin.integrations', ADMIN_ONLY),
  'GET /admin/source-sites': p('admin.integrations', ADMIN_ONLY),
  'POST /admin/source-sites/:id/retire': p('admin.integrations', ADMIN_ONLY),
  'GET /admin/link-todo': p('admin.integrations', ADMIN_ONLY),
  'POST /admin/link-todo/:id/confirm': p('admin.integrations', ADMIN_ONLY),
  'POST /admin/link-todo/:id/dismiss': p('admin.integrations', ADMIN_ONLY),

  'GET /admin/assets': p('admin.projects.manage', ADMIN_ONLY),
  'GET /admin/districts': p('admin.projects.manage', ADMIN_ONLY),
  'GET /admin/projects': p('admin.projects.manage', ADMIN_ONLY),
  'POST /admin/projects': p('admin.projects.manage', ADMIN_ONLY),
  'GET /admin/projects/:projectId': p('admin.projects.manage', ADMIN_ONLY),
  'PATCH /admin/projects/:projectId': p('admin.projects.manage', ADMIN_ONLY),
  'GET /admin/projects/:projectId/sources': p('admin.projects.manage', ADMIN_ONLY),
  'POST /admin/projects/:projectId/sources': p('admin.projects.manage', ADMIN_ONLY),
  'PATCH /admin/projects/:projectId/sources/:linkId': p('admin.projects.manage', ADMIN_ONLY),
  'POST /admin/projects/:projectId/sources/:linkId/unlink': p('admin.projects.manage', ADMIN_ONLY),
  'POST /admin/projects/:projectId/assets': p('admin.projects.manage', ADMIN_ONLY),
  'POST /admin/projects/:projectId/assets/remove': p('admin.projects.manage', ADMIN_ONLY),
};

const ALL_KEYS: PermissionKey[] = [
  'portfolio.read',
  'project.read',
  'asset.read',
  'telemetry.history',
  'events.read',
  'explorer.use',
  'explorer.export',
  'admin.users.manage',
  'admin.projects.manage',
  'admin.integrations',
  'admin.settings',
  'audit.read',
  'data_issue.report',
  'data_issue.read',
  'data_issue.resolve',
  'cctv.view',
  'media.read',
  'bim.view',
];
const READ: PermissionKey[] = ['portfolio.read', 'project.read', 'asset.read'];
const HISTORY: PermissionKey[] = [...READ, 'telemetry.history', 'events.read'];
const EXPLORER: PermissionKey[] = [...HISTORY, 'explorer.use', 'explorer.export'];
/** Data issue reports (DI-02, migration 0021; Q95): every role reports; recipients also read and resolve. */
const REPORT: PermissionKey[] = ['data_issue.report'];
const RECIPIENT: PermissionKey[] = [...REPORT, 'data_issue.read', 'data_issue.resolve'];

/**
 * The role seed, written out from docs/08 section 3 (the reserved cctv.view, media.read and bim.view are held by
 * admin only today: "(later)" for the others). Compared with `access.role` and `access.role_permission`. docs/08
 * gives the counts admin 18, leadership 10, project_manager 10, site_user 6, viewer 4.
 */
export const SEEDED_ROLES: Record<
  RoleCode,
  { allProjects: boolean; permissions: PermissionKey[] }
> = {
  admin: { allProjects: true, permissions: ALL_KEYS },
  leadership: { allProjects: true, permissions: [...EXPLORER, ...RECIPIENT] },
  project_manager: { allProjects: false, permissions: [...EXPLORER, ...RECIPIENT] },
  site_user: { allProjects: false, permissions: [...HISTORY, ...REPORT] },
  viewer: { allProjects: false, permissions: [...READ, ...REPORT] },
};

// ---------------------------------------------------------------------------------------------
// Project-B cases: every way a scoped caller can name another project's data.
// ---------------------------------------------------------------------------------------------

/** Ids of a project-B case: the foreign (or unknown) ids, plus the caller's own project and asset. */
export interface ScopeTarget {
  project: string;
  asset: string;
  event: { id: string; occurredAt: string };
  report: string;
  ownProject: string;
  ownAsset: string;
}

export interface ScopeCase {
  name: string;
  /** The `ROUTE_SPECS` key. */
  route: string;
  /** The parameters it names a foreign id in: `path:projectId`, `query:assetId`, `body:assetIds` ... */
  probes: string[];
  request: (t: ScopeTarget, ctx: MatrixContext) => MatrixRequest | Promise<MatrixRequest>;
  /** Status for a caller allowed to call the route. */
  status: number;
  /** For a 200: checks the body (a problem or null). */
  check?: (body: string) => string | null;
  /** A permission the handler checks on top of the decorator (Q68), else 403. */
  extra?: PermissionKey;
}

const g = (url: string): MatrixRequest => get(url);

/**
 * Each case runs for every caller limited to its projects, with project B's ids and with unknown ids; the two
 * answers must be the same (status, body without `correlationId`, headers), so nothing tells B exists.
 */
export const SCOPE_CASES: ScopeCase[] = [
  {
    name: 'project',
    route: 'GET /projects/:projectId',
    probes: ['path:projectId'],
    status: 404,
    request: (t) => g(`/v1/projects/${t.project}`),
  },
  {
    name: 'project, upper-case id',
    route: 'GET /projects/:projectId',
    probes: ['path:projectId'],
    status: 404,
    request: (t) => g(`/v1/projects/${t.project.toUpperCase()}`),
  },
  {
    name: 'modules',
    route: 'GET /projects/:projectId/modules',
    probes: ['path:projectId'],
    status: 404,
    request: (t) => g(`/v1/projects/${t.project}/modules`),
  },
  {
    name: 'overview',
    route: 'GET /projects/:projectId/overview',
    probes: ['path:projectId'],
    status: 404,
    request: (t) => g(`/v1/projects/${t.project}/overview`),
  },
  {
    name: 'equipment',
    route: 'GET /projects/:projectId/equipment',
    probes: ['path:projectId'],
    status: 404,
    request: (t) => g(`/v1/projects/${t.project}/equipment`),
  },
  {
    name: 'equipment summary',
    route: 'GET /projects/:projectId/equipment/summary',
    probes: ['path:projectId'],
    status: 404,
    request: (t) => g(`/v1/projects/${t.project}/equipment/summary`),
  },
  {
    name: 'energy summary',
    route: 'GET /projects/:projectId/energy/summary',
    probes: ['path:projectId'],
    status: 404,
    request: (t) => g(`/v1/projects/${t.project}/energy/summary`),
  },
  {
    name: 'energy assets',
    route: 'GET /projects/:projectId/energy/assets',
    probes: ['path:projectId'],
    status: 404,
    request: (t) => g(`/v1/projects/${t.project}/energy/assets`),
  },
  {
    name: 'assets',
    route: 'GET /projects/:projectId/assets',
    probes: ['path:projectId'],
    status: 404,
    request: (t) => g(`/v1/projects/${t.project}/assets`),
  },
  {
    name: 'buildings',
    route: 'GET /projects/:projectId/buildings',
    probes: ['path:projectId'],
    status: 404,
    request: (t) => g(`/v1/projects/${t.project}/buildings`),
  },
  {
    name: 'models',
    route: 'GET /projects/:projectId/models',
    probes: ['path:projectId'],
    status: 404,
    request: (t) => g(`/v1/projects/${t.project}/models`),
  },
  {
    name: 'zones',
    route: 'GET /projects/:projectId/zones',
    probes: ['path:projectId'],
    status: 404,
    request: (t) => g(`/v1/projects/${t.project}/zones`),
  },
  {
    name: 'model access',
    route: 'POST /projects/:projectId/models/:modelId/access',
    probes: ['path:projectId'],
    status: 404,
    // The model id is made up: a project out of scope is refused before any model is looked for.
    request: (t) =>
      post(`/v1/projects/${t.project}/models/0193a7c2-0000-7000-8000-0000000000d1/access`),
  },
  {
    name: 'device card',
    route: 'GET /assets/:assetId',
    probes: ['path:assetId'],
    status: 404,
    request: (t) => g(`/v1/assets/${t.asset}`),
  },
  {
    name: 'device card, upper-case id',
    route: 'GET /assets/:assetId',
    probes: ['path:assetId'],
    status: 404,
    request: (t) => g(`/v1/assets/${t.asset.toUpperCase()}`),
  },
  {
    name: 'device card, another day (Q68)',
    route: 'GET /assets/:assetId',
    probes: ['path:assetId'],
    status: 404,
    extra: 'telemetry.history',
    request: (t) => g(`/v1/assets/${t.asset}?date=2026-01-01`),
  },
  {
    name: 'history (trend)',
    route: 'GET /assets/:assetId/trend',
    probes: ['path:assetId'],
    status: 404,
    request: (t) => g(`/v1/assets/${t.asset}/trend?parameter=kw&range=week`),
  },
  {
    name: 'explorer parameters',
    route: 'GET /assets/:assetId/parameters',
    probes: ['path:assetId'],
    status: 404,
    request: (t) => g(`/v1/assets/${t.asset}/parameters`),
  },
  {
    name: 'asset events',
    route: 'GET /assets/:assetId/events',
    probes: ['path:assetId'],
    status: 404,
    request: (t) => g(`/v1/assets/${t.asset}/events`),
  },
  {
    name: 'asset events, ?projectId= on an own asset (strict query)',
    route: 'GET /assets/:assetId/events',
    probes: [],
    status: 422,
    request: (t) => g(`/v1/assets/${t.ownAsset}/events?projectId=${t.project}`),
  },
  {
    name: 'events ?projectId=',
    route: 'GET /events',
    probes: ['query:projectId'],
    status: 404,
    request: (t) => g(`/v1/events?projectId=${t.project}`),
  },
  {
    name: 'events ?assetId=',
    route: 'GET /events',
    probes: ['query:assetId'],
    status: 404,
    request: (t) => g(`/v1/events?assetId=${t.asset}`),
  },
  {
    name: 'events, own project with a foreign asset',
    route: 'GET /events',
    probes: ['query:assetId'],
    status: 404,
    request: (t) => g(`/v1/events?projectId=${t.ownProject}&assetId=${t.asset}`),
  },
  {
    name: 'unread count ?projectId=',
    route: 'GET /events/unread-count',
    probes: ['query:projectId'],
    status: 404,
    request: (t) => g(`/v1/events/unread-count?projectId=${t.project}`),
  },
  {
    name: 'mark all read, projectId in the body',
    route: 'POST /events/read',
    probes: ['body:projectId'],
    status: 404,
    request: (t) => post('/v1/events/read', { all: true, projectId: t.project }),
  },
  {
    name: 'mark read, a foreign event id in the body',
    route: 'POST /events/read',
    probes: ['body:eventId'],
    status: 200,
    check: (body) => (body === '{"marked":0}' ? null : `marked something: ${body}`),
    request: (t) =>
      post('/v1/events/read', { items: [{ eventId: t.event.id, occurredAt: t.event.occurredAt }] }),
  },
  {
    name: 'explorer query, asset in the body',
    route: 'POST /explorer/query',
    probes: ['body:assetId'],
    status: 404,
    request: (t) => post('/v1/explorer/query', explorerBody([t.asset])),
  },
  {
    name: 'explorer query, own and foreign asset',
    route: 'POST /explorer/query',
    probes: ['body:assetId'],
    status: 404,
    request: (t) => post('/v1/explorer/query', explorerBody([t.ownAsset, t.asset])),
  },
  {
    name: 'CSV export, asset in the body',
    route: 'POST /explorer/export',
    probes: ['body:assetId'],
    status: 404,
    request: (t) => post('/v1/explorer/export', explorerBody([t.asset])),
  },
  {
    name: 'CSV export, own and foreign asset',
    route: 'POST /explorer/export',
    probes: ['body:assetId'],
    status: 404,
    request: (t) => post('/v1/explorer/export', explorerBody([t.ownAsset, t.asset])),
  },
  // DI-03: every refusal of the project or the asset is one "Not found." body (docs/10 POST /data-issues).
  {
    name: 'data issue, project in the body',
    route: 'POST /data-issues',
    probes: ['body:projectId'],
    status: 404,
    request: (t) =>
      post('/v1/data-issues', {
        projectId: t.project,
        context: 'project',
        description: DATA_ISSUE_NEVER,
      }),
  },
  {
    name: 'data issue, an own asset under a foreign project',
    route: 'POST /data-issues',
    probes: ['body:projectId'],
    status: 404,
    request: (t) =>
      post('/v1/data-issues', {
        projectId: t.project,
        assetId: t.ownAsset,
        parameterKey: DATA_ISSUE_KEY,
        context: 'device_card',
        description: DATA_ISSUE_NEVER,
      }),
  },
  {
    name: 'data issue, a foreign asset under an own project',
    route: 'POST /data-issues',
    probes: ['body:assetId'],
    status: 404,
    request: (t) =>
      post('/v1/data-issues', {
        projectId: t.ownProject,
        assetId: t.asset,
        parameterKey: DATA_ISSUE_KEY,
        context: 'device_card',
        description: DATA_ISSUE_NEVER,
      }),
  },
  {
    name: 'data issue, a foreign asset under an own project at a time (the period rule)',
    route: 'POST /data-issues',
    probes: ['body:assetId'],
    status: 404,
    request: (t) =>
      post('/v1/data-issues', {
        projectId: t.ownProject,
        assetId: t.asset,
        parameterKey: DATA_ISSUE_KEY,
        dataFrom: iso(3_600_000),
        dataTo: iso(60_000),
        context: 'device_card',
        description: DATA_ISSUE_NEVER,
      }),
  },
  // DI-04: the recipients' side.
  {
    name: 'data issue list ?projectId=',
    route: 'GET /data-issues',
    probes: ['query:projectId'],
    status: 404,
    request: (t) => g(`/v1/data-issues?projectId=${t.project}&status=all`),
  },
  {
    name: 'data issue list ?assetId= (a filter of the visible reports, docs/10: empty, never 404)',
    route: 'GET /data-issues',
    probes: ['query:assetId'],
    status: 200,
    check: emptyItems,
    request: (t) => g(`/v1/data-issues?assetId=${t.asset}&status=all&${DATA_ISSUE_WINDOW}`),
  },
  {
    name: 'data issue unread count ?projectId=',
    route: 'GET /data-issues/unread-count',
    probes: ['query:projectId'],
    status: 404,
    request: (t) => g(`/v1/data-issues/unread-count?projectId=${t.project}`),
  },
  {
    name: 'mark all data issues read, projectId in the body',
    route: 'POST /data-issues/read',
    probes: ['body:projectId'],
    status: 404,
    request: (t) => post('/v1/data-issues/read', { all: true, projectId: t.project }),
  },
  {
    name: 'mark data issues read, a foreign report id in the body',
    route: 'POST /data-issues/read',
    probes: ['body:ids'],
    status: 200,
    check: (body) =>
      body === '{"marked":0,"more":false}' ? null : `marked something: ${body.slice(0, 120)}`,
    request: (t) => post('/v1/data-issues/read', { ids: [t.report] }),
  },
  {
    name: 'resolve a foreign data issue',
    route: 'PATCH /data-issues/:id',
    probes: ['path:id'],
    status: 404,
    request: (t) => ({
      method: 'PATCH',
      url: `/v1/data-issues/${t.report}`,
      payload: { status: 'resolved', note: DATA_ISSUE_NEVER },
    }),
  },
  {
    name: 'admin asset list ?projectId=',
    route: 'GET /admin/assets',
    probes: ['query:projectId'],
    status: 200,
    check: emptyItems,
    request: (t) => g(`/v1/admin/assets?projectId=${t.project}`),
  },
  {
    name: 'admin asset list ?ids=',
    route: 'GET /admin/assets',
    probes: ['query:ids'],
    status: 200,
    check: emptyItems,
    request: (t) => g(`/v1/admin/assets?ids=${t.asset}`),
  },
  {
    name: 'admin project',
    route: 'GET /admin/projects/:projectId',
    probes: ['path:projectId'],
    status: 404,
    request: (t) => g(`/v1/admin/projects/${t.project}`),
  },
  {
    name: 'admin project change',
    route: 'PATCH /admin/projects/:projectId',
    probes: ['path:projectId'],
    status: 404,
    request: (t) => ({
      method: 'PATCH',
      url: `/v1/admin/projects/${t.project}`,
      payload: { address: 'S7-04 never written' },
    }),
  },
  {
    name: 'admin project sources',
    route: 'GET /admin/projects/:projectId/sources',
    probes: ['path:projectId'],
    status: 404,
    request: (t) => g(`/v1/admin/projects/${t.project}/sources`),
  },
  {
    name: 'admin link a source',
    route: 'POST /admin/projects/:projectId/sources',
    probes: ['path:projectId'],
    status: 404,
    request: (t, c) =>
      post(`/v1/admin/projects/${t.project}/sources`, {
        sourceSystem: 'datoms',
        externalId: `s7-04-never-${c.next()}`,
      }),
  },
  {
    name: 'admin change an own link through a foreign project',
    route: 'PATCH /admin/projects/:projectId/sources/:linkId',
    probes: ['path:projectId'],
    status: 404,
    request: async (t, c) => ({
      method: 'PATCH',
      url: `/v1/admin/projects/${t.project}/sources/${await scratchLink(c)}`,
      payload: { feedsFields: false },
    }),
  },
  {
    name: 'admin unlink an own link through a foreign project',
    route: 'POST /admin/projects/:projectId/sources/:linkId/unlink',
    probes: ['path:projectId'],
    status: 404,
    request: async (t, c) =>
      post(`/v1/admin/projects/${t.project}/sources/${await scratchLink(c)}/unlink`, {}),
  },
  {
    name: 'admin assign into a foreign project',
    route: 'POST /admin/projects/:projectId/assets',
    probes: ['path:projectId'],
    status: 404,
    request: (t) => post(`/v1/admin/projects/${t.project}/assets`, { assetIds: [t.ownAsset] }),
  },
  {
    name: 'admin assign a foreign asset into an own project',
    route: 'POST /admin/projects/:projectId/assets',
    probes: ['body:assetIds'],
    status: 404,
    request: (t) => post(`/v1/admin/projects/${t.ownProject}/assets`, { assetIds: [t.asset] }),
  },
  {
    // The 404 comes before the comparison, so a wrong guess about a foreign asset is no 409.
    name: 'admin assign: the expected project of a foreign asset',
    route: 'POST /admin/projects/:projectId/assets',
    probes: ['body:assetId'],
    status: 404,
    request: (t) =>
      post(`/v1/admin/projects/${t.ownProject}/assets`, {
        assetIds: [t.asset],
        expectedProjects: [{ assetId: t.asset, projectId: null }],
      }),
  },
  {
    // An own asset really moving to another own project: a foreign project and an unknown one are the same 409.
    name: 'admin assign: a foreign project as the expected one',
    route: 'POST /admin/projects/:projectId/assets',
    probes: ['body:projectId'],
    status: 409,
    request: (t, c) =>
      post(`/v1/admin/projects/${c.scratchProjectId}/assets`, {
        assetIds: [t.ownAsset],
        expectedProjects: [{ assetId: t.ownAsset, projectId: t.project }],
      }),
  },
  {
    // Admin-wide: every caller limited to its projects is refused before the comparison (allProjectsOnly 403).
    name: 'retire a source site: a foreign project as the expected one',
    route: 'POST /admin/source-sites/:id/retire',
    probes: ['body:expectedProjectId'],
    status: 409,
    request: async (t, c) =>
      post(`/v1/admin/source-sites/${await missingSite(c)}/retire`, {
        expectedProjectId: t.project,
      }),
  },
  {
    name: 'admin remove from a foreign project',
    route: 'POST /admin/projects/:projectId/assets/remove',
    probes: ['path:projectId'],
    status: 404,
    request: (t) =>
      post(`/v1/admin/projects/${t.project}/assets/remove`, { assetIds: [t.ownAsset] }),
  },
  {
    name: 'admin remove a foreign asset from an own project',
    route: 'POST /admin/projects/:projectId/assets/remove',
    probes: ['body:assetIds'],
    status: 404,
    request: (t) =>
      post(`/v1/admin/projects/${t.ownProject}/assets/remove`, { assetIds: [t.asset] }),
  },
];

/** Parameter names that can carry a project, asset, event or site id (H1). */
export const SCOPE_PARAM = /(project|asset|event|site)(_?ids?)?$/i;

// ---------------------------------------------------------------------------------------------
// Expectations derived from the decorators and the seeded role permissions.
// ---------------------------------------------------------------------------------------------

/** `METHOD path` of a registered handler, e.g. `GET /projects/:projectId`. */
export function routeKey(h: Pick<RegisteredHandler, 'httpMethod' | 'path'>): string {
  return `${RequestMethod[h.httpMethod]} ${h.path}`;
}

/** The access of a scanned policy in the shape of `ROUTE_ACCESS` (sorted keys), or null without one decorator. */
export function accessOf(policy: AccessPolicy): RouteAccessKind | null {
  if (policy.kind === 'public' || policy.kind === 'any-signed-in') return policy.kind;
  if (policy.kind === 'permission') return [...policy.keys].sort();
  return null;
}

/** Registered routes with no entry in a table, and entries with no registered route. */
export function specCoverage(
  handlers: RegisteredHandler[],
  specs: Record<string, unknown> = ROUTE_SPECS,
): { untested: string[]; stale: string[] } {
  const registered = new Set(handlers.map(routeKey));
  return {
    untested: [...registered].filter((k) => !(k in specs)).sort(),
    stale: Object.keys(specs)
      .filter((k) => !registered.has(k))
      .sort(),
  };
}

export type Outcome =
  | { kind: 'allowed' }
  | { kind: 'unauthenticated'; status: 401 }
  | { kind: 'forbidden'; status: 403 }
  /** Only for `allProjectsOnly: 404` routes. */
  | { kind: 'hidden'; status: 404 };

/**
 * What `caller` (null = no token) gets from a route, before project scope is considered. Throws for a route
 * without exactly one access decorator: that is a bug the matrix must report, not an expectation.
 */
export function expectedOutcome(
  policy: AccessPolicy,
  caller: Pick<Principal, 'access' | 'active'> | null,
  spec: Pick<RouteSpec, 'allProjectsOnly'> = {},
): Outcome {
  if (policy.kind === 'none' || policy.kind === 'conflict') {
    throw new Error(`route has ${policy.kind === 'none' ? 'no' : 'conflicting'} access decorator`);
  }
  if (policy.kind === 'public') return { kind: 'allowed' };
  if (caller === null) return { kind: 'unauthenticated', status: 401 };
  if (!caller.active) return { kind: 'forbidden', status: 403 };
  if (policy.kind === 'any-signed-in') return { kind: 'allowed' };
  const access = caller.access;
  if (!access || !policy.keys.every((k) => access.permissions.has(k))) {
    return { kind: 'forbidden', status: 403 };
  }
  if (spec.allProjectsOnly !== undefined && !access.allProjects) {
    return spec.allProjectsOnly === 403
      ? { kind: 'forbidden', status: 403 }
      : { kind: 'hidden', status: 404 };
  }
  return { kind: 'allowed' };
}
