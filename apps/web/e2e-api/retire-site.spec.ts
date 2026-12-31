import AxeBuilder from '@axe-core/playwright';
import { mkdirSync } from 'node:fs';
import process from 'node:process';
import { expect, test, type Page } from '@playwright/test';
import { withDb } from './db';

// "Retire this site" (D21-06j) on the DATOMS sites tab, against the REAL local API (AUTH_MODE=dev) and this run's own
// database. What the worker writes in production is seeded, tagged and removed afterwards: the sites, the link, and two
// complete catalogue runs that did not list the old site, so the API itself says which one is `retirable`.
// Needs PostgreSQL on localhost:5432.
test.skip(process.env['E2E_DB_READY'] !== '1', 'Local PostgreSQL is not available.');

const TAG = 'e2e-d21-06jw';
const PROJECT = `${TAG} Marina Block`;
const OLD = `${TAG}-old`;
const BACK = `${TAG}-back`;
const HERE = `${TAG}-here`;
const BACK_NAME = `${TAG} مشروع واحة الخليج ${'PRIMARY_'.repeat(12)}END`;

const shotsDir = process.env['E2E_SHOTS_DIR'];
if (shotsDir) mkdirSync(shotsDir, { recursive: true });
const shot = (page: Page, name: string) =>
  shotsDir ? page.screenshot({ path: `${shotsDir}/${name}.png` }) : undefined;

async function cleanup() {
  await withDb(async (q) => {
    await q(`DELETE FROM integration.sync_run WHERE details->>'e2eTag' = $1`, [TAG]);
    await q(`DELETE FROM core.project_source WHERE external_id LIKE $1`, [`${TAG}%`]);
    await q(`DELETE FROM core.source_site WHERE external_id LIKE $1`, [`${TAG}%`]);
    await q(`DELETE FROM core.project WHERE name LIKE $1`, [`${TAG}%`]);
  });
}

async function seed() {
  await withDb(async (q) => {
    const { rows } = await q(
      `INSERT INTO core.project (name, state, state_origin) VALUES ($1, 'unknown', 'admin') RETURNING id`,
      [PROJECT],
    );
    const projectId = (rows[0] as { id: string }).id;
    const site = (externalId: string, name: string, lastSeen: string) =>
      q(
        `INSERT INTO core.source_site (source_system, external_id, name, first_seen_at, last_seen_at)
         VALUES ('datoms', $1, $2, now() - interval '9 days', now() - $3::interval)`,
        [externalId, name, lastSeen],
      );
    await site(OLD, `${TAG} Old Yard`, '5 hours');
    await site(BACK, BACK_NAME, '5 hours');
    await site(HERE, `${TAG} New Yard`, '1 minute');
    await q(
      `INSERT INTO core.project_source (project_id, source_system, external_id, link_method, feeds_fields)
       VALUES ($1, 'datoms', $2, 'created', true)`,
      [projectId, OLD],
    );
    // The run's own words for it: two sites are due, more than one run may retire.
    const details = {
      e2eTag: TAG,
      job: 'catalogue_sync',
      seen: 1,
      total: 1,
      complete: true,
      inserted: 0,
      updated: 0,
      unchanged: 1,
      reappeared: 0,
      missed: 0,
      retired: 0,
      linkTodos: 0,
      sites: {
        state: 'read',
        listed: 1,
        total: 1,
        complete: true,
        inserted: 0,
        updated: 0,
        unchanged: 1,
        reappeared: 0,
        retired: 0,
        invalid: 0,
      },
      warnings: [{ code: 'site_retire_blocked', wouldRetire: 2, maxPerRun: 1, reason: 'over_cap' }],
    };
    for (const ago of ['2 hours', '1 hour']) {
      await q(
        `INSERT INTO integration.sync_run (source_system, job, started_at, finished_at, status, details)
         VALUES ('datoms', 'catalogue_sync', now() - $1::interval, now() - $1::interval, 'partial', $2::jsonb)`,
        [ago, JSON.stringify(details)],
      );
    }
  });
}

