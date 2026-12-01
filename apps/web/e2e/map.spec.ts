import { fileURLToPath } from 'node:url';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { loadEnv } from 'vite';
import { ASSET_ICON_KEYS } from '../src/components/map/icons';
import { pinDataUri } from '../src/components/map/arcgis/pinSvg';
import { expectBasemapLoaded, expectCameraInUae, expectPinCount } from './basemap';
import { mockPortfolioApi, mockProjectApi } from './mockApi';
import {
  expectPinColours,
  expectPinsOnScreen,
  expectedPinLooks,
  readPinPoints,
  useStandInBasemap,
} from './pins';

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
  // Three views (3D above all) in one test: on a loaded machine with software WebGL this takes
  // longer than the default 90 s, so these tests get three times the budget.
  test.slow();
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

// The project site map (S4-05). The mock gives 7 assets, 6 with a position (one is "No position").
const PINS = 6;

/**
 * Opens the project page and checks every mode: one view, basemap loaded, camera in the UAE, all
 * six pins reported, every pin fully inside the map, and (2D, satellite) every pin drawn in its
 * DATOMS status colour with unknown hollow. `shots` names the screenshots, or skips them.
 */
async function checkSiteMapModes(
  page: Page,
  name: string,
  viewport: { width: number; height: number },
  shots?: string,
) {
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

  const looks = expectedPinLooks(SAMPLE_PROJECT);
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
    await expectPinCount(map, PINS); // one pin per asset with a position, clusters included
    await expectPinsOnScreen(map, PINS); // and the camera frames all of them
    // The pixels: status colour, hollow unknown. 3D draws the same symbols (ADR 0008), but its
    // ground height moves them a little from the toScreen point, so 3D checks the frame only.
    if (mode !== '3d') await expectPinColours(page, map, looks);
    await expectWidgetsClear(page, map);
    if (shots) {
      await page.waitForTimeout(5000); // let basemap tiles, elevation and the pin icons draw
      await page.screenshot({ path: `e2e/screenshots/${shots}-${mode}-${name}.png` });
    }
  }
}

/**
 * Selects an asset from the list at desktop size: its panel opens, its pin is on screen, near the
 * middle of the map and ringed, and the camera keeps the site around it (most pins still in view).
 */
async function checkSelection(page: Page, shot?: string) {
  await page.setViewportSize(viewports.xl);
  await page.goto(`/projects/${SAMPLE_PROJECT}`);
  const map = page.getByRole('region', { name: 'Site map' });
  await expectBasemapLoaded(map);
  await expectPinCount(map, PINS);
  await expectPinsOnScreen(map, PINS);
  await page.getByRole('button', { name: /Diesel generator DG-01/ }).click();
  const panel = page.getByRole('region', { name: 'Selected asset' });
  await expect(panel.getByRole('heading', { name: 'Diesel generator DG-01' })).toBeVisible();
  await expectPinCount(map, PINS);

  const box = (await map.locator('[data-basemap-status]').boundingBox())!;
  await expect
    .poll(
      async () => {
        const points = await readPinPoints(map);
        const selected = points.filter((p) => p.selected);
        if (selected.length !== 1) return `${selected.length} selected pins`;
        const s = selected[0]!;
        if (Math.abs(s.x - box.width / 2) > box.width / 4) return `not centred: x ${s.x}`;
        if (Math.abs(s.y - box.height / 2) > box.height / 4) return `not centred: y ${s.y}`;
        // The site context stays: most of the other pins are still on the map.
        const inView = points.filter(
          (p) => p.x >= 0 && p.y >= 0 && p.x <= box.width && p.y <= box.height,
        );
        if (inView.length < 4) return `only ${inView.length} pins left in view`;
        return 'ok';
      },
      { timeout: 30_000, message: 'the selected pin is centred and its neighbours stay in view' },
    )
    .toBe('ok');
  await expectPinColours(page, map, expectedPinLooks(SAMPLE_PROJECT));
  if (shot) {
    await page.waitForTimeout(3000);
    await page.screenshot({ path: `e2e/screenshots/${shot}.png` });
  }
}

test.describe('asset pin pictures (no key needed)', () => {
  test('every pin data URI decodes as a 32 x 32 image in Chromium', async ({ page }) => {
    await page.goto('/nope');
    const uris = ASSET_ICON_KEYS.flatMap((icon) =>
      [false, true].flatMap((hollow) =>
        [false, true].map((selected) =>
          pinDataUri({
            icon,
            color: '#157a6e',
            contrast: '#f4f7f7',
            selectedColor: '#122023',
            hollow,
            selected,
          }),
        ),
      ),
    );
    const sizes = await page.evaluate(
      (list) =>
        Promise.all(
          list.map(async (src) => {
            const img = new Image();
            img.src = src;
            try {
              await img.decode();
              return `${img.naturalWidth}x${img.naturalHeight}`;
            } catch {
              return 'failed';
            }
          }),
        ),
      uris,
    );
    expect(sizes).toEqual(uris.map(() => '32x32'));
  });
});

// No key needed: the real SDK and real views over a blank stand-in basemap (e2e/pins.ts), so the
// pin symbols, the camera fit and the selection are checked on every run, not only with a key.
test.describe('project site map pins with a stand-in basemap (no key needed)', () => {
  test.skip(hasKey, 'the real-key describe below runs the same checks over the real basemap');
  test.use({ serviceWorkers: 'block' });
  // Three views (3D above all) in one test: on a loaded machine with software WebGL this takes
  // longer than the default 90 s, so these tests get three times the budget.
  test.slow();
  test.beforeEach(async ({ page }) => {
    await useStandInBasemap(page);
    await mockProjectApi(page, 'stand-in-not-a-key', SAMPLE_PROJECT);
  });

  for (const [name, viewport] of Object.entries(viewports)) {
    test(`pins are framed and drawn in their status colours in 2D, satellite and 3D at ${name}`, async ({
      page,
    }) => {
      await checkSiteMapModes(page, name, viewport);
    });
  }

  test('selecting an asset centres its ringed pin and keeps the site in view', async ({ page }) => {
    await checkSelection(page);
  });
});

// BLOCKED until an ArcGIS key exists: the same checks over the real basemap, elevation and 3D tiles.
test.describe('project site map with a real key', () => {
  test.skip(!hasKey, 'BLOCKED: no ArcGIS key (ARCGIS_API_KEY empty; open questions Q4, Q23)');
  test.use({ serviceWorkers: 'block' });
  // Three views (3D above all) in one test: on a loaded machine with software WebGL this takes
  // longer than the default 90 s, so these tests get three times the budget.
  test.slow();
  test.beforeEach(async ({ page }) => {
    await mockProjectApi(page, apiKey, SAMPLE_PROJECT);
  });

  for (const [name, viewport] of Object.entries(viewports)) {
    test(`site map shows the asset pins in 2D, satellite and 3D with one view at ${name}`, async ({
      page,
    }) => {
      await checkSiteMapModes(page, name, viewport, 'project-map');
    });
  }

  test('selecting an asset from the list opens its panel and keeps its pin', async ({ page }) => {
    await checkSelection(page, 'project-map-selected-xl');
  });
});
