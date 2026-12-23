import AxeBuilder from '@axe-core/playwright';
import { mkdirSync } from 'node:fs';
import process from 'node:process';
import { expect, test, type Page } from '@playwright/test';
import { withDb } from './db';

// The admin Projects screen (S3-09) against the REAL local API (AUTH_MODE=dev) and this run's own database: create a
// project, link a DATOMS site, add equipment (one unit moved from another project), see the project on the portfolio,
// retire it and restore it. The DATOMS site and the equipment are rows the worker writes in production; they are
// seeded, tagged and removed afterwards. Needs PostgreSQL on localhost:5432.
test.skip(process.env['E2E_DB_READY'] !== '1', 'Local PostgreSQL is not available.');

const TAG = 'e2e-s3-09';
const PROJECT = `${TAG} Marina Block`;
const CODE = 'E2E-S309';
const OTHER = `${TAG} Creek Yard`;
const SITE = `${TAG}-site`;
const SITE_NAME = `${TAG} Water Plant`;
const NEW_UNIT = `${TAG} New generator`;
const MOVED_UNIT = `${TAG} ${'LONG_NAME_'.repeat(9)}END`;

const shotsDir = process.env['E2E_SHOTS_DIR'];
if (shotsDir) mkdirSync(shotsDir, { recursive: true });

async function cleanup() {
  await withDb(async (q) => {
    const tagged = [`${TAG}%`];
    await q(
      `DELETE FROM core.asset_project_period
        WHERE asset_id IN (SELECT id FROM core.asset WHERE external_id LIKE $1)`,
      tagged,
    );
    await q('DELETE FROM core.asset WHERE external_id LIKE $1', tagged);
    await q('DELETE FROM core.project_source WHERE external_id LIKE $1', tagged);
    await q('DELETE FROM core.source_site WHERE external_id LIKE $1', tagged);
    await q('DELETE FROM core.project WHERE name LIKE $1', tagged);
  });
}

async function seed() {
  await withDb(async (q) => {
    const { rows } = await q(
      "INSERT INTO core.project (name, state, state_origin) VALUES ($1, 'active', 'admin') RETURNING id",
      [OTHER],
    );
    const other = (rows[0] as { id: string }).id;
    await q(
      `INSERT INTO core.source_site (source_system, external_id, name, site_type_id, site_type_name, latitude,
                                     longitude, first_seen_at, last_seen_at)
       VALUES ('datoms', $1, $2, '12', 'Water Treatment Plant', 25.204849, 55.2708,
               now() - interval '3 days', now() - interval '1 hour')`,
      [SITE, SITE_NAME],
    );
    for (const [n, name, projectId] of [
      [1, NEW_UNIT, null],
      [2, MOVED_UNIT, other],
    ] as const) {
      await q(
        `INSERT INTO core.asset (project_id, asset_type_id, kind, name, source_system, external_id, source_type_name,
                                 source_type_id)
         VALUES ($1, (SELECT id FROM core.asset_type WHERE code = 'diesel_generator'), 'physical', $2, 'datoms', $3,
                 'DG Set', '18')`,
        [projectId, name, `${TAG}-${n}`],
      );
    }
  });
}

/** A project as an administrator left it, for a test that does not start with the form. */
async function createProject(): Promise<{ id: string }> {
  let id = '';
  await withDb(async (q) => {
    const { rows } = await q(
      "INSERT INTO core.project (name, state, state_origin) VALUES ($1, 'active', 'admin') RETURNING id",
      [PROJECT],
    );
    id = (rows[0] as { id: string }).id;
  });
  return { id };
}

/** Links in force of the seeded site, as stored. */
async function linksOf(): Promise<number> {
  let count = 0;
  await withDb(async (q) => {
    const { rows } = await q(
      'SELECT 1 FROM core.project_source WHERE external_id = $1 AND unlinked_at IS NULL',
      [SITE],
    );
    count = rows.length;
  });
  return count;
}

