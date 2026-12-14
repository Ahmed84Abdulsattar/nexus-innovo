import 'reflect-metadata';
import { createTestDatabase, testDatabaseAdminUrl, type TestDatabase } from '@nexus/db/testing';
import type { PermissionKey } from '@nexus/shared';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TENANT_ID } from './helpers/auth.js';
import {
  createRoleUsersApp,
  testGroupId,
  type Principal,
  type RoleUsersApp,
} from './helpers/role-users.js';
import {
  expectedOutcome,
  routeKey,
  ROUTE_SPECS,
  SENSITIVE_EXPECTATIONS,
  specCoverage,
  type MatrixContext,
  type MatrixIds,
  type MatrixRequest,
} from './helpers/route-matrix.js';
import { scanHandlers, unprotected, type RegisteredHandler } from './helpers/routes.js';

/**
 * S7-04: every role's allowed and denied paths (docs/14 "Permission matrix").
 *
 * Callers: one user per role seeded in `access.role` (read from the database), a signed-in user with no
 * Nexus role, a deactivated user and no token at all. Every scoped role is granted project A only; the
 * all-projects roles see everything. For every route the app registers and every caller the test asserts:
 *   - allowed: the route's 2xx, and (for a scoped caller) nothing from another project in the body;
 *   - a missing permission: 403; a deactivated user: 403; no token: 401 (except `@Public`);
 *   - out of scope (project B, its asset or event; or an unknown id for an all-projects role): 404 with the
 *     same body as an unknown id, never 403 and never 2xx.
 */
const sample = (n: number): string =>
  `00000000-0000-4000-8000-00000000e0${String(n).padStart(2, '0')}`;
const A = sample(1); // granted to every scoped role
const B = sample(5); // granted to no scoped role
const NO_SUCH = '99999999-0000-4000-8000-000000000001';
const NO_SUCH_ASSET = '99999999-0000-4000-8000-000000000002';

type Injected = Awaited<ReturnType<RoleUsersApp['app']['inject']>>;
type Caller = Principal | null;
const callerName = (c: Caller): string => (c === null ? '(no token)' : c.key);

