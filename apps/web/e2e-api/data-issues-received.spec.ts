import { mkdirSync } from 'node:fs';
import process from 'node:process';
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { withPerProjectAccess } from './access-mode';
import { type Query, withDb } from './db';

// These tests are about project scope: they run with per-project access, the way back of ADR 0024 (access-mode.ts).
withPerProjectAccess();

// "Data issue reports" (DI-06) and their badge on the bell (DI-07) against the REAL local API (AUTH_MODE=dev) and this run's own database (see db.ts).
// A viewer of sample project 01 sends a report; the project manager group holds project 01, so it receives it. The
// demo site user (sample projects 02 and 05) is given the project_manager role for the run: a project manager of
// another project, who must see nothing of it. No DATOMS call is made.
test.skip(process.env['E2E_DB_READY'] !== '1', 'Local PostgreSQL is not available.');

const TAG = 'e2e-di-06';
const apiOrigin = `http://localhost:${process.env['E2E_API_PORT'] ?? 3300}`;
const PROJECT_01 = '00000000-0000-4000-8000-00000000e001';
const VIEWER_GROUP = '00000000-0000-4000-8000-00000000a005';
const UNREAD = '/v1/data-issues?unread=true&status=all';

const shotsDir = process.env['E2E_SHOTS_DIR'];
if (shotsDir) mkdirSync(shotsDir, { recursive: true });
const shot = (page: Page, name: string) =>
  shotsDir ? page.screenshot({ path: `${shotsDir}/${name}.png` }) : undefined;

async function cleanup(q: Query) {
  const like = [`${TAG}%`];
  await q(
    `DELETE FROM events.data_issue_read WHERE data_issue_id IN
       (SELECT id FROM events.data_issue WHERE description LIKE $1)`,
    like,
  );
  await q('DELETE FROM events.data_issue WHERE description LIKE $1', like);
}

type DemoUser = 'admin' | 'project_manager' | 'site_user';
async function headersOf(request: APIRequestContext, user: DemoUser) {
  const token = await request.post(`${apiOrigin}/v1/dev/token`, { data: { user } });
  const { accessToken } = (await token.json()) as { accessToken: string };
  return { Authorization: `Bearer ${accessToken}` };
}

async function clearViewerGrants(request: APIRequestContext) {
  const headers = await headersOf(request, 'admin');
  const list = await request.get(`${apiOrigin}/v1/admin/project-access?groupId=${VIEWER_GROUP}`, {
    headers,
  });
  const { items } = (await list.json()) as { items: { id: string }[] };
  for (const grant of items)
    await request.delete(`${apiOrigin}/v1/admin/project-access/${grant.id}`, { headers });
}

/** The demo site user's direct project_manager role, on or off. */
async function otherManager(request: APIRequestContext, on: boolean) {
  const me = await request.get(`${apiOrigin}/v1/me`, {
    headers: await headersOf(request, 'site_user'),
  });
  const { id } = (await me.json()) as { id: string };
  const headers = await headersOf(request, 'admin');
  const roles = `${apiOrigin}/v1/admin/users/${id}/roles`;
  const answer = on
    ? await request.post(roles, { headers, data: { roleCode: 'project_manager' } })
    : await request.delete(`${roles}/project_manager`, { headers });
  expect([201, 204, 404, 409]).toContain(answer.status());
}

async function signInAs(page: Page, label: string) {
  const header = page.getByRole('banner');
  await header.getByRole('button', { name: 'User menu' }).click();
  await page.getByRole('menuitem', { name: `Sign in as ${label}` }).click();
  await expect(header.getByText(`Demo ${label}`)).toBeAttached();
}

/** No sideways scroll, 44 px targets and axe (contrast included) inside `root`. */
async function checkPage(page: Page, root: string) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
    true,
  );
  const small = await page
    .locator(`${root} button:visible, ${root} a:visible, ${root} textarea:visible`)
    .evaluateAll((elements) =>
      elements.filter((el) => el.getBoundingClientRect().height < 44).map((el) => el.outerHTML),
    );
  expect(small).toEqual([]);
  const axe = await new AxeBuilder({ page }).include(root).analyze();
  expect(axe.violations.map((v) => `${v.id}: ${v.nodes[0]?.html ?? ''}`)).toEqual([]);
}

