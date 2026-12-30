import 'reflect-metadata';
import { createTestDatabase, testDatabaseAdminUrl, type TestDatabase } from '@nexus/db/testing';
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
  DATA_ISSUE_KEY,
  DATA_ISSUE_NEVER,
  explorerBody,
  expectedOutcome,
  routeKey,
  ROUTE_ACCESS,
  ROUTE_SPECS,
  SCOPE_CASES,
  SEEDED_ROLES,
  specCoverage,
  type MatrixContext,
  type MatrixIds,
  type MatrixRequest,
  type ScopeTarget,
} from './helpers/route-matrix.js';
import { scanHandlers, unprotected, type RegisteredHandler } from './helpers/routes.js';
import { usePerProjectAccess } from './helpers/per-project-access.js';

/**
 * S7-04: every role's allowed and denied paths (docs/14 "Permission matrix").
 *
 * Callers: one user per role in `access.role` (read from the database), a deactivated user per role, a token
 * whose group maps to no role, a token with no groups claim, a user holding a role directly, a user holding two
 * roles, and no token at all. A test-only role `s7_04_scoped_admin` (admin's permissions minus the Q115 admin-wide keys, not all projects;
 * this database only) exercises the scoped branches of the admin routes. Every caller limited to its projects
 * is granted project A only (the scoped admin also the scratch project). For every route the app registers:
 *   - allowed: the route's 2xx, and nothing in the body that the caller may not see (computed from the database
 *     at check time: projects not granted or retired, their assets, their events);
 *   - a missing permission: 403; a deactivated user: 403; no token: 401 (except `@Public`);
 *   - out of scope (project B, its asset or event; or unknown ids for an all-projects role): the same answer as
 *     for unknown ids (status, body without the correlation id, headers), 404 unless the route is a list filter.
 */
const sample = (n: number): string =>
  `00000000-0000-4000-8000-00000000e0${String(n).padStart(2, '0')}`;
const A = sample(1); // granted to every scoped caller
const B = sample(5); // granted to none
const NO_SUCH = '99999999-0000-4000-8000-000000000001';
const NO_SUCH_ASSET = '99999999-0000-4000-8000-000000000002';
const TEST_ROLE = 's7_04_scoped_admin';

type Injected = Awaited<ReturnType<RoleUsersApp['app']['inject']>>;
type Caller = Principal | null;
const callerName = (c: Caller): string => (c === null ? '(no token)' : c.key);
/** docs/08 `isAllProjectsAdmin`: all projects and admin.projects.manage (not leadership). */
const allProjectsAdmin = (c: Caller): boolean =>
  c?.access?.allProjects === true && c.access.permissions.has('admin.projects.manage');
const isScoped = (c: Caller): c is Principal =>
  c !== null && c.active && c.access !== null && !c.access.allProjects;

/** What must be equal between an out-of-scope answer and an unknown-id answer. */
function shape(res: Injected): { status: number; headers: Record<string, unknown>; body: unknown } {
  const headers: Record<string, unknown> = { ...res.headers };
  for (const h of ['date', 'x-correlation-id', 'x-request-id']) delete headers[h];
  for (const h of Object.keys(headers)) if (/ratelimit/i.test(h)) delete headers[h];
  let body: unknown = res.body;
  try {
    const parsed = JSON.parse(res.body) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      delete (parsed as Record<string, unknown>)['correlationId'];
    }
    body = parsed;
  } catch {
    // not JSON (CSV): compared as text
  }
  return { status: res.statusCode, headers, body };
}

