import { mkdirSync } from 'node:fs';
import process from 'node:process';
import { expect, test, type Page } from '@playwright/test';
import { withPerProjectAccess } from './access-mode';

// These tests are about project scope: they run with per-project access, the way back of ADR 0024 (access-mode.ts).
withPerProjectAccess();

// Portfolio list, summary, search and filters against the REAL local API and the seeded database
// (the ten fictional sample projects of db/seeds/dev-sample-projects.sql). No ArcGIS key is set in
// this run, so the map area says "Map key not configured"; the pins are checked through the
// "N on the map" count the list shows, which is the number of markers handed to the map.
// Needs PostgreSQL on localhost:5432 (docker compose up -d, or scripts/pg-local.ps1 start).
test.skip(process.env['E2E_DB_READY'] !== '1', 'Local PostgreSQL is not available.');

const shotsDir = process.env['E2E_SHOTS_DIR'];
if (shotsDir) mkdirSync(shotsDir, { recursive: true });
const shot = (page: Page, name: string) =>
  shotsDir ? page.screenshot({ path: `${shotsDir}/${name}.png`, fullPage: true }) : undefined;

async function signInAs(page: Page, who: 'Admin' | 'Viewer') {
  const header = page.getByRole('banner');
  await header.getByRole('button', { name: 'User menu' }).click();
  await page.getByRole('menuitem', { name: `Sign in as ${who}` }).click();
  // The name is hidden below lg (the header shows only the menu button), so check it is present.
  await expect(header.getByText(`Demo ${who}`)).toBeAttached();
}

const search = (page: Page) => page.getByLabel('Search projects by name or code');
const rows = (page: Page) => page.getByRole('list', { name: 'Projects' }).getByRole('listitem');

for (const viewport of [
  { name: '1440', width: 1440, height: 900 },
  { name: '390', width: 390, height: 844 },
]) {
  test.describe(`at ${viewport.name} px`, () => {
    test.use({ viewport: { width: viewport.width, height: viewport.height } });

    // On a phone the list is the "List" tab; on larger screens it is always visible.
    async function showList(page: Page) {
      const tab = page.getByRole('tab', { name: 'List' });
      if (await tab.isVisible()) await tab.click();
    }

    test('admin sees the 10 sample projects as rows and pins, filters, searches and reloads the same view', async ({
      page,
    }) => {
      await page.goto('/');
      await signInAs(page, 'Admin');
      // The map is the default tab on a phone, so check its state before opening the list.
      await expect(page.getByText('Map key not configured')).toBeVisible();
      await showList(page);

      await expect(rows(page)).toHaveCount(10);
      await expect(page.getByText('10 projects, 10 on the map')).toBeVisible();
      const tiles = page.getByRole('group', { name: 'Portfolio summary' });
      if (viewport.width < 768) {
        // Phones: the tiles are collapsed into one row; open it to read the tile.
        await expect(page.getByRole('button', { name: /projects.*districts.*types/ })).toHaveText(
          /10 projects/,
        );
        await page.getByRole('button', { name: /projects.*districts.*types/ }).click();
      }
      await expect(tiles.getByLabel('Projects')).toContainText('10');
      // Sample 10 has no code, type or district: dashes, never zeros.
      const tenth = rows(page).filter({ hasText: 'Sample project 10' });
      await expect(tenth).toContainText('Type: —');
      await shot(page, `portfolio-${viewport.name}-all`);

      // Filter by state: the chip, the rows and the pins agree, and the URL carries it.
      const active = page.getByRole('button', { name: /^Active/ });
      await active.click();
      await expect(active).toHaveAttribute('aria-pressed', 'true');
      await expect(page).toHaveURL(/[?&]state=active/);
      await expect(page.getByText(/^4 projects, 4 on the map$/)).toBeVisible();
      await expect(rows(page)).toHaveCount(4);

      // Search (debounced), on top of the filter.
      await search(page).fill('Sample project 02');
      await expect(page).toHaveURL(/q=Sample\+project\+02/);
      await expect(rows(page)).toHaveCount(1);
      await expect(rows(page).first()).toContainText('Sample project 02');
      await shot(page, `portfolio-${viewport.name}-filtered`);

      // The URL reproduces the view after a reload (the demo user is restored from the session).
      const url = page.url();
      await page.reload();
      await expect(page.getByRole('banner').getByText('Demo Admin')).toBeAttached();
      await showList(page);
      await expect(page).toHaveURL(url);
      await expect(search(page)).toHaveValue('Sample project 02');
      await expect(page.getByRole('button', { name: /^Active/ })).toHaveAttribute(
        'aria-pressed',
        'true',
      );
      await expect(rows(page)).toHaveCount(1);

      // No match is an empty state, not an error; Clear filters returns to all ten.
      await search(page).fill('zzz-no-such-project');
      await expect(page.getByText('No projects match')).toBeVisible();
      await expect(page.getByRole('alert')).toHaveCount(0);
      await page.getByRole('button', { name: 'Clear filters' }).first().click();
      await expect(rows(page)).toHaveCount(10);
      await expect(page).toHaveURL(/\/$/);

      // 44 px targets and no sideways scroll.
      for (const control of [search(page), active]) {
        const box = await control.boundingBox();
        expect(box!.height).toBeGreaterThanOrEqual(44);
      }
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      );
      expect(overflow).toBeLessThanOrEqual(0);
    });

    test('on a phone the summary tiles are one compact row, so the tabs and the map sit near the top', async ({
      page,
    }) => {
      await page.goto('/');
      await signInAs(page, 'Admin');
      const toggle = page.getByRole('button', { name: /projects.*districts.*types/ });
      const tiles = page.getByRole('group', { name: 'Portfolio summary' });
      const mapTab = page.getByRole('tab', { name: 'Map' });
      if (viewport.width >= 768) {
        // Desktop is unchanged: the tiles show and there is no toggle.
        await expect(toggle).toBeHidden();
        await expect(tiles).toBeVisible();
        return;
      }
      await expect(toggle).toHaveText(/10 projects/);
      await expect(toggle).toHaveAttribute('aria-expanded', 'false');
      await expect(tiles).toBeHidden();
      const tabs = await mapTab.boundingBox();
      expect(tabs!.y).toBeLessThan(300);
      const mapBox = await page.getByRole('region', { name: 'Project map' }).boundingBox();
      expect(mapBox!.y).toBeLessThan(400);
      expect((await toggle.boundingBox())!.height).toBeGreaterThanOrEqual(44);
      await shot(page, 'portfolio-390-tiles-collapsed');
      await toggle.click();
      await expect(toggle).toHaveAttribute('aria-expanded', 'true');
      await expect(tiles).toBeVisible();
      await shot(page, 'portfolio-390-tiles-expanded');
    });

    test('a viewer with no project access sees the empty state, with no zero counts', async ({
      page,
    }) => {
      await page.goto('/');
      await signInAs(page, 'Viewer');
      await showList(page);
      await expect(page.getByText('No projects assigned to you')).toBeVisible();
      await expect(rows(page)).toHaveCount(0);
      await shot(page, `portfolio-${viewport.name}-viewer-empty`);
    });
  });
}
