import { fileURLToPath } from 'node:url';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { loadEnv } from 'vite';
import { ASSET_ICON_KEYS } from '../src/components/map/icons';
import { pinDataUri, projectPinDataUri } from '../src/components/map/arcgis/pinSvg';
import { SAMPLE_PROJECTS } from '../src/test/sampleProjects';
import { expectBasemapLoaded, expectCameraInUae, expectPinCount } from './basemap';
import { mockPortfolioApi, mockProjectApi } from './mockApi';
import {
  expectPinColours,
  expectPinsOnScreen,
  expectedPinLooks,
  expectedProjectLooks,
  readPinPoints,
  useStandInBasemap,
  type PinPoint,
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

  // The list is the way to every project even without a map: a row opens the card (on a phone the
  // Map tab shows it, over the "no key" panel), and "Open project" goes to the project page.
  for (const [name, viewport] of Object.entries(viewports)) {
    test(`a project row opens the card and "Open project" opens the project at ${name}`, async ({
      page,
    }) => {
      await page.setViewportSize(viewport);
      await page.goto('/');
      if (viewport.width < 768) await page.getByRole('tab', { name: 'List' }).click();
      const row = page.getByRole('button', { name: /Sample project 04/ });
      await row.click();
      const card = page.getByRole('region', { name: 'Selected project' });
      await expect(card.getByRole('heading', { name: 'Sample project 04' })).toBeVisible();
      await expect(card).toBeFocused();
      await expectCardFits(page, card);
      // Esc closes it and focus goes back where the pick came from (the row, on the List tab).
      await page.keyboard.press('Escape');
      await expect(card).toHaveCount(0);
      await expect(row).toBeFocused();
      await row.click();
      await card.getByRole('link', { name: 'Open project' }).click();
      await expect(page).toHaveURL(`/projects/${SAMPLE_PROJECTS[3]!.id}`);
      await expect(
        page.getByRole('heading', { level: 1, name: 'Sample project 04' }),
      ).toBeVisible();
    });
  }
});

/** The card is inside the screen, causes no sideways scroll, and its buttons are 44 px targets. */
async function expectCardFits(page: Page, card: Locator) {
  const box = (await card.boundingBox())!;
  const size = page.viewportSize()!;
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(size.width);
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow).toBeLessThanOrEqual(0);
  for (const target of [
    card.getByRole('button', { name: 'Close project card' }),
    card.getByRole('link', { name: 'Open project' }),
  ]) {
    const t = (await target.boundingBox())!;
    expect(t.width).toBeGreaterThanOrEqual(44);
    expect(t.height).toBeGreaterThanOrEqual(44);
  }
}

const PROJECTS = SAMPLE_PROJECTS.length;
const UNKNOWN_PROJECT = SAMPLE_PROJECTS.find((p) => p.state === 'unknown')!;

/**
 * The markers drawn alone (not in a cluster) that pass `where`, once the adapter has reported
 * which are. On a phone the whole UAE is a few clusters, so when there is none this zooms in one
 * level with the map's own zoom button and looks again (up to three times).
 */
async function zoomUntilAlone(
  map: Locator,
  where: (p: PinPoint) => boolean = () => true,
): Promise<PinPoint[]> {
  for (let step = 0; ; step++) {
    let alone: PinPoint[] = [];
    const found = await expect
      .poll(
        async () => {
          const points = await readPinPoints(map);
          if (points.length === 0 || points.some((p) => p.single === undefined)) return 'drawing';
          alone = points.filter((p) => p.single && where(p));
          return alone.length > 0 ? 'found' : 'none';
        },
        { timeout: 20_000 },
      )
      .toBe('found')
      .then(
        () => true,
        () => false,
      );
    if (found) return alone;
    if (step === 3) throw new Error('no project marker is drawn alone, even zoomed in');
    await map
      .locator('.esri-ui [title="Zoom in"], .esri-ui [aria-label="Zoom in"]')
      .first()
      .click();
  }
}

