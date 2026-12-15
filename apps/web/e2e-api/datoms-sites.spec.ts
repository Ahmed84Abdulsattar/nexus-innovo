import AxeBuilder from '@axe-core/playwright';
import { mkdirSync } from 'node:fs';
import process from 'node:process';
import { expect, test, type Page } from '@playwright/test';
import { withDb } from './db';

// DATOMS sites on the web (D21-06h) against the REAL local API (AUTH_MODE=dev) and this run's own database: the
// linking items' type and position, the "DATOMS sites" tab, the project page's "DATOMS site" line and the sites step
// on integration health. The rows the worker writes in production (core.source_site, the to-do items, sync_run,
// api_call) are seeded, tagged and removed afterwards. Needs PostgreSQL on localhost:5432.
test.skip(process.env['E2E_DB_READY'] !== '1', 'Local PostgreSQL is not available.');

const TAG = 'e2e-d21-06h';
const PROJECT = `${TAG} Marina Block`;
const MATCH = `${TAG}-match`;
const BARE = `${TAG}-bare`;
const GONE = `${TAG}-gone`;
const RTL = `${TAG} مشروع واحة الخليج`;
const LONG = `${TAG}_${'PRIMARY_'.repeat(18)}END`;

const shotsDir = process.env['E2E_SHOTS_DIR'];
if (shotsDir) mkdirSync(shotsDir, { recursive: true });
const shot = (page: Page, name: string) =>
  shotsDir ? page.screenshot({ path: `${shotsDir}/${name}.png`, fullPage: true }) : undefined;

async function cleanup() {
  await withDb(async (q) => {
    await q(`DELETE FROM integration.link_todo WHERE external_id LIKE $1`, [`${TAG}%`]);
    await q(`DELETE FROM core.project_source WHERE external_id LIKE $1`, [`${TAG}%`]);
    await q(`DELETE FROM core.source_site WHERE external_id LIKE $1`, [`${TAG}%`]);
    await q(`DELETE FROM core.project WHERE name LIKE $1`, [`${TAG}%`]);
    await q(`DELETE FROM integration.sync_run WHERE details->>'e2eTag' = $1`, [TAG]);
    await q(`DELETE FROM integration.api_call WHERE correlation_id = $1`, [TAG]);
  });
}

