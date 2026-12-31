import { mkdirSync } from 'node:fs';
import process from 'node:process';
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { settle } from '../e2e/settle';
import { mockDeviceCard } from '../src/test/equipment';
import {
  createEventsFake,
  EVENT_ASSETS,
  EVENT_PROJECT_A,
  type EventsFake,
} from '../src/test/events';
import { configBody } from '../src/test/handlers';
import { mockAssets, mockEnergySummary, mockEquipmentSummary } from '../src/test/projectLive';
import { SAMPLE_PROJECTS, summarize } from '../src/test/sampleProjects';

// D21-04c to D21-04e in a real browser, with the dev sign-in picker (VITE_AUTH_MODE=dev) and the API
// answered by page.route from the same fakes as the component tests (the events fake follows the
// planned D21-04a/04b contract), so no API or PostgreSQL is needed. The real-API variant is
// e2e-api/notifications.spec.ts (skipped until the API branch merges).
// Run: `E2E_PORT=<free port> pnpm --filter @nexus/web test:e2e:nav`; NOTIFICATION_SHOTS=<dir> saves screenshots.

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
  'cctv.view',
  'media.read',
  'bim.view',
];
const VIEWER = ['portfolio.read', 'project.read', 'asset.read'];
const SETS: Record<string, { name: string; permissions: string[] }> = {
  admin: { name: 'Demo Admin', permissions: ADMIN },
  viewer: { name: 'Demo Viewer', permissions: VIEWER },
};

// A cold Vite dev server compiles each lazy chunk on first use; 30 s was not enough for the first page.
test.describe.configure({ timeout: 90_000 });

const shots = process.env['NOTIFICATION_SHOTS'];
if (shots) mkdirSync(shots, { recursive: true });

/** Every call the screens make; anything else is 404. Returns the events requests seen. */
async function mockApi(page: Page, fake: EventsFake) {
  const eventsSeen: string[] = [];
  await page.route('**/v1/**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname;
    const json = (body: unknown, status = 200) =>
      route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    const user = (request.headers()['authorization'] ?? '').replace('Bearer token-for-', '');
    if (path.endsWith('/dev/token')) {
      const { user: key } = request.postDataJSON() as { user: string };
      return json({
        tokenType: 'Bearer',
        accessToken: `token-for-${key}`,
        expiresIn: 3600,
        user: { key, name: SETS[key]?.name },
      });
    }
    if (path === '/v1/me') {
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
    if (path === '/v1/config') return json(configBody(''));
    if (path.includes('/events')) {
      eventsSeen.push(path);
      // The API refuses a caller without events.read (403); the viewer must never get here.
      const response = SETS[user]?.permissions.includes('events.read')
        ? fake.handle({
            method: request.method(),
            path,
            query: Object.fromEntries(url.searchParams),
            ...(request.method() === 'POST' ? { body: request.postDataJSON() } : {}),
          })
        : { status: 403, body: { title: 'Forbidden', status: 403 } };
      return json(response.body, response.status);
    }
    if (path === '/v1/projects/summary') return json(summarize(SAMPLE_PROJECTS));
    if (path === '/v1/projects') return json({ items: SAMPLE_PROJECTS, nextCursor: null });
    const project = /^\/v1\/projects\/([^/]+)(\/.*)?$/.exec(path);
    if (project) {
      const [, id, rest] = project;
      const found = SAMPLE_PROJECTS.find((p) => p.id === id);
      if (!found) return json({ title: 'Not Found', status: 404 }, 404);
      if (rest === '/assets') return json({ items: mockAssets(id!), nextCursor: null });
      if (rest === '/equipment/summary') return json(mockEquipmentSummary(id!));
      if (rest === '/energy/summary') return json(mockEnergySummary(id!));
      if (!rest)
        return json({
          ...found,
          address: null,
          timezone: 'Asia/Dubai',
          boundary: null,
          clientName: null,
          consultantName: null,
          managerName: null,
          updatedAt: new Date().toISOString(),
        });
    }
    const asset = /^\/v1\/assets\/([^/]+)$/.exec(path);
    if (asset) {
      for (const p of SAMPLE_PROJECTS) {
        const found = mockAssets(p.id).find((a) => a.id === asset[1]);
        if (found) return json(mockDeviceCard(p.id, found));
      }
    }
    return json({ title: 'Not Found', status: 404 }, 404);
  });
  return eventsSeen;
}