/**
 * The portfolio map in every mode: one view, basemap loaded, camera in the UAE, all ten projects
 * drawn (clusters included) and, in 2D and satellite, every marker drawn alone (not in a cluster)
 * in its state colour with the site glyph, unknown hollow. `requireUnknown` also asks for the
 * hollow unknown marker to be among them (it is alone on a wide map; on a phone the whole country
 * is a few clusters, so that is not promised).
 */
async function checkPortfolioModes(
  page: Page,
  name: string,
  viewport: { width: number; height: number },
  { shots, requireUnknown }: { shots?: string; requireUnknown: boolean },
) {
  await page.setViewportSize(viewport);
  await page.goto('/');
  const map = page.getByRole('region', { name: 'Project map' });
  const onPhone = viewport.width < 768;
  // On a phone the list and the map are separate tabs (docs/11): count the list, then go back.
  if (onPhone) await page.getByRole('tab', { name: 'List' }).click();
  await expect(page.getByRole('list', { name: 'Projects' }).getByRole('listitem')).toHaveCount(
    PROJECTS,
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
    // Generous waits: CI and headless Chromium render WebGL in software, so a new view (3D above
    // all) can take tens of seconds to appear and draw.
    await expect(surface).toHaveCount(1, { timeout: 60_000 }); // the old view was destroyed
    await expect(surface).toBeVisible({ timeout: 60_000 });
    await expectBasemapLoaded(map); // a blank map (refused basemap) must fail here
    await expectCameraInUae(map); // 3D must not stay on the globe seen from space
    await expectPinCount(map, PROJECTS); // the 10 sample projects, clusters included
    // 3D draws the same symbols (ADR 0008) but its ground height moves them off the toScreen
    // point, so 3D checks the count only.
    if (mode !== '3d') {
      await zoomUntilAlone(map);
      await expectPinColours(page, map, expectedProjectLooks(), {
        aloneOnly: true,
        require: requireUnknown ? [UNKNOWN_PROJECT.id] : [],
      });
    }
    await expectWidgetsClear(page, map);
    if (shots) {
      await page.waitForTimeout(5000); // let basemap tiles, elevation and the marker icons draw
      await page.screenshot({ path: `e2e/screenshots/${shots}-${mode}-${name}.png` });
    }
  }
}

/**
 * Clicks a lone project marker on the 2D map: the card opens with the project's name, code, state
 * text and place, takes focus and fits the screen; the marker is centred, ringed and still in its
 * state colour; the URL has `?project=`; "Open project" opens the project page.
 */
async function checkMarkerClick(
  page: Page,
  viewport: { width: number; height: number },
  key: string,
  shot?: string,
) {
  await page.setViewportSize(viewport);
  await page.goto('/');
  const map = page.getByRole('region', { name: 'Project map' });
  await expectBasemapLoaded(map);
  await expectPinCount(map, PROJECTS);
  const box = (await map.locator('[data-basemap-status]').boundingBox())!;
  // A marker drawn alone, clear of the mode switch (top-left) and the zoom buttons (top-right), so
  // the click lands on the marker itself. Prefer one with a code, so the card shows one.
  const clickable = (p: PinPoint) =>
    p.y > 90 && p.y < box.height - 40 && p.x > 40 && p.x < box.width - 80;
  const alone = await zoomUntilAlone(map, clickable);
  const target =
    alone.find((p) => SAMPLE_PROJECTS.find((s) => s.id === p.id)?.code != null) ?? alone[0]!;
  const project = SAMPLE_PROJECTS.find((p) => p.id === target.id)!;
  await page.mouse.click(box.x + target.x, box.y + target.y);

  const card = page.getByRole('region', { name: 'Selected project' });
  await expect(card.getByRole('heading', { name: project.name })).toBeVisible();
  await expect(card).toBeFocused();
  await expect(card).toContainText(`Code ${project.code ?? '—'}`);
  const place = [project.district, project.emirate].filter(Boolean).join(', ') || '—';
  await expect(card).toContainText(place);
  await expect(page).toHaveURL(new RegExp(`[?&]project=${project.id}`));
  await expectCardFits(page, card);
  // The camera centres on it; it is ringed and keeps its colour and glyph.
  await expectPinColours(page, map, expectedProjectLooks(), {
    aloneOnly: true,
    avoid: [card],
    require: [project.id],
  });
  if (shot) {
    await page.waitForTimeout(3000);
    await page.screenshot({ path: `e2e/screenshots/${shot}.png` });
  }
  await mockProjectApi(page, key, project.id);
  await card.getByRole('link', { name: 'Open project' }).click();
  await expect(page).toHaveURL(`/projects/${project.id}`);
  await expect(page.getByRole('heading', { level: 1, name: project.name })).toBeVisible();
}

