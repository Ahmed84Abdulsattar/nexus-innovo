import { mkdirSync } from 'node:fs';
import process from 'node:process';
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { withPerProjectAccess } from './access-mode';
import { withDb } from './db';

// These tests are about project scope: they run with per-project access, the way back of ADR 0024 (access-mode.ts).
withPerProjectAccess();

// Users and roles screen (S3-07) against the REAL local API (AUTH_MODE=dev) and this run's own seeded
// database: an admin grants a project to the viewer group, the viewer sees it, the admin revokes it,
// and the last admin group mapping cannot be removed (409 with the explanation). Nothing here depends
// on a number of projects other than sample project 01, and the spec leaves no grant behind.
// Needs PostgreSQL on localhost:5432 (docker compose up -d, or scripts/pg-local.ps1 start).
test.skip(process.env['E2E_DB_READY'] !== '1', 'Local PostgreSQL is not available.');

const VIEWER_GROUP = '00000000-0000-4000-8000-00000000a005';
const apiOrigin = `http://localhost:${process.env['E2E_API_PORT'] ?? 3300}`;

const shotsDir = process.env['E2E_SHOTS_DIR'];
if (shotsDir) mkdirSync(shotsDir, { recursive: true });
const shot = (page: Page, name: string) =>
  shotsDir ? page.screenshot({ path: `${shotsDir}/${name}.png`, fullPage: true }) : undefined;

async function signInAs(page: Page, who: 'Admin' | 'Viewer') {
  const header = page.getByRole('banner');
  await header.getByRole('button', { name: 'User menu' }).click();
  await page.getByRole('menuitem', { name: `Sign in as ${who}` }).click();
  await expect(header.getByText(`Demo ${who}`)).toBeAttached();
}

/** Removes any grant left on the viewer group by an earlier spec or attempt, using the API as the admin. */
async function clearViewerGrants(request: APIRequestContext) {
  const token = await request.post(`${apiOrigin}/v1/dev/token`, { data: { user: 'admin' } });
  const { accessToken } = (await token.json()) as { accessToken: string };
  const headers = { Authorization: `Bearer ${accessToken}` };
  const list = await request.get(`${apiOrigin}/v1/admin/project-access?groupId=${VIEWER_GROUP}`, {
    headers,
  });
  const { items } = (await list.json()) as { items: { id: string }[] };
  for (const grant of items) {
    await request.delete(`${apiOrigin}/v1/admin/project-access/${grant.id}`, { headers });
  }
}

/**
 * What the viewer mapping says about tokens. It depends on which specs of this run signed in as Viewer before this one
 * (the database is fresh at the start of every run, and "seen" is never reset), so the text is read from the database.
 */
async function viewerSeenText(): Promise<string> {
  const { rows } = await withDb((q) =>
    q('SELECT count(*)::int AS n FROM access.app_user WHERE last_group_ids @> ARRAY[$1]::uuid[]', [
      VIEWER_GROUP,
    ]),
  );
  const n = (rows[0] as { n: number }).n;
  return n === 0 ? 'Not seen in any token' : `Seen in ${n} ${n === 1 ? 'user' : 'users'}`;
}

