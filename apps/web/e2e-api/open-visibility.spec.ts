import process from 'node:process';
import { expect, test, type APIRequestContext } from '@playwright/test';
import { setAccessMode } from './access-mode';
import { withDb } from './db';

// Open visibility itself (ADR 0024, migration 0027), in the browser and through the REAL local API: a signed-in
// user whose token maps to no role and to no project gets the default role (viewer), sees every project in
// GET /v1/projects, and can open the page of a project nobody ever gave them. This file does NOT call
// withPerProjectAccess(): it tests the state the seed is in, the one every other spec file starts from.
//
// The local sign-in always puts the demo user's group in the token, so "no group" is made by data: for this
// file the demo site-user group has no row in access.group_role and none in access.project_access (both are
// moved to a spare group id, and moved back afterwards). To the API that is the same as a token without groups:
// no role and no grant is found for the user. No row is deleted and none is added.
// Needs PostgreSQL on localhost:5432 (docker compose up -d, or scripts/pg-local.ps1 start).
test.skip(process.env['E2E_DB_READY'] !== '1', 'Local PostgreSQL is not available.');

const apiOrigin = `http://localhost:${process.env['E2E_API_PORT'] ?? 3300}`;
/** The group of the demo site user (db/seeds/dev-roles.sql). */
const SITE_USER_GROUP = '00000000-0000-4000-8000-00000000a004';
/** A group id nobody has: where the rows of the site-user group wait while this file runs. */
const SPARE_GROUP = '00000000-0000-4000-8000-00000000a0f4';
/** A sample project that the site-user group was never given (dev-sample-projects.sql gives it 02 and 05). */
const NEVER_GRANTED = { id: '00000000-0000-4000-8000-00000000e009', name: 'Sample project 09' };

interface Me {
  roles: string[];
  permissions: string[];
  projectScope: { all: boolean; projectIds: string[] };
}

async function moveGroupRows(from: string, to: string) {
  await withDb(async (query) => {
    await query('UPDATE access.group_role SET entra_group_id = $2 WHERE entra_group_id = $1', [
      from,
      to,
    ]);
    await query('UPDATE access.project_access SET entra_group_id = $2 WHERE entra_group_id = $1', [
      from,
      to,
    ]);
  });
}

async function tokenOf(request: APIRequestContext, user: string): Promise<string> {
  const signIn = await request.post(`${apiOrigin}/v1/dev/token`, { data: { user } });
  expect(signIn.status(), `dev sign-in of ${user}`).toBe(200);
  return ((await signIn.json()) as { accessToken: string }).accessToken;
}

async function meOf(request: APIRequestContext, token: string): Promise<Me | string> {
  const me = await request.get(`${apiOrigin}/v1/me`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  return me.status() === 200 ? ((await me.json()) as Me) : `status ${me.status()}`;
}

/** Waits until the running API shows these roles for the demo site user (the database announces the change). */
async function waitForRoles(request: APIRequestContext, roles: string[]) {
  const token = await tokenOf(request, 'site_user');
  await expect
    .poll(
      async () => {
        const me = await meOf(request, token);
        return typeof me === 'string' ? me : [...me.roles].sort().join(',');
      },
      { message: `the API shows the roles "${roles.join(',')}"`, timeout: 30_000 },
    )
    .toBe(roles.join(','));
}

test.describe('open visibility: a signed-in user with no group', () => {
  test.beforeAll(async ({ request }) => {
    // Open visibility is what the seed gives and what every other spec file leaves behind; set here too, so this
    // file tests it even when a file before it stopped half-way with per-project access.
    await setAccessMode('open');
    await moveGroupRows(SITE_USER_GROUP, SPARE_GROUP);
    await waitForRoles(request, ['viewer']);
  });

  test.afterAll(async ({ request }) => {
    await moveGroupRows(SPARE_GROUP, SITE_USER_GROUP);
    await waitForRoles(request, ['site_user']);
  });

  test('sees every project in /v1/projects and can open any project page', async ({
    page,
    request,
  }) => {
    // The starting point is real: the database has no role and no project for this user's group.
    const stored = await withDb(async (query) => ({
      roles: (
        await query('SELECT 1 FROM access.group_role WHERE entra_group_id = $1', [SITE_USER_GROUP])
      ).rows.length,
      grants: (
        await query('SELECT 1 FROM access.project_access WHERE entra_group_id = $1', [
          SITE_USER_GROUP,
        ])
      ).rows.length,
      projects: (
        (await query('SELECT id::text AS id FROM core.project WHERE retired_at IS NULL')).rows as {
          id: string;
        }[]
      ).map((row) => row.id),
    }));
    expect(stored.roles, 'roles of the group in the database').toBe(0);
    expect(stored.grants, 'project grants of the group in the database').toBe(0);
    expect(stored.projects).toContain(NEVER_GRANTED.id);

    // The default role, with all projects and nothing of an admin.
    const token = await tokenOf(request, 'site_user');
    const headers = { Authorization: `Bearer ${token}` };
    const me = await meOf(request, token);
    expect(me).toMatchObject({ roles: ['viewer'], projectScope: { all: true, projectIds: [] } });
    expect((me as Me).permissions.filter((key) => key.startsWith('admin.'))).toEqual([]);

    // GET /v1/projects, every page: exactly the projects the database has (retired ones are never listed).
    const listed: string[] = [];
    let cursor: string | null = null;
    do {
      const response = await request.get(`${apiOrigin}/v1/projects`, {
        headers,
        params: cursor ? { cursor } : {},
      });
      expect(response.status(), 'GET /v1/projects').toBe(200);
      const body = (await response.json()) as {
        items: { id: string }[];
        nextCursor: string | null;
      };
      listed.push(...body.items.map((item) => item.id));
      cursor = body.nextCursor;
    } while (cursor);
    expect([...listed].sort()).toEqual([...stored.projects].sort());

    // Any project opens through the API: none is "not found" for this user.
    for (const id of listed) {
      const response = await request.get(`${apiOrigin}/v1/projects/${id}`, { headers });
      expect(response.status(), `GET /v1/projects/${id}`).toBe(200);
    }

    // And in the browser: the page of a project the group was never given shows the project, not "not found".
    await page.goto(`/projects/${NEVER_GRANTED.id}`, { waitUntil: 'domcontentloaded' });
    const header = page.getByRole('banner');
    await header.getByRole('button', { name: 'User menu' }).click();
    await page.getByRole('menuitem', { name: 'Sign in as Site user' }).click();
    // The name is hidden below lg (the header shows only the menu button), so check it is present.
    await expect(header.getByText('Demo Site User')).toBeAttached();
    await expect(page.getByRole('heading', { name: NEVER_GRANTED.name, level: 1 })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Project not found' })).toHaveCount(0);
  });
});