describe.skipIf(testDatabaseAdminUrl === undefined)('permission matrix (S7-04)', () => {
  let testDb: TestDatabase;
  let admin: pg.Client;
  let ra: RoleUsersApp;
  let handlers: RegisteredHandler[];
  let ctx: MatrixContext;
  let inScope: MatrixIds;
  let outOfScopeB: MatrixIds;
  let unknownIds: MatrixIds;
  /** Ids and names a scoped caller must never see (other projects, their assets and events). */
  let foreign: string[];
  let a1: string;
  let b1: string;
  let eA: { id: string; occurredAt: string };
  let eB: { id: string; occurredAt: string };
  let counter = 0;

  const q = async <T = Record<string, unknown>>(text: string, ...args: unknown[]): Promise<T[]> =>
    (await admin.query(text, args)).rows as T[];
  const call = (req: MatrixRequest, caller: Caller): Promise<Injected> =>
    ra.app.inject({
      method: req.method,
      url: req.url,
      ...(req.payload ? { payload: req.payload } : {}),
      headers: caller ? { authorization: `Bearer ${caller.token}` } : {},
    });
  const callers = (): Caller[] => [...ra.users, ra.noRole, ra.inactive, null];
  const isScoped = (c: Caller): boolean => c !== null && !c.role?.allProjects;
  const handlerOf = (key: string): RegisteredHandler => {
    const h = handlers.find((x) => routeKey(x) === key);
    if (!h) throw new Error(`route ${key} is not registered`);
    return h;
  };
  const leaks = (body: string): string[] => foreign.filter((id) => body.includes(id));

  async function addAsset(project: string | null, name: string): Promise<string> {
    const [row] = await q<{ id: string }>(
      `INSERT INTO core.asset (project_id, kind, name, source_system, external_id, source_type_name, source_type_id,
                               created_at, first_seen_at)
       VALUES ($1, 'physical', $2, 'datoms', $3, 'DG Set', '18', now() - interval '30 days', now() - interval '30 days')
       RETURNING id`,
      project,
      name,
      `s7-04-asset-${++counter}`,
    );
    return (row as { id: string }).id;
  }
  async function addEvent(asset: string): Promise<{ id: string; occurredAt: string }> {
    const [row] = await q<{ id: string; at: string }>(
      `INSERT INTO events.event (occurred_at, source_system, external_id, asset_id, project_id, category,
                                 source_state, title, message, payload)
       VALUES (now() - interval '1 hour', 'datoms', $1, $2, NULL, 'fault', 'violation', '', 'S7-04 event',
               '{"entityType":"asset","entityExternalId":"x","ruleName":"Rule","ruleParams":[]}'::jsonb)
       RETURNING id, to_char(occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at`,
      `s7-04-event-${++counter}`,
      asset,
    );
    const r = row as { id: string; at: string };
    return { id: r.id, occurredAt: r.at };
  }

  beforeAll(async () => {
    testDb = await createTestDatabase({ seed: true });
    admin = new pg.Client({ connectionString: testDb.adminUrl });
    await admin.connect();
    await q(`SELECT core.create_range_partitions('events.event', 'month', current_date - 40, 4)`);
    await q(
      `SELECT core.create_range_partitions('events.event_read', 'month', current_date - 40, 4)`,
    );
    ra = await createRoleUsersApp(testDb.adminUrl, admin);
    await ra.grantScopedRoles(A);
    handlers = scanHandlers(ra.app);

    a1 = await addAsset(A, 'S7-04 asset A');
    b1 = await addAsset(B, 'S7-04 asset B');
    eA = await addEvent(a1);
    eB = await addEvent(b1);
    const [scratch] = await q<{ id: string }>(
      `INSERT INTO core.project (name) VALUES ('S7-04 scratch project') RETURNING id`,
    );
    const scratchProjectId = (scratch as { id: string }).id;
    const scratchAsset = await addAsset(scratchProjectId, 'S7-04 scratch asset');
    const [user] = await q<{ id: string }>(
      `INSERT INTO access.app_user (entra_oid, tenant_id, display_name)
         VALUES ('cccccccc-7704-4000-8000-000000000095', $1, 'S7-04 scratch user') RETURNING id`,
      TENANT_ID,
    );
    const grantable = ra.roles.find((r) => !r.permissions.has('admin.users.manage'));
    if (!grantable) throw new Error('no seeded role without admin.users.manage');
    ctx = {
      q,
      next: () => ++counter,
      scratchUserId: (user as { id: string }).id,
      scratchGroupId: testGroupId(99),
      scratchProjectId,
      grantableRole: grantable.code,
    };
    inScope = {
      project: A,
      asset: a1,
      event: eA,
      adminProject: scratchProjectId,
      adminAsset: scratchAsset,
    };
    outOfScopeB = { project: B, asset: b1, event: eB, adminProject: B, adminAsset: b1 };
    unknownIds = {
      project: NO_SUCH,
      asset: NO_SUCH_ASSET,
      event: { id: NO_SUCH, occurredAt: eA.occurredAt },
      adminProject: NO_SUCH,
      adminAsset: NO_SUCH_ASSET,
    };
    const others = await q<{ id: string }>(
      `SELECT id::text FROM core.project WHERE id <> $1
       UNION ALL SELECT id::text FROM core.asset WHERE project_id IS DISTINCT FROM $1`,
      A,
    );
    foreign = [...others.map((r) => r.id), eB.id, 'Sample project 05', 'S7-04 asset B'];
  }, 180_000);

  afterAll(async () => {
    await ra?.close();
    await admin?.end();
    await testDb?.drop();
  });

  describe('the route list', () => {
    it('is read from the running app, and every route has a spec (a new endpoint fails here)', () => {
      expect(handlers.length).toBeGreaterThan(40);
      expect(specCoverage(handlers)).toEqual({ untested: [], stale: [] });
    });

    it('has no route without exactly one access decorator (default deny)', () => {
      expect(unprotected(handlers).map(routeKey)).toEqual([]);
    });

    it('reads the roles from the database seed, with the docs/08 role codes among them', () => {
      const codes = ra.roles.map((r) => r.code);
      expect(codes).toEqual(
        expect.arrayContaining(['admin', 'leadership', 'project_manager', 'site_user', 'viewer']),
      );
      expect(ra.users.map((u) => u.key)).toEqual(codes);
    });

    it.each(Object.entries(SENSITIVE_EXPECTATIONS))(
      '%s: the decorator and the seeded permissions allow exactly the roles of docs/08',
      (key, roles) => {
        const h = handlerOf(key);
        const allowed = ra.users
          .filter((u) => expectedOutcome(h.policy, u, ROUTE_SPECS[key]).kind === 'allowed')
          .map((u) => u.key);
        expect(allowed.sort()).toEqual([...roles].sort());
      },
    );
  });

  describe.each(Object.keys(ROUTE_SPECS).sort())('%s', (key) => {
    const spec = ROUTE_SPECS[key]!;

    it('gives every caller the status of its role (allowed 2xx, 403, 401), and a scoped caller nothing foreign', async () => {
      const policy = handlerOf(key).policy;
      const wrong: string[] = [];
      for (const caller of callers()) {
        const want = expectedOutcome(policy, caller, spec);
        const res = await call(await spec.request(inScope, ctx), caller);
        const status = want.kind === 'allowed' ? spec.ok : want.status;
        if (res.statusCode !== status) {
          wrong.push(
            `${callerName(caller)}: ${res.statusCode}, expected ${status} ${res.body.slice(0, 160)}`,
          );
          continue;
        }
        if (isScoped(caller) && leaks(res.body).length > 0) {
          wrong.push(`${callerName(caller)}: body holds ${leaks(res.body).join(', ')}`);
        }
      }
      expect(wrong).toEqual([]);
    });

    // Registered only for scoped routes (a route without a project or asset id has no out-of-scope call).
    if (spec.scoped !== true) return;
    it('is 404 out of scope (same body as an unknown id) for every caller allowed to call it; denied callers stay denied', async () => {
      const policy = handlerOf(key).policy;
      const wrong: string[] = [];
      for (const caller of callers()) {
        const want = expectedOutcome(policy, caller, spec);
        const target = caller?.role?.allProjects ? unknownIds : outOfScopeB;
        const res = await call(await spec.request(target, ctx), caller);
        const status = want.kind === 'allowed' ? 404 : want.status;
        if (res.statusCode !== status) {
          wrong.push(
            `${callerName(caller)}: ${res.statusCode}, expected ${status} ${res.body.slice(0, 160)}`,
          );
          continue;
        }
        if (want.kind !== 'allowed') continue;
        const body = res.json<{ title: string; detail: string }>();
        if (body.detail !== 'Not found.')
          wrong.push(`${callerName(caller)}: detail ${body.detail}`);
        if (target !== unknownIds) {
          // An unknown id must look exactly the same: nothing tells B exists.
          const unknown = await call(await spec.request(unknownIds, ctx), caller);
          const u = unknown.json<{ title: string; detail: string }>();
          if (unknown.statusCode !== 404 || u.title !== body.title || u.detail !== body.detail) {
            wrong.push(
              `${callerName(caller)}: unknown id gives ${unknown.statusCode} ${unknown.body.slice(0, 120)}`,
            );
          }
        }
        if (leaks(res.body).length > 0) wrong.push(`${callerName(caller)}: 404 body leaks`);
      }
      expect(wrong).toEqual([]);
    });
  });

  describe('project scope through the path, the query and the body (scoped roles, project B)', () => {
    /** The roles limited to assigned projects; docs/08 names the project manager and the site user. */
    const scopedUsers = (): Principal[] => ra.users.filter((u) => !u.role?.allProjects);
    /** 404 when the caller may call the route at all; else the permission's 403 (same for any id). */
    const statusFor = (
      key: string,
      u: Principal,
      allowed: number,
      extra?: PermissionKey,
    ): number =>
      expectedOutcome(handlerOf(key).policy, u, ROUTE_SPECS[key]).kind === 'allowed' &&
      (extra === undefined || u.role?.permissions.has(extra) === true)
        ? allowed
        : 403;
    const explorer = (assets: string[]): object => ({
      series: assets.map((assetId) => ({ assetId, parameter: 'kw' })),
      from: new Date(Date.now() - 6 * 3_600_000).toISOString(),
      to: new Date().toISOString(),
    });

    it('covers the project manager and the site user (docs/08 section 3)', () => {
      expect(scopedUsers().map((u) => u.key)).toEqual(
        expect.arrayContaining(['project_manager', 'site_user']),
      );
    });

    /** name, route, request, status when allowed, a permission the handler checks on top (Q68). */
    const cases: [string, string, () => MatrixRequest, number, PermissionKey?][] = [
      [
        'project',
        'GET /projects/:projectId',
        () => ({ method: 'GET', url: `/v1/projects/${B}` }),
        404,
      ],
      [
        'project, upper-case id',
        'GET /projects/:projectId',
        () => ({ method: 'GET', url: `/v1/projects/${B.toUpperCase()}` }),
        404,
      ],
      [
        'equipment',
        'GET /projects/:projectId/equipment',
        () => ({ method: 'GET', url: `/v1/projects/${B}/equipment` }),
        404,
      ],
      [
        'equipment summary',
        'GET /projects/:projectId/equipment/summary',
        () => ({ method: 'GET', url: `/v1/projects/${B}/equipment/summary` }),
        404,
      ],
      [
        'energy summary',
        'GET /projects/:projectId/energy/summary',
        () => ({ method: 'GET', url: `/v1/projects/${B}/energy/summary` }),
        404,
      ],
      [
        'energy assets',
        'GET /projects/:projectId/energy/assets',
        () => ({ method: 'GET', url: `/v1/projects/${B}/energy/assets` }),
        404,
      ],
      [
        'assets',
        'GET /projects/:projectId/assets',
        () => ({ method: 'GET', url: `/v1/projects/${B}/assets` }),
        404,
      ],
      [
        'device card',
        'GET /assets/:assetId',
        () => ({ method: 'GET', url: `/v1/assets/${b1}` }),
        404,
      ],
      [
        'device card, upper-case id',
        'GET /assets/:assetId',
        () => ({ method: 'GET', url: `/v1/assets/${b1.toUpperCase()}` }),
        404,
      ],
      [
        'device card, other day',
        'GET /assets/:assetId',
        () => ({ method: 'GET', url: `/v1/assets/${b1}?date=2026-01-01` }),
        404,
        'telemetry.history',
      ],
      [
        'history (trend)',
        'GET /assets/:assetId/trend',
        () => ({ method: 'GET', url: `/v1/assets/${b1}/trend?parameter=kw&range=week` }),
        404,
      ],
      [
        'explorer parameters',
        'GET /assets/:assetId/parameters',
        () => ({ method: 'GET', url: `/v1/assets/${b1}/parameters` }),
        404,
      ],
      [
        'asset events',
        'GET /assets/:assetId/events',
        () => ({ method: 'GET', url: `/v1/assets/${b1}/events` }),
        404,
      ],
      [
        'asset events, ?projectId= on an own asset (strict query)',
        'GET /assets/:assetId/events',
        () => ({ method: 'GET', url: `/v1/assets/${a1}/events?projectId=${B}` }),
        422,
      ],
      [
        'events ?projectId=',
        'GET /events',
        () => ({ method: 'GET', url: `/v1/events?projectId=${B}` }),
        404,
      ],
      [
        'events ?assetId=',
        'GET /events',
        () => ({ method: 'GET', url: `/v1/events?assetId=${b1}` }),
        404,
      ],
      [
        'events, own project with a foreign asset',
        'GET /events',
        () => ({ method: 'GET', url: `/v1/events?projectId=${A}&assetId=${b1}` }),
        404,
      ],
      [
        'unread count ?projectId=',
        'GET /events/unread-count',
        () => ({ method: 'GET', url: `/v1/events/unread-count?projectId=${B}` }),
        404,
      ],
      [
        'mark all read, projectId in the body',
        'POST /events/read',
        () => ({ method: 'POST', url: '/v1/events/read', payload: { all: true, projectId: B } }),
        404,
      ],
      [
        'explorer query, asset in the body',
        'POST /explorer/query',
        () => ({ method: 'POST', url: '/v1/explorer/query', payload: explorer([b1]) }),
        404,
      ],
      [
        'explorer query, own and foreign asset',
        'POST /explorer/query',
        () => ({ method: 'POST', url: '/v1/explorer/query', payload: explorer([a1, b1]) }),
        404,
      ],
      [
        'CSV export, asset in the body',
        'POST /explorer/export',
        () => ({ method: 'POST', url: '/v1/explorer/export', payload: explorer([b1]) }),
        404,
      ],
      [
        'CSV export, own and foreign asset',
        'POST /explorer/export',
        () => ({ method: 'POST', url: '/v1/explorer/export', payload: explorer([a1, b1]) }),
        404,
      ],
    ];

    it.each(cases)(
      '%s: 404 (403 without the permission)',
      async (_name, key, build, allowed, extra) => {
        const wrong: string[] = [];
        for (const u of scopedUsers()) {
          const res = await call(build(), u);
          const want = statusFor(key, u, allowed, extra);
          if (res.statusCode !== want) wrong.push(`${u.key}: ${res.statusCode}, expected ${want}`);
          if (leaks(res.body).length > 0)
            wrong.push(`${u.key}: body leaks ${leaks(res.body).join()}`);
        }
        expect(wrong).toEqual([]);
      },
    );

    it('the device card 403 for another day without telemetry.history is the same for an unknown asset (Q68)', async () => {
      for (const u of scopedUsers().filter((x) => !x.role?.permissions.has('telemetry.history'))) {
        const foreignCard = await call(
          { method: 'GET', url: `/v1/assets/${b1}?date=2026-01-01` },
          u,
        );
        const unknownCard = await call(
          { method: 'GET', url: `/v1/assets/${NO_SUCH_ASSET}?date=2026-01-01` },
          u,
        );
        expect(foreignCard.statusCode, u.key).toBe(403);
        expect(unknownCard.statusCode, u.key).toBe(403);
        expect(foreignCard.json<{ detail: string }>().detail).toBe(
          unknownCard.json<{ detail: string }>().detail,
        );
      }
    });

    it('a refused CSV export writes no audit row and no file', async () => {
      const before = await q<{ n: number }>(
        `SELECT count(*)::int AS n FROM audit.log WHERE action = 'export.explorer_csv' AND details::text LIKE '%' || $1 || '%'`,
        b1,
      );
      for (const u of scopedUsers()) {
        const res = await call(
          { method: 'POST', url: '/v1/explorer/export', payload: explorer([a1, b1]) },
          u,
        );
        expect(res.headers['content-type']).not.toMatch(/text\/csv/);
      }
      const after = await q<{ n: number }>(
        `SELECT count(*)::int AS n FROM audit.log WHERE action = 'export.explorer_csv' AND details::text LIKE '%' || $1 || '%'`,
        b1,
      );
      expect(after[0]?.n).toBe(before[0]?.n);
    });

    it('mark-read of a foreign event id in the body marks nothing and stores nothing', async () => {
      for (const u of scopedUsers()) {
        const res = await call(
          {
            method: 'POST',
            url: '/v1/events/read',
            payload: { items: [{ eventId: eB.id, occurredAt: eB.occurredAt }] },
          },
          u,
        );
        if (statusFor('POST /events/read', u, 200) === 403) {
          expect(res.statusCode, u.key).toBe(403);
          continue;
        }
        expect(res.statusCode, `${u.key} ${res.body}`).toBe(200);
        expect(res.json(), u.key).toEqual({ marked: 0 });
        const rows = await q(
          `SELECT 1 FROM events.event_read WHERE event_id = $1 AND user_id = $2`,
          eB.id,
          await ra.userId(u),
        );
        expect(rows, u.key).toHaveLength(0);
      }
    });

    it('own ids still work (the 404s above are scope, not a broken route)', async () => {
      for (const u of scopedUsers()) {
        if (statusFor('GET /events', u, 200) === 403) continue;
        const res = await call({ method: 'GET', url: `/v1/events?projectId=${A}` }, u);
        expect(res.statusCode, u.key).toBe(200);
        expect(res.json<{ items: { id: string }[] }>().items.map((i) => i.id)).toContain(eA.id);
        const mark = await call(
          {
            method: 'POST',
            url: '/v1/events/read',
            payload: { items: [{ eventId: eA.id, occurredAt: eA.occurredAt }] },
          },
          u,
        );
        expect(mark.json(), u.key).toEqual({ marked: 1 });
      }
    });

    it.each([
      ['GET /events', '/v1/events?project=B_ID'],
      ['GET /events', '/v1/events?asset=B_ASSET'],
      ['GET /events', '/v1/events'],
      ['GET /events/unread-count', '/v1/events/unread-count?project=B_ID'],
      ['GET /projects', '/v1/projects?project=B_ID&limit=500'],
      ['GET /projects/summary', '/v1/projects/summary?project=B_ID'],
      ['GET /projects/:projectId/assets', `/v1/projects/${A}/assets?asset=B_ASSET&project=B_ID`],
      ['GET /projects/:projectId/equipment', `/v1/projects/${A}/equipment?project=B_ID`],
    ])('%s with unknown parameters (%s) never widens the scope', async (key, template) => {
      const url = template.replace('B_ID', B).replace('B_ASSET', b1);
      for (const u of scopedUsers()) {
        const res = await call({ method: 'GET', url }, u);
        const want = statusFor(key, u, 200);
        expect([want, 422], `${u.key} ${url}`).toContain(res.statusCode);
        expect(leaks(res.body), `${u.key} ${url}`).toEqual([]);
      }
    });
  });

  describe('retired projects and unassigned assets (default deny, docs/08 section 4, Q66)', () => {
    const R = sample(3); // granted to every scoped role, then retired
    let r1: string; // physical asset of R
    let u1: string; // physical asset with no project
    /** docs/08 `isAllProjectsAdmin`: all projects and admin.projects.manage (not leadership). */
    const allProjectsAdmin = (u: Principal): boolean =>
      u.role?.allProjects === true && u.role.permissions.has('admin.projects.manage');
    const allowedTo = (key: string, u: Principal): boolean =>
      expectedOutcome(handlerOf(key).policy, u, ROUTE_SPECS[key]).kind === 'allowed';

    beforeAll(async () => {
      await ra.grantScopedRoles(R);
      r1 = await addAsset(R, 'S7-04 asset of a retired project');
      u1 = await addAsset(null, 'S7-04 unassigned asset');
      await addEvent(r1);
      await addEvent(u1);
      await q(`UPDATE core.project SET retired_at = now() WHERE id = $1`, R);
    });

    it.each([
      'GET /projects/:projectId',
      'GET /projects/:projectId/equipment',
      'GET /projects/:projectId/equipment/summary',
      'GET /projects/:projectId/energy/summary',
      'GET /projects/:projectId/energy/assets',
      'GET /projects/:projectId/assets',
    ])('%s of a retired project is 404 for every role, even one granted it', async (key) => {
      const url = `/v1${key.slice(4).replace(':projectId', R)}`;
      const wrong: string[] = [];
      for (const u of ra.users) {
        const res = await call({ method: 'GET', url }, u);
        const want = allowedTo(key, u) ? 404 : 403;
        if (res.statusCode !== want) wrong.push(`${u.key}: ${res.statusCode}, expected ${want}`);
      }
      expect(wrong).toEqual([]);
    });

    /**
     * [route, which asset, URL suffix, does an all-projects admin see it]. docs/10: the device card and the
     * asset events show an all-projects admin retired and unassigned assets; `/trend` and `/parameters` keep
     * the retired-project exemption but are 404 for an unassigned asset for everyone (Q66).
     */
    it.each([
      ['GET /assets/:assetId', 'retired', '', true],
      ['GET /assets/:assetId/trend', 'retired', '/trend?parameter=kw&range=day', true],
      ['GET /assets/:assetId/parameters', 'retired', '/parameters', true],
      ['GET /assets/:assetId/events', 'retired', '/events', true],
      ['GET /assets/:assetId', 'unassigned', '', true],
      ['GET /assets/:assetId/trend', 'unassigned', '/trend?parameter=kw&range=day', false],
      ['GET /assets/:assetId/parameters', 'unassigned', '/parameters', false],
      ['GET /assets/:assetId/events', 'unassigned', '/events', true],
    ] as const)(
      '%s of a %s asset: 404 for every role but an all-projects admin (sees it: %s)',
      async (key, which, suffix, adminSees) => {
        const asset = which === 'retired' ? r1 : u1;
        const wrong: string[] = [];
        for (const u of ra.users) {
          const res = await call({ method: 'GET', url: `/v1/assets/${asset}${suffix}` }, u);
          const want = !allowedTo(key, u) ? 403 : adminSees && allProjectsAdmin(u) ? 200 : 404;
          if (res.statusCode !== want) wrong.push(`${u.key}: ${res.statusCode}, expected ${want}`);
        }
        expect(wrong).toEqual([]);
      },
    );

    it('events of a retired project: ?projectId= is 404 except for an all-projects admin', async () => {
      const wrong: string[] = [];
      for (const u of ra.users) {
        const res = await call({ method: 'GET', url: `/v1/events?projectId=${R}` }, u);
        const want = !allowedTo('GET /events', u) ? 403 : allProjectsAdmin(u) ? 200 : 404;
        if (res.statusCode !== want) wrong.push(`${u.key}: ${res.statusCode}, expected ${want}`);
      }
      expect(wrong).toEqual([]);
    });
  });
});
