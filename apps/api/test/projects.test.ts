import 'reflect-metadata';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestApp, type TestApp } from './helpers/auth.js';
import { scanHandlers } from './helpers/routes.js';

const NOBODY = 'aaaaaaaa-0000-4000-8000-0000000000e1'; // signed in, no role: no permission at all
const SITE = 'aaaaaaaa-0000-4000-8000-0000000000e2';
const P1 = 'cccccccc-0000-4000-8000-0000000000a1';
const P2 = 'cccccccc-0000-4000-8000-0000000000a2';

/**
 * The projects routes without a database: decorators, 401, 403, validation and the scope guard,
 * all of which answer before the repository is reached. Scope inside the queries is in
 * projects-db.test.ts.
 */
describe('projects routes (no database)', () => {
  let t: TestApp;
  beforeAll(async () => {
    t = await createTestApp();
    // The guards with roles limited to their projects and no default role, the mechanism ADR 0024 keeps.
    // Open visibility (every signed-in user reads every project) is asserted against the database.
    t.directory.usePerProjectAccess();
    t.directory.ensureUser(NOBODY);
    t.directory.assignUserRole(SITE, 'site_user');
    t.directory.grantProjectToUser(SITE, P1);
  });
  afterAll(async () => {
    await t.app.close();
  });

  it('registers the three routes with the permissions docs/10 lists', () => {
    const handlers = scanHandlers(t.app).filter((h) => h.controller === 'ProjectsController');
    const byPath = Object.fromEntries(handlers.map((h) => [h.path, h.policy]));
    expect(byPath).toEqual({
      '/projects': { kind: 'permission', keys: ['portfolio.read'] },
      '/projects/summary': { kind: 'permission', keys: ['portfolio.read'] },
      '/projects/:projectId': { kind: 'permission', keys: ['project.read'] },
    });
  });

  it.each(['/v1/projects', '/v1/projects/summary', `/v1/projects/${P1}`])(
    '%s: 401 without a token',
    async (url) => {
      const res = await t.get(url);
      expect(res.statusCode).toBe(401);
      expect(String(res.headers['content-type'])).toContain('application/problem+json');
    },
  );

  it.each(['/v1/projects', '/v1/projects/summary', `/v1/projects/${P1}`])(
    '%s: 403 for a signed-in user without the permission',
    async (url) => {
      const res = await t.get(url, await t.token({ claims: { oid: NOBODY } }));
      expect(res.statusCode).toBe(403);
    },
  );

  it('answers 404 (not 403) for a project outside the scope, and for a malformed id', async () => {
    const token = await t.token({ claims: { oid: SITE } });
    expect((await t.get(`/v1/projects/${P2}`, token)).statusCode).toBe(404);
    expect((await t.get('/v1/projects/not-a-uuid', token)).statusCode).toBe(404);
  });

  it('answers 422 for invalid query parameters', async () => {
    const token = await t.token({ claims: { oid: SITE } });
    for (const q of [
      'district=x',
      'sort=bogus',
      'limit=0',
      'state=',
      'q=',
      'q=%00',
      'type=a%00b',
      `type=${'a'.repeat(513)}`,
      'state=%1f',
      `cursor=${'a'.repeat(513)}`,
    ]) {
      const res = await t.get(`/v1/projects?${q}`, token);
      expect(res.statusCode, q).toBe(422);
    }
  });
});