/** `retired_at` of a site and of its link, and whether the project is retired. */
const stored = () =>
  withDb(async (q) => {
    const { rows } = await q(
      `SELECT s.external_id AS id, s.retired_at IS NOT NULL AS site, l.retired_at IS NOT NULL AS link,
              p.retired_at IS NOT NULL AS project
         FROM core.source_site s
         LEFT JOIN core.project_source l ON l.source_system = s.source_system AND l.external_id = s.external_id
         LEFT JOIN core.project p ON p.id = l.project_id
        WHERE s.external_id LIKE $1 ORDER BY 1`,
      [`${TAG}%`],
    );
    return rows;
  });

async function signInAs(page: Page, who: 'Admin' | 'Viewer') {
  const header = page.getByRole('banner');
  await header.getByRole('button', { name: 'User menu' }).click();
  await page.getByRole('menuitem', { name: `Sign in as ${who}` }).click();
  await expect(header.getByText(`Demo ${who}`)).toBeAttached();
}

/** Axe clean, 44 px buttons and fields inside `root`, and no sideways scroll. */
async function check(page: Page, root: string) {
  const axe = await new AxeBuilder({ page }).include(root).analyze();
  expect(axe.violations.map((v) => `${v.id}: ${v.nodes.length}`)).toEqual([]);
  const small = await page.evaluate(
    (scope) =>
      [...document.querySelectorAll<HTMLElement>(`${scope} button, ${scope} input`)]
        .filter((el) => el.offsetParent !== null && el.getBoundingClientRect().height < 43.5)
        .map((el) => el.textContent.trim().slice(0, 40)),
    root,
  );
  expect(small).toEqual([]);
  const wide = await page.evaluate((scope) => {
    const el = document.querySelector<HTMLElement>(scope)!;
    return [
      document.documentElement.scrollWidth - window.innerWidth,
      el.scrollWidth - el.clientWidth,
    ];
  }, root);
  expect(Math.max(...wide)).toBeLessThanOrEqual(0);
}

test.beforeEach(async () => {
  await cleanup();
  await seed();
});
test.afterAll(cleanup);