describe.skipIf(testDatabaseAdminUrl === undefined)('permission matrix (S7-04)', () => {
  let testDb: TestDatabase;
  let admin: pg.Client;
  let ra: RoleUsersApp;
  let handlers: RegisteredHandler[];
  let ctx: MatrixContext;
  let inScope: MatrixIds;
  let outOfScopeB: MatrixIds;
  let issueB: string; // a report about B by the scratch user
  let unknownIds: MatrixIds;
  let a1: string;
  let b1: string;
  let eA: { id: string; occurredAt: string };
  let eB: { id: string; occurredAt: string };
  /** Per caller key: a data issue report it sent about A, and one about B (DI-03 `mine` must never list B's). */
  const reportA = new Map<string, string>();
  const reportB = new Map<string, string>();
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
  const callers = (): Caller[] => [...ra.all(), null];
  const scopedCallers = (): Principal[] => ra.all().filter(isScoped);
  const handlerOf = (key: string): RegisteredHandler => {
    const h = handlers.find((x) => routeKey(x) === key);
    if (!h) throw new Error(`route ${key} is not registered`);
    return h;
  };
  const allowedTo = (key: string, c: Caller): boolean =>
    expectedOutcome(handlerOf(key).policy, c, ROUTE_SPECS[key]).kind === 'allowed';

  /**
   * Ids and names (lower case) the caller may not see, read from the database now (L3): projects not granted
   * or retired, assets outside the visible projects (unassigned ones included), events of those, and the data
   * issue reports (DI-03) of projects outside the visible ones, the caller's own included. Null for an
   * all-projects admin, who sees everything.
   */
  async function foreignFor(c: Caller): Promise<string[] | null> {
    if (c !== null && allProjectsAdmin(c)) return null;
    const all = c?.access?.allProjects === true;
    const groups = c?.groupIds ?? [];
    const userId = c?.directGrant ? await ra.userId(c) : null;
    const rows = await q<{ v: string }>(
      `WITH vis AS (
         SELECT p.id FROM core.project p
          WHERE p.retired_at IS NULL
            AND ($1::boolean OR EXISTS (
                  SELECT 1 FROM access.project_access pa
                   WHERE pa.project_id = p.id
                     AND (pa.entra_group_id = ANY($2::uuid[]) OR pa.user_id = $3::uuid)))),
       fp AS (SELECT id, name FROM core.project WHERE id NOT IN (SELECT id FROM vis)),
       fa AS (SELECT id, name FROM core.asset WHERE project_id IS NULL OR project_id NOT IN (SELECT id FROM vis))
       SELECT lower(id::text) AS v FROM fp
       UNION SELECT lower(name) FROM fp WHERE length(name) >= 8
       UNION SELECT lower(id::text) FROM fa
       UNION SELECT lower(name) FROM fa WHERE length(name) >= 8
       UNION SELECT lower(e.id::text) FROM events.event e
        WHERE e.occurred_at > now() - interval '60 days'
          AND (e.asset_id IN (SELECT id FROM fa)
               OR (e.asset_id IS NULL AND (e.project_id IS NULL OR e.project_id NOT IN (SELECT id FROM vis))))
       UNION SELECT lower(d.id::text) FROM events.data_issue d WHERE d.project_id NOT IN (SELECT id FROM vis)`,
      all,
      groups,
      userId,
    );
    return rows.map((r) => r.v);
  }
  /** What `body` holds of `foreign` (a snapshot taken right before the request, so a change it made counts as seen). */
  const leaksOf = (foreign: string[] | null, body: string): string[] => {
    if (!foreign) return [];
    const lower = body.toLowerCase();
    return foreign.filter((v) => lower.includes(v));
  };
  const leaks = async (c: Caller, body: string): Promise<string[]> =>
    leaksOf(await foreignFor(c), body);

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
  /** A data issue report stored directly (as DI-03 would store it), by `user`. */
  async function addReport(user: string, project: string, asset: string): Promise<string> {
    const [row] = await q<{ id: string }>(
      `INSERT INTO events.data_issue (project_id, asset_id, parameter_key, context, description, reported_by)
       VALUES ($1, $2, $3, 'device_card', $4, $5) RETURNING id`,
      project,
      asset,
      DATA_ISSUE_KEY,
      `S7-04 seeded report ${++counter}`,
      user,
    );
    return (row as { id: string }).id;
  }

  beforeAll(async () => {
    testDb = await createTestDatabase({ seed: true });
    // Per-project access, by data: the scope rules ADR 0024 keeps (helpers/per-project-access.ts).
    await usePerProjectAccess(testDb.adminUrl);
    admin = new pg.Client({ connectionString: testDb.adminUrl });
    await admin.connect();
    // The site layout routes (P2-09) answer 404 while their feature flag is off, which is the seed's value.
    await q(`UPDATE core.feature_flag SET enabled = true WHERE key = 'project.bim'`);
    await q(`SELECT core.create_range_partitions('events.event', 'month', current_date - 40, 4)`);
    await q(
      `SELECT core.create_range_partitions('events.event_read', 'month', current_date - 40, 4)`,
    );
    // L2, this test database only: admin's permissions without all projects.
    await q(
      `INSERT INTO access.role (code, name, description, all_projects)
         VALUES ($1, 'S7-04 scoped admin', 'Test only: admin permissions, assigned projects', false)`,
      TEST_ROLE,
    );
    await q(
      `INSERT INTO access.role_permission (role_code, permission_key)
         SELECT $1, permission_key FROM access.role_permission
          WHERE role_code = 'admin'
            AND permission_key <> ALL (access.admin_wide_permission_keys())`,
      TEST_ROLE,
    );
    const seeded = (r: { code: string }) => !r.code.startsWith('s7_04_');
    ra = await createRoleUsersApp(testDb.adminUrl, admin, {
      // The scoped seeded role with the most permissions, held directly.
      directRole: (roles) =>
        roles
          .filter((r) => seeded(r) && !r.allProjects)
          .sort((x, y) => y.permissions.size - x.permissions.size)[0]!.code,
      // The scoped seeded role with the fewest permissions plus the all-projects one without admin rights.
      unionRoles: (roles) => [
        roles
          .filter((r) => seeded(r) && !r.allProjects)
          .sort((x, y) => x.permissions.size - y.permissions.size)[0]!.code,
        roles.find((r) => seeded(r) && r.allProjects && !r.permissions.has('admin.users.manage'))!
          .code,
      ],
    });
    await ra.grantScoped(A);
    handlers = scanHandlers(ra.app);

    a1 = await addAsset(A, 'S7-04 asset A');
    b1 = await addAsset(B, 'S7-04 asset B');
    eA = await addEvent(a1);
    eB = await addEvent(b1);
    // DI-03: the key the matrix's reports name, reported by the assets of A and B (telemetry.asset_parameter).
    const [param] = await q<{ id: number }>(
      `INSERT INTO telemetry.parameter (source_system, source_type_name, key, display_name)
         VALUES ('datoms', 'DG Set', $1, 'S7-04 report key') RETURNING id`,
      DATA_ISSUE_KEY,
    );
    for (const asset of [a1, b1]) {
      await q(
        `INSERT INTO telemetry.asset_parameter (asset_id, parameter_id) VALUES ($1, $2)`,
        asset,
        (param as { id: number }).id,
      );
    }
    // Every caller has a report about A and one about B (as if sent while it still saw B): `mine` must list the
    // first and, for a caller that does not see B, never the second (docs/10 GET /data-issues/mine, R-03).
    for (const u of ra.all()) {
      const user = await ra.userId(u);
      reportA.set(u.key, await addReport(user, A, a1));
      reportB.set(u.key, await addReport(user, B, b1));
    }
    const [scratch] = await q<{ id: string }>(
      `INSERT INTO core.project (name) VALUES ('S7-04 scratch project') RETURNING id`,
    );
    const scratchProjectId = (scratch as { id: string }).id;
    await ra.grantScoped(scratchProjectId, 'admin.projects.manage');
    const scratchAssetId = await addAsset(scratchProjectId, 'S7-04 scratch asset');
    const [user] = await q<{ id: string }>(
      `INSERT INTO access.app_user (entra_oid, tenant_id, display_name)
         VALUES ('cccccccc-7704-4000-8000-000000000095', $1, 'S7-04 scratch user') RETURNING id`,
      TENANT_ID,
    );
    const grantable = ra.roles.find((r) => seeded(r) && !r.permissions.has('admin.users.manage'));
    if (!grantable) throw new Error('no seeded role without admin.users.manage');
    ctx = {
      q,
      next: () => ++counter,
      scratchUserId: (user as { id: string }).id,
      scratchGroupId: testGroupId(99),
      scratchProjectId,
      scratchAssetId,
      grantableRole: grantable.code,
    };
    const scratchUser = (user as { id: string }).id;
    const issueA = await addReport(scratchUser, A, a1);
    issueB = await addReport(scratchUser, B, b1);
    inScope = {
      project: A,
      asset: a1,
      event: eA,
      report: issueA,
      adminProject: scratchProjectId,
      adminAsset: scratchAssetId,
    };
    outOfScopeB = {
      project: B,
      asset: b1,
      event: eB,
      report: issueB,
      adminProject: B,
      adminAsset: b1,
    };
    unknownIds = {
      project: NO_SUCH,
      asset: NO_SUCH_ASSET,
      event: { id: NO_SUCH, occurredAt: eB.occurredAt },
      report: NO_SUCH,
      adminProject: NO_SUCH,
      adminAsset: NO_SUCH_ASSET,
    };
  }, 180_000);

  afterAll(async () => {
    await ra?.close();
    await admin?.end();
    await testDb?.drop();
  });

  describe('the route list and the role seed', () => {
    it('is read from the running app, and both hand tables cover exactly its routes', () => {
      expect(handlers.length).toBeGreaterThan(40);
      expect(specCoverage(handlers, ROUTE_SPECS)).toEqual({ untested: [], stale: [] });
      expect(specCoverage(handlers, ROUTE_ACCESS)).toEqual({ untested: [], stale: [] });
    });

    it('matches the Fastify route table (built as main.ts builds the app; only docs and CORS are extra)', () => {
      const urls = ra.fastifyRoutes;
      const hasGet = new Set(urls.filter((r) => r.method === 'GET').map((r) => r.url));
      // Fastify adds HEAD for every GET by itself. Not Nest handlers, on purpose: /docs and /openapi.json
      // (mountDocs, local and dev only) and the CORS preflight `OPTIONS *` (@fastify/cors, applySecurity).
      const ALLOW_LIST = /^((GET|HEAD) \/(docs|openapi\.json)(\/|$)|OPTIONS \*$)/;
      const fromFastify = urls
        .filter((r) => !(r.method === 'HEAD' && hasGet.has(r.url)))
        .map((r) => `${r.method} ${r.url}`)
        .filter((k) => !ALLOW_LIST.test(k))
        .map((k) => k.replace(/^(\w+) \/v1\//, '$1 /'))
        .sort();
      expect(fromFastify).toEqual([...new Set(handlers.map(routeKey))].sort());
      expect(urls.some((r) => r.method === 'GET' && r.url === '/openapi.json')).toBe(true);
    });

    it("the leak check is not empty: a scoped caller's foreign set holds B's ids and none of A's", async () => {
      for (const u of scopedCallers()) {
        const foreign = (await foreignFor(u)) ?? [];
        expect(foreign, u.key).toEqual(
          expect.arrayContaining([B, b1, eB.id, 's7-04 asset b', reportB.get(u.key)]),
        );
        expect(
          foreign.filter((v) => [A, a1, eA.id, reportA.get(u.key)].includes(v)),
          u.key,
        ).toEqual([]);
      }
      expect(await foreignFor(ra.users.find((u) => allProjectsAdmin(u)) ?? null)).toBeNull();
    });

    it('has no route without exactly one access decorator (default deny)', () => {
      expect(unprotected(handlers).map(routeKey)).toEqual([]);
    });

    it('seeds exactly the roles and permissions of docs/08 section 3 (M3)', () => {
      const fromDb = Object.fromEntries(
        ra.roles
          .filter((r) => !r.code.startsWith('s7_04_'))
          .map((r) => [
            r.code,
            { allProjects: r.allProjects, permissions: [...r.permissions].sort() },
          ]),
      );
      const fromDocs = Object.fromEntries(
        Object.entries(SEEDED_ROLES).map(([k, v]) => [
          k,
          { allProjects: v.allProjects, permissions: [...v.permissions].sort() },
        ]),
      );
      expect(fromDb).toEqual(fromDocs);
      expect(ra.users.map((u) => u.key)).toEqual(ra.roles.map((r) => r.code));
    });

    it.each(Object.keys(ROUTE_ACCESS).sort())(
      '%s: the decorator and the seed allow exactly the roles of docs/08',
      (key) => {
        const allowed = ra.users
          .filter((u) => u.key in SEEDED_ROLES && allowedTo(key, u))
          .map((u) => u.key)
          .sort();
        expect(allowed).toEqual([...ROUTE_ACCESS[key]!.roles].sort());
      },
    );

    // Q115: migration 0022 refuses an admin-wide key on a role without all projects; this test checks the seed.
    it('admin-wide routes (docs/10) are reachable only by seeded roles that see all projects', () => {
      const wrong: string[] = [];
      for (const [key, spec] of Object.entries(ROUTE_SPECS)) {
        if (!spec.adminWide) continue;
        for (const u of ra.users.filter((x) => x.key in SEEDED_ROLES && allowedTo(key, x))) {
          if (!u.access?.allProjects) wrong.push(`${key}: ${u.key} is limited to its projects`);
        }
      }
      expect(wrong).toEqual([]);
    });
  });

  describe.each(Object.keys(ROUTE_SPECS).sort())('%s', (key) => {
    const spec = ROUTE_SPECS[key]!;

    it('gives every caller the status of its roles (2xx, 403, 401), and nothing it may not see', async () => {
      const policy = handlerOf(key).policy;
      const wrong: string[] = [];
      for (const caller of callers()) {
        const want = expectedOutcome(policy, caller, spec);
        const req = await spec.request(inScope, ctx);
        const foreign = await foreignFor(caller);
        const res = await call(req, caller);
        const status = want.kind === 'allowed' ? spec.ok : want.status;
        if (res.statusCode !== status) {
          wrong.push(
            `${callerName(caller)}: ${res.statusCode}, expected ${status} ${res.body.slice(0, 160)}`,
          );
          continue;
        }
        if (spec.adminWide && want.kind === 'allowed') continue; // checked in "admin-wide routes" above
        const leaked = leaksOf(foreign, res.body);
        if (leaked.length > 0) wrong.push(`${callerName(caller)}: body holds ${leaked.join(', ')}`);
      }
      expect(wrong).toEqual([]);
    });

    // Registered only for scoped routes (a route without a project or asset id has no out-of-scope call).
    if (spec.scoped !== true) return;
    it('answers out of scope exactly as for unknown ids for every caller allowed to call it; denied callers stay denied', async () => {
      const policy = handlerOf(key).policy;
      const wrong: string[] = [];
      for (const caller of callers()) {
        const want = expectedOutcome(policy, caller, spec);
        const target = caller?.access?.allProjects ? unknownIds : outOfScopeB;
        const res = await call(await spec.request(target, ctx), caller);
        const status = want.kind === 'allowed' ? (spec.outOfScope?.status ?? 404) : want.status;
        if (res.statusCode !== status) {
          wrong.push(
            `${callerName(caller)}: ${res.statusCode}, expected ${status} ${res.body.slice(0, 160)}`,
          );
          continue;
        }
        if (want.kind !== 'allowed') continue;
        const problem = spec.outOfScope
          ? spec.outOfScope.check(res.body)
          : res.json<{ detail: string }>().detail === 'Not found.'
            ? null
            : `detail ${res.body}`;
        if (problem) wrong.push(`${callerName(caller)}: ${problem}`);
        if (target !== unknownIds) {
          // An unknown id must look exactly the same: nothing tells B exists (L1).
          const unknown = await call(await spec.request(unknownIds, ctx), caller);
          try {
            expect(shape(res)).toEqual(shape(unknown));
          } catch {
            wrong.push(
              `${callerName(caller)}: B ${JSON.stringify(shape(res))} unknown ${JSON.stringify(shape(unknown))}`,
            );
          }
        }
        const leaked = await leaks(caller, res.body);
        if (leaked.length > 0) wrong.push(`${callerName(caller)}: answer leaks ${leaked.join()}`);
      }
      expect(wrong).toEqual([]);
    });
  });

  describe('project B through the path, the query and the body (callers limited to their projects)', () => {
    const target = (): ScopeTarget => ({
      project: B,
      asset: b1,
      event: eB,
      report: issueB,
      ownProject: A,
      ownAsset: a1,
    });
    const unknown = (): ScopeTarget => ({
      project: NO_SUCH,
      asset: NO_SUCH_ASSET,
      event: { id: NO_SUCH, occurredAt: eB.occurredAt },
      report: NO_SUCH,
      ownProject: A,
      ownAsset: a1,
    });

    it('covers the project manager, the site user, the viewer, the scoped admin and a direct grant', () => {
      expect(scopedCallers().map((u) => u.key)).toEqual(
        expect.arrayContaining([
          'project_manager',
          'site_user',
          'viewer',
          TEST_ROLE,
          ra.direct.key,
        ]),
      );
    });

    it.each(SCOPE_CASES.map((c) => [c.name, c] as const))(
      '%s: same answer as an unknown id (404, or the permission 403)',
      async (_name, c) => {
        const wrong: string[] = [];
        for (const u of scopedCallers()) {
          const outcome = expectedOutcome(handlerOf(c.route).policy, u, ROUTE_SPECS[c.route]);
          const permitted =
            outcome.kind === 'allowed' && (!c.extra || u.access?.permissions.has(c.extra) === true);
          const want = permitted ? c.status : outcome.kind === 'allowed' ? 403 : outcome.status;
          const res = await call(await c.request(target(), ctx), u);
          if (res.statusCode !== want) {
            wrong.push(`${u.key}: ${res.statusCode}, expected ${want} ${res.body.slice(0, 160)}`);
            continue;
          }
          if (permitted && c.check) {
            const problem = c.check(res.body);
            if (problem) wrong.push(`${u.key}: ${problem}`);
          }
          const other = await call(await c.request(unknown(), ctx), u);
          try {
            expect(shape(res)).toEqual(shape(other));
          } catch {
            wrong.push(
              `${u.key}: B ${JSON.stringify(shape(res))} unknown ${JSON.stringify(shape(other))}`,
            );
          }
          const leaked = await leaks(u, res.body);
          if (leaked.length > 0) wrong.push(`${u.key}: body leaks ${leaked.join()}`);
        }
        expect(wrong).toEqual([]);
      },
    );

    it('B stays where it was: no foreign asset moved, no link or address written', async () => {
      const [asset] = await q<{ project_id: string }>(
        `SELECT project_id FROM core.asset WHERE id = $1`,
        b1,
      );
      expect(asset?.project_id).toBe(B);
      expect(
        await q(`SELECT 1 FROM core.project_source WHERE external_id LIKE 's7-04-never-%'`),
      ).toHaveLength(0);
      expect(
        await q(`SELECT 1 FROM core.project WHERE address = 'S7-04 never written'`),
      ).toHaveLength(0);
      // DI-03: no refused report was stored, and B holds only the reports seeded above.
      expect(
        await q(`SELECT 1 FROM events.data_issue WHERE description = $1`, DATA_ISSUE_NEVER),
      ).toHaveLength(0);
      expect(
        await q(
          `SELECT id FROM events.data_issue
            WHERE (project_id = $1 OR asset_id = $2) AND description NOT LIKE 'S7-04 seeded report %'`,
          B,
          b1,
        ),
      ).toEqual([]);
    });

    it('GET /data-issues/mine lists the own report about A and never the own report about B', async () => {
      const wrong: string[] = [];
      for (const u of scopedCallers().filter((x) => allowedTo('GET /data-issues/mine', x))) {
        const res = await call({ method: 'GET', url: '/v1/data-issues/mine?limit=100' }, u);
        if (res.statusCode !== 200) {
          wrong.push(`${u.key}: ${res.statusCode} ${res.body.slice(0, 160)}`);
          continue;
        }
        const ids = res.json<{ items: { id: string }[] }>().items.map((i) => i.id);
        if (!ids.includes(reportA.get(u.key)!)) wrong.push(`${u.key}: own A report missing`);
        if (ids.includes(reportB.get(u.key)!)) wrong.push(`${u.key}: own B report listed`);
      }
      // The probe works: a caller that sees B lists its B report.
      for (const u of ra.all().filter((x) => x.active && x.access?.allProjects)) {
        if (!allowedTo('GET /data-issues/mine', u)) continue;
        const res = await call({ method: 'GET', url: '/v1/data-issues/mine?limit=100' }, u);
        const ids = res.json<{ items: { id: string }[] }>().items.map((i) => i.id);
        if (!ids.includes(reportB.get(u.key)!))
          wrong.push(`${u.key}: sees B but its B report is missing`);
      }
      expect(wrong).toEqual([]);
    });

    it("B's data issue report is untouched: still open, and no limited caller has a read row (DI-04)", async () => {
      expect(
        await q(`SELECT status, resolution_note FROM events.data_issue WHERE id = $1`, issueB),
      ).toEqual([{ status: 'open', resolution_note: null }]);
      for (const u of scopedCallers()) {
        const rows = await q(
          `SELECT 1 FROM events.data_issue_read r JOIN events.data_issue d ON d.id = r.data_issue_id
            WHERE d.project_id = $1 AND r.user_id = $2`,
          B,
          await ra.userId(u),
        );
        expect(rows, u.key).toHaveLength(0);
      }
    });

    it('a refused CSV export writes no audit row and no file', async () => {
      const count = async (): Promise<number> =>
        (
          await q<{ n: number }>(
            `SELECT count(*)::int AS n FROM audit.log WHERE action = 'export.explorer_csv' AND details::text LIKE '%' || $1 || '%'`,
            b1,
          )
        )[0]!.n;
      const before = await count();
      for (const u of scopedCallers()) {
        const res = await call(
          { method: 'POST', url: '/v1/explorer/export', payload: explorerBody([a1, b1]) },
          u,
        );
        expect(res.headers['content-type']).not.toMatch(/text\/csv/);
      }
      expect(await count()).toBe(before);
    });

    it('mark-read of a foreign event id stores no read row', async () => {
      for (const u of scopedCallers().filter((x) => allowedTo('POST /events/read', x))) {
        await call(
          {
            method: 'POST',
            url: '/v1/events/read',
            payload: { items: [{ eventId: eB.id, occurredAt: eB.occurredAt }] },
          },
          u,
        );
        const rows = await q(
          `SELECT 1 FROM events.event_read WHERE event_id = $1 AND user_id = $2`,
          eB.id,
          await ra.userId(u),
        );
        expect(rows, u.key).toHaveLength(0);
      }
    });

    it('own ids still work (the 404s above are scope, not a broken route)', async () => {
      for (const u of scopedCallers().filter((x) => allowedTo('GET /events', x))) {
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
      ['GET /admin/assets', '/v1/admin/assets?project=B_ID'],
      ['GET /admin/projects', '/v1/admin/projects?status=all&project=B_ID'],
      ['GET /data-issues/mine', '/v1/data-issues/mine?projectId=B_ID&assetId=B_ASSET'],
      ['GET /data-issues', '/v1/data-issues?project=B_ID'],
      ['GET /data-issues', '/v1/data-issues?status=all&limit=100'],
      ['GET /data-issues/unread-count', '/v1/data-issues/unread-count?project=B_ID'],
    ])('%s with unknown parameters (%s) never widens the scope', async (key, template) => {
      const url = template.replace('B_ID', B).replace('B_ASSET', b1);
      for (const u of scopedCallers()) {
        const res = await call({ method: 'GET', url }, u);
        const want = allowedTo(key, u) ? 200 : 403;
        expect([want, 422], `${u.key} ${url}`).toContain(res.statusCode);
        expect(await leaks(u, res.body), `${u.key} ${url}`).toEqual([]);
      }
    });
  });

  describe('retired projects and unassigned assets (default deny, docs/08 section 4, Q66)', () => {
    const R = sample(3); // granted to every scoped caller, then retired
    let r1: string; // physical asset of R
    let u1: string; // physical asset with no project
    let eR: { id: string; occurredAt: string };
    let eU: { id: string; occurredAt: string };

    beforeAll(async () => {
      await ra.grantScoped(R);
      r1 = await addAsset(R, 'S7-04 asset of a retired project');
      u1 = await addAsset(null, 'S7-04 unassigned asset');
      eR = await addEvent(r1);
      eU = await addEvent(u1);
      await q(`UPDATE core.project SET retired_at = now() WHERE id = $1`, R);
    });

    const RETIRED_GETS = [
      'GET /projects/:projectId',
      'GET /projects/:projectId/modules',
      'GET /projects/:projectId/overview',
      'GET /projects/:projectId/equipment',
      'GET /projects/:projectId/equipment/summary',
      'GET /projects/:projectId/energy/summary',
      'GET /projects/:projectId/energy/assets',
      'GET /projects/:projectId/assets',
      'GET /projects/:projectId/buildings',
      'GET /projects/:projectId/models',
      'GET /projects/:projectId/zones',
    ];

    it('P2-26: the list below holds every GET of a project, so a new one is tested for a retired project too', () => {
      // Every GET under the project, whatever its segments (camelCase, digits, parameters: review L3).
      const underProject = (k: string): boolean => /^GET \/projects\/:projectId(?:\/|$)/.test(k);
      const projectGets = Object.keys(ROUTE_SPECS).filter(underProject);
      // A GET with a parameter after the project (`…/models/:modelId`) needs a sample id the URL below cannot make:
      // none exists today, and a new one fails here until this test is given one.
      const parameterised = projectGets.filter(
        (k) => k.indexOf('/:', 'GET /projects/:projectId'.length) !== -1,
      );
      expect(parameterised, 'give this test a sample id for these').toEqual([]);
      expect([...projectGets].sort()).toEqual([...RETIRED_GETS].sort());
      // The filter sees what it is for.
      expect(underProject('GET /projects/:projectId/floorPlans')).toBe(true);
      expect(underProject('GET /projects/:projectId/models/:modelId/v2')).toBe(true);
      expect(underProject('GET /projects/:projectIdX')).toBe(false);
    });

    it.each(RETIRED_GETS)(
      '%s of a retired project is 404 for every role, even one granted it',
      async (key) => {
        const url = `/v1${key.slice(4).replace(':projectId', R)}`;
        const wrong: string[] = [];
        for (const u of ra.all()) {
          const res = await call({ method: 'GET', url }, u);
          const outcome = expectedOutcome(handlerOf(key).policy, u, ROUTE_SPECS[key]);
          const want = outcome.kind === 'allowed' ? 404 : outcome.status;
          if (res.statusCode !== want) wrong.push(`${u.key}: ${res.statusCode}, expected ${want}`);
        }
        expect(wrong).toEqual([]);
      },
    );

    /**
     * [route, which asset, URL suffix, does an all-projects admin see it]. docs/10: the device card and the asset
     * events show an all-projects admin retired and unassigned time (the device-card rule, Q66), and so do `/trend`
     * and `/parameters` (Q112, Ahmed 2026-12-15). Everyone else, leadership included, keeps the 404.
     */
    it.each([
      ['GET /assets/:assetId', 'retired', '', true],
      ['GET /assets/:assetId/trend', 'retired', '/trend?parameter=kw&range=day', true],
      ['GET /assets/:assetId/parameters', 'retired', '/parameters', true],
      ['GET /assets/:assetId/events', 'retired', '/events', true],
      ['GET /assets/:assetId', 'unassigned', '', true],
      ['GET /assets/:assetId/trend', 'unassigned', '/trend?parameter=kw&range=day', true],
      ['GET /assets/:assetId/parameters', 'unassigned', '/parameters', true],
      ['GET /assets/:assetId/events', 'unassigned', '/events', true],
    ] as const)(
      '%s of a %s asset: 404 for every caller but an all-projects admin (sees it: %s)',
      async (key, which, suffix, adminSees) => {
        const asset = which === 'retired' ? r1 : u1;
        const wrong: string[] = [];
        for (const u of ra.all()) {
          const res = await call({ method: 'GET', url: `/v1/assets/${asset}${suffix}` }, u);
          const outcome = expectedOutcome(handlerOf(key).policy, u, ROUTE_SPECS[key]);
          const want =
            outcome.kind !== 'allowed'
              ? outcome.status
              : adminSees && allProjectsAdmin(u)
                ? 200
                : 404;
          if (res.statusCode !== want) wrong.push(`${u.key}: ${res.statusCode}, expected ${want}`);
        }
        expect(wrong).toEqual([]);
      },
    );

    /** Q160: the explorer's query and export follow the same rule; one refused series refuses the whole list. */
    it.each(['POST /explorer/query', 'POST /explorer/export'] as const)(
      '%s of a retired project or an unassigned asset, alone or in a list: 404 but for an all-projects admin',
      async (key) => {
        const wrong: string[] = [];
        for (const u of ra.all()) {
          const outcome = expectedOutcome(handlerOf(key).policy, u, ROUTE_SPECS[key]);
          const want =
            outcome.kind !== 'allowed' ? outcome.status : allProjectsAdmin(u) ? 200 : 404;
          for (const [name, assets] of [
            ['retired', [r1]],
            ['unassigned', [u1]],
            ['list', [a1, u1]],
          ] as const) {
            const res = await call(
              { method: 'POST', url: `/v1${key.slice(5)}`, payload: explorerBody([...assets]) },
              u,
            );
            if (res.statusCode !== want) {
              wrong.push(`${u.key} ${name}: ${res.statusCode}, expected ${want}`);
            }
          }
        }
        expect(wrong).toEqual([]);
      },
    );

    it('events of a retired project: ?projectId= is 404 except for an all-projects admin', async () => {
      const wrong: string[] = [];
      for (const u of ra.all()) {
        const res = await call({ method: 'GET', url: `/v1/events?projectId=${R}` }, u);
        const outcome = expectedOutcome(handlerOf('GET /events').policy, u);
        const want = outcome.kind !== 'allowed' ? outcome.status : allProjectsAdmin(u) ? 200 : 404;
        if (res.statusCode !== want) wrong.push(`${u.key}: ${res.statusCode}, expected ${want}`);
      }
      expect(wrong).toEqual([]);
    });

    it('GET /events lists the retired-project and unassigned events only for an all-projects admin, never leadership (M5)', async () => {
      const wrong: string[] = [];
      for (const u of ra.all().filter((x) => allowedTo('GET /events', x))) {
        const res = await call({ method: 'GET', url: '/v1/events?limit=200' }, u);
        const ids = res.json<{ items: { id: string }[] }>().items.map((i) => i.id);
        const sees = allProjectsAdmin(u);
        for (const [name, e] of [
          ['retired', eR],
          ['unassigned', eU],
        ] as const) {
          if (ids.includes(e.id) !== sees) wrong.push(`${u.key}: ${name} event listed: ${!sees}`);
        }
      }
      expect(wrong).toEqual([]);
    });

    it('the unread count goes up for new retired-project and unassigned events only for an all-projects admin (M5)', async () => {
      const users = ra.all().filter((x) => allowedTo('GET /events/unread-count', x));
      const counts = async (): Promise<number[]> =>
        Promise.all(
          users.map(
            async (u) =>
              (await call({ method: 'GET', url: '/v1/events/unread-count' }, u)).json<{
                count: number;
              }>().count,
          ),
        );
      const before = await counts();
      await addEvent(r1);
      await addEvent(u1);
      const after = await counts();
      const wrong = users
        .map((u, i) => {
          const want = allProjectsAdmin(u) ? 2 : 0;
          const got = after[i]! - before[i]!;
          return got === want ? null : `${u.key}: +${got}, expected +${want}`;
        })
        .filter(Boolean);
      expect(wrong).toEqual([]);
    });
  });

  describe('aggregates never count another project (M4)', () => {
    beforeAll(async () => {
      // Fresh unread bell events (category fault) in A and in B, stored after every read marker so far.
      await addEvent(a1);
      await addEvent(b1);
    });

    /** Projects the caller sees, from the database: granted (group or user) and not retired. */
    const visible = async (u: Principal): Promise<string[]> =>
      (
        await q<{ id: string }>(
          `SELECT DISTINCT p.id::text AS id FROM core.project p
             JOIN access.project_access pa ON pa.project_id = p.id
            WHERE p.retired_at IS NULL
              AND (pa.entra_group_id = ANY($1::uuid[]) OR pa.user_id = $2::uuid)
            ORDER BY 1`,
          u.groupIds,
          u.directGrant ? await ra.userId(u) : null,
        )
      ).map((r) => r.id);

    it('the project list and the summary total are exactly the granted, non-retired projects', async () => {
      for (const u of scopedCallers()) {
        const want = await visible(u);
        const list = await call({ method: 'GET', url: '/v1/projects?limit=500' }, u);
        expect(list.statusCode, u.key).toBe(200);
        expect(
          list
            .json<{ items: { id: string }[] }>()
            .items.map((i) => i.id)
            .sort(),
          u.key,
        ).toEqual(want);
        const summary = await call({ method: 'GET', url: '/v1/projects/summary' }, u);
        expect(summary.json<{ total: number }>().total, u.key).toBe(want.length);
      }
    });

    it('the bell count equals the sum of the own projects (the B event never counts)', async () => {
      const count = async (u: Principal, query = ''): Promise<number> =>
        (await call({ method: 'GET', url: `/v1/events/unread-count${query}` }, u)).json<{
          count: number;
        }>().count;
      for (const u of scopedCallers().filter((x) => allowedTo('GET /events/unread-count', x))) {
        let own = 0;
        for (const projectId of await visible(u)) own += await count(u, `?projectId=${projectId}`);
        const total = await count(u);
        expect(own, `${u.key}: the fresh A event is unread`).toBeGreaterThan(0);
        expect(total, u.key).toBe(own);
      }
      // The probe works: a caller that sees B counts more than A alone.
      for (const u of ra.all().filter((x) => x.active && x.access?.allProjects)) {
        if (!allowedTo('GET /events/unread-count', u)) continue;
        expect(await count(u), u.key).toBeGreaterThan(await count(u, `?projectId=${A}`));
      }
    });
  });
});
