import { mkdirSync } from 'node:fs';
import process from 'node:process';
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { settle } from '../e2e/settle';
import { createReceivedFake, makeReceived, type ReceivedFake } from '../src/test/dataIssues';
import { createEventsFake } from '../src/test/events';
import { configBody } from '../src/test/handlers';
import { SAMPLE_PROJECTS, summarize } from '../src/test/sampleProjects';

// The "Data issue reports" tab (DI-06) and its badge on the bell (DI-07) in a real browser, with the dev sign-in picker and the API answered by
// page.route from the fakes of the component tests. The real-API variant is e2e-api/data-issues-received.spec.ts.
// Run: `E2E_PORT=<free port> pnpm --filter @nexus/web test:e2e:nav`; NOTIFICATION_SHOTS=<dir> saves screenshots.

const BASE = ['portfolio.read', 'project.read', 'asset.read'];
const SETS: Record<string, { name: string; permissions: string[] }> = {
  project_manager: {
    name: 'Demo Project manager',
    permissions: [
      ...BASE,
      'events.read',
      'data_issue.report',
      'data_issue.read',
      'data_issue.resolve',
    ],
  },
  site_user: {
    name: 'Demo Site user',
    permissions: [...BASE, 'events.read', 'data_issue.report'],
  },
  // Not a seeded set: somebody who receives reports and has no DATOMS events.
  leadership: { name: 'Demo Leadership', permissions: [...BASE, 'data_issue.read'] },
};

test.describe.configure({ timeout: 90_000 });

const shots = process.env['NOTIFICATION_SHOTS'];
if (shots) mkdirSync(shots, { recursive: true });

/** Returns the data issue requests seen. */
async function mockApi(page: Page, received: ReceivedFake, eventsCapped = false) {
  const events = createEventsFake();
  const seen: string[] = [];
  await page.route('**/v1/**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname;
    const method = request.method();
    const json = (body: unknown, status = 200) =>
      route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    const user = (request.headers()['authorization'] ?? '').replace('Bearer token-for-', '');
    const holds = (key: string) => SETS[user]?.permissions.includes(key) ?? false;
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
        id: 'f1000000-0000-4000-8000-000000000001',
        name: set.name,
        email: null,
        roles: [user],
        permissions: set.permissions,
        projectScope: { all: true, projectIds: [] },
      });
    }
    if (path === '/v1/config') return json(configBody(''));
    if (path.includes('/events')) {
      if (!holds('events.read')) return json({ status: 403 }, 403);
      if (eventsCapped && path.endsWith('/unread-count'))
        return json({ count: 100, capped: true, windowDays: 30 });
      const answer = events.handle({
        method,
        path,
        query: Object.fromEntries(url.searchParams),
        ...(method === 'POST' ? { body: request.postDataJSON() } : {}),
      });
      return json(answer.body, answer.status);
    }
    if (path.startsWith('/v1/data-issues')) {
      seen.push(path);
      if (!holds('data_issue.read')) return json({ status: 403 }, 403);
      const body = request.postData();
      const copy = new Request(url, { method, ...(body === null ? {} : { body }) });
      const answer = await (path.endsWith('/unread-count')
        ? received.unreadCount()
        : path.endsWith('/read')
          ? received.markRead(copy)
          : method === 'PATCH'
            ? received.patch(copy, path.split('/').at(-1)!)
            : received.list(copy));
      return json(await answer.json(), answer.status);
    }
    if (path === '/v1/projects/summary') return json(summarize(SAMPLE_PROJECTS));
    if (path === '/v1/projects') return json({ items: SAMPLE_PROJECTS, nextCursor: null });
    return json({ title: 'Not Found', status: 404 }, 404);
  });
  return seen;
}

async function signInAs(page: Page, label: string) {
  await page.getByRole('banner').getByRole('button', { name: 'User menu' }).click();
  await page.getByRole('menuitem', { name: `Sign in as ${label}` }).click();
}

