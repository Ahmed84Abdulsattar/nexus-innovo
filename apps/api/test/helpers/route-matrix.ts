import { RequestMethod } from '@nestjs/common';
import type { AccessPolicy } from '../../src/common/auth/access-policy.js';
import type { Principal } from './role-users.js';
import type { RegisteredHandler } from './routes.js';

/**
 * The permission matrix of S7-04 (docs/14 "Permission matrix").
 *
 * The routes are not listed here: `scanHandlers` reads them from the running Nest app. This file only says
 * how to call each route with valid input (`ROUTE_SPECS`). A route the app registers without an entry here
 * fails the matrix test, so a new endpoint cannot ship untested; an entry whose route is gone fails too.
 *
 * What each caller should get is derived from the route's access decorator and the role's permissions as
 * the database seeds them (`expectedOutcome`). Because that alone would be circular (a wrong decorator gives
 * a wrong expectation), the sensitive routes are also pinned by hand in `SENSITIVE_EXPECTATIONS`, copied
 * from docs/08 section 3, and the matrix test checks that both agree.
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
  /** A project that only the admin routes change. */
  scratchProjectId: string;
  /** A seeded role without `admin.users.manage`, granted and revoked by the admin routes. */
  grantableRole: string;
}

export interface RouteSpec {
  /** The 2xx status of an allowed call. */
  ok: 200 | 201 | 204;
  /** Builds a valid request (it may first prepare rows, e.g. the grant a DELETE removes). */
  request: (ids: MatrixIds, ctx: MatrixContext) => MatrixRequest | Promise<MatrixRequest>;
  /**
   * The route reads or changes one project's (or asset's) data, named in the path, the query or the body:
   * the same call with ids outside the caller's scope must be 404, never 403 or 2xx.
   */
  scoped?: boolean;
  /**
   * A rule of the handler on top of the permission: only a role with all projects may call it (docs/10),
   * else this status.
   */
  allProjectsOnly?: 403 | 404;
}

const get = (url: string): MatrixRequest => ({ method: 'GET', url });
const post = (url: string, payload?: object): MatrixRequest => ({
  method: 'POST',
  url,
  ...(payload ? { payload } : {}),
});
const iso = (msAgo: number): string => new Date(Date.now() - msAgo).toISOString();
const explorerBody = (asset: string): object => ({
  series: [{ assetId: asset, parameter: 'kw' }],
  from: iso(6 * 3_600_000),
  to: iso(0),
});

