import { fileURLToPath } from 'node:url';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { loadEnv } from 'vite';
import { expectBasemapLoaded, expectCameraInUae, expectPinCount } from './basemap';
import { mockPortfolioApi, mockProjectApi } from './mockApi';

// The real-map specs need an ArcGIS key. This process reads ONLY ARCGIS_API_KEY (or the removed
// VITE_DEV_ARCGIS_API_KEY, so an old .env still works) from the git-ignored repo-root .env, by name,
// and hands it to the page through mockPortfolioApi. Traces and videos stay off
// (playwright.config.ts) because the SDK puts the key in tile URLs.
const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
const fileEnv = loadEnv('development', repoRoot, ['ARCGIS_', 'VITE_DEV_ARCGIS_']);
const apiKey = fileEnv['ARCGIS_API_KEY'] || fileEnv['VITE_DEV_ARCGIS_API_KEY'] || '';
const hasKey = apiKey !== '';

const SAMPLE_PROJECT = '00000000-0000-4000-8000-00000000e001';

const viewports = {
  xl: { width: 1440, height: 900 },
  sm: { width: 390, height: 844 },
} as const;

// The zoom (and in 3D the navigation and compass widgets) must not sit under the mode switch, and
// every ArcGIS button must be a 44 px touch target.
async function expectWidgetsClear(page: Page, map: Locator) {
  const modeBox = await page.getByRole('group', { name: 'Map mode' }).boundingBox();
  const buttons = map.locator('.esri-ui .esri-widget--button');
  const count = await buttons.count();
  expect(count).toBeGreaterThan(0);
  for (let i = 0; i < count; i++) {
    const box = await buttons.nth(i).boundingBox();
    if (!box || !modeBox) continue;
    expect(box.width).toBeGreaterThanOrEqual(44);
    expect(box.height).toBeGreaterThanOrEqual(44);
    const overlaps =
      box.x < modeBox.x + modeBox.width &&
      box.x + box.width > modeBox.x &&
      box.y < modeBox.y + modeBox.height &&
      box.y + box.height > modeBox.y;
    expect(overlaps, 'an ArcGIS widget overlaps the 2D/Satellite/3D switch').toBe(false);
  }
}

test.describe('lazy loading (no key needed)', () => {
  test('/nope (a non-map page) loads no ArcGIS code', async ({ page }) => {
    const urls: string[] = [];
    page.on('request', (r) => urls.push(r.url()));
    await page.goto('/nope');
    await expect(page.getByRole('heading', { name: 'Page not found' })).toBeVisible();
    await page.waitForLoadState('networkidle');
    expect(urls.filter((u) => /arcgis/i.test(u))).toEqual([]);
  });
});

test.describe('portfolio without a key (MSW mock)', () => {
  for (const [name, viewport] of Object.entries(viewports)) {
    test(`shows "Map key not configured" and still lists the 10 projects at ${name}`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      await page.goto('/');
      await expect(page.getByText('Map key not configured')).toBeVisible();
      // On a phone the list is its own tab (docs/11).
      const listTab = page.getByRole('tab', { name: 'List' });
      if (await listTab.isVisible()) await listTab.click();
      await expect(page.getByRole('list', { name: 'Projects' }).getByRole('listitem')).toHaveCount(
        10,
      );
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      );
      expect(overflow).toBeLessThanOrEqual(0);
    });
  }
});