/**
 * Picks a project from the list at desktop size: its row is pressed, its marker ringed and its
 * neighbour drawn in its own colour, the card opens; Esc closes it and focus returns to the row.
 */
async function checkListPick(page: Page) {
  await page.setViewportSize(viewports.xl);
  await page.goto('/');
  const map = page.getByRole('region', { name: 'Project map' });
  await expectBasemapLoaded(map);
  await expectPinCount(map, PROJECTS);
  const p04 = SAMPLE_PROJECTS[3]!;
  const row = page.getByRole('button', { name: new RegExp(p04.name) });
  await row.click();
  await expect(row).toHaveAttribute('aria-pressed', 'true');
  const card = page.getByRole('region', { name: 'Selected project' });
  await expect(card.getByRole('heading', { name: p04.name })).toBeVisible();
  // The picked marker is ringed; its neighbours on screen (if any) keep their own colours.
  await expectPinColours(page, map, expectedProjectLooks(), {
    aloneOnly: true,
    avoid: [card],
    require: [p04.id],
  });
  await page.keyboard.press('Escape');
  await expect(card).toHaveCount(0);
  await expect(row).toBeFocused();
  await expect(row).toHaveAttribute('aria-pressed', 'false');
  await expect(page).toHaveURL(/\/$/);
}

// No key needed: the real SDK over the blank stand-in basemap (e2e/pins.ts), as for the site map.
test.describe('portfolio project markers with a stand-in basemap (no key needed)', () => {
  test.skip(hasKey, 'the real-key describe below runs the same checks over the real basemap');
  test.use({ serviceWorkers: 'block' });
  test.slow();
  test.beforeEach(async ({ page }) => {
    await useStandInBasemap(page);
    await mockPortfolioApi(page, 'stand-in-not-a-key');
  });

  for (const [name, viewport] of Object.entries(viewports)) {
    test(`project markers show the state colour and site glyph in 2D, satellite and 3D at ${name}`, async ({
      page,
    }) => {
      await checkPortfolioModes(page, name, viewport, {
        requireUnknown: name === 'xl',
        ...(process.env['E2E_SHOTS'] ? { shots: 'portfolio-stand-in' } : {}),
      });
    });

    test(`clicking a project marker opens its card and "Open project" at ${name}`, async ({
      page,
    }) => {
      await checkMarkerClick(
        page,
        viewport,
        'stand-in-not-a-key',
        process.env['E2E_SHOTS'] ? `portfolio-stand-in-card-${name}` : undefined,
      );
    });
  }

  test('picking a project from the list rings its marker; Esc closes the card', async ({
    page,
  }) => {
    await checkListPick(page);
  });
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
      await checkPortfolioModes(page, name, viewport, {
        shots: 'map',
        requireUnknown: name === 'xl',
      });
    });

    test(`clicking a project marker opens its card and "Open project" at ${name}`, async ({
      page,
    }) => {
      await checkMarkerClick(page, viewport, apiKey, `map-card-${name}`);
    });
  }

  test('a keyboard user can pick a project from the list', async ({ page }) => {
    await checkListPick(page);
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
  test('every pin and project marker data URI decodes as a 32 x 32 image in Chromium', async ({
    page,
  }) => {
    await page.goto('/nope');
    const colours = { color: '#157a6e', contrast: '#f4f7f7', selectedColor: '#122023' };
    const variants = [false, true].flatMap((hollow) =>
      [false, true].map((selected) => ({ ...colours, hollow, selected })),
    );
    const uris = [
      ...ASSET_ICON_KEYS.flatMap((icon) => variants.map((v) => pinDataUri({ icon, ...v }))),
      ...variants.map((v) => projectPinDataUri(v)),
    ];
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
