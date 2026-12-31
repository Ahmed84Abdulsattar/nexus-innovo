import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { settle } from '../e2e/settle';
import { mockDeviceCard, mockEquipment } from '../src/test/equipment';
import { configBody } from '../src/test/handlers';
import { mockAssets, mockEnergySummary, mockEquipmentSummary } from '../src/test/projectLive';
import { SAMPLE_PROJECTS, summarize } from '../src/test/sampleProjects';

// The screen gaps closed on 2026-12-16 (S4-07b, S4-06b, S1-05b, S3-07b, S2-04b) in a real browser, with the
// API answered by page.route and no map key, so no ArcGIS, no API and no database.
test.describe.configure({ timeout: 180_000 });
test.use({ serviceWorkers: 'block' });

const PROJECT = SAMPLE_PROJECTS[0]!;
const asset = (name: string) => mockAssets(PROJECT.id).find((a) => a.name === name)!;
const CRANE = asset('Tower crane TC-01');
const DG = asset('Diesel generator DG-01');
const ALL = ['portfolio.read', 'project.read', 'asset.read', 'telemetry.history'];
const ADMIN = [...ALL, 'admin.users.manage', 'admin.projects.manage', 'admin.integrations'];

/** The API: `state.value` is what every asset's first value reads now; `state.fail` makes the live reads fail. */
async function mockApi(page: Page, permissions: string[]) {
  const state = { value: 11, fail: false, asked: [] as string[] };
  await page.route('**/v1/**', async (route) => {
    const url = new URL(route.request().url());
    const path = url.pathname;
    const json = (body: unknown, status = 200) => route.fulfill({ status, json: body });
    if (path === '/v1/dev/token') {
      return json({
        tokenType: 'Bearer',
        accessToken: 'mock',
        expiresIn: 3600,
        user: { key: 'admin', name: 'Demo Admin' },
      });
    }
    if (path === '/v1/me') {
      if (!route.request().headers()['authorization']) return json({ title: 'Unauthorized' }, 401);
      return json({
        id: 'f1000000-0000-4000-8000-000000000001',
        name: 'Demo Admin',
        email: null,
        roles: ['admin'],
        permissions,
        projectScope: { all: true, projectIds: [] },
      });
    }
    state.asked.push(`${path}${url.search}`);
    if (path === '/v1/config') return json(configBody(''));
    if (path === '/v1/projects/summary') return json(summarize(SAMPLE_PROJECTS));
    if (path === '/v1/projects') {
      const q = (url.searchParams.get('q') ?? '').toLowerCase();
      const items = SAMPLE_PROJECTS.filter((p) => p.name.toLowerCase().includes(q));
      return json({ items, nextCursor: null });
    }
    const found = mockAssets(PROJECT.id).find((a) => path === `/v1/assets/${a.id}`);
    const base = `/v1/projects/${PROJECT.id}`;
    if (state.fail && (found || path === `${base}/equipment`)) {
      return json({ title: 'Error', status: 500, correlationId: 'mock' }, 500);
    }
    if (found) {
      const card = mockDeviceCard(PROJECT.id, found);
      const first = card.latest.values[0]!;
      card.latest.values = [
        { ...first, key: 'probe', displayName: 'Probe load', unit: 'kW', value: state.value },
        // As many values as a real generator reports, so the panel's own scrolling is checked.
        ...Array.from({ length: 40 }, (_, i) => ({ ...first, key: `k_${i}`, displayName: null })),
      ];
      return json(card);
    }
    if (path === `${base}/equipment/summary`) return json(mockEquipmentSummary(PROJECT.id));
    if (path === `${base}/energy/summary`) return json(mockEnergySummary(PROJECT.id));
    if (path === `${base}/assets`) {
      return json({ items: mockAssets(PROJECT.id), nextCursor: null });
    }
    if (path === `${base}/equipment`) {
      return json({ items: mockEquipment(PROJECT.id), nextCursor: null });
    }
    if (path === base) {
      return json({
        ...PROJECT,
        address: null,
        timezone: 'Asia/Dubai',
        boundary: null,
        clientName: 'Client A',
        consultantName: null,
        managerName: 'Person One',
        updatedAt: new Date().toISOString(),
      });
    }
    return json({ title: 'Not Found', status: 404 }, 404);
  });
  return state;
}

