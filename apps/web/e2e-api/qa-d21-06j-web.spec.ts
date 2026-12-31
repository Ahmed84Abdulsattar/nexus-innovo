import AxeBuilder from '@axe-core/playwright';
import { mkdirSync } from 'node:fs';
import process from 'node:process';
import { expect, test, type Page } from '@playwright/test';
import { withDb } from './db';

// QA of the web part of D21-06j on the REAL local API: hostile names, light and dark at 1440 and 390 px, a short
// screen, a lost answer, two tabs, a double click, and where the focus is after a refusal. `retire-site.spec.ts` has the
// main path. Needs PostgreSQL on localhost:5432.
test.skip(process.env['E2E_DB_READY'] !== '1', 'Local PostgreSQL is not available.');

const TAG = 'e2e-qa06jw';
const HTML = `${TAG} <img src=x onerror="window.hacked=1"><script>window.hacked=1</script> &lt;b&gt;`;
const LONG = `${TAG} ${'UNBROKEN_'.repeat(50)}END`;
const RTL = `${TAG} مشروع واحة الخليج (DXB-01) المرحلة ٢ ${'طويل'.repeat(30)}`;
const SITES = [
  { id: `${TAG}-html`, name: HTML, project: HTML, method: 'created' },
  { id: `${TAG}-long`, name: LONG, project: LONG.slice(0, 190), method: 'auto_name' },
  { id: `${TAG}-rtl`, name: RTL, project: null, method: null },
  { id: `${TAG}-${'i'.repeat(117)}`, name: null, project: null, method: null },
  { id: `${TAG}-a`, name: `${TAG} Alpha`, project: null, method: null },
  { id: `${TAG}-b`, name: `${TAG} Beta`, project: null, method: null },
  { id: `${TAG}-c`, name: 'Creek Yard', project: `${TAG} Creek`, method: 'created' },
] as const;

const shotsDir = process.env['E2E_SHOTS_DIR'];
if (shotsDir) mkdirSync(shotsDir, { recursive: true });
const shot = (page: Page, name: string) =>
  shotsDir ? page.screenshot({ path: `${shotsDir}/qa-06jw-${name}.png` }) : undefined;

const cleanup = () =>
  withDb(async (q) => {
    await q(`DELETE FROM integration.sync_run WHERE details->>'e2eTag' = $1`, [TAG]);
    await q(`DELETE FROM core.project_source WHERE external_id LIKE $1`, [`${TAG}%`]);
    await q(`DELETE FROM core.source_site WHERE external_id LIKE $1`, [`${TAG}%`]);
    await q(`DELETE FROM core.project WHERE name LIKE $1`, [`${TAG}%`]);
  });

const seed = () =>
  withDb(async (q) => {
    for (const site of SITES) {
      await q(
        `INSERT INTO core.source_site (source_system, external_id, name, first_seen_at, last_seen_at)
         VALUES ('datoms', $1, $2, now() - interval '9 days', now() - interval '5 hours')`,
        [site.id, site.name],
      );
      if (site.project === null) continue;
      await q(
        `WITH p AS (INSERT INTO core.project (name, state, state_origin) VALUES ($1, 'unknown', 'admin') RETURNING id)
         INSERT INTO core.project_source (project_id, source_system, external_id, link_method)
         SELECT id, 'datoms', $2, $3 FROM p`,
        [site.project, site.id, site.method],
      );
    }
    for (const ago of ['2 hours', '1 hour']) {
      await q(
        `INSERT INTO integration.sync_run (source_system, job, started_at, finished_at, status, details)
         VALUES ('datoms', 'catalogue_sync', now() - $1::interval, now() - $1::interval, 'ok', $2::jsonb)`,
        [
          ago,
          JSON.stringify({
            e2eTag: TAG,
            job: 'catalogue_sync',
            sites: { state: 'read', listed: 1, total: 1, complete: true },
            warnings: [],
          }),
        ],
      );
    }
  });

const retired = (externalId: string) =>
  withDb(async (q) => {
    const { rows } = await q(
      `SELECT retired_at IS NOT NULL AS gone FROM core.source_site WHERE external_id = $1`,
      [externalId],
    );
    return (rows[0] as { gone: boolean }).gone;
  });

/** Everything the page says is wrong; `expected` are the refusals a test causes itself. */
function watch(page: Page) {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(`pageerror: ${error.message}`));
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text());
  });
  return errors;
}
const isRefusal = (text: string) => /Failed to load resource/.test(text);

async function openTab(page: Page, query = '&status=missing') {
  await page.goto(`/admin/linking?tab=sites${query}`, { waitUntil: 'domcontentloaded' });
  const header = page.getByRole('banner');
  await header.getByRole('button', { name: 'User menu' }).click();
  await page.getByRole('menuitem', { name: 'Sign in as Admin' }).click();
  await expect(header.getByText('Demo Admin')).toBeAttached();
  await expect(page.getByText(`${TAG}-a`, { exact: true })).toBeVisible();
}
const site = (page: Page, externalId: string) =>
  page
    .getByRole(page.viewportSize()!.width >= 1280 ? 'row' : 'article')
    .filter({ has: page.getByText(externalId, { exact: true }) });