for (const viewport of [
  { name: '1440', width: 1440, height: 900, scheme: 'light' },
  { name: '390', width: 390, height: 844, scheme: 'dark' },
] as const) {
  test.describe(`at ${viewport.name} px, ${viewport.scheme}`, () => {
    test.use({
      viewport: { width: viewport.width, height: viewport.height },
      colorScheme: viewport.scheme,
    });
    // UI-01: Nexus is dark from the first paint and ignores the OS preference; the parked light
    // theme is the stored choice.
    test.beforeEach(({ page }) =>
      page.addInitScript((t) => localStorage.setItem('nexus.theme', t), viewport.scheme),
    );

    test('the admin retires a missing site; one that is listed again is refused', async ({
      page,
    }) => {
      await page.goto('/admin/integrations', { waitUntil: 'domcontentloaded' });
      await signInAs(page, 'Admin');
      const site = (externalId: string) =>
        page
          .getByRole(viewport.width >= 1280 ? 'row' : 'article')
          .filter({ has: page.getByText(externalId, { exact: true }) });
      const retire = (externalId: string) =>
        site(externalId).getByRole('button', { name: /^Retire this site/ });
      const dialog = page.getByRole('alertdialog', { name: 'Retire this site?' });

      // The way from the warning. The API shares one health answer for 20 s, so a spec before this one may have left
      // an older answer: read it again until the warning is there.
      const missing = page.getByRole('link', { name: 'See the missing sites' });
      await expect(async () => {
        await page.reload({ waitUntil: 'domcontentloaded' });
        await expect(missing).toBeVisible({ timeout: 15_000 });
      }).toPass({ timeout: 90_000 });
      await missing.scrollIntoViewIfNeeded();
      await shot(page, `retire-${viewport.name}-warning`);
      await missing.click();
      await expect(page).toHaveURL(/\/admin\/linking\?tab=sites&status=missing$/);
      await expect(page.getByLabel('In the DATOMS list')).toHaveValue('missing');
      await expect(retire(OLD)).toBeVisible();
      await expect(retire(BACK)).toBeVisible();
      await expect(site(HERE)).toHaveCount(0);
      await page.getByLabel('In the DATOMS list').selectOption('active');
      await page.getByLabel('Search id or name').fill(TAG);

      // Only the two sites that both complete lists left out.
      await expect(retire(OLD)).toBeVisible();
      await expect(retire(BACK)).toBeVisible();
      await expect(site(HERE)).toContainText('Listed');
      await expect(retire(HERE)).toHaveCount(0);
      await check(page, 'main');
      await shot(page, `retire-${viewport.name}-tab`);

      // Keyboard: Enter opens it on Cancel, Escape closes it and gives the focus back.
      await retire(OLD).focus();
      await page.keyboard.press('Enter');
      await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
      await page.keyboard.press('Escape');
      await expect(retire(OLD)).toBeFocused();
      expect((await stored()).some((row) => (row as { site: boolean }).site)).toBe(false);

      // The old site goes, with its link. The project does not change.
      await retire(OLD).click();
      await expect(dialog).toContainText(`Retire DATOMS site ${TAG} Old Yard, id ${OLD}.`);
      await expect(dialog).toContainText(`Its link to project ${PROJECT} is retired now`);
      await expect(dialog).toContainText(
        'If DATOMS gave this site a new id, link the new id to the project afterwards.',
      );
      await check(page, '[role="alertdialog"]');
      await shot(page, `retire-${viewport.name}-confirm`);
      await dialog.getByLabel(/^Reason/).fill('DATOMS replaced the id');
      await dialog.getByRole('button', { name: 'Retire site' }).click();
      const notice = page.getByRole('status').filter({ hasText: 'Retired DATOMS site' });
      await expect(notice).toContainText('Nothing was deleted');
      await expect(notice).toBeFocused();
      await expect(site(OLD)).toHaveCount(0);
      await shot(page, `retire-${viewport.name}-done`);
      expect(await stored()).toEqual([
        { id: BACK, site: false, link: false, project: false },
        { id: HERE, site: false, link: false, project: false },
        { id: OLD, site: true, link: true, project: false },
      ]);

      // Someone links the other one while its confirm is open (Q330): nothing is retired, the next confirm is right.
      await retire(BACK).click();
      await expect(dialog).toContainText(
        'It is not linked to a project, so no project changes now.',
      );
      await withDb((q) =>
        q(
          `INSERT INTO core.project_source (project_id, source_system, external_id, link_method)
           SELECT id, 'datoms', $2, 'auto_name' FROM core.project WHERE name = $1`,
          [PROJECT, BACK],
        ),
      );
      await dialog.getByRole('button', { name: 'Retire site' }).click();
      await expect(dialog.getByRole('alert')).toContainText('The link of this site changed');
      await expect(dialog).not.toContainText('It is not linked to a project');
      await expect(dialog.getByRole('button', { name: 'Retire site' })).toBeFocused();
      await check(page, '[role="alertdialog"]');
      await shot(page, `retire-${viewport.name}-link-changed`);
      expect((await stored())[0]).toEqual({ id: BACK, site: false, link: false, project: false });
      await dialog.getByRole('button', { name: 'Cancel' }).click();
      await expect(site(BACK)).toContainText(PROJECT);
      await retire(BACK).click();
      await expect(dialog).toContainText(`Its link to project ${PROJECT} is retired now`);
      await dialog.getByRole('button', { name: 'Cancel' }).click();

      // DATOMS lists the other one again while its confirm is open (a long name, both directions).
      await retire(BACK).click();
      await check(page, '[role="alertdialog"]');
      await withDb((q) =>
        q(`UPDATE core.source_site SET last_seen_at = now() WHERE external_id = $1`, [BACK]),
      );
      await dialog.getByRole('button', { name: 'Retire site' }).click();
      await expect(dialog.getByRole('alert')).toContainText('Nothing was retired');
      await shot(page, `retire-${viewport.name}-refused`);
      await dialog.getByRole('button', { name: 'Cancel' }).click();
      await expect(site(BACK)).toContainText('Listed');
      await expect(retire(BACK)).toHaveCount(0);

      // Both are dealt with, so none is missing.
      await page.getByLabel('Search id or name').fill('');
      await page.getByLabel('In the DATOMS list').selectOption('missing');
      await expect(page.getByText('No missing sites')).toBeVisible();

      await page.getByLabel('In the DATOMS list').selectOption('retired');
      await expect(site(OLD)).toContainText('Retired in Nexus');
      await expect(site(OLD)).toContainText('Link retired');
      await expect(retire(OLD)).toHaveCount(0);
    });
  });
}