async function open(page: Page, path: string, permissions = ALL) {
  const state = await mockApi(page, permissions);
  await page.goto('/');
  await page.getByRole('banner').getByRole('button', { name: 'User menu' }).click();
  await page.getByRole('menuitem', { name: 'Sign in as Admin' }).click();
  await expect(page.getByRole('navigation', { name: 'Main' })).toBeVisible({ timeout: 60_000 });
  if (path !== '/') await page.goto(path);
  return state;
}

/** No sideways scroll, 44 px targets and axe (contrast included), in the light and the dark theme. */
async function check(page: Page, root: string) {
  for (const theme of ['light', 'dark']) {
    await page.evaluate((t) => (document.documentElement.dataset['theme'] = t), theme);
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      ),
    ).toBeLessThanOrEqual(0);
    // Motion is on in this suite: let every fade and slide end before axe measures contrast.
    await settle(page);
    const axe = await new AxeBuilder({ page }).include(root).analyze();
    expect(axe.violations.map((v) => `${theme} ${v.id}: ${v.nodes[0]?.html ?? ''}`)).toEqual([]);
  }
  // Measured again until the layout has settled (motion is on in this suite).
  await expect(async () => {
    const small = await page.locator(`${root} :is(button, a, input):visible`).evaluateAll((all) =>
      all
        .filter((el) => {
          const box = el.getBoundingClientRect();
          return box.height < 43.5 || box.width < 43.5;
        })
        .map((el) => el.outerHTML.slice(0, 200)),
    );
    expect(small).toEqual([]);
  }).toPass({ timeout: 5000 });
}

