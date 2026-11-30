import AxeBuilder from '@axe-core/playwright';
import { mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import process from 'node:process';
import { expect, test, type Page } from '@playwright/test';
import type * as PgModule from 'pg';

// Device linking to-do list (S3-05) against the REAL local API (AUTH_MODE=dev) and the `nexus_e2e_api` database.
// The spec seeds two site to-dos with a suggested project (the worker writes them in production), confirms
// one as the admin and dismisses the other, and checks what the API now holds. Rows are tagged and removed
// afterwards. Needs PostgreSQL on localhost:5432.
test.skip(process.env['E2E_DB_READY'] !== '1', 'Local PostgreSQL is not available.');

const TAG = 'e2e-s3-05';
const ADMIN_URL =
  process.env['DATABASE_ADMIN_URL'] ?? 'postgres://nexus@localhost:5432/nexus_e2e_api';

const shotsDir = process.env['E2E_SHOTS_DIR'];
if (shotsDir) mkdirSync(shotsDir, { recursive: true });
const shot = (page: Page, name: string) =>
  shotsDir ? page.screenshot({ path: `${shotsDir}/${name}.png`, fullPage: true }) : undefined;

/** `pg` is a dependency of the API, not of the web app: resolve it from there. */
async function withDb<T>(
  work: (query: (text: string, args?: unknown[]) => Promise<{ rows: unknown[] }>) => Promise<T>,
) {
  // The spec seeds and deletes rows: only the dedicated e2e database on this machine, never `nexus`.
  const url = new URL(ADMIN_URL);
  if (url.hostname !== 'localhost' && url.hostname !== '127.0.0.1') {
    throw new Error(`Refusing to seed ${url.hostname}: the e2e database must be on localhost.`);
  }
  if (url.pathname !== '/nexus_e2e_api') {
    throw new Error('Refusing to seed: the database must be nexus_e2e_api.');
  }
  if (url.search !== '') {
    throw new Error('Refusing to seed: the connection string must carry no query parameters.');
  }
  const requireFromApi = createRequire(path.resolve(process.cwd(), '../api/package.json'));
  const { Client } = requireFromApi('pg') as typeof PgModule;
  const client = new Client({ connectionString: ADMIN_URL });
  await client.connect();
  try {
    return await work((text, args) => client.query(text, args));
  } finally {
    await client.end();
  }
}

const NAMES = {
  confirm: { site: `${TAG}-site-confirm`, project: `${TAG} Marina Block` },
  dismiss: { site: `${TAG}-site-dismiss`, project: `${TAG} Creek Yard` },
};

async function cleanup() {
  await withDb(async (q) => {
    await q(`DELETE FROM integration.link_todo WHERE external_id LIKE $1`, [`${TAG}%`]);
    await q(
      `DELETE FROM core.project_source WHERE project_id IN (SELECT id FROM core.project WHERE name LIKE $1)`,
      [`${TAG}%`],
    );
    await q(`DELETE FROM core.project WHERE name LIKE $1`, [`${TAG}%`]);
  });
}

async function seed() {
  await withDb(async (q) => {
    for (const { site, project } of Object.values(NAMES)) {
      const { rows } = await q(
        `INSERT INTO core.project (name, state, state_origin, name_changed_at)
         VALUES ($1, 'unknown', 'admin', now() - interval '2 days') RETURNING id`,
        [project],
      );
      const id = (rows[0] as { id: string }).id;
      await q(
        `INSERT INTO integration.link_todo (source_system, entity_type, external_id, payload, suggested_project_id)
         VALUES ('datoms', 'site', $1, $2::jsonb, $3)`,
        [site, JSON.stringify({ reason: 'name_match', name: project }), id],
      );
    }
  });
}

async function signInAs(page: Page, who: 'Admin' | 'Viewer') {
  const header = page.getByRole('banner');
  await header.getByRole('button', { name: 'User menu' }).click();
  await page.getByRole('menuitem', { name: `Sign in as ${who}` }).click();
  await expect(header.getByText(`Demo ${who}`)).toBeAttached();
}

const itemCard = (page: Page, name: string) =>
  page.getByRole('article').filter({ has: page.getByRole('heading', { name, level: 2 }) });

for (const viewport of [
  { name: '1440', width: 1440, height: 900 },
  { name: '390', width: 390, height: 844 },
]) {
  test.describe(`at ${viewport.name} px`, () => {
    test.use({ viewport: { width: viewport.width, height: viewport.height } });
    test.beforeEach(async () => {
      await cleanup();
      await seed();
    });
    test.afterAll(async () => {
      await cleanup();
    });

    test('the admin confirms one suggestion and dismisses another; the viewer gets not-found', async ({
      page,
    }) => {
      await page.goto(`/admin/linking?q=${TAG}`, { waitUntil: 'domcontentloaded' });
      await signInAs(page, 'Admin');
      await expect(page.getByRole('heading', { level: 1, name: 'Device linking' })).toBeVisible();

      const confirmCard = itemCard(page, NAMES.confirm.project);
      const dismissCard = itemCard(page, NAMES.dismiss.project);
      await expect(confirmCard).toContainText(NAMES.confirm.site);
      await expect(confirmCard).toContainText('Name matches one project');
      await expect(confirmCard).toContainText('(name_match)');
      await expect(confirmCard).toContainText('Suggested project');
      await expect(confirmCard).toContainText('(Dubai)');
      await shot(page, `linking-${viewport.name}-list`);

      // Axe and 44 px targets on the list.
      const axe = await new AxeBuilder({ page }).analyze();
      expect(axe.violations.map((v) => `${v.id}: ${v.nodes.length}`)).toEqual([]);
      const small = await page.evaluate(() =>
        [...document.querySelectorAll<HTMLElement>('main button, main a, main select, main input')]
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

      // Confirm: a dialog first, then the link exists and the item is Linked.
      await confirmCard.getByRole('button', { name: /Confirm link/ }).click();
      const dialog = page.getByRole('alertdialog');
      await expect(dialog).toContainText(NAMES.confirm.project);
      await shot(page, `linking-${viewport.name}-confirm`);
      await dialog.getByRole('button', { name: 'Confirm link' }).click();
      await expect(page.getByRole('status')).toContainText('Linked site');
      await expect(confirmCard).toHaveCount(0);

      await page.getByLabel('Status').selectOption('linked');
      const linked = itemCard(page, NAMES.confirm.project);
      await expect(linked).toContainText('Linked');
      await expect(linked.getByRole('button', { name: /Confirm link|Dismiss/ })).toHaveCount(0);
      await shot(page, `linking-${viewport.name}-linked`);
      const links = await withDb((q) =>
        q(
          `SELECT s.link_method, s.feeds_fields, s.unlinked_at FROM core.project_source s
             JOIN core.project p ON p.id = s.project_id WHERE p.name = $1 AND s.external_id = $2`,
          [NAMES.confirm.project, NAMES.confirm.site],
        ),
      );
      expect(links.rows).toEqual([
        { link_method: 'admin', feeds_fields: false, unlinked_at: null },
      ]);

      // Dismiss the other: the dialog warns, the item becomes Dismissed and nothing is linked.
      await page.getByLabel('Status').selectOption('open');
      await dismissCard.getByRole('button', { name: /Dismiss/ }).click();
      const dismissDialog = page.getByRole('alertdialog');
      await expect(dismissDialog).toContainText('Dismissing blocks automatic linking');
      await dismissDialog.getByLabel(/Reason/).fill('e2e: not ours');
      await shot(page, `linking-${viewport.name}-dismiss`);
      await dismissDialog.getByRole('button', { name: 'Dismiss item' }).click();
      await expect(page.getByRole('status')).toContainText('Dismissed');
      await expect(dismissCard).toHaveCount(0);
      await page.getByLabel('Status').selectOption('ignored');
      await expect(itemCard(page, NAMES.dismiss.project)).toContainText('Dismissed');
      const state = await withDb((q) =>
        q(
          `SELECT t.status, (SELECT count(*)::int FROM core.project_source s WHERE s.external_id = t.external_id) AS links
             FROM integration.link_todo t WHERE t.external_id = $1`,
          [NAMES.dismiss.site],
        ),
      );
      expect(state.rows).toEqual([{ status: 'ignored', links: 0 }]);

      // A viewer cannot open the screen (and the API refuses the list).
      await signInAs(page, 'Viewer');
      await expect(page.getByRole('heading', { level: 1, name: 'Page not found' })).toBeVisible();
    });
  });
}
