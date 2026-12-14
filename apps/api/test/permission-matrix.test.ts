import 'reflect-metadata';
import { Controller, Get } from '@nestjs/common';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import type { PermissionKey } from '@nexus/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AnySignedIn } from '../src/common/auth/decorators.js';
import { buildOpenApiDocument } from '../src/openapi/setup.js';
import { createTestApp, type TestApp } from './helpers/auth.js';
import {
  accessOf,
  expectedOutcome,
  routeKey,
  ROUTE_ACCESS,
  ROUTE_SPECS,
  SCOPE_CASES,
  SCOPE_PARAM,
  specCoverage,
} from './helpers/route-matrix.js';
import { scanHandlers } from './helpers/routes.js';

/**
 * The parts of the S7-04 permission matrix that need no database: both hand tables cover exactly the registered
 * routes, every decorator matches docs/10, every parameter that can carry a project, asset, event or site id is
 * scope-tested, and the coverage check itself catches a route that has no spec or no decorator. The HTTP matrix
 * is `permission-matrix-db.test.ts`.
 */

/** `GET /projects/:projectId` from an OpenAPI path and method (`/v1/projects/{projectId}`, `get`). */
const keyOfOpenApi = (path: string, method: string): string =>
  `${method.toUpperCase()} ${path.replace(/^\/v1(?=\/)/, '').replace(/\{([^}]+)\}/g, ':$1')}`;

type Schema = Record<string, unknown>;

/** Property names anywhere in a JSON schema ($ref, items, allOf/anyOf/oneOf followed). */
function propertyNames(
  schema: unknown,
  components: Record<string, Schema>,
  seen = new Set<string>(),
): string[] {
  if (schema === null || typeof schema !== 'object') return [];
  const s = schema as Schema;
  const out: string[] = [];
  const ref = s['$ref'];
  if (typeof ref === 'string') {
    const name = ref.split('/').pop() ?? '';
    if (seen.has(name)) return [];
    seen.add(name);
    return propertyNames(components[name], components, seen);
  }
  const props = s['properties'] as Record<string, unknown> | undefined;
  if (props) {
    for (const [k, v] of Object.entries(props)) out.push(k, ...propertyNames(v, components, seen));
  }
  for (const key of ['items', 'additionalProperties'])
    out.push(...propertyNames(s[key], components, seen));
  for (const key of ['allOf', 'anyOf', 'oneOf']) {
    const list = s[key];
    if (Array.isArray(list)) for (const x of list) out.push(...propertyNames(x, components, seen));
  }
  return out;
}