const retire = (page: Page, externalId: string) =>
  site(page, externalId).getByRole('button', { name: /^Retire this site/ });
const dialogOf = (page: Page) => page.getByRole('alertdialog', { name: 'Retire this site?' });
const focused = (page: Page) =>
  page.evaluate(() => {
    const el = document.activeElement;
    return el === null || el === document.body
      ? 'BODY'
      : `${el.tagName} ${el.textContent.trim().slice(0, 30)}`;
  });

async function check(page: Page, root: string) {
  const axe = await new AxeBuilder({ page }).include(root).analyze();
  expect(
    axe.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`),
  ).toEqual([]);
  const small = await page.evaluate(
    (scope) =>
      [
        ...document.querySelectorAll<HTMLElement>(
          `${scope} button, ${scope} input, ${scope} select`,
        ),
      ]
        .filter((el) => el.offsetParent !== null)
        .map((el) => ({ box: el.getBoundingClientRect(), text: el.textContent.slice(0, 40) }))
        .filter(({ box }) => box.height < 43.5 || box.width < 43.5)
        .map(({ text }) => text),
    root,
  );
  expect(small).toEqual([]);
  const wide = await page.evaluate((scope) => {
    const el = document.querySelector<HTMLElement>(scope)!;
    return Math.max(
      document.documentElement.scrollWidth - window.innerWidth,
      el.scrollWidth - el.clientWidth,
    );
  }, root);
  expect(wide).toBeLessThanOrEqual(0);
}

test.beforeEach(async () => {
  await cleanup();
  await seed();
});
test.afterAll(cleanup);

for (const width of [1440, 390] as const) {
  for (const scheme of ['light', 'dark'] as const) {
    test(`hostile names at ${width} px, ${scheme}`, async ({ browser }) => {
      const context = await browser.newContext({
        viewport: { width, height: width === 390 ? 844 : 900 },
        colorScheme: scheme,
      });
      // UI-01: dark from the first paint whatever the OS says; the parked light theme is stored.
      await context.addInitScript((t) => localStorage.setItem('nexus.theme', t), scheme);
      const page = await context.newPage();
      const errors = watch(page);
      await openTab(page);
      await check(page, 'main');
      await shot(page, `${width}-${scheme}-list`);
      const names = SITES.filter((s) => !/-[abc]$/.test(s.id));
      for (const [index, { id, name }] of names.entries()) {
        await retire(page, id).scrollIntoViewIfNeeded();
        await retire(page, id).click();
        const dialog = dialogOf(page);
        await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
        await expect(dialog).toContainText(id);
        if (name) await expect(dialog.getByText(name, { exact: true }).first()).toBeVisible();
        await check(page, '[role="alertdialog"]');
        await shot(page, `${width}-${scheme}-confirm-${index}`);
        // Keyboard only: Tab stays in the confirm and reaches every part of it.
        const stops: string[] = [];
        for (let n = 0; n < 4; n += 1) {
          await page.keyboard.press('Tab');
          stops.push(await focused(page));
        }
        expect(stops.some((s) => s.startsWith('INPUT'))).toBe(true);
        expect(stops.some((s) => s.startsWith('BUTTON Retire site'))).toBe(true);
        expect(stops.some((s) => s === 'BODY')).toBe(false);
        await page.keyboard.press('Escape');
        await expect(dialog).toBeHidden();
        await expect(retire(page, id)).toBeFocused();
      }
      // The HTML-like one for real.
      await retire(page, `${TAG}-html`).click();
      await dialogOf(page).getByRole('button', { name: 'Retire site' }).click();
      const notice = page.getByRole('status').filter({ hasText: 'Retired DATOMS site' });
      await expect(notice).toContainText(HTML);
      await expect(notice).toBeFocused();
      await check(page, 'main');
      await shot(page, `${width}-${scheme}-done`);
      expect(await page.evaluate(() => 'hacked' in window)).toBe(false);
      expect(errors).toEqual([]);
      await context.close();
    });
  }
}

test('a short screen: every part of the confirm can be reached', async ({ page }) => {
  await page.setViewportSize({ width: 740, height: 360 });
  await openTab(page);
  await retire(page, `${TAG}-long`).click();
  const button = dialogOf(page).getByRole('button', { name: 'Retire site' });
  await button.scrollIntoViewIfNeeded();
  await expect(button).toBeInViewport({ ratio: 1 });
  await shot(page, 'short');
  await dialogOf(page).getByText('Retire this site?').scrollIntoViewIfNeeded();
  await expect(dialogOf(page).getByText('Retire this site?')).toBeInViewport({ ratio: 1 });
});

for (const [width, height] of [
  [390, 844],
  [390, 664],
  [360, 640],
] as const) {
  // Q331: the focus on Cancel must not scroll a long confirm to its end, and nothing may hide behind the button row.
  test(`what is in view when the confirm opens at ${width} x ${height}`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await openTab(page);
    await retire(page, `${TAG}-c`).click();
    const dialog = dialogOf(page);
    const cancel = dialog.getByRole('button', { name: 'Cancel' });
    const confirm = dialog.getByRole('button', { name: 'Retire site' });
    await expect(cancel).toBeFocused();
    /** Which parts are fully between the top of the confirm and its button row, and how far it is scrolled. */
    const view = () =>
      dialog.evaluate((el) => {
        const top = el.getBoundingClientRect().top;
        const row = el.querySelector('[data-cancel]')!.parentElement!;
        const bottom = row.getBoundingClientRect().top;
        const seen = (node: Element | null | undefined) => {
          const box = node?.getBoundingClientRect();
          return box !== undefined && box.height > 0 && box.top >= top && box.bottom <= bottom;
        };
        return {
          title: seen(el.querySelector('h2')),
          name: seen([...el.querySelectorAll('bdi')].find((n) => n.textContent === 'Creek Yard')),
          reason: seen(el.querySelector('input')),
          alert: seen(el.querySelector('[role="alert"]')),
          scrolled: Math.round(el.scrollTop),
          opaque: getComputedStyle(row).backgroundColor === getComputedStyle(el).backgroundColor,
        };
      });
    await shot(page, `opened-${width}x${height}`);
    const buttonsInView = async () => {
      await expect(cancel).toBeInViewport({ ratio: 1 });
      await expect(confirm).toBeInViewport({ ratio: 1 });
    };
    expect(await view()).toMatchObject({ title: true, name: true, scrolled: 0, opaque: true });
    await buttonsInView();

    // Tab to the confirm button does not move the text; the reason field is never behind the buttons.
    await page.keyboard.press('Tab');
    await expect(confirm).toBeFocused();
    expect((await view()).scrolled).toBe(0);
    await page.keyboard.press('Tab');
    await expect(dialog.getByLabel(/^Reason/)).toBeFocused();
    expect(await view()).toMatchObject({ reason: true });
    await buttonsInView();
    await shot(page, `reason-${width}x${height}`);

    // A refusal is scrolled into view, with the focus still on the button.
    await dialog.evaluate((el) => (el.scrollTop = 0));
    await page.route('**/retire', (route) => route.abort());
    await confirm.focus();
    await page.keyboard.press('Enter');
    await expect(dialog.getByRole('alert')).toBeVisible();
    await expect.poll(view).toMatchObject({ alert: true });
    await expect(confirm).toBeFocused();
    await buttonsInView();
    await shot(page, `refused-${width}x${height}`);
  });
}

test('a double click sends one request; a lost answer after a change that worked; two tabs', async ({
  page,
  context,
}) => {
  const errors = watch(page);
  const posts: string[] = [];
  page.on('request', (r) => {
    if (r.method() === 'POST' && r.url().includes('/retire')) posts.push(r.url());
  });
  await openTab(page);
  const other = await context.newPage();
  await openTab(other);

  // The server does the change, the answer never arrives.
  await page.route('**/retire', async (route) => {
    await route.fetch();
    await route.abort();
  });
  await retire(page, `${TAG}-a`).click();
  await dialogOf(page).getByRole('button', { name: 'Retire site' }).dblclick();
  const alert = dialogOf(page).getByRole('alert');
  await expect(alert).toContainText('may or may not have been retired');
  expect(posts).toHaveLength(1);
  expect(await retired(`${TAG}-a`)).toBe(true);
  await expect(site(page, `${TAG}-a`)).toHaveCount(0);
  // Q331: the focus stays where it was.
  expect(await focused(page)).toBe('BUTTON Retire site');
  await shot(page, 'lost-answer');
  // The keyboard still works in the confirm: the next Tab stays inside it.
  await page.keyboard.press('Tab');
  expect(
    await page.evaluate(() => document.activeElement?.closest('[role="alertdialog"]') !== null),
  ).toBe(true);
  await page.unroute('**/retire');
  await dialogOf(page).getByRole('button', { name: 'Retire site' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Retired DATOMS site' })).toBeFocused();

  // The second tab still has the row. Retiring there changes nothing and ends well.
  await other.bringToFront();
  await retire(other, `${TAG}-a`).click();
  await dialogOf(other).getByRole('button', { name: 'Retire site' }).click();
  await expect(other.getByRole('status').filter({ hasText: 'Retired DATOMS site' })).toContainText(
    `${TAG} Alpha`,
  );
  await expect(site(other, `${TAG}-a`)).toHaveCount(0);
  const { rows } = await withDb((q) =>
    q(
      `SELECT count(*)::int AS n FROM audit.log a JOIN core.source_site s ON s.id::text = a.target_id::text
        WHERE a.action = 'admin.catalogue_changed' AND s.external_id = $1`,
      [`${TAG}-a`],
    ),
  );
  expect(rows).toEqual([{ n: 1 }]);
  expect(await retired(`${TAG}-b`)).toBe(false);
  expect(errors.filter((e) => !isRefusal(e))).toEqual([]);
});