for (const viewport of [
  { name: '1440', width: 1440, height: 900 },
  { name: '390', width: 390, height: 844 },
]) {
  test.describe(`at ${viewport.name} px`, () => {
    test.use({ viewport: { width: viewport.width, height: viewport.height } });

    test('admin grants the viewer group a project, the viewer sees it, revoking removes it', async ({
      page,
      request,
    }) => {
      await clearViewerGrants(request);

      // 1. The admin opens Users and roles and sees the seeded demo users and mappings.
      await page.goto('/admin/users', { waitUntil: 'domcontentloaded' });
      await signInAs(page, 'Admin');
      await expect(page.getByRole('heading', { name: 'Users and roles' })).toBeVisible();
      await expect(page.getByRole('list', { name: 'Users' })).toBeVisible();
      await shot(page, `users-${viewport.name}-list`);

      await page.getByRole('tab', { name: 'Group mappings' }).click();
      const mappings = page.getByRole('list', { name: 'Mappings' });
      const viewerMapping = mappings
        .getByRole('listitem')
        .filter({ hasText: 'Demo: Nexus-Viewers' });
      await expect(viewerMapping).toHaveCount(1);
      await expect(viewerMapping).toContainText(await viewerSeenText());
      await shot(page, `users-${viewport.name}-groups`);

      // 2. Grant sample project 01 to the viewer group.
      await page.getByRole('tab', { name: 'Project access' }).click();
      await expect(page.getByRole('radio', { name: 'A group' })).toBeVisible();
      await page.getByRole('radio', { name: 'A group' }).check();
      const project = page.getByLabel('Project', { exact: true });
      await expect(project.locator('option')).not.toHaveCount(1);
      await project.selectOption({ label: 'Sample project 01 (SMP-01)' });
      await page.getByLabel('Group id (GUID)').fill(VIEWER_GROUP);
      await shot(page, `users-${viewport.name}-grant-form`);
      await page.getByRole('button', { name: 'Grant project' }).click();
      const grants = page.getByRole('list', { name: 'Grants' });
      await expect(grants).toContainText('Sample project 01');
      await expect(grants).toContainText('Demo: Nexus-Viewers');
      await shot(page, `users-${viewport.name}-grants`);

      // 3. The viewer sees exactly that project.
      await page.goto('/');
      await signInAs(page, 'Viewer');
      const listTab = page.getByRole('tab', { name: 'List' });
      if (await listTab.isVisible()) await listTab.click();
      const rows = page.getByRole('list', { name: 'Projects' }).getByRole('listitem');
      await expect(rows).toHaveCount(1);
      await expect(rows.first()).toContainText('Sample project 01');

      // 4. The admin revokes it behind a confirm dialog, and the viewer sees none.
      await page.goto('/admin/users?tab=projects');
      await signInAs(page, 'Admin');
      await page
        .getByRole('button', { name: /^Revoke Sample project 01 from Demo: Nexus-Viewers/ })
        .click();
      const confirm = page.getByRole('alertdialog');
      await expect(confirm).toContainText('Revoke this project grant?');
      await shot(page, `users-${viewport.name}-confirm`);
      await confirm.getByRole('button', { name: 'Revoke access' }).click();
      await expect(confirm).toBeHidden();
      // Other grants (the seeded manager and site groups) stay; this one is gone.
      await expect(
        page.getByRole('button', { name: /^Revoke Sample project 01 from Demo: Nexus-Viewers/ }),
      ).toHaveCount(0);

      await page.goto('/');
      await signInAs(page, 'Viewer');
      if (await listTab.isVisible()) await listTab.click();
      await expect(page.getByText('No projects assigned to you')).toBeVisible();
      await expect(rows).toHaveCount(0);
    });

    test('the user drawer opens and fits the screen', async ({ page }) => {
      await page.goto('/admin/users', { waitUntil: 'domcontentloaded' });
      await signInAs(page, 'Admin');
      await page.getByRole('button', { name: /Demo Viewer/ }).click();
      const drawer = page.getByRole('dialog');
      await expect(drawer.getByRole('heading', { name: 'Roles', exact: true })).toBeVisible();
      await shot(page, `users-${viewport.name}-drawer`);
    });

    test('removing the last admin group mapping is refused with the 409 explanation', async ({
      page,
    }) => {
      await page.goto('/admin/users?tab=groups');
      await signInAs(page, 'Admin');
      const mappings = page.getByRole('list', { name: 'Mappings' });
      await expect(mappings).toBeVisible();
      // Whatever the admin mappings are called, the API refuses the last one.
      const removeAdmin = page.getByRole('button', { name: /^Remove Admin mapping for / });
      const count = await removeAdmin.count();
      expect(count).toBeGreaterThan(0);
      test.skip(count > 1, 'More than one admin mapping exists, so none is the last one.');
      await removeAdmin.first().click();
      const confirm = page.getByRole('alertdialog');
      await confirm.getByRole('button', { name: 'Remove mapping' }).click();
      const alert = confirm.getByRole('alert');
      await expect(alert).toContainText('Nexus must keep an administrator');
      await expect(alert).toContainText('Add the new admin group first, then remove the old one.');
      await shot(page, `users-${viewport.name}-409`);
      await confirm.getByRole('button', { name: 'Cancel' }).click();
      await expect(removeAdmin.first()).toBeVisible();

      // The page does not scroll sideways.
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      );
      expect(overflow).toBeLessThanOrEqual(0);
    });
  });
}
