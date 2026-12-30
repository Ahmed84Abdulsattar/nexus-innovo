import 'reflect-metadata';
import { createTestDatabase, testDatabaseAdminUrl, type TestDatabase } from '@nexus/db/testing';
import { ADMIN_WIDE_PERMISSION_KEYS, meResponseSchema, type PermissionKey } from '@nexus/shared';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createRoleUsersApp, type Principal, type RoleUsersApp } from './helpers/role-users.js';
import { type RegisteredHandler, scanHandlers } from './helpers/routes.js';

/**
 * Open visibility (ADR 0024, Ahmed 2026-12-23, the open_visibility migration): every signed-in, active user sees
 * every project and its data, read-only. The database is the seed as migrated, with NO project grant for any test
 * user (the seed's grants are for the demo groups only), and the callers sign in through the real Entra path:
 * one user per seeded role, a user whose group maps to no role, a user with no `groups` claim, a user with a
 * direct role, and a deactivated user per role.
 *
 * What must hold:
 *   - read-only, with one exception: reporting a data issue (`data_issue.report`, POST /v1/data-issues) is the one
 *     write every role holds, the default role included (decision Q495);
 *   - viewing: every active caller, with or without a role or a grant, lists and opens every project and its
 *     assets (each route still needs its own permission key, which the seed gives per role);
 *   - a user with no role is a viewer;
 *   - changing: every route that needs an admin or audit key answers 403 for everyone but its holders;
 *   - sign-in: every route but the public ones answers 401 without a token, and a deactivated user 403;
 *   - rows without a project (an unassigned asset) and retired projects stay with the all-projects admin.
 */

const sample = (n: number): string =>
  `00000000-0000-4000-8000-00000000e0${String(n).padStart(2, '0')}`;
const ALL = Array.from({ length: 10 }, (_, i) => sample(i + 1));
const SOME_ID = '99999999-0033-4000-8000-000000000001';
const METHODS = ['GET', 'POST', 'PUT', 'DELETE', 'PATCH'] as const;

/**
 * Every read under a project; every role holds its key (docs/08 section 3). P2-26: the equipment list and the site
 * layout reads of phase 2 were added, and a test fails when a new GET under a project is not listed here.
 */
const PAGE_READS = [
  'modules',
  'overview',
  'equipment',
  'equipment/summary',
  'energy/summary',
  'energy/assets',
  'assets',
  'buildings',
  'models',
  'zones',
];