async function seed() {
  await withDb(async (q) => {
    const { rows } = await q(
      `INSERT INTO core.project (name, state, state_origin, name_changed_at)
       VALUES ($1, 'unknown', 'admin', now() - interval '2 days') RETURNING id`,
      [PROJECT],
    );
    const projectId = (rows[0] as { id: string }).id;
    const site = (
      externalId: string,
      name: string | null,
      type: string | null,
      position: [number, number] | null,
      retired = false,
    ) =>
      q(
        `INSERT INTO core.source_site (source_system, external_id, name, site_type_id, site_type_name, latitude,
                                       longitude, first_seen_at, last_seen_at, retired_at)
         VALUES ('datoms', $1, $2, $3, $4, $5, $6, now() - interval '3 days', now() - interval '1 hour',
                 CASE WHEN $7 THEN now() END)`,
        [
          externalId,
          name,
          type && '12',
          type,
          position?.[0] ?? null,
          position?.[1] ?? null,
          retired,
        ],
      );
    await site(MATCH, PROJECT, 'Water Treatment Plant', [25.204849, 55.2708]);
    await site(BARE, null, null, null);
    await site(`${TAG}-rtl`, RTL, 'Depot', null);
    await site(`${TAG}-long`, LONG, null, null);
    await site(GONE, `${TAG} Old Yard`, 'Depot', null, true);

    const todo = (externalId: string, payload: object, suggested: string | null) =>
      q(
        `INSERT INTO integration.link_todo (source_system, entity_type, external_id, payload, suggested_project_id)
         VALUES ('datoms', 'site', $1, $2::jsonb, $3)`,
        [externalId, JSON.stringify(payload), suggested],
      );
    await todo(
      MATCH,
      {
        reason: 'name_match',
        name: PROJECT,
        siteTypeId: '12',
        siteTypeName: 'Water Treatment Plant',
        latitude: 25.204849,
        longitude: 55.2708,
        // As the worker writes it for a site DATOMS stopped listing (D21-06f, Q170): it can still be confirmed.
        recordRetired: true,
      },
      projectId,
    );
    await todo(
      GONE,
      { reason: 'site_retired', name: `${TAG} Old Yard`, recordRetired: true },
      null,
    );

    // The newest catalogue run: a complete site walk, and a project that left the map.
    await q(
      `INSERT INTO integration.sync_run
         (source_system, job, started_at, finished_at, status, details, api_calls, credits_used)
       VALUES ('datoms', 'catalogue_sync', now() - interval '1 minute', now() - interval '59 seconds', 'partial',
               $1::jsonb, 2, 0)`,
      [
        JSON.stringify({
          e2eTag: TAG,
          job: 'catalogue_sync',
          seen: 22,
          total: 22,
          complete: true,
          inserted: 0,
          updated: 0,
          unchanged: 22,
          reappeared: 0,
          missed: 0,
          retired: 0,
          linkTodos: 2,
          warnings: [{ code: 'projects_retired', count: 1 }],
          sites: {
            state: 'read',
            listed: 4,
            total: 4,
            complete: true,
            inserted: 1,
            updated: 0,
            unchanged: 3,
            reappeared: 0,
            retired: 1,
            invalid: 0,
          },
        }),
      ],
    );
    await q(
      `SELECT core.create_range_partitions('integration.api_call', 'day', current_date - 1, 3)`,
    );
    await q(
      `INSERT INTO integration.api_call (at, source_system, endpoint, http_status, credits, rate_limit, correlation_id)
       VALUES (now() - interval '1 minute', 'datoms', 'sites.list', 200, 0, null, $1)`,
      [TAG],
    );
  });
}

async function signInAs(page: Page, who: 'Admin' | 'Viewer') {
  const header = page.getByRole('banner');
  await header.getByRole('button', { name: 'User menu' }).click();
  await page.getByRole('menuitem', { name: `Sign in as ${who}` }).click();
  await expect(header.getByText(`Demo ${who}`)).toBeAttached();
}

/** Axe clean, 44 px targets and no sideways scroll. */
async function checkPage(page: Page) {
  const axe = await new AxeBuilder({ page }).analyze();
  expect(axe.violations.map((v) => `${v.id}: ${v.nodes.length}`)).toEqual([]);
  const small = await page.evaluate(() =>
    [
      ...document.querySelectorAll<HTMLElement>(
        'main button, main a, main summary, main select, main input',
      ),
    ]
      .filter((el) => el.offsetParent !== null)
      .map((el) => ({
        text: (el.textContent ?? el.id).trim().slice(0, 30),
        h: el.getBoundingClientRect().height,
      }))
      .filter((x) => x.h < 43.5),
  );
  expect(small).toEqual([]);
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth,
  );
  expect(overflow).toBeLessThanOrEqual(0);
}

test.beforeEach(async () => {
  await cleanup();
  await seed();
});
// The API reuses its integration health answer for 20 s (HEALTH_TTL_MS). This spec is the last to open that page before
// integration-health.spec.ts seeds its own runs, so it waits until the answer it caused has expired. Polling would
// only cache a new one.
const HEALTH_CACHE_MS = 21_000;
test.afterAll(async () => {
  await cleanup();
  await new Promise((resolve) => setTimeout(resolve, HEALTH_CACHE_MS));
});