// BLOCKED until an ArcGIS key exists (Q4, Q23): these need real basemap, elevation and 3D tiles.
test.describe('portfolio map with a real key', () => {
  test.skip(!hasKey, 'BLOCKED: no ArcGIS key (ARCGIS_API_KEY empty; open questions Q4, Q23)');
  test.use({ serviceWorkers: 'block' });
  test.beforeEach(async ({ page }) => {
    await mockPortfolioApi(page, apiKey);
  });

  for (const [name, viewport] of Object.entries(viewports)) {
    test(`UAE map switches 2D -> satellite -> 3D with one view at ${name}`, async ({ page }) => {
      await page.setViewportSize(viewport);
      await page.goto('/');
      const map = page.getByRole('region', { name: 'Project map' });
      // On a phone the list and the map are separate tabs (docs/11): count the list, then go back.
      const onPhone = viewport.width < 768;
      if (onPhone) await page.getByRole('tab', { name: 'List' }).click();
      await expect(page.getByRole('list', { name: 'Projects' }).getByRole('listitem')).toHaveCount(
        10,
      );
      if (onPhone) await page.getByRole('tab', { name: 'Map' }).click();

      const surface = map.locator('.esri-view-surface');
      for (const [mode, label] of [
        ['2d', '2D'],
        ['satellite', 'Satellite'],
        ['3d', '3D'],
      ] as const) {
        await page.getByRole('radio', { name: label }).check({ force: true });
        await expect(map).toHaveAttribute('data-map-mode', mode);
        // Generous waits: CI and headless Chromium render WebGL in software, so a new view (3D
        // above all) can take tens of seconds to appear and draw.
        await expect(surface).toHaveCount(1, { timeout: 60_000 }); // the old view was destroyed
        await expect(surface).toBeVisible({ timeout: 60_000 });
        await expectBasemapLoaded(map); // a blank map (refused basemap) must fail here
        await expectCameraInUae(map); // 3D must not stay on the globe seen from space
        await expectPinCount(map, 10); // the 10 sample projects, clusters included
        await expectWidgetsClear(page, map);
        await page.waitForTimeout(5000); // let basemap tiles and elevation draw
        await page.screenshot({ path: `e2e/screenshots/map-${mode}-${name}.png` });
      }
    });
  }

  test('a keyboard user can pick a project from the list', async ({ page }) => {
    await page.goto('/');
    await page.getByRole('button', { name: /Sample project 01/ }).click();
    await expect(page.getByText('Selected: Sample project 01')).toBeVisible();
  });
});

// BLOCKED until an ArcGIS key exists: the project site map with asset pins (S4-05) needs the real
// basemap, elevation and 3D tiles. The mock gives 7 assets, 6 with a position (one is "No position").
test.describe('project site map with a real key', () => {
  test.skip(!hasKey, 'BLOCKED: no ArcGIS key (ARCGIS_API_KEY empty; open questions Q4, Q23)');
  test.use({ serviceWorkers: 'block' });
  test.beforeEach(async ({ page }) => {
    await mockProjectApi(page, apiKey, SAMPLE_PROJECT);
  });

  for (const [name, viewport] of Object.entries(viewports)) {
    test(`site map shows the asset pins in 2D, satellite and 3D with one view at ${name}`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      await page.goto(`/projects/${SAMPLE_PROJECT}`);
      const map = page.getByRole('region', { name: 'Site map' });
      const onPhone = viewport.width < 768;
      // The list is the second thing to check: 7 assets, 6 of them with a pin.
      if (onPhone) await page.getByRole('tab', { name: 'List' }).click();
      await expect(
        page.getByRole('list', { name: 'Assets', exact: true }).getByRole('listitem'),
      ).toHaveCount(7);
      await expect(page.getByText('7 assets, 6 on the map')).toBeVisible();
      if (onPhone) await page.getByRole('tab', { name: 'Map' }).click();

      const surface = map.locator('.esri-view-surface');
      for (const [mode, label] of [
        ['2d', '2D'],
        ['satellite', 'Satellite'],
        ['3d', '3D'],
      ] as const) {
        await page.getByRole('radio', { name: label }).check({ force: true });
        await expect(map).toHaveAttribute('data-map-mode', mode);
        // Generous waits: software WebGL makes a new view (3D above all) take tens of seconds.
        await expect(surface).toHaveCount(1, { timeout: 60_000 }); // the old view was destroyed
        await expect(surface).toBeVisible({ timeout: 60_000 });
        await expectBasemapLoaded(map);
        await expectCameraInUae(map);
        await expectPinCount(map, 6); // one pin per asset with a position, clusters included
        await expectWidgetsClear(page, map);
        await page.waitForTimeout(5000); // let basemap tiles, elevation and the pin icons draw
        await page.screenshot({ path: `e2e/screenshots/project-map-${mode}-${name}.png` });
      }
    });
  }

  test('selecting an asset from the list opens its panel and keeps its pin', async ({ page }) => {
    await page.setViewportSize(viewports.xl);
    await page.goto(`/projects/${SAMPLE_PROJECT}`);
    const map = page.getByRole('region', { name: 'Site map' });
    await expectBasemapLoaded(map);
    await expectPinCount(map, 6);
    await page.getByRole('button', { name: /Diesel generator DG-01/ }).click();
    const panel = page.getByRole('region', { name: 'Selected asset' });
    await expect(panel.getByRole('heading', { name: 'Diesel generator DG-01' })).toBeVisible();
    await expectPinCount(map, 6);
    await page.waitForTimeout(3000);
    await page.screenshot({ path: 'e2e/screenshots/project-map-selected-xl.png' });
  });
});