/** Another administrator puts an asset in a project, after the page under test read its list. */
const moveBehindThePage = (name: string, project: string) =>
  withDb(async (q) => {
    await q(
      'UPDATE core.asset SET project_id = (SELECT id FROM core.project WHERE name = $2) WHERE name = $1',
      [name, project],
    );
  });

/** The demo user is there before the app starts, as after a reload. */
const startAs = (page: Page, who: string) =>
  page.addInitScript((user) => sessionStorage.setItem('nexus.devAuth.user', user), who);

/** Switch the theme and wait for the colour transitions, so axe measures the final colours. */
const theme = (page: Page, name: 'light' | 'dark') =>
  page.evaluate(async (value) => {
    document.documentElement.setAttribute('data-theme', value);
    const running = document.getAnimations().filter((a) => a instanceof CSSTransition);
    await Promise.allSettled(running.map((a) => a.finished));
  }, name);

/** Axe clean in light and dark, 44 px targets, no sideways scroll; a screenshot of both when asked for. */
async function checkPage(page: Page, name: string) {
  for (const scheme of ['dark', 'light'] as const) {
    await theme(page, scheme);
    const axe = await new AxeBuilder({ page }).analyze();
    expect(
      axe.violations.map((v) => `${scheme} ${v.id}: ${v.nodes.map((n) => n.html).join(' ')}`),
    ).toEqual([]);
    if (shotsDir) {
      await page.screenshot({ path: `${shotsDir}/${name}-${scheme}.png`, fullPage: true });
    }
  }
  const small = await page.evaluate(() =>
    [
      ...document.querySelectorAll<HTMLElement>(
        'main button, main a, main summary, main select, main input, main textarea',
      ),
    ]
      // A checkbox or radio is pressed through its label.
      .map((el) => (el.matches('[type=checkbox], [type=radio]') ? el.closest('label')! : el))
      .filter((el) => el.offsetParent !== null)
      .map((el) => ({
        text: (el.textContent || el.id).trim().slice(0, 30),
        h: el.getBoundingClientRect().height,
      }))
      .filter((x) => x.h < 43.5),
  );
  expect(small).toEqual([]);
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth),
  ).toBeLessThanOrEqual(0);
}

/** The notice line of a tab or of the page (a `role="status"` line), never other text of the page. */
const notice = (page: Page, text: RegExp) =>
  expect(page.getByRole('status').filter({ hasText: text })).toBeVisible();

test.beforeEach(async () => {
  await cleanup();
  await seed();
});
test.afterAll(cleanup);