async function signInAs(page: Page, label: string) {
  await page.getByRole('banner').getByRole('button', { name: 'User menu' }).click();
  await page.getByRole('menuitem', { name: `Sign in as ${label}` }).click();
}

async function checkPage(page: Page) {
  // No sideways scroll of the page itself.
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
    true,
  );
  // Every button and link in the main area is at least 44 px high.
  // Asked again for a moment: a button that React takes away while it is measured ("Clear filters") is 0 px high.
  await expect(async () => {
    const small = await page
      .locator('main button:visible, main a:visible, main select:visible')
      .evaluateAll((elements) =>
        elements
          .map((el) => ({ text: el.textContent?.trim(), h: el.getBoundingClientRect().height }))
          .filter((e) => e.h < 44),
      );
    expect(small).toEqual([]);
  }).toPass({ timeout: 5000 });
  // Motion is on in this suite: let every fade and slide end before axe measures contrast.
  await settle(page);
  const axe = await new AxeBuilder({ page }).include('main').analyze();
  expect(axe.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target).join(', ')}`)).toEqual(
    [],
  );
}

const viewports = {
  '1440': { width: 1440, height: 900 },
  '390': { width: 390, height: 844 },
} as const;

for (const [name, viewport] of Object.entries(viewports)) {
  test.describe(`notifications at ${name}`, () => {
    test.use({ viewport });

    test('the bell opens the list; filters, mark read and mark all read', async ({ page }) => {
      const fake = createEventsFake();
      await mockApi(page, fake);
      await page.goto('/');
      await signInAs(page, 'Admin');

      const bell = page.getByRole('banner').getByRole('link', { name: 'Notifications, 6 unread' });
      await expect(bell).toBeVisible();
      await bell.click();
      // Q101: with a count the bell opens the unread events of the whole unread window.
      await expect(page).toHaveURL(/\/notifications\?range=30d&unread=1$/);
      await expect(page.getByRole('heading', { level: 1, name: 'Notifications' })).toBeVisible();
      await expect(page.getByRole('checkbox', { name: 'Unread only' })).toBeChecked();
      await expect(page.getByRole('combobox', { name: 'Time' })).toHaveValue('30d');
      // Back to the default view (7 days, every event) for the rest of the flow.
      // A click, then the URL: the box is controlled by the URL, so it changes only after the navigation.
      await page.getByRole('checkbox', { name: 'Unread only' }).click();
      await expect(page).toHaveURL(/\/notifications\?range=30d$/);
      await page.getByRole('combobox', { name: 'Time' }).selectOption('7d');
      await expect(page).toHaveURL(/\/notifications$/);
      await expect(page.getByText('8 events shown, newest first.')).toBeVisible();
      await expect(page.getByText('Hidden for privacy').first()).toBeVisible();
      await checkPage(page);
      if (shots) await page.screenshot({ path: `${shots}/list-${name}.png`, fullPage: true });

      // Category filter: the options come from the data; the URL keeps it.
      await page.getByRole('combobox', { name: 'Category' }).selectOption('violation');
      await expect(page).toHaveURL(/category=violation/);
      await expect(page.getByText('3 events shown, newest first.')).toBeVisible();

      // Mark one read: the bell count drops by one.
      await page.getByRole('button', { name: 'Mark read' }).first().click();
      await expect(
        page.getByRole('banner').getByRole('link', { name: 'Notifications, 5 unread' }),
      ).toBeVisible();

      // With a category filter the button marks only the loaded events (security review L3).
      await page.getByRole('button', { name: 'Mark these read' }).click();
      await page
        .getByRole('alertdialog', { name: 'Mark these read?' })
        .getByRole('button', { name: 'Mark these read' })
        .click();
      await expect(page.getByText('Unread', { exact: true })).toHaveCount(0);
      await expect(
        page.getByRole('banner').getByRole('link', { name: /^Notifications, \d+ unread$/ }),
      ).toBeVisible();

      // Without a filter, over the bell's 30-day window (Q100: the default 7 days is "Mark these read"):
      // Mark all read, after the confirmation: the badge goes.
      await page.getByRole('combobox', { name: 'Category' }).selectOption('');
      await expect(page).toHaveURL(/\/notifications$/);
      await expect(page.getByRole('button', { name: 'Mark these read' })).toBeVisible();
      await page.getByRole('combobox', { name: 'Time' }).selectOption('30d');
      await expect(page).toHaveURL(/\/notifications\?range=30d$/);
      await expect(page.getByText('8 events shown, newest first.')).toBeVisible();
      await page.getByRole('button', { name: 'Mark all read' }).click();
      const dialog = page.getByRole('alertdialog', { name: 'Mark all read?' });
      await expect(dialog).toBeVisible();
      if (shots) await page.screenshot({ path: `${shots}/mark-all-${name}.png` });
      await dialog.getByRole('button', { name: 'Mark all read' }).click();
      await expect(
        page.getByRole('banner').getByRole('link', { name: 'Notifications', exact: true }),
      ).toBeVisible();
      await expect(page.getByText('Unread', { exact: true })).toHaveCount(0);
    });

    test('recent events on the device card and the project page', async ({ page }) => {
      const fake = createEventsFake();
      await mockApi(page, fake);
      await page.goto('/');
      await signInAs(page, 'Admin');
      await expect(
        page.getByRole('banner').getByRole('link', { name: /^Notifications/ }),
      ).toBeVisible();

      await page.goto(`/assets/${EVENT_ASSETS.generator.id}`);
      const panel = page.getByRole('region', { name: 'Recent DATOMS events' });
      await expect(panel.getByRole('article')).toHaveCount(3);
      await panel.scrollIntoViewIfNeeded();
      await checkPage(page);
      if (shots) await panel.screenshot({ path: `${shots}/device-card-${name}.png` });

      await page.goto(`/projects/${EVENT_PROJECT_A.id}`);
      if (name === '390') await page.getByRole('tab', { name: 'Boxes' }).click();
      const box = page.locator('section', {
        has: page.getByRole('heading', { name: 'Recent events' }),
      });
      await expect(box.getByRole('article')).toHaveCount(5);
      await box.scrollIntoViewIfNeeded();
      if (shots) await box.screenshot({ path: `${shots}/project-box-${name}.png` });
    });

    test('a viewer has no bell, no item, a not-found page and makes no events request', async ({
      page,
    }) => {
      const fake = createEventsFake();
      const seen = await mockApi(page, fake);
      await page.goto('/');
      await signInAs(page, 'Viewer');
      const nav = page.getByRole('navigation', { name: 'Main' });
      await expect(nav.getByRole('link', { name: 'Portfolio' })).toBeVisible();
      await expect(nav.getByRole('link', { name: 'Notifications' })).toHaveCount(0);
      await expect(
        page.getByRole('banner').getByRole('link', { name: /^Notifications/ }),
      ).toHaveCount(0);
      await page.goto('/notifications');
      await expect(page.getByRole('heading', { level: 1, name: 'Page not found' })).toBeVisible();
      await page.goto(`/assets/${EVENT_ASSETS.generator.id}`);
      await expect(page.getByRole('region', { name: 'Latest values' })).toBeVisible();
      await expect(page.getByRole('region', { name: 'Recent DATOMS events' })).toHaveCount(0);
      expect(seen).toEqual([]);
    });
  });
}