/** A fresh source link of the scratch project (for the link PATCH and unlink routes). */
async function scratchLink(ctx: MatrixContext): Promise<string> {
  const [row] = await ctx.q<{ id: string }>(
    `INSERT INTO core.project_source (project_id, source_system, external_id, link_method, linked_by)
       VALUES ($1, 'datoms', $2, 'admin', $3) RETURNING id`,
    ctx.scratchProjectId,
    `s7-04-link-${ctx.next()}`,
    ctx.scratchUserId,
  );
  return (row as { id: string }).id;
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

/**
 * How to call every route of the API. Keys are `METHOD path` as Nest registers them (without `/v1`).
 * Add the entry in the same PR as the route: the matrix test fails until it is here.
 */
export const ROUTE_SPECS: Record<string, RouteSpec> = {
  // ---- Public and any signed-in user ----
  'GET /health/live': { ok: 200, request: () => get('/health/live') },
  'GET /me': { ok: 200, request: () => get('/v1/me') },
  'GET /config': { ok: 200, request: () => get('/v1/config') },

  // ---- Portfolio and project pages ----
  'GET /projects': { ok: 200, request: () => get('/v1/projects?limit=500') },
  'GET /projects/summary': { ok: 200, request: () => get('/v1/projects/summary') },
  'GET /projects/:projectId': {
    ok: 200,
    scoped: true,
    request: (d) => get(`/v1/projects/${d.project}`),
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
    request: (d) => post('/v1/explorer/query', explorerBody(d.asset)),
  },
  'POST /explorer/export': {
    ok: 200,
    scoped: true,
    request: (d) => post('/v1/explorer/export', explorerBody(d.asset)),
  },

  // ---- Events (ADR 0015) ----
  'GET /events': {
    ok: 200,
    scoped: true,
    request: (d) => get(`/v1/events?projectId=${d.project}`),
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

  // ---- Admin: audit ----
  'GET /admin/audit': { ok: 200, request: () => get('/v1/admin/audit') },

  // ---- Admin: users, group mappings, project access (S2-06) ----
  'GET /admin/users': { ok: 200, request: () => get('/v1/admin/users') },
  'GET /admin/users/:userId': {
    ok: 200,
    request: (_d, c) => get(`/v1/admin/users/${c.scratchUserId}`),
  },
  'PATCH /admin/users/:userId': {
    ok: 200,
    request: (_d, c) => ({
      method: 'PATCH',
      url: `/v1/admin/users/${c.scratchUserId}`,
      payload: { isActive: true },
    }),
  },
  'POST /admin/users/:userId/roles': {
    ok: 201,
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
  'GET /admin/group-roles': { ok: 200, request: () => get('/v1/admin/group-roles') },
  'POST /admin/group-roles': {
    ok: 201,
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
  'GET /admin/project-access': { ok: 200, request: () => get('/v1/admin/project-access') },
  'POST /admin/project-access': {
    ok: 201,
    // The body names the project: an unknown one is 404.
    scoped: true,
    request: async (d, c) => {
      await c.q(
        `DELETE FROM access.project_access WHERE entra_group_id = $1 AND project_id = $2`,
        c.scratchGroupId,
        c.scratchProjectId,
      );
      return post('/v1/admin/project-access', {
        projectId: d.adminProject,
        groupId: c.scratchGroupId,
      });
    },
  },
  'DELETE /admin/project-access/:id': {
    ok: 204,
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
    ok: 200,
    request: () => get('/v1/admin/integrations/health'),
  },
  'GET /admin/integrations/runs': {
    ok: 200,
    request: () => get('/v1/admin/integrations/runs?job=live_poll'),
  },
  'GET /admin/link-todo': {
    ok: 200,
    allProjectsOnly: 403,
    request: () => get('/v1/admin/link-todo'),
  },
  'POST /admin/link-todo/:id/confirm': {
    ok: 201,
    allProjectsOnly: 403,
    request: async (_d, c) => post(`/v1/admin/link-todo/${await linkTodo(c, true)}/confirm`),
  },
  'POST /admin/link-todo/:id/dismiss': {
    ok: 200,
    allProjectsOnly: 403,
    request: async (_d, c) => post(`/v1/admin/link-todo/${await linkTodo(c, false)}/dismiss`, {}),
  },

  // ---- Admin: projects, sources, assets (S3-09) ----
  'GET /admin/assets': { ok: 200, request: () => get('/v1/admin/assets') },
  'GET /admin/districts': { ok: 200, request: () => get('/v1/admin/districts') },
  'GET /admin/projects': { ok: 200, request: () => get('/v1/admin/projects') },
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
    request: (d) =>
      post(`/v1/admin/projects/${d.adminProject}/assets`, { assetIds: [d.adminAsset] }),
  },
  'POST /admin/projects/:projectId/assets/remove': {
    ok: 200,
    scoped: true,
    request: (d) =>
      post(`/v1/admin/projects/${d.adminProject}/assets/remove`, { assetIds: [d.adminAsset] }),
  },
};

// ---------------------------------------------------------------------------------------------
// The hand-written half (not derived from the decorators): docs/08 section 3 and docs/10.
// ---------------------------------------------------------------------------------------------

const ADMIN_ONLY = ['admin'] as const;
const EXPLORER_ROLES = ['admin', 'leadership', 'project_manager'] as const;
const HISTORY_ROLES = ['admin', 'leadership', 'project_manager', 'site_user'] as const;

/**
 * The roles that may call each sensitive route (admin, settings, audit, CSV export, events, history,
 * explorer and data quality), written out from docs/08 section 3. Every route that `SENSITIVE_ROUTE` matches
 * must be listed; the matrix test also checks that the decorator plus the seeded permissions give exactly
 * these roles. `/admin/settings` and `/admin/feature-flags` are not built yet: when they are, the test fails
 * until they are listed here.
 */
export const SENSITIVE_EXPECTATIONS: Record<string, readonly string[]> = {
  'GET /admin/audit': ADMIN_ONLY,
  'GET /admin/users': ADMIN_ONLY,
  'GET /admin/users/:userId': ADMIN_ONLY,
  'PATCH /admin/users/:userId': ADMIN_ONLY,
  'POST /admin/users/:userId/roles': ADMIN_ONLY,
  'DELETE /admin/users/:userId/roles/:roleCode': ADMIN_ONLY,
  'GET /admin/group-roles': ADMIN_ONLY,
  'POST /admin/group-roles': ADMIN_ONLY,
  'DELETE /admin/group-roles/:groupId/:roleCode': ADMIN_ONLY,
  'GET /admin/project-access': ADMIN_ONLY,
  'POST /admin/project-access': ADMIN_ONLY,
  'DELETE /admin/project-access/:id': ADMIN_ONLY,
  'GET /admin/integrations/health': ADMIN_ONLY,
  'GET /admin/integrations/runs': ADMIN_ONLY,
  'GET /admin/link-todo': ADMIN_ONLY,
  'POST /admin/link-todo/:id/confirm': ADMIN_ONLY,
  'POST /admin/link-todo/:id/dismiss': ADMIN_ONLY,
  'GET /admin/assets': ADMIN_ONLY,
  'GET /admin/districts': ADMIN_ONLY,
  'GET /admin/projects': ADMIN_ONLY,
  'POST /admin/projects': ADMIN_ONLY,
  'GET /admin/projects/:projectId': ADMIN_ONLY,
  'PATCH /admin/projects/:projectId': ADMIN_ONLY,
  'GET /admin/projects/:projectId/sources': ADMIN_ONLY,
  'POST /admin/projects/:projectId/sources': ADMIN_ONLY,
  'PATCH /admin/projects/:projectId/sources/:linkId': ADMIN_ONLY,
  'POST /admin/projects/:projectId/sources/:linkId/unlink': ADMIN_ONLY,
  'POST /admin/projects/:projectId/assets': ADMIN_ONLY,
  'POST /admin/projects/:projectId/assets/remove': ADMIN_ONLY,
  'POST /explorer/export': EXPLORER_ROLES,
  'POST /explorer/query': EXPLORER_ROLES,
  'GET /assets/:assetId/parameters': EXPLORER_ROLES,
  'GET /assets/:assetId/trend': HISTORY_ROLES,
  'GET /events': HISTORY_ROLES,
  'GET /events/unread-count': HISTORY_ROLES,
  'POST /events/read': HISTORY_ROLES,
  'GET /assets/:assetId/events': HISTORY_ROLES,
};

/** Routes that must be in `SENSITIVE_EXPECTATIONS`. */
export const SENSITIVE_ROUTE =
  /^[A-Z]+ \/(admin|events|explorer)(\/|$)|\/(events|trend|history|export|parameters|audit|settings|feature-flags|link-todo|integrations)(\/|$)/;

/** docs/10: `@Public` only on `/health/*` (the dev-only `/dev/token` is not registered in Entra mode). */
export const EXPECTED_PUBLIC = ['GET /health/live'] as const;
/** docs/10: `@AnySignedIn` only on `/me`, `/config` (and `/live/*` once built). */
export const EXPECTED_ANY_SIGNED_IN = ['GET /config', 'GET /me'] as const;

// ---------------------------------------------------------------------------------------------
// Expectations derived from the decorators and the seeded role permissions.
// ---------------------------------------------------------------------------------------------

/** `METHOD path` of a registered handler, e.g. `GET /projects/:projectId`. */
export function routeKey(h: Pick<RegisteredHandler, 'httpMethod' | 'path'>): string {
  return `${RequestMethod[h.httpMethod]} ${h.path}`;
}

/** Registered routes with no entry in the spec table, and spec entries with no registered route. */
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
 * What `caller` (null = no token) gets from a route, before project scope is considered. Throws for a
 * route without exactly one access decorator: that is a bug the matrix must report, not an expectation.
 */
export function expectedOutcome(
  policy: AccessPolicy,
  caller: Pick<Principal, 'role' | 'active'> | null,
  spec: Pick<RouteSpec, 'allProjectsOnly'> = {},
): Outcome {
  if (policy.kind === 'none' || policy.kind === 'conflict') {
    throw new Error(`route has ${policy.kind === 'none' ? 'no' : 'conflicting'} access decorator`);
  }
  if (policy.kind === 'public') return { kind: 'allowed' };
  if (caller === null) return { kind: 'unauthenticated', status: 401 };
  if (!caller.active) return { kind: 'forbidden', status: 403 };
  if (policy.kind === 'any-signed-in') return { kind: 'allowed' };
  const role = caller.role;
  if (!role || !policy.keys.every((k) => role.permissions.has(k))) {
    return { kind: 'forbidden', status: 403 };
  }
  if (spec.allProjectsOnly !== undefined && !role.allProjects) {
    return spec.allProjectsOnly === 403
      ? { kind: 'forbidden', status: 403 }
      : { kind: 'hidden', status: 404 };
  }
  return { kind: 'allowed' };
}
