import { mkdirSync } from 'node:fs';
import process from 'node:process';
import { expect, test, type Page } from '@playwright/test';

// The API is mocked with page.route (permission sets as the real seed returns them, db/schema.sql).
const ADMIN = [
  'portfolio.read',
  'project.read',
  'asset.read',
  'telemetry.history',
  'events.read',
  'explorer.use',
  'explorer.export',
  'admin.users.manage',
  'admin.projects.manage',
  'admin.integrations',
  'admin.settings',
  'audit.read',
  'data_issue.report',
  'data_issue.read',
  'data_issue.resolve',
  'cctv.view',
  'media.read',
  'bim.view',
];
const VIEWER = ['portfolio.read', 'project.read', 'asset.read', 'data_issue.report'];
const SETS: Record<string, { name: string; permissions: string[] }> = {
  admin: { name: 'Demo Admin', permissions: ADMIN },
  viewer: { name: 'Demo Viewer', permissions: VIEWER },
};

async function mockApi(page: Page) {
  await page.route('**/v1/**', async (route) => {
    const url = new URL(route.request().url());
    const json = (body: unknown, status = 200) =>
      route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    if (url.pathname.endsWith('/dev/token')) {
      const { user } = route.request().postDataJSON() as { user: string };
      return json({
        tokenType: 'Bearer',
        accessToken: `token-for-${user}`,
        expiresIn: 3600,
        user: { key: user, name: SETS[user]?.name },
      });
    }
    if (url.pathname.endsWith('/me')) {
      const user = (route.request().headers()['authorization'] ?? '').replace(
        'Bearer token-for-',
        '',
      );
      const set = SETS[user];
      if (!set) return json({ title: 'Unauthorized' }, 401);
      return json({
        id: '00000000-0000-4000-8000-000000000001',
        name: set.name,
        email: null,
        roles: [user],
        permissions: set.permissions,
        projectScope: { all: true, projectIds: [] },
      });
    }
    if (url.pathname.endsWith('/projects')) return json({ items: [], nextCursor: null });
    const reports = url.pathname.endsWith('/data-issues/unread-count');
    if (reports || url.pathname.endsWith('/events/unread-count')) {
      // Only a caller with the count's key asks (the bell); the viewer must never reach this.
      const user = (route.request().headers()['authorization'] ?? '').replace(
        'Bearer token-for-',
        '',
      );
      if (!SETS[user]?.permissions.includes(reports ? 'data_issue.read' : 'events.read'))
        return json({ title: 'Forbidden' }, 403);
      return json({ count: reports ? 1 : 3, capped: false, windowDays: 30 });
    }
    return json({ title: 'Not Found' }, 404);
  });
}

async function signInAs(page: Page, label: string) {
  await page.getByRole('banner').getByRole('button', { name: 'User menu' }).click();
  await page.getByRole('menuitem', { name: `Sign in as ${label}` }).click();
}

const shots = process.env['NAV_SHOTS'];
const viewports = {
  '1440': { width: 1440, height: 900 },
  '390': { width: 390, height: 844 },
} as const;

for (const [name, viewport] of Object.entries(viewports)) {
  test.describe(`at ${name}`, () => {
    test.use({ viewport });

    test(`admin sees the admin menu; viewer does not and gets 404 on a deep link`, async ({
      page,
    }) => {
      await mockApi(page);
      await page.goto('/');
      const nav = page.getByRole('navigation', { name: 'Main' });
      await expect(nav.getByRole('link', { name: 'Portfolio' })).toBeVisible();
      await expect(nav.getByRole('button', { name: 'Admin' })).toHaveCount(0);

      await signInAs(page, 'Admin');
      await expect(nav.getByRole('link', { name: 'Data explorer' })).toBeVisible();
      // ADR 0015 (D21-04c): the Notifications item and the bell, with events.read.
      const item = nav.getByRole('link', { name: 'Notifications' });
      await expect(item).toBeVisible();
      expect((await item.boundingBox())?.height).toBeGreaterThanOrEqual(44);
      // Q95 (DI-07): the unread reports have their own badge and words, never one sum.
      const bell = page.getByRole('banner').getByRole('link', {
        name: 'Notifications, 3 unread DATOMS events, 1 unread data issue report',
      });
      await expect(bell).toBeVisible();
      const bellBox = await bell.boundingBox();
      expect(bellBox?.height).toBeGreaterThanOrEqual(44);
      expect(bellBox?.width).toBeGreaterThanOrEqual(44);
      // The nav row fits, or scrolls inside itself: the page never scrolls sideways.
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
      ).toBe(true);
      const adminButton = nav.getByRole('button', { name: 'Admin' });
      await expect(adminButton).toBeVisible();
      expect((await adminButton.boundingBox())?.height).toBeGreaterThanOrEqual(44);
      await adminButton.focus();
      await page.keyboard.press('Enter');
      await expect(page.getByRole('menuitem')).toHaveText([
        'Users',
        'Projects',
        'Linking',
        'Integration health',
      ]);
      if (shots) {
        mkdirSync(shots, { recursive: true });
        await page.screenshot({ path: `${shots}/admin-${name}.png` });
      }
      await page.getByRole('menuitem', { name: 'Integration health' }).click();
      await expect(page).toHaveURL(/\/admin\/integrations$/);
      await expect(
        page.getByRole('heading', { level: 1, name: 'Integration health' }),
      ).toBeVisible();

      // Switch to the viewer: the admin menu goes and the same deep link is the not-found page.
      await signInAs(page, 'Viewer');
      await expect(page.getByRole('heading', { level: 1, name: 'Page not found' })).toBeVisible();
      await expect(nav.getByRole('button', { name: 'Admin' })).toHaveCount(0);
      await expect(nav.getByRole('link', { name: 'Data explorer' })).toHaveCount(0);
      await expect(nav.getByRole('link', { name: 'Notifications' })).toHaveCount(0);
      await expect(
        page.getByRole('banner').getByRole('link', { name: /^Notifications/ }),
      ).toHaveCount(0);
      await page.goto('/');
      await expect(nav.getByRole('link', { name: 'Portfolio' })).toBeVisible();
      if (shots) await page.screenshot({ path: `${shots}/viewer-${name}.png` });

      // A reload keeps the remembered demo user, and a deep link waits instead of flashing 404.
      await page.goto('/notifications');
      await expect(page.getByRole('heading', { level: 1, name: 'Page not found' })).toBeVisible();
      await page.goto('/admin/users');
      await expect(page.getByRole('heading', { level: 1, name: 'Page not found' })).toBeVisible();
    });
  });
}