for (const width of [1440, 768, 390]) {
  test.describe(`at ${width} px`, () => {
    test.use({ viewport: { width, height: width === 390 ? 844 : width === 768 ? 1024 : 900 } });

    test('an admin creates a project, links a site, adds equipment, sees it on the portfolio, retires and restores it', async ({
      page,
    }) => {
      const shot = (name: string) => checkPage(page, `admin-projects-${width}-${name}`);
      await startAs(page, 'admin');

      // Create it, with a district of the database.
      await page.goto('/admin/projects', { waitUntil: 'domcontentloaded' });
      await expect(page.getByRole('link', { name: OTHER })).toBeVisible();
      await shot('list');
      await page.getByRole('link', { name: 'New project' }).click();
      await page.getByLabel('Name', { exact: true }).fill(PROJECT);
      await page.getByLabel('Code', { exact: true }).fill(CODE);
      const district = page.getByLabel('District');
      await expect(district.locator('option').nth(1)).toBeAttached();
      const districtName = await district.locator('option').nth(1).textContent();
      await district.selectOption({ index: 1 });
      await page.getByLabel('Latitude').fill('25.1');
      await page.getByLabel('Longitude').fill('55.2');
      await shot('new');
      await page.getByRole('button', { name: 'Create project' }).click();
      await expect(page.getByRole('heading', { level: 1, name: PROJECT })).toBeVisible();
      await notice(page, /The project was created\./);
      await expect(district.locator('option:checked')).toHaveText(districtName!);

      // Edit one field; the stored value comes back.
      await page.getByLabel('Client').fill('Client One');
      await page.getByRole('button', { name: 'Save changes' }).click();
      await notice(page, /^Saved\./);
      await shot('details');

      // Link the DATOMS site, and let it go to the history and back.
      await page.getByRole('tab', { name: 'DATOMS sites' }).click();
      await page.getByRole('button', { name: 'Link a site' }).click();
      await page.getByLabel('Find a site').fill(SITE);
      await page
        .getByLabel('DATOMS site', { exact: true })
        .selectOption({ label: `${SITE_NAME} (${SITE})` });
      await shot('link');
      // Enter in the search box sends nothing (M2).
      await page.getByLabel('Find a site').press('Enter');
      await expect(page.getByRole('alertdialog')).toHaveCount(0);
      await page.getByRole('button', { name: 'Link this site' }).click();
      const ask = page.getByRole('alertdialog', { name: 'Link this site?' });
      await expect(ask).toContainText(`${SITE_NAME} with site id ${SITE} (datoms)`);
      await expect(ask).toContainText('also sees its earlier readings');
      expect(await linksOf()).toBe(0);
      await shot('link-ask');
      await ask.getByRole('button', { name: 'Link site' }).click();
      await notice(page, /^Linked site .+ to /);
      await expect(page.getByRole('heading', { level: 3, name: SITE_NAME })).toBeVisible();
      await expect(page.getByText('Water Treatment Plant')).toBeVisible();
      await page.getByRole('button', { name: /^Unlink/ }).click();
      await page
        .getByRole('alertdialog')
        .getByLabel(/Reason/)
        .fill('Wrong site');
      await page.getByRole('alertdialog').getByRole('button', { name: 'Unlink site' }).click();
      await expect(page.getByRole('region', { name: 'Removed links' })).toContainText('Wrong site');
      await page.getByRole('button', { name: 'Link a site' }).click();
      await page.getByLabel('Find a site').fill(SITE);
      await page
        .getByLabel('DATOMS site', { exact: true })
        .selectOption({ label: `${SITE_NAME} (${SITE})` });
      await page.getByRole('button', { name: 'Link this site' }).click();
      await ask.getByRole('button', { name: 'Link site' }).click();
      await notice(page, /^Linked site .+ to /);
      // The two sides stay in their own columns, the long position included.
      const spilled = await page.evaluate(() =>
        [...document.querySelectorAll<HTMLElement>('main article td')]
          .filter((cell) => cell.scrollWidth > cell.clientWidth)
          .map((cell) => cell.textContent),
      );
      expect(spilled).toEqual([]);
      await shot('sites');

      // Add a unit that is in no project, then move one from another project, which is asked about.
      await page.getByRole('tab', { name: 'Equipment' }).click();
      await page.getByRole('button', { name: 'Add equipment' }).click();
      const add = page.getByRole('region', { name: 'Add equipment' });
      await add.getByLabel('Search name').fill(TAG);
      await add.getByRole('checkbox', { name: NEW_UNIT }).check();
      await add.getByRole('button', { name: 'Add to this project' }).click();
      await notice(page, /^Added 1 asset to/);
      const own = page.getByRole('list', { name: 'Assets in this project' });
      await expect(own.getByRole('checkbox', { name: NEW_UNIT })).toBeVisible();
      if (!(await add.isVisible())) {
        await page.getByRole('button', { name: 'Add equipment' }).click();
        await add.getByLabel('Search name').fill(TAG);
      }
      await add.getByLabel('Which assets').selectOption({ label: 'All' });
      await add.getByRole('checkbox', { name: MOVED_UNIT }).check();
      await shot('add');
      await add.getByRole('button', { name: 'Add to this project' }).click();
      const move = page.getByRole('alertdialog');
      await expect(move).toContainText('Past readings stay with the old project');
      await expect(move).toContainText(OTHER);
      await shot('move');
      await move.getByRole('button', { name: 'Move', exact: true }).click();
      await expect(own.getByRole('listitem')).toHaveCount(2);
      await shot('equipment');

      // The portfolio and the project page have it.
      const showList = async () => {
        const tab = page.getByRole('tab', { name: 'List' });
        if (width < 768) await tab.click();
      };
      const find = page.getByLabel('Search projects by name or code');
      const rows = page.getByRole('list', { name: 'Projects' }).getByRole('listitem');
      const detail = new URL(page.url()).pathname;
      await page.goto('/', { waitUntil: 'domcontentloaded' });
      await showList();
      await find.fill(CODE);
      await expect(rows).toHaveCount(1);
      await expect(rows.first()).toContainText(PROJECT);
      await page.goto(detail, { waitUntil: 'domcontentloaded' });
      await page.getByRole('link', { name: 'Open the project page' }).click();
      await expect(page.getByRole('heading', { level: 1, name: PROJECT })).toBeVisible();

      // Retire: gone from the portfolio, still in this list, its code still reserved.
      await page.goto(detail, { waitUntil: 'domcontentloaded' });
      await page.getByRole('button', { name: 'Retire project' }).click();
      const dialog = page.getByRole('alertdialog');
      await expect(dialog).toContainText('Nothing is deleted');
      await dialog.getByRole('button', { name: 'Retire project' }).click();
      await notice(page, /is retired\./);
      await shot('retired');
      await page.goto('/', { waitUntil: 'domcontentloaded' });
      await showList();
      await find.fill(CODE);
      await expect(page.getByText('No projects match')).toBeVisible();
      await page.goto('/admin/projects/new', { waitUntil: 'domcontentloaded' });
      await page.getByLabel('Name', { exact: true }).fill(`${TAG} Second`);
      await page.getByLabel('Code', { exact: true }).fill(CODE);
      await page.getByRole('button', { name: 'Create project' }).click();
      await expect(page.getByLabel('Code', { exact: true })).toHaveAccessibleDescription(
        /retired project keeps its code/i,
      );
      await page.goto(`/admin/projects?status=retired&q=${CODE}`, {
        waitUntil: 'domcontentloaded',
      });
      await page.getByRole('link', { name: PROJECT }).click();
      await page.getByRole('button', { name: 'Restore project' }).click();
      await dialog.getByRole('button', { name: 'Restore project' }).click();
      await notice(page, /is active again/);
    });

    test('an asset that another admin placed in the meantime is asked about, not moved', async ({
      page,
    }) => {
      const { id } = await createProject();
      await startAs(page, 'admin');
      await page.goto(`/admin/projects/${id}?tab=equipment`, { waitUntil: 'domcontentloaded' });
      await page.getByRole('button', { name: 'Add equipment' }).click();
      const add = page.getByRole('region', { name: 'Add equipment' });
      await add.getByLabel('Search name').fill(TAG);
      await add.getByRole('checkbox', { name: NEW_UNIT }).check();
      await moveBehindThePage(NEW_UNIT, OTHER);
      await add.getByRole('button', { name: 'Add to this project' }).click();
      const ask = page.getByRole('alertdialog');
      await expect(ask).toContainText('The equipment changed in the meantime');
      await expect(ask).toContainText(`1 asset leaves ${OTHER}`);
      await checkPage(page, `admin-projects-${width}-changed`);
      await ask.getByRole('button', { name: 'Move', exact: true }).click();
      await notice(page, /^Added 1 asset to/);
      await expect(
        page
          .getByRole('list', { name: 'Assets in this project' })
          .getByRole('checkbox', { name: NEW_UNIT }),
      ).toBeVisible();
    });

    test('a viewer gets the not-found page', async ({ page }) => {
      await startAs(page, 'viewer');
      await page.goto('/admin/projects', { waitUntil: 'domcontentloaded' });
      await expect(page.getByRole('heading', { name: 'Page not found' })).toBeVisible();
      await expect(page.getByText(OTHER)).toHaveCount(0);
    });
  });
}