describe('permission matrix: route coverage (S7-04)', () => {
  describe('the real application', () => {
    let t: TestApp;
    beforeAll(async () => {
      t = await createTestApp();
    });
    afterAll(async () => {
      await t.app.close();
    });

    it('has a call spec and an access row for every registered route, and none for a route that is gone', () => {
      const handlers = scanHandlers(t.app);
      expect(handlers.length).toBeGreaterThan(40);
      expect(specCoverage(handlers, ROUTE_SPECS)).toEqual({ untested: [], stale: [] });
      expect(specCoverage(handlers, ROUTE_ACCESS)).toEqual({ untested: [], stale: [] });
    });

    it('gives every route exactly the decorator and permission keys of docs/10', () => {
      const wrong = scanHandlers(t.app)
        .map((h) => {
          const want = ROUTE_ACCESS[routeKey(h)]!.access;
          const got = accessOf(h.policy);
          const norm = (a: typeof want | null) => (Array.isArray(a) ? [...a].sort() : a);
          return JSON.stringify(norm(got)) === JSON.stringify(norm(want))
            ? null
            : `${routeKey(h)}: ${JSON.stringify(got)}, docs/10 says ${JSON.stringify(want)}`;
        })
        .filter(Boolean);
      expect(wrong).toEqual([]);
    });

    it('names path ids only :projectId (after projects/) and :assetId (after assets/)', () => {
      const wrong: string[] = [];
      for (const key of scanHandlers(t.app).map(routeKey)) {
        const segments = key.split(' ')[1]!.split('/');
        segments.forEach((seg, i) => {
          if (!seg.startsWith(':')) return;
          const name = seg.slice(1);
          const before = segments[i - 1];
          if (before === 'projects' && name !== 'projectId')
            wrong.push(`${key}: ${seg} after projects/`);
          if (before === 'assets' && name !== 'assetId') wrong.push(`${key}: ${seg} after assets/`);
          if (
            /project|asset|site|event/i.test(name) &&
            name !== 'projectId' &&
            name !== 'assetId'
          ) {
            wrong.push(`${key}: ${seg} names a project, asset, site or event`);
          }
        });
      }
      expect(wrong).toEqual([]);
    });

    it('scope-tests every path, query and body parameter that can carry a project, asset, event or site id', () => {
      const doc = buildOpenApiDocument(t.app);
      const components = (doc.components?.schemas ?? {}) as Record<string, Schema>;
      const found: { route: string; probe: string }[] = [];
      for (const [path, item] of Object.entries(doc.paths)) {
        for (const [method, op] of Object.entries(item as Record<string, Schema>)) {
          if (!['get', 'post', 'put', 'patch', 'delete'].includes(method)) continue;
          const route = keyOfOpenApi(path, method);
          for (const prm of (op['parameters'] ?? []) as { in: string; name: string }[]) {
            if ((prm.in === 'query' || prm.in === 'path') && SCOPE_PARAM.test(prm.name)) {
              found.push({ route, probe: `${prm.in}:${prm.name}` });
            }
          }
          const body = op['requestBody'] as
            { content?: Record<string, { schema?: unknown }> } | undefined;
          for (const media of Object.values(body?.content ?? {})) {
            for (const name of new Set(propertyNames(media.schema, components))) {
              if (SCOPE_PARAM.test(name)) found.push({ route, probe: `body:${name}` });
            }
          }
        }
      }
      // The scan must see the known ones, or it proves nothing.
      expect(found).toEqual(
        expect.arrayContaining([
          { route: 'GET /events', probe: 'query:projectId' },
          { route: 'POST /explorer/query', probe: 'body:assetId' },
          { route: 'POST /events/read', probe: 'body:eventId' },
          { route: 'POST /admin/projects/:projectId/assets', probe: 'body:assetIds' },
          { route: 'GET /assets/:assetId', probe: 'path:assetId' },
        ]),
      );
      const wrong: string[] = [];
      for (const { route, probe } of found) {
        const spec = ROUTE_SPECS[route];
        if (!spec) {
          wrong.push(`${route}: no spec`);
          continue;
        }
        if (spec.adminWide) continue; // docs/10 admin-wide: the DB test checks only all-projects roles reach it
        if (!spec.scoped) wrong.push(`${route} (${probe}): not marked scoped`);
        if (!SCOPE_CASES.some((c) => c.route === route && c.probes.includes(probe))) {
          wrong.push(`${route} (${probe}): no project-B case`);
        }
      }
      expect(wrong).toEqual([]);
    });

    it('has a project-B case for every scoped route, and every case names a real route', () => {
      const scoped = Object.entries(ROUTE_SPECS)
        .filter(([, s]) => s.scoped)
        .map(([k]) => k);
      expect(scoped.filter((k) => !SCOPE_CASES.some((c) => c.route === k))).toEqual([]);
      expect(SCOPE_CASES.filter((c) => !(c.route in ROUTE_SPECS)).map((c) => c.route)).toEqual([]);
    });

    it('marks every route with a project or asset id in the path as scoped (or admin-wide)', () => {
      const unscoped = Object.entries(ROUTE_SPECS)
        .filter(([k, s]) => /:(projectId|assetId)\b/.test(k) && !s.scoped && !s.adminWide)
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
      for (const table of [ROUTE_SPECS, ROUTE_ACCESS]) {
        const { untested, stale } = specCoverage(scanHandlers(t.app), table);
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
      }
    });

    it('reports a spec without a route as stale', () => {
      const specs = { ...ROUTE_SPECS, 'GET /gone': ROUTE_SPECS['GET /me']! };
      expect(specCoverage(scanHandlers(t.app), specs).stale).toEqual(['GET /gone']);
    });

    it('refuses to derive an expectation for a route without a decorator or with a class-level one', () => {
      const byPath = (path: string) => scanHandlers(t.app).find((h) => h.path === path)!.policy;
      expect(() => expectedOutcome(byPath('/test-undecorated'), null)).toThrow(/no access/);
      expect(() => expectedOutcome(byPath('/test-class-level'), null)).toThrow(/conflicting/);
      expect(accessOf(byPath('/test-undecorated'))).toBeNull();
    });
  });

  describe('the scanner with array paths', () => {
    @Controller(['s7-04-a', 's7-04-b'])
    class ArrayPathController {
      @AnySignedIn()
      @Get(['x', 'y/:id'])
      many(): { ok: true } {
        return { ok: true };
      }
    }
    let app: NestFastifyApplication;
    beforeAll(async () => {
      const moduleRef = await Test.createTestingModule({
        controllers: [ArrayPathController],
      }).compile();
      app = moduleRef.createNestApplication<NestFastifyApplication>(new FastifyAdapter());
      await app.init();
    });
    afterAll(async () => {
      await app.close();
    });

    it('expands controller and method path arrays into one route each', () => {
      expect(scanHandlers(app).map(routeKey).sort()).toEqual([
        'GET /s7-04-a/x',
        'GET /s7-04-a/y/:id',
        'GET /s7-04-b/x',
        'GET /s7-04-b/y/:id',
      ]);
    });
  });

  describe('expectedOutcome', () => {
    const role = (keys: PermissionKey[], allProjects = false) => ({
      access: { allProjects, permissions: new Set(keys) },
      active: true,
    });
    const perm = { kind: 'permission' as const, keys: ['audit.read'] as PermissionKey[] };
    const anySignedIn = { kind: 'any-signed-in' as const };

    it.each([
      ['public, no token', { kind: 'public' as const }, null, 'allowed'],
      ['any signed in, no token', anySignedIn, null, 'unauthenticated'],
      ['any signed in, no role', anySignedIn, { access: null, active: true }, 'allowed'],
      ['any signed in, deactivated', anySignedIn, { ...role([]), active: false }, 'forbidden'],
      ['permission, no token', perm, null, 'unauthenticated'],
      ['permission, held', perm, role(['audit.read']), 'allowed'],
      ['permission, not held', perm, role(['asset.read']), 'forbidden'],
      ['permission, no role', perm, { access: null, active: true }, 'forbidden'],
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