/** No sideways scroll, 44 px targets and axe (contrast included) inside `root`. */
async function checkPage(page: Page, root = 'main') {
  // Motion is on in this suite: let every fade and slide end before anything is measured, and measure the
  // targets again until the layout has settled (a slow runner can catch a page between two layouts).
  await settle(page);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
    true,
  );
  await expect(async () => {
    const small = await page
      .locator(`${root} button:visible, ${root} a:visible, ${root} select:visible`)
      .evaluateAll((elements) =>
        elements
          .filter((el) => {
            const box = el.getBoundingClientRect();
            return box.height < 44 || box.width < 44;
          })
          .map((el) => el.outerHTML),
      );
    expect(small).toEqual([]);
  }).toPass({ timeout: 5000 });
  const axe = await new AxeBuilder({ page }).include(root).analyze();
  expect(axe.violations.map((v) => `${v.id}: ${v.nodes[0]?.html ?? ''}`)).toEqual([]);
}

const LONG = `<b>not bold</b> ${'W'.repeat(160)}\nالوقود صفر`;
const reports = () => [
  makeReceived(5, {
    description: LONG,
    asset: {
      id: 'a1000000-0000-4000-8000-000000000001',
      name: 'Generator 7 with a long name that has to wrap on a phone',
      externalId: '10442',
    },
    parameter: { key: 'fuel_lvl', displayName: 'Fuel level' },
    dataFrom: new Date(Date.now() - 600_000).toISOString(),
  }),
  makeReceived(90, { description: 'Second report' }),
  makeReceived(200, { description: 'Third report' }),
];

