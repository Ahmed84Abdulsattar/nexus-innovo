import 'reflect-metadata';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestApp, type TestApp } from './helpers/auth.js';
import { scanHandlers } from './helpers/routes.js';

const NOBODY = 'aaaaaaaa-0000-4000-8000-0000000000e1'; // signed in, no role: no permission at all
const SITE = 'aaaaaaaa-0000-4000-8000-0000000000e2';
const P1 = 'cccccccc-0000-4000-8000-0000000000a1';
const P2 = 'cccccccc-0000-4000-8000-0000000000a2';

/** The live project routes without a database: decorators, 401, 403, validation and the scope guard. */
describe('project live summary routes (no database)', () => {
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

  it('pins the four routes to the permissions docs/10 lists', () => {
    const handlers = scanHandlers(t.app).filter((h) => h.controller === 'ProjectSummaryController');
    expect(Object.fromEntries(handlers.map((h) => [h.path, h.policy]))).toEqual({
      '/projects/:projectId/equipment/summary': { kind: 'permission', keys: ['project.read'] },
      '/projects/:projectId/energy/summary': { kind: 'permission', keys: ['project.read'] },
      '/projects/:projectId/energy/assets': { kind: 'permission', keys: ['asset.read'] },
      '/projects/:projectId/assets': { kind: 'permission', keys: ['asset.read'] },
    });
  });

  const urls = (id: string): string[] => [
    `/v1/projects/${id}/equipment/summary`,
    `/v1/projects/${id}/energy/summary`,
    `/v1/projects/${id}/energy/assets`,
    `/v1/projects/${id}/assets`,
  ];

  it.each(urls(P1))('%s: 401 without a token', async (url) => {
    expect((await t.get(url)).statusCode).toBe(401);
  });

  it.each(urls(P1))('%s: 403 for a signed-in user without the permission', async (url) => {
    expect((await t.get(url, await t.token({ claims: { oid: NOBODY } }))).statusCode).toBe(403);
  });

  it.each(urls(P2))('%s: 404 outside the scope', async (url) => {
    expect((await t.get(url, await t.token({ claims: { oid: SITE } }))).statusCode).toBe(404);
  });

  it.each(['/assets?limit=0', '/assets?cursor=zzz', '/energy/assets?limit=501'])(
    '%s: 422 for invalid query parameters before the database is reached',
    async (suffix) => {
      const res = await t.get(
        `/v1/projects/${P1}${suffix}`,
        await t.token({ claims: { oid: SITE } }),
      );
      expect(res.statusCode).toBe(422);
    },
  );
});