test.beforeEach(async ({ request }) => {
  await withDb(cleanup);
  await clearViewerGrants(request);
  const grant = await request.post(`${apiOrigin}/v1/admin/project-access`, {
    headers: await headersOf(request, 'admin'),
    data: { projectId: PROJECT_01, groupId: VIEWER_GROUP },
  });
  expect(grant.status()).toBe(201);
  await otherManager(request, true);
});
test.afterAll(async ({ request }) => {
  await otherManager(request, false);
  await clearViewerGrants(request);
  await withDb(cleanup);
});

for (const run of [
  { name: '1440', width: 1440, height: 900, theme: 'light' },
  { name: '390', width: 390, height: 844, theme: 'light' },
  { name: '390-dark', width: 390, height: 844, theme: 'dark' },
]) {
  test.describe(`at ${run.name} px`, () => {
    test.use({ viewport: { width: run.width, height: run.height } });

    test('a viewer reports; the project manager reads, resolves and reopens it; another project manager sees nothing', async ({
      page,
      request,
    }) => {
      const text = `${TAG} <b>count</b> is wrong\nالعدد خطأ ${run.name}`;
      const tabs = page.getByRole('navigation', { name: 'Notification lists' });
      const row = page.getByRole('article').filter({ hasText: TAG });
      await page.addInitScript((theme) => localStorage.setItem('nexus.theme', theme), run.theme);

      // The viewer sends it, and has no Notifications screen at all.
      await page.goto('/');
      await signInAs(page, 'Viewer');
      await page.goto(`/projects/${PROJECT_01}`);
      if (run.width < 768) await page.getByRole('tab', { name: 'Boxes' }).click();
      await page.getByRole('button', { name: 'Report a data issue: Equipment' }).click();
      const report = page.getByRole('dialog', { name: 'Report a data issue' });
      await report.getByRole('textbox', { name: 'Description' }).fill(text);
      await report.getByRole('button', { name: 'Send' }).click();
      await expect(report.getByText(/^Sent\./)).toBeVisible();
      await page.goto('/notifications/data-issues');
      await expect(page.getByRole('heading', { level: 1, name: 'Page not found' })).toBeVisible();

      // The project manager of project 01 finds it unread, and reads it by opening it.
      await page.goto('/');
      await signInAs(page, 'Project manager');
      const bell = page.getByRole('banner').getByRole('link', { name: /^Notifications/ });
      await expect(bell).toHaveAccessibleName(/, 1 unread data issue report$/);
      await expect(bell.locator('[data-badge=reports]')).toHaveText(/^1/);
      await shot(page, `di-07-bell-${run.name}`);
      await page
        .getByRole('navigation', { name: 'Main' })
        .getByRole('link', { name: 'Notifications' })
        .click();
      await tabs.getByRole('link', { name: 'Data issue reports, 1 unread' }).click();
      await expect(row).toHaveCount(1);
      await expect(row).toContainText('<b>count</b>');
      await expect(row.locator('b')).toHaveCount(0);
      await expect(row).toContainText('Demo Viewer');
      await expect(row).toContainText('Sample project 01');
      await expect(row.getByText('Unread', { exact: true })).toBeVisible();
      await checkPage(page, 'main');
      await shot(page, `di-06-unread-${run.name}`);
      await row.getByRole('button', { name: 'Details' }).click();
      await expect(row.getByText('Read', { exact: true })).toBeVisible();
      await expect(tabs.getByRole('link', { name: 'Data issue reports, no unread' })).toBeVisible();
      // The badge goes with the report; the DATOMS events count is another number.
      await expect(bell).toHaveAccessibleName(/, no unread data issue reports$/);
      await expect(bell.locator('[data-badge=reports]')).toHaveCount(0);

      // No answer from the API: the note stays; the next try stores it.
      await row.getByRole('button', { name: 'Mark resolved' }).click();
      const dialog = page.getByRole('dialog', { name: 'Mark resolved' });
      const note = dialog.getByRole('textbox', { name: 'Note (optional)' });
      await note.fill('Recounted on site');
      await page.route('**/v1/data-issues/*', (route) => route.abort());
      await dialog.getByRole('button', { name: 'Mark resolved' }).click();
      await expect(dialog.getByRole('alert')).toContainText('may or may not have been stored');
      await expect(note).toHaveValue('Recounted on site');
      await checkPage(page, '[role=dialog]');
      await page.unroute('**/v1/data-issues/*');
      await dialog.getByRole('button', { name: 'Mark resolved' }).click();
      await expect(dialog).toHaveCount(0);
      await expect(row).toContainText('by Demo Project Manager (you)');
      await expect(row).toContainText('Recounted on site');
      await shot(page, `di-06-resolved-${run.name}`);

      // It is the API's state, not the page's: the same after a reload, with "resolved" in the URL.
      await page.goto('/notifications/data-issues?status=resolved');
      await expect(row).toContainText('Recounted on site');
      await row.getByRole('button', { name: 'Reopen' }).click();
      await page
        .getByRole('alertdialog', { name: 'Reopen this report?' })
        .getByRole('button', { name: 'Reopen' })
        .click();
      await expect(row.getByText('Open', { exact: true })).toBeVisible();
      await page.goto('/notifications/data-issues');
      await expect(row).toHaveCount(1);
      await expect(row).not.toContainText('Recounted on site');
      // Reopened, and still read for who read it (Q122).
      await expect(row.getByText('Read', { exact: true })).toBeVisible();

      // Somebody else resolves it while the dialog is open: their resolution stays, and the page says so.
      await row.getByRole('button', { name: 'Mark resolved' }).click();
      await note.fill('Mine');
      const found = await request.get(`${apiOrigin}/v1/data-issues?status=open`, {
        headers: await headersOf(request, 'admin'),
      });
      const { items } = (await found.json()) as { items: { id: string; description: string }[] };
      const id = items.find((item) => item.description === text)!.id;
      const first = await request.patch(`${apiOrigin}/v1/data-issues/${id}`, {
        headers: await headersOf(request, 'admin'),
        data: { status: 'resolved', note: 'Theirs' },
      });
      expect(first.ok()).toBe(true);
      await dialog.getByRole('button', { name: 'Mark resolved' }).click();
      const already = page.getByRole('dialog', { name: 'Already resolved' });
      await expect(already).toContainText('by Demo Admin');
      await expect(already).toContainText('Theirs');
      await expect(already).toContainText('Your note was not saved.');
      await checkPage(page, '[role=dialog]');
      await shot(page, `di-06-already-${run.name}`);
      await already.getByRole('button', { name: 'Close' }).click();
      await expect(row).toContainText('Theirs');

      // A project manager of other projects: the tab is there, the report is not, and its project is not found.
      await signInAs(page, 'Site user');
      await page.goto('/notifications/data-issues?status=all');
      await expect(tabs.getByRole('link', { name: 'Data issue reports, no unread' })).toBeVisible();
      await expect(page.getByText('No data issue reports')).toBeVisible();
      await expect(row).toHaveCount(0);
      await expect(bell).toHaveAccessibleName(/, no unread data issue reports$/);
      await page.goto(`/notifications/data-issues?project=${PROJECT_01}`);
      await expect(
        page.getByRole('heading', { level: 1, name: 'Project not found' }),
      ).toBeVisible();
      const theirs = await request.get(`${apiOrigin}${UNREAD}`, {
        headers: await headersOf(request, 'site_user'),
      });
      expect(((await theirs.json()) as { items: unknown[] }).items).toEqual([]);
    });
  });
}