for (const [width, height] of [
  [1440, 900],
  [768, 1024],
  [390, 844],
] as const) {
  const phone = width < 768;

  test.describe(`at ${width} px`, () => {
    test.use({ viewport: { width, height } });

    test('side panel: a crane’s values and timeline, refreshed, kept on a failure', async ({
      page,
    }) => {
      await page.clock.install();
      const state = await open(page, `/projects/${PROJECT.id}?asset=${CRANE.id}`);
      const panel = phone
        ? page.getByRole('dialog', { name: CRANE.name })
        : page.getByRole('region', { name: 'Selected asset' });
      await expect(panel.getByText('11 kW')).toBeVisible({ timeout: 60_000 });
      await expect(panel.getByRole('toolbar', { name: /^Status timeline/ })).toBeVisible();
      await expect(panel.getByText('k_39')).toBeAttached();
      if (!phone) {
        const values = panel.getByRole('region', { name: `${CRANE.name} latest values` });
        expect((await values.boundingBox())!.height).toBeLessThanOrEqual(385);
      }
      await page.screenshot({ path: `e2e-nav/results/gaps-panel-${width}.png` });
      await check(page, phone ? '[role="dialog"]' : '[aria-label="Selected asset"]');

      const focused = panel.getByRole('link', { name: 'Open device card' });
      await focused.focus();
      state.value = 22;
      await page.clock.fastForward(60_000);
      await expect(panel.getByText('22 kW')).toBeVisible();
      await expect(focused).toBeFocused();
      state.fail = true;
      await page.clock.fastForward(60_000);
      await expect(panel.getByText(/Could not refresh; showing data as of/)).toBeVisible();
      await expect(panel.getByText('22 kW')).toBeVisible();
      await expect(focused).toBeFocused();
      await page.screenshot({ path: `e2e-nav/results/gaps-panel-failed-${width}.png` });
    });

    test('project page: the client, consultant and manager', async ({ page }) => {
      await open(page, `/projects/${PROJECT.id}`);
      const people = page.getByLabel('Project people');
      await expect(people).toContainText('Client: Client A', { timeout: 60_000 });
      await expect(people).toContainText('Consultant: —');
      await expect(people).toContainText('Project manager: Person One');
      await page.screenshot({ path: `e2e-nav/results/gaps-people-${width}.png` });
      await check(page, '[aria-label="Project people"]');
    });

    test('device card and equipment table refresh in place', async ({ page }) => {
      await page.clock.install();
      const state = await open(page, `/assets/${DG.id}`);
      await expect(page.getByText('11 kW')).toBeVisible({ timeout: 60_000 });
      await page.getByText('k_39').scrollIntoViewIfNeeded();
      const scroll = await page.evaluate(() => window.scrollY);
      expect(scroll).toBeGreaterThan(0);
      state.value = 22;
      await page.clock.fastForward(60_000);
      await expect(page.getByText('22 kW')).toBeAttached();
      expect(await page.evaluate(() => window.scrollY)).toBe(scroll);

      await page.goto(`/projects/${PROJECT.id}/equipment?sort=-name&q=crane`);
      await expect(page.getByRole('link', { name: CRANE.name })).toBeVisible({ timeout: 60_000 });
      const box = page.getByRole('searchbox', { name: /Search by name/ });
      await box.focus();
      const tableReads = () =>
        state.asked.filter((p) => p.startsWith(`/v1/projects/${PROJECT.id}/equipment?`)).length;
      const before = tableReads();
      await page.clock.fastForward(60_000);
      await expect.poll(tableReads).toBe(before + 1);
      await expect(box).toBeFocused();
      await expect(page).toHaveURL(/sort=-name&q=crane/);
      state.fail = true;
      await page.clock.fastForward(60_000);
      await expect(page.getByText(/Could not refresh; showing data as of/)).toBeVisible();
      await expect(page.getByRole('link', { name: CRANE.name })).toBeVisible();
      await check(page, 'main');
    });

    test('header search: opens the filtered portfolio from another page', async ({ page }) => {
      const state = await open(page, `/projects/${PROJECT.id}`);
      const header = page.getByRole('banner');
      const toggle = header.getByRole('button', { name: 'Search projects' });
      const box = header.getByRole('searchbox', { name: 'Search projects' });
      await expect(phone ? toggle : box).toBeVisible({ timeout: 60_000 });
      if (phone) {
        await expect(box).toBeHidden();
        await toggle.click();
        await expect(box).toBeFocused();
        await page.screenshot({ path: 'e2e-nav/results/gaps-search-390.png' });
        await check(page, 'header');
        await page.keyboard.press('Escape');
        await expect(box).toBeHidden();
        await expect(toggle).toBeFocused();
        await toggle.click();
        await box.fill('Sample project 02');
        await header.getByRole('button', { name: 'Search', exact: true }).click();
        await expect(box).toBeHidden();
      } else {
        await expect(toggle).toBeHidden();
        await check(page, 'header');
        await box.fill('Sample project 02');
        await box.press('Enter');
        await expect(box).toHaveValue('Sample project 02');
      }
      await expect(page).toHaveURL(/\/\?q=Sample\+project\+02$/);
      if (phone) await page.getByRole('tab', { name: 'List' }).click();
      await expect(page.locator('[data-project-id]')).toHaveCount(1);
      expect(state.asked.filter((p) => p.includes('q=Sample')).length).toBeGreaterThan(0);
      await page.screenshot({ path: `e2e-nav/results/gaps-portfolio-${width}.png` });
    });

    test('admin landing page: one entry per screen', async ({ page }) => {
      await open(page, '/admin', ADMIN);
      const list = page.getByRole('list', { name: 'Admin screens' });
      await expect(list.getByRole('link')).toHaveCount(4, { timeout: 60_000 });
      await expect(page.getByText(/placeholder|coming later/i)).toHaveCount(0);
      await page.screenshot({ path: `e2e-nav/results/gaps-admin-${width}.png` });
      await check(page, 'main');
      await page.goto('/admin/no-such-screen');
      await expect(page.getByRole('heading', { name: 'Page not found' })).toBeVisible();
    });
  });
}