for (const viewport of [
  { name: '1440', width: 1440, height: 900 },
  { name: '768', width: 768, height: 1024 },
  { name: '390', width: 390, height: 844 },
]) {
  test.describe(`at ${viewport.name} px`, () => {
    test.use({ viewport: { width: viewport.width, height: viewport.height } });

    test('the admin sees the sites, links one, and the project page names it; the viewer gets not-found', async ({
      page,
    }) => {
      await page.goto(`/admin/linking?q=${TAG}`, { waitUntil: 'domcontentloaded' });
      await signInAs(page, 'Admin');

      // The to-do items: type and position as the worker stored them, the new reason in words.
      const item = (externalId: string) =>
        page.getByRole('article').filter({ has: page.getByText(externalId, { exact: true }) });
      await expect(item(MATCH)).toContainText('Water Treatment Plant');
      await expect(item(MATCH)).toContainText('Latitude 25.204849, longitude 55.2708');
      await expect(item(MATCH)).toContainText('DATOMS no longer lists this site.');
      await expect(item(GONE)).toContainText('Site no longer listed');
      await expect(item(GONE)).toContainText('What you can do:');
      await checkPage(page);
      await shot(page, `sites-${viewport.name}-todo`);

      // The sites tab: every site DATOMS lists, "—" for what it did not give.
      await page.getByRole('tab', { name: 'DATOMS sites' }).click();
      await page.getByLabel('Search id or name').fill(TAG);
      const site = (externalId: string) =>
        page
          .getByRole(viewport.width >= 1280 ? 'row' : 'article')
          .filter({ has: page.getByText(externalId, { exact: true }) });
      await expect(site(MATCH)).toContainText('Latitude 25.204849, longitude 55.2708');
      await expect(site(MATCH)).toContainText('Not linked');
      await expect(site(MATCH)).toContainText('(Dubai)');
      await expect(site(BARE)).toContainText('—');
      await expect(page.getByText(RTL)).toBeVisible();
      await expect(page.getByText(LONG)).toBeVisible();
      await expect(site(GONE)).toHaveCount(0);
      await checkPage(page);
      await shot(page, `sites-${viewport.name}-tab`);
      await page.getByLabel('In the DATOMS list').selectOption('retired');
      await expect(site(GONE)).toContainText('No longer listed');
      await expect(site(MATCH)).toHaveCount(0);

      // Confirm the suggestion on the to-do tab; the sites tab then shows the link.
      await page.getByRole('tab', { name: 'Items to link' }).click();
      await item(MATCH)
        .getByRole('button', { name: /Confirm link/ })
        .click();
      const dialog = page.getByRole('alertdialog');
      await expect(dialog).toContainText('DATOMS no longer lists this site.');
      await shot(page, `sites-${viewport.name}-confirm`);
      await dialog.getByRole('button', { name: 'Confirm link' }).click();
      await expect(page.getByRole('status')).toContainText('Linked site');
      await page.getByRole('tab', { name: 'DATOMS sites' }).click();
      await page.getByLabel('Project').selectOption('true');
      await expect(site(MATCH)).toContainText('Linked by an administrator');
      await site(MATCH).getByRole('link', { name: PROJECT }).click();

      // The project page names the site and its type.
      await expect(page.getByRole('heading', { level: 1, name: PROJECT })).toBeVisible();
      const line = page.getByText(/^DATOMS site:/);
      await expect(line).toContainText(PROJECT);
      await expect(line).toContainText('Water Treatment Plant');
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - window.innerWidth,
      );
      expect(overflow).toBeLessThanOrEqual(0);
      await shot(page, `sites-${viewport.name}-project`);

      // Integration health: the sites step, the warning in words and the sites calls.
      await page.goto('/admin/integrations', { waitUntil: 'domcontentloaded' });
      const card = page.locator('[data-job="catalogue_sync"]');
      await expect(card).toContainText('4 listed of 4, complete');
      await expect(card).toContainText('1 project left the maps and lists');
      const budget = page.locator('section', {
        has: page.getByRole('heading', { name: 'DATOMS call budget' }),
      });
      await expect(budget.getByText('Sites calls').filter({ visible: true }).first()).toBeVisible();
      await checkPage(page);
      await shot(page, `sites-${viewport.name}-health`);
      await card.getByRole('link', { name: 'See the DATOMS sites' }).click();
      await expect(page.getByRole('tab', { name: 'DATOMS sites' })).toHaveAttribute(
        'aria-selected',
        'true',
      );

      await signInAs(page, 'Viewer');
      await expect(page.getByRole('heading', { level: 1, name: 'Page not found' })).toBeVisible();
    });
  });
}