describe.skipIf(testDatabaseAdminUrl === undefined)('open visibility (ADR 0024)', () => {
  let testDb: TestDatabase;
  let admin: pg.Client;
  let ra: RoleUsersApp;
  let handlers: RegisteredHandler[];
  let assetIn7: string;
  let unassigned: string;

  const call = (method: string, url: string, caller: Principal | null) =>
    ra.app.inject({
      method: method as 'GET',
      url,
      headers: caller ? { authorization: `Bearer ${caller.token}` } : {},
    });
  const get = (url: string, caller: Principal | null) => call('GET', url, caller);
  const active = (): Principal[] => ra.all().filter((p) => p.active);
  const holds = (p: Principal, key: PermissionKey): boolean =>
    p.access?.permissions.has(key) === true;
  const isAdmin = (p: Principal): boolean => holds(p, 'admin.projects.manage');
  /** The URL of a registered handler, every path parameter replaced by an id that names nothing. */
  const urlOf = (h: RegisteredHandler): string =>
    (h.path.startsWith('/health') || h.path.startsWith('/v1') ? h.path : `/v1${h.path}`).replace(
      /:[A-Za-z]+/g,
      SOME_ID,
    );

  beforeAll(async () => {
    testDb = await createTestDatabase({ seed: true });
    admin = new pg.Client({ connectionString: testDb.adminUrl });
    await admin.connect();
    ra = await createRoleUsersApp(testDb.adminUrl, admin, {
      directRole: () => 'site_user',
      unionRoles: () => ['viewer', 'project_manager'],
    });
    handlers = scanHandlers(ra.app);
    const add = async (project: string | null, name: string): Promise<string> =>
      (
        await admin.query<{ id: string }>(
          `INSERT INTO core.asset (project_id, kind, name, source_system, external_id)
             VALUES ($1, 'physical', $2, 'sample', $3) RETURNING id`,
          [project, name, `open-view-${name}`],
        )
      ).rows[0]!.id;
    assetIn7 = await add(sample(7), 'in-project-7');
    unassigned = await add(null, 'unassigned');
  }, 120_000);
  afterAll(async () => {
    await ra?.close();
    await admin?.end();
    await testDb?.drop();
  });

  describe('the fixture', () => {
    it('no test caller has a project grant, and every seeded role is there', async () => {
      const groups = ra.all().flatMap((p) => p.groupIds);
      const grants = await admin.query(
        `SELECT 1 FROM access.project_access pa
          WHERE pa.entra_group_id = ANY ($1::uuid[])
             OR pa.user_id IN (SELECT id FROM access.app_user WHERE entra_oid = ANY ($2::uuid[]))`,
        [groups, ra.all().map((p) => p.oid)],
      );
      expect(grants.rowCount).toBe(0);
      expect(ra.users.map((u) => u.key)).toEqual(
        expect.arrayContaining(['admin', 'leadership', 'project_manager', 'site_user', 'viewer']),
      );
    });

    it('permissions are as before: only admin holds an admin or audit key', () => {
      for (const p of active().filter((x) => !x.roleCodes.includes('admin'))) {
        const keys = [...(p.access?.permissions ?? [])];
        expect(
          keys.filter((k) => k.startsWith('admin.') || k === 'audit.read'),
          p.key,
        ).toEqual([]);
      }
    });
  });

  describe('viewing is open', () => {
    it('GET /me: every active caller has all projects, and a caller with no role is a viewer', async () => {
      for (const p of active()) {
        const res = await get('/v1/me', p);
        expect(res.statusCode, p.key).toBe(200);
        const me = meResponseSchema.parse(res.json());
        expect(me.projectScope, p.key).toEqual({ all: true, projectIds: [] });
        expect(me.roles, p.key).toEqual([...p.roleCodes].sort());
      }
      for (const p of [ra.noRole, ra.noGroups]) {
        const me = meResponseSchema.parse((await get('/v1/me', p)).json());
        expect(me.roles).toEqual(['viewer']);
        expect(me.permissions).toEqual([
          'asset.read',
          'data_issue.report',
          'portfolio.read',
          'project.read',
        ]);
      }
    });

    it('GET /projects and /projects/summary: every active caller gets all ten projects', async () => {
      for (const p of active()) {
        const res = await get('/v1/projects?limit=500', p);
        expect(res.statusCode, p.key).toBe(200);
        const ids = res.json<{ items: { id: string }[] }>().items.map((i) => i.id);
        expect(ids.sort(), p.key).toEqual([...ALL].sort());
        const summary = await get('/v1/projects/summary', p);
        expect(summary.statusCode, p.key).toBe(200);
        expect(summary.json<{ total: number }>().total, p.key).toBe(10);
      }
    });

    it('P2-26: every GET under a project is in the list of page reads', () => {
      const under = handlers
        .filter((h) => METHODS[h.httpMethod] === 'GET')
        .map((h) => /^(?:\/v1)?\/projects\/:projectId\/(.+)$/.exec(h.path)?.[1])
        .filter((suffix): suffix is string => suffix !== undefined);
      expect(under.length).toBeGreaterThan(0);
      expect([...under].sort()).toEqual([...PAGE_READS].sort());
    });

    it('every project page and its live reads open for every active caller', async () => {
      for (const p of active()) {
        for (const id of ALL) {
          const res = await get(`/v1/projects/${id}`, p);
          expect(res.statusCode, `${p.key} ${id}`).toBe(200);
          expect(res.json<{ id: string }>().id).toBe(id);
        }
        for (const suffix of PAGE_READS) {
          const res = await get(`/v1/projects/${sample(7)}/${suffix}`, p);
          expect(res.statusCode, `${p.key} ${suffix}`).toBe(200);
        }
        const assets = await get(`/v1/projects/${sample(7)}/assets`, p);
        expect(
          assets.json<{ items: { id: string }[] }>().items.map((i) => i.id),
          p.key,
        ).toContain(assetIn7);
      }
    });

    it('the device card of an asset opens for every active caller', async () => {
      for (const p of active()) {
        const res = await get(`/v1/assets/${assetIn7}`, p);
        expect(res.statusCode, p.key).toBe(200);
        expect(res.json<{ projectId: string }>().projectId).toBe(sample(7));
      }
    });

    it('a route keeps its own permission: events of any project for holders of events.read, 403 for the others', async () => {
      for (const p of active()) {
        const res = await get(`/v1/events?projectId=${sample(7)}`, p);
        expect(res.statusCode, p.key).toBe(holds(p, 'events.read') ? 200 : 403);
      }
    });
  });

  describe('what stays closed', () => {
    it('an asset with no project: 404 for everyone but the all-projects admin', async () => {
      for (const p of active()) {
        const res = await get(`/v1/assets/${unassigned}`, p);
        expect(res.statusCode, p.key).toBe(isAdmin(p) ? 200 : 404);
      }
    });

    it('a retired project: 404 on the project page for every caller, and not in any list', async () => {
      await admin.query(`UPDATE core.project SET retired_at = now() WHERE id = $1`, [sample(9)]);
      try {
        for (const p of active()) {
          expect((await get(`/v1/projects/${sample(9)}`, p)).statusCode, p.key).toBe(404);
          // P2-26: every read of its page too, the site layout reads of phase 2 included.
          for (const suffix of PAGE_READS) {
            const res = await get(`/v1/projects/${sample(9)}/${suffix}`, p);
            expect(res.statusCode, `${p.key} ${suffix}`).toBe(404);
          }
          const ids = (await get('/v1/projects?limit=500', p))
            .json<{ items: { id: string }[] }>()
            .items.map((i) => i.id);
          expect(ids, p.key).not.toContain(sample(9));
        }
      } finally {
        await admin.query(`UPDATE core.project SET retired_at = NULL WHERE id = $1`, [sample(9)]);
      }
    });

    it('an unknown project id is 404 for every caller', async () => {
      for (const p of active()) {
        expect((await get(`/v1/projects/${SOME_ID}`, p)).statusCode, p.key).toBe(404);
      }
    });

    it('every route that needs an admin or audit key is 403 for every caller who does not hold it', async () => {
      const adminRoutes = handlers.filter(
        (h) =>
          h.policy.kind === 'permission' &&
          h.policy.keys.some((k) => k.startsWith('admin.') || k === 'audit.read'),
      );
      // Reads, changes, links, retire and sync actions: the list must not be empty or lose its write routes.
      expect(adminRoutes.length).toBeGreaterThan(20);
      expect(adminRoutes.filter((h) => METHODS[h.httpMethod] !== 'GET').length).toBeGreaterThan(8);
      // admin.settings has no route yet (the settings screen is not built).
      for (const key of [
        'admin.projects.manage',
        ...ADMIN_WIDE_PERMISSION_KEYS.filter((k) => k !== 'admin.settings'),
      ] as const) {
        expect(
          adminRoutes.some((h) => h.policy.kind === 'permission' && h.policy.keys.includes(key)),
          key,
        ).toBe(true);
      }
      const wrong: string[] = [];
      for (const h of adminRoutes) {
        const method = METHODS[h.httpMethod];
        if (!method || h.policy.kind !== 'permission')
          throw new Error(`unexpected route ${h.path}`);
        for (const p of active()) {
          const missing = h.policy.keys.some((k) => !holds(p, k));
          if (!missing) continue;
          const res = await call(method, urlOf(h), p);
          if (res.statusCode !== 403)
            wrong.push(`${method} ${h.path} as ${p.key}: ${res.statusCode}`);
        }
      }
      expect(wrong).toEqual([]);
    });

    it('the one write of a user with no role is reporting a data issue: every other non-GET route is 403', async () => {
      for (const p of [ra.noRole, ra.noGroups]) {
        const notRefused: string[] = [];
        let checked = 0;
        for (const h of handlers) {
          const method = METHODS[h.httpMethod];
          // An @All route would be skipped silently: it must be listed and checked by hand.
          if (!method) throw new Error(`unexpected route ${h.path}`);
          // A public route (no sign-in at all) says nothing about what this user may do.
          if (method === 'GET' || h.policy.kind === 'public') continue;
          checked += 1;
          const res = await ra.app.inject({
            method,
            url: urlOf(h),
            payload: {},
            headers: { authorization: `Bearer ${p.token}` },
          });
          if (res.statusCode !== 403) notRefused.push(`${method} ${h.path.replace(/^\/v1/, '')}`);
        }
        expect(checked, p.key).toBeGreaterThan(12);
        // Model access (P2-38) is a read made with POST: it needs `project.read`, which everyone holds
        // (ADR 0024), and it writes nothing in Nexus. The timing marks (P2-36a) are `@AnySignedIn`: they write a
        // metric line and nothing in the database, and the empty body here is a 422.
        expect(notRefused.sort(), p.key).toEqual([
          'POST /client-timings',
          'POST /data-issues',
          'POST /projects/:projectId/models/:modelId/access',
        ]);
      }
      // And it wrote nothing: an empty report does not pass validation.
      const reports = await admin.query(`SELECT 1 FROM events.data_issue`);
      expect(reports.rowCount).toBe(0);
    });

    it('a viewer, a user with no role and a site user cannot create, change or retire a project', async () => {
      const before = await admin.query<{ n: number; name: string }>(
        `SELECT (SELECT count(*)::int FROM core.project) AS n,
                (SELECT name FROM core.project WHERE id = $1) AS name`,
        [sample(1)],
      );
      for (const p of [
        ra.users.find((u) => u.key === 'viewer')!,
        ra.noRole,
        ra.noGroups,
        ra.direct,
      ]) {
        const send = (method: string, url: string, payload: Record<string, unknown>) =>
          ra.app.inject({
            method: method as 'POST',
            url,
            payload,
            headers: { authorization: `Bearer ${p.token}` },
          });
        const answers = [
          await send('POST', '/v1/admin/projects', { name: 'Open view test', state: 'active' }),
          await send('PATCH', `/v1/admin/projects/${sample(1)}`, { name: 'Renamed by a viewer' }),
          await send('PATCH', `/v1/admin/projects/${sample(1)}`, { retired: true }),
          await send('POST', `/v1/admin/projects/${sample(1)}/assets`, { assetIds: [assetIn7] }),
        ];
        expect(
          answers.map((a) => a.statusCode),
          p.key,
        ).toEqual([403, 403, 403, 403]);
      }
      const after = await admin.query<{ n: number; name: string; project: string }>(
        `SELECT (SELECT count(*)::int FROM core.project) AS n,
                (SELECT name FROM core.project WHERE id = $1) AS name,
                (SELECT project_id FROM core.asset WHERE id = $2) AS project`,
        [sample(1), assetIn7],
      );
      expect(after.rows[0]).toEqual({ ...before.rows[0], project: sample(7) });
    });
  });

  describe('sign-in is still required', () => {
    it('every route but the public ones is 401 without a token', async () => {
      const wrong: string[] = [];
      let checked = 0;
      for (const h of handlers) {
        const method = METHODS[h.httpMethod];
        if (!method) throw new Error(`unexpected route ${h.path}`);
        if (h.policy.kind === 'public') continue;
        checked += 1;
        const res = await call(method, urlOf(h), null);
        if (res.statusCode !== 401) wrong.push(`${method} ${h.path}: ${res.statusCode}`);
      }
      expect(checked).toBeGreaterThan(40);
      expect(wrong).toEqual([]);
    });

    it('a deactivated user is refused (403) whatever the role', async () => {
      expect(ra.inactive.length).toBeGreaterThanOrEqual(6);
      // One of them has no role: the default role does not let a deactivated account in.
      expect(ra.inactive.filter((p) => p.key === '(inactive) (no role)')).toHaveLength(1);
      for (const p of ra.inactive) {
        for (const url of ['/v1/me', '/v1/projects', `/v1/projects/${sample(1)}`]) {
          expect((await get(url, p)).statusCode, `${p.key} ${url}`).toBe(403);
        }
      }
    });
  });
});