for (const run of [
  { name: '1440', width: 1440, height: 900, theme: 'light' },
  { name: '768', width: 768, height: 1024, theme: 'light' },
  { name: '390', width: 390, height: 844, theme: 'light' },
  { name: '390-dark', width: 390, height: 844, theme: 'dark' },
]) {
  test.describe(`data issue reports at ${run.name}`, () => {
    test.use({ viewport: { width: run.width, height: run.height } });
    test.beforeEach(({ page }) =>
      page.addInitScript((theme) => localStorage.setItem('nexus.theme', theme), run.theme),
    );

    test('from the nav to the tab; read, resolve and reopen by keyboard', async ({ page }) => {
      const fake = createReceivedFake({ reports: reports() });
      await mockApi(page, fake);
      await page.goto('/');
      await signInAs(page, 'Project manager');
      const nav = page.getByRole('navigation', { name: 'Main' });
      await nav.getByRole('link', { name: 'Notifications' }).click();
      await expect(page).toHaveURL(/\/notifications$/);
      const tabs = page.getByRole('navigation', { name: 'Notification lists' });
      const tab = tabs.getByRole('link', { name: 'Data issue reports, 3 unread' });
      await tab.focus();
      await page.keyboard.press('Enter');
      await expect(page).toHaveURL(/\/notifications\/data-issues$/);
      await expect(tab).toBeFocused();
      await expect(nav.getByRole('link', { name: 'Notifications' })).toHaveAttribute(
        'aria-current',
        'page',
      );
      const rows = page.getByRole('article');
      await expect(rows).toHaveCount(3);
      await expect(rows.first().locator('b')).toHaveCount(0);

      // A long text is cut to three lines until the report is opened.
      const long = rows.first().locator('[data-user-text]');
      const cut = await long.evaluate((el) => [el.clientHeight, el.scrollHeight] as const);
      expect(cut[0]).toBeLessThan(cut[1]);
      expect(cut[0]).toBeLessThanOrEqual(3 * 20 + 4);

      // Scrolling past marks nothing read.
      await rows.last().scrollIntoViewIfNeeded();
      expect(fake.marked).toEqual([]);
      await checkPage(page);
      if (shots)
        await page.screenshot({ path: `${shots}/reports-${run.name}.png`, fullPage: true });

      await rows.first().getByRole('button', { name: 'Details' }).click();
      await expect(tabs.getByRole('link', { name: 'Data issue reports, 2 unread' })).toBeVisible();
      expect(await long.evaluate((el) => el.clientHeight >= el.scrollHeight)).toBe(true);

      const second = rows.filter({ hasText: 'Second report' });
      await second.getByRole('button', { name: 'Mark resolved' }).focus();
      await page.keyboard.press('Enter');
      const dialog = page.getByRole('dialog', { name: 'Mark resolved' });
      await expect(dialog.getByRole('textbox', { name: 'Note (optional)' })).toBeFocused();
      await page.keyboard.type('Sensor replaced');
      await checkPage(page, '[role=dialog]');
      if (shots) await page.screenshot({ path: `${shots}/resolve-${run.name}.png` });
      await dialog.getByRole('button', { name: 'Mark resolved' }).click();
      await expect(dialog).toHaveCount(0);
      await expect(second).toContainText('Sensor replaced');
      const reopen = second.getByRole('button', { name: 'Reopen' });
      await expect(reopen).toBeFocused();
      await checkPage(page);
      if (shots)
        await page.screenshot({ path: `${shots}/resolved-${run.name}.png`, fullPage: true });

      await page.keyboard.press('Enter');
      const confirm = page.getByRole('alertdialog', { name: 'Reopen this report?' });
      await confirm.getByRole('button', { name: 'Reopen' }).click();
      await expect(confirm).toHaveCount(0);
      await expect(second.getByRole('button', { name: 'Mark resolved' })).toBeFocused();
    });

    test('the bell: two badges that fit, named in words, and its link', async ({ page }) => {
      // 130 reports: the API counts up to 100 and says "capped".
      const fake = createReceivedFake({
        reports: Array.from({ length: 130 }, (_, i) => makeReceived(i + 1)),
      });
      await mockApi(page, fake, true);
      await page.goto('/');
      await signInAs(page, 'Project manager');
      const banner = page.getByRole('banner');
      const bell = banner.getByRole('link', {
        name: 'Notifications, more than 99 unread DATOMS events, more than 99 unread data issue reports',
      });
      await expect(bell).toBeVisible();
      await expect(bell.locator('[data-badge]')).toHaveText(['99+', /^99\+/]);
      const box = (await bell.boundingBox())!;
      expect(box.height).toBeGreaterThanOrEqual(44);
      // Nothing in the header is pushed out, squeezed or covered, and the page does not scroll sideways.
      const header = await banner.evaluate((el) => ({
        scroll: el.scrollWidth - el.clientWidth,
        boxes: [...el.children]
          .map((child) => child.getBoundingClientRect())
          .filter((r) => r.width > 0)
          .map((r) => [r.left, r.right] as const),
      }));
      expect(header.scroll).toBeLessThanOrEqual(0);
      for (const [index, [left, right]] of header.boxes.entries()) {
        expect(right).toBeLessThanOrEqual(run.width);
        if (index > 0) expect(left).toBeGreaterThanOrEqual(header.boxes[index - 1]![1]);
      }
      await checkPage(page, 'header');
      if (shots) await banner.screenshot({ path: `${shots}/bell-${run.name}.png` });

      // Nobody's events: the bell opens the unread reports, the ones its badge counts.
      await signInAs(page, 'Leadership');
      const reportsBell = banner.getByRole('link', {
        name: 'Notifications, more than 99 unread data issue reports',
      });
      await reportsBell.click();
      await expect(page).toHaveURL(/\/notifications\/data-issues\?unread=1$/);
      await expect(page.getByRole('checkbox', { name: 'Unread only' })).toBeChecked();
      await page.getByRole('button', { name: 'Mark all read' }).click();
      await page
        .getByRole('alertdialog', { name: 'Mark all read?' })
        .getByRole('button', { name: 'Mark all read' })
        .click();
      // The badge follows the API's count.
      await expect(
        banner.getByRole('link', { name: 'Notifications, no unread data issue reports' }),
      ).toBeVisible();
      await expect(banner.locator('[data-badge]')).toHaveCount(0);
    });

    test('each person has the tabs of their own keys only', async ({ page }) => {
      const seen = await mockApi(page, createReceivedFake({ reports: reports() }));
      await page.goto('/');
      await signInAs(page, 'Site user');
      const item = page
        .getByRole('navigation', { name: 'Main' })
        .getByRole('link', { name: 'Notifications' });
      const tabs = page.getByRole('navigation', { name: 'Notification lists' }).getByRole('link');
      await item.click();
      await expect(tabs).toHaveText(['DATOMS events']);
      await page.goto('/notifications/data-issues');
      await expect(page.getByRole('heading', { level: 1, name: 'Page not found' })).toBeVisible();
      expect(seen).toEqual([]);

      // data_issue.read alone: the nav item opens the one tab there is.
      await signInAs(page, 'Leadership');
      await expect(item).toHaveAttribute('href', '/notifications/data-issues');
      await item.click();
      await expect(tabs).toHaveText([/^Data issue reports/]);
      await expect(page.getByRole('article')).toHaveCount(3);
      await expect(page.getByRole('button', { name: 'Mark resolved' })).toHaveCount(0);
    });
  });
}
