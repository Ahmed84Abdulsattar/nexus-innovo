import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PermissionKey } from '@nexus/shared';
import { createTestApp, type TestApp } from './helpers/auth.js';
import {
  EXPECTED_ANY_SIGNED_IN,
  EXPECTED_PUBLIC,
  expectedOutcome,
  routeKey,
  ROUTE_SPECS,
  SENSITIVE_EXPECTATIONS,
  SENSITIVE_ROUTE,
  specCoverage,
} from './helpers/route-matrix.js';
import { scanHandlers } from './helpers/routes.js';

/**
 * The parts of the S7-04 permission matrix that need no database: the route list is complete, the
 * hand-written expectations cover every sensitive route, and the coverage check itself catches a route that
 * has no spec or no decorator. The HTTP matrix is `permission-matrix-db.test.ts`.
 */
describe('permission matrix: route coverage (S7-04)', () => {
  describe('the real application', () => {
    let t: TestApp;
    beforeAll(async () => {
      t = await createTestApp();
    });
    afterAll(async () => {
      await t.app.close();
    });

    it('has a spec for every registered route and no spec for a route that is gone', () => {
      expect(specCoverage(scanHandlers(t.app))).toEqual({ untested: [], stale: [] });
    });

    it('lists every sensitive route (admin, settings, audit, export, events, history, explorer, data quality) by hand', () => {
      const keys = scanHandlers(t.app).map(routeKey);
      const sensitive = keys.filter((k) => SENSITIVE_ROUTE.test(k)).sort();
      expect(sensitive.length).toBeGreaterThan(30);
      expect(sensitive).toEqual(Object.keys(SENSITIVE_EXPECTATIONS).sort());
    });

    it('has @Public and @AnySignedIn exactly where docs/10 says', () => {
      const handlers = scanHandlers(t.app);
      const of = (kind: string): string[] =>
        handlers
          .filter((h) => h.policy.kind === kind)
          .map(routeKey)
          .sort();
      expect(of('public')).toEqual([...EXPECTED_PUBLIC]);
      expect(of('any-signed-in')).toEqual([...EXPECTED_ANY_SIGNED_IN]);
    });

    it('marks every route with a project or asset id in the path as scoped', () => {
      const unscoped = Object.entries(ROUTE_SPECS)
        .filter(([k, s]) => /:(projectId|assetId)\b/.test(k) && !s.scoped)
        .map(([k]) => k);
      expect(unscoped).toEqual([]);
    });
  });

  describe('the coverage check itself', () => {
    let t: TestApp;
    beforeAll(async () => {
      t = await createTestApp({ withTestRoutes: true });
    });
    afterAll(async () => {
      await t.app.close();
    });

    it('reports a registered route without a spec as untested (a new endpoint fails the matrix)', () => {
      const { untested, stale } = specCoverage(scanHandlers(t.app));
      expect(untested).toEqual(
        expect.arrayContaining([
          'GET /test-auth/public',
          'GET /test-auth/admin',
          'GET /test-undecorated',
          'GET /test-class-level',
        ]),
      );
      expect(untested.every((k) => / \/test-/.test(k))).toBe(true);
      expect(stale).toEqual([]);
    });

    it('reports a spec without a route as stale', () => {
      const specs = { ...ROUTE_SPECS, 'GET /gone': ROUTE_SPECS['GET /me']! };
      expect(specCoverage(scanHandlers(t.app), specs).stale).toEqual(['GET /gone']);
    });

    it('refuses to derive an expectation for a route without a decorator or with a class-level one', () => {
      const byPath = (p: string) => scanHandlers(t.app).find((h) => h.path === p)!.policy;
      expect(() => expectedOutcome(byPath('/test-undecorated'), null)).toThrow(/no access/);
      expect(() => expectedOutcome(byPath('/test-class-level'), null)).toThrow(/conflicting/);
    });
  });

  describe('expectedOutcome', () => {
    const role = (keys: PermissionKey[], allProjects = false) => ({
      role: { code: 'r', allProjects, permissions: new Set(keys) },
      active: true,
    });
    const perm = { kind: 'permission' as const, keys: ['audit.read'] as PermissionKey[] };

    it.each([
      ['public, no token', { kind: 'public' as const }, null, 'allowed'],
      ['any signed in, no token', { kind: 'any-signed-in' as const }, null, 'unauthenticated'],
      [
        'any signed in, no role',
        { kind: 'any-signed-in' as const },
        { role: null, active: true },
        'allowed',
      ],
      [
        'any signed in, deactivated',
        { kind: 'any-signed-in' as const },
        { ...role([]), active: false },
        'forbidden',
      ],
      ['permission, no token', perm, null, 'unauthenticated'],
      ['permission, held', perm, role(['audit.read']), 'allowed'],
      ['permission, not held', perm, role(['asset.read']), 'forbidden'],
      ['permission, no role', perm, { role: null, active: true }, 'forbidden'],
      [
        'permission, held but deactivated',
        perm,
        { ...role(['audit.read']), active: false },
        'forbidden',
      ],
    ])('%s: %s', (_n, policy, caller, kind) => {
      expect(expectedOutcome(policy, caller).kind).toBe(kind);
    });

    it('needs every listed permission', () => {
      const two = {
        kind: 'permission' as const,
        keys: ['explorer.use', 'explorer.export'] as PermissionKey[],
      };
      expect(expectedOutcome(two, role(['explorer.use'])).kind).toBe('forbidden');
      expect(expectedOutcome(two, role(['explorer.use', 'explorer.export'])).kind).toBe('allowed');
    });

    it('applies the all-projects-only rule of a handler after the permission', () => {
      expect(expectedOutcome(perm, role(['audit.read'], false), { allProjectsOnly: 403 })).toEqual({
        kind: 'forbidden',
        status: 403,
      });
      expect(expectedOutcome(perm, role(['audit.read'], false), { allProjectsOnly: 404 })).toEqual({
        kind: 'hidden',
        status: 404,
      });
      expect(expectedOutcome(perm, role(['audit.read'], true), { allProjectsOnly: 403 }).kind).toBe(
        'allowed',
      );
      expect(expectedOutcome(perm, role([], true), { allProjectsOnly: 404 }).kind).toBe(
        'forbidden',
      );
    });
  });
});
