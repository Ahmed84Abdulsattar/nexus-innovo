import AxeBuilder from '@axe-core/playwright';
import { mkdirSync } from 'node:fs';
import process from 'node:process';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { withPerProjectAccess } from './access-mode';
import { withDb } from './db';

// These tests are about project scope: they run with per-project access, the way back of ADR 0024 (access-mode.ts).
withPerProjectAccess();

// QA of D21-06h in a real browser against the REAL local API: what jsdom cannot prove. Layout with the longest and
// right-to-left names at 390, 768 and 1440 px in light and dark, axe on the project page, the keyboard and the focus,
// paging through thousands of sites with equal names by the real cursor, and the requests each user makes.
test.skip(process.env['E2E_DB_READY'] !== '1', 'Local PostgreSQL is not available.');

const TAG = 'qa-d21-06h';
const GONE = `${TAG}-gone`;
const GONE_PROJECT = `${TAG} Gone Yard`;
const LONG = `${TAG}-long`;
// 500 characters, the most the DATOMS client keeps of a site name (SITE_NAME_MAX_CHARS), with no place to break.
const LONG_NAME = `${TAG}_${'W'.repeat(500 - TAG.length - 1)}`;
const HTML_NAME = `${TAG} <img src=x onerror="window.pwned=1"><b>Yard</b>`;
const RTL_NAME = `${TAG} \u0645\u0634\u0631\u0648\u0639 \u0648\u0627\u062d\u0629 \u0627\u0644\u062e\u0644\u064a\u062c`;
const SAME_NAME = `${TAG} same name`;
/** Seeded scope: the project manager has samples 1 to 4, the viewer none. */
const SAMPLE = (n: number) => `00000000-0000-4000-8000-00000000e0${String(n).padStart(2, '0')}`;

// The first page load compiles the app, which took over 3 minutes on a loaded machine.
test.describe.configure({ timeout: 300_000 });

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
  });
}

/** Returns the id of a project whose only source is one site. */
async function seed(): Promise<string> {
  return withDb(async (q) => {
    const site = (
      externalId: string,
      name: string | null,
      type: string | null,
      position: [number, number] | null = null,
      retired = false,
    ) =>
      q(
        `INSERT INTO core.source_site (source_system, external_id, name, site_type_id, site_type_name, latitude,
                                       longitude, first_seen_at, last_seen_at, retired_at)
         VALUES ('datoms', $1, $2, $3, $4, $5, $6, now() - interval '3 days', now() - interval '1 hour',
                 CASE WHEN $7 THEN now() - interval '1 minute' END)`,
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
    const link = (project: string, externalId: string) =>
      q(
        `INSERT INTO core.project_source (project_id, source_system, external_id, link_method)
         VALUES ($1, 'datoms', $2, 'auto_name')`,
        [project, externalId],
      );
    const project = async (name: string) =>
      (
        (
          await q(
            `INSERT INTO core.project (name, name_changed_at) VALUES ($1, now() - interval '2 days') RETURNING id`,
            [name],
          )
        ).rows[0] as { id: string }
      ).id;
    const gone = await project(GONE_PROJECT);
    const solo = await project(`${TAG} solo project`);
    await site(`${TAG}-solo`, LONG_NAME, null);
    await link(solo, `${TAG}-solo`);

    await site(GONE, GONE_PROJECT, 'Depot', [25.2, 55.27], true);
    await site(LONG, LONG_NAME, LONG_NAME, [-89.123456, -179.123456]);
    await site(`${TAG}-html`, HTML_NAME, '<script>window.pwned=1</script>');
    await site(`${TAG}-rtl`, RTL_NAME, RTL_NAME, [0, 0]);
    await site(`${TAG}-bare`, null, null);
    // Sample 2: five sites (a fold); sample 5, which the project manager cannot see: one.
    for (const n of [1, 2]) {
      await site(`${TAG}-pm-${n}`, `${TAG} own site ${n}`, null);
      await link(SAMPLE(2), `${TAG}-pm-${n}`);
    }
    for (const s of ['long', 'html', 'rtl']) await link(SAMPLE(2), `${TAG}-${s}`);
    await site(`${TAG}-other`, `${TAG} other site`, 'Depot');
    await link(SAMPLE(5), `${TAG}-other`);
    await link(SAMPLE(1), `${TAG}-one`);
    await site(`${TAG}-one`, `${TAG} single site`, null);

    const todo = (externalId: string, payload: object, suggested: string | null = null) =>
      q(
        `INSERT INTO integration.link_todo (source_system, entity_type, external_id, payload, suggested_project_id)
         VALUES ('datoms', 'site', $1, $2::jsonb, $3)`,
        [externalId, JSON.stringify({ siteExternalId: externalId, ...payload }), suggested],
      );
    await todo(GONE, { reason: 'name_match', name: GONE_PROJECT, recordRetired: true }, gone);
    await todo(LONG, {
      reason: 'invalid_site_name',
      name: LONG_NAME,
      siteTypeName: LONG_NAME,
      latitude: -89.123456,
      longitude: -179.123456,
    });
    return solo;
  });
}

interface HealthAnswer {
  jobs: Record<string, unknown>[];
  budget: { windows: Record<string, unknown>[] };
}
/** A run as the worker stores it when List Sites answers 403, and every site and project code in the last 24 h. */
function patchHealth(json: HealthAnswer): void {
  const at = '2026-12-14T20:30:00.000Z';
  const job = json.jobs.find((j) => j['job'] === 'catalogue_sync')!;
  job['lastRun'] = {
    id: '1',
    job: 'catalogue_sync',
    status: 'partial',
    startedAt: at,
    finishedAt: at,
    durationMs: 2000,
    itemsRead: 22,
    itemsWritten: 0,
    apiCalls: 2,
    creditsUsed: 0,
    lagSeconds: null,
    error: null,
    detailsState: 'ok',
    details: {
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
      linkTodos: 0,
      warnings: [{ code: 'sites_forbidden' }, { code: 'project_write_busy', count: 12 }],
      sites: {
        state: 'forbidden',
        listed: 0,
        total: null,
        complete: false,
        inserted: 0,
        updated: 0,
        unchanged: 0,
        reappeared: 0,
        retired: 0,
        invalid: 0,
      },
      mode: 'live',
    },
  };
  job['warnings24h'] = [
    'sites_forbidden',
    'sites_incomplete',
    'sites_failed',
    'site_retire_blocked',
    'projects_retired',
    'project_write_refused',
    'project_write_busy',
  ].map((code) => ({ code, runs: 24, lastSeenAt: at }));
  for (const w of json.budget.windows) {
    Object.assign(w, {
      calls: 1_234_567 + 3_000,
      bulkCalls: 1_000,
      listCalls: 1_000,
      eventCalls: 1_000,
      siteCalls: 1_234_567,
    });
  }
}

async function signInAs(page: Page, who: 'Admin' | 'Viewer' | 'Project manager') {
  const header = page.getByRole('banner');
  await header.getByRole('button', { name: 'User menu' }).click();
  await page.getByRole('menuitem', { name: `Sign in as ${who}` }).click();
  await expect(header.getByText(`Demo ${who}`)).toBeAttached();
}

const axe = async (page: Page) =>
  (await new AxeBuilder({ page }).analyze()).violations.map((v) => `${v.id}: ${v.nodes.length}`);

/** How far an element's content is wider than it, in px (0 when it fits). */
const sideways = (target: Locator) =>
  target.evaluate((el) => Math.max(0, el.scrollWidth - el.clientWidth));
const pageSideways = (page: Page) =>
  page.evaluate(() => Math.max(0, document.documentElement.scrollWidth - window.innerWidth));
/** Controls under 44 px high inside `scope`. */
const small = (page: Page, scope: string) =>
  page.evaluate(
    (s) =>
      [...document.querySelectorAll<HTMLElement>(s)]
        .flatMap((root) => [
          ...root.querySelectorAll<HTMLElement>('button, a, summary, select, input'),
        ])
        .filter((el) => el.offsetParent !== null)
        .map((el) => ({
          text: (el.textContent || el.id).trim().slice(0, 30),
          h: el.getBoundingClientRect().height,
        }))
        .filter((x) => x.h < 43.5),
    scope,
  );

let soloProject = '';
test.beforeEach(async () => {
  await cleanup();
  soloProject = await seed();
});
test.afterAll(cleanup);

for (const { width, height, scheme } of [
  { width: 390, height: 844, scheme: 'light' },
  { width: 390, height: 844, scheme: 'dark' },
  { width: 768, height: 1024, scheme: 'light' },
  { width: 1440, height: 900, scheme: 'light' },
  { width: 1440, height: 900, scheme: 'dark' },
] as const) {
  test.describe(`${width} px, ${scheme}`, () => {
    test.use({ viewport: { width, height }, colorScheme: scheme });
    // UI-01: Nexus is dark from the first paint and ignores the OS preference; the parked light
    // theme is the stored choice.
    test.beforeEach(({ page }) =>
      page.addInitScript((t) => localStorage.setItem('nexus.theme', t), scheme),
    );
    const name = `qa-${width}-${scheme}`;

    test('the sites tab and the project page: longest, right-to-left and HTML names', async ({
      page,
    }) => {
      await page.goto(`/admin/linking?tab=sites&status=all&q=${TAG}`, {
        waitUntil: 'domcontentloaded',
      });
      await signInAs(page, 'Admin');
      expect(await page.evaluate(() => document.documentElement.dataset['theme'])).toBe(scheme);
      const row = (externalId: string) =>
        page
          .getByRole(width >= 1280 ? 'row' : 'article')
          .filter({ has: page.getByText(externalId, { exact: true }) });
      await expect(row(LONG)).toContainText(LONG_NAME);
      await expect(row(LONG)).toContainText('Latitude -89.123456, longitude -179.123456');
      await expect(row(`${TAG}-rtl`)).toContainText('Latitude 0, longitude 0');
      await expect(row(`${TAG}-html`)).toContainText(HTML_NAME);
      await expect(row(`${TAG}-bare`)).toContainText('The source gave no position');
      await expect(row(GONE)).toContainText('No longer listed');
      expect(await page.evaluate(() => 'pwned' in window)).toBe(false);
      await shot(page, `${name}-tab`);
      expect(await axe(page)).toEqual([]);
      expect(await small(page, 'main')).toEqual([]);
      expect(await pageSideways(page)).toBe(0);

      // One site is a line; more than three are behind a fold. Both on the project page, with axe.
      await page.goto(`/projects/${soloProject}`, { waitUntil: 'domcontentloaded' });
      const line = page.getByText(/^DATOMS IoT Platform site:/);
      await expect(line).toContainText(LONG_NAME);
      await expect(line).toContainText('DATOMS IoT Platform gave no site type');
      await shot(page, `${name}-project-line`);
      expect(await axe(page)).toEqual([]);
      expect(await pageSideways(page)).toBe(0);
      await page.goto(`/projects/${SAMPLE(2)}`, { waitUntil: 'domcontentloaded' });
      // Five sites of DATOMS and the seeded one of the sample source: the count names no source (Q180).
      const fold = page.getByText(/^Source sites \(\d\)$/);
      await expect(fold).toBeVisible();
      await fold.focus();
      await page.keyboard.press('Enter');
      const lines = page.getByRole('list', { name: 'DATOMS IoT Platform sites' });
      await expect(lines.getByText(HTML_NAME)).toBeVisible();
      for (const n of [1, 2]) await expect(lines.getByText(`${TAG} own site ${n}`)).toBeVisible();
      await expect(lines.getByText(RTL_NAME).first()).toBeVisible();
      await expect(page.getByText('Recent events')).toBeAttached();
      await shot(page, `${name}-project`);
      expect(await axe(page)).toEqual([]);
      expect((await fold.boundingBox())!.height).toBeGreaterThanOrEqual(43.5);
      expect(await pageSideways(page)).toBe(0);
      expect(await page.evaluate(() => 'pwned' in window)).toBe(false);
    });

    test('a site DATOMS no longer lists: confirmed by the admin, and the project page names no site', async ({
      page,
    }) => {
      await page.goto(`/admin/linking?q=${GONE}`, { waitUntil: 'domcontentloaded' });
      await signInAs(page, 'Admin');
      const item = page.getByRole('article');
      await expect(item).toHaveCount(1);
      await expect(item).toContainText('DATOMS no longer lists this site.');
      expect(await axe(page)).toEqual([]);
      await item.getByRole('button', { name: /Confirm link/ }).click();
      const dialog = page.getByRole('alertdialog');
      await expect(dialog).toContainText('You can still link it.');
      expect(await axe(page)).toEqual([]);
      expect(await small(page, '[role=alertdialog]')).toEqual([]);
      expect(await sideways(dialog)).toBe(0);
      await dialog.getByRole('button', { name: 'Confirm link' }).click();
      await expect(page.getByRole('status')).toContainText(`Linked site ${GONE_PROJECT}`);
      await page.goto(`/admin/linking?tab=sites&status=retired&q=${GONE}`, {
        waitUntil: 'domcontentloaded',
      });
      const project = page.getByRole('link', { name: GONE_PROJECT, exact: true });
      await expect(page.getByText('Linked by an administrator')).toBeVisible();
      await project.click();
      await expect(page.getByRole('heading', { level: 1, name: GONE_PROJECT })).toBeVisible();
      await expect(page.getByText(/^DATOMS.* sites?/)).toHaveCount(0);
      await expect(page.getByText(/ sites?(:| \()/)).toHaveCount(0);
    });

    test('integration health with every site warning, a refused site list and large counts', async ({
      page,
    }) => {
      // The real answer with the catalogue run and the budget replaced: the API shares one answer for 20 s, so rows
      // seeded here could reach the specs that run before or after. The shapes are those of the shared schema.
      await page.route('**/v1/admin/integrations/health', async (route) => {
        const response = await route.fetch();
        if (!response.ok()) return route.fulfill({ response });
        const json = (await response.json()) as HealthAnswer;
        patchHealth(json);
        return route.fulfill({ response, json });
      });
      await page.goto('/admin/linking', { waitUntil: 'domcontentloaded' });
      await signInAs(page, 'Admin');
      await page.goto('/admin/integrations', { waitUntil: 'domcontentloaded' });
      const card = page.locator('[data-job="catalogue_sync"]');
      const note = card.getByRole('group', { name: 'DATOMS sites are not read' });
      // 20:30 UTC is 00:30 the next day in Dubai, whatever the browser's time zone.
      await expect(note).toContainText('by the run at 15 Dec 2026, 00:30:00 (Dubai)');
      await expect(card).toContainText('not read: not allowed by the DATOMS key');
      const budget = page.locator('section', {
        has: page.getByRole('heading', { name: 'DATOMS call budget' }),
      });
      await expect(budget.getByText('1,234,567').filter({ visible: true }).first()).toBeVisible();
      await shot(page, `${name}-health`);
      expect(await axe(page)).toEqual([]);
      expect(await small(page, 'main')).toEqual([]);
      expect(await pageSideways(page)).toBe(0);
    });
  });
}

for (const [width, height] of [
  [390, 844],
  [1440, 900],
] as const) {
  test.describe(`${width} px, dialogs`, () => {
    test.use({ viewport: { width, height } });

    test('BUG B5: the longest site name fits the dismiss dialog and the message after it', async ({
      page,
    }) => {
      await page.goto(`/admin/linking?q=${LONG}`, { waitUntil: 'domcontentloaded' });
      await signInAs(page, 'Admin');
      const item = page.getByRole('article');
      await expect(item).toHaveCount(1);
      await expect(item).toContainText('Site name not usable');
      expect(await pageSideways(page)).toBe(0);
      await item.getByRole('button', { name: /Dismiss/ }).click();
      const dialog = page.getByRole('alertdialog');
      await expect(dialog).toContainText('Dismissing blocks automatic linking');
      await shot(page, `qa-${width}-dismiss-long`);
      const inDialog = await sideways(dialog);
      await dialog.getByRole('button', { name: 'Dismiss item' }).click();
      await expect(page.getByRole('status')).toContainText('Dismissed');
      await shot(page, `qa-${width}-dismissed-long`);
      expect({ inDialog, onPage: await pageSideways(page) }).toEqual({ inDialog: 0, onPage: 0 });
    });
  });
}

test.describe('keyboard only, 1440 px', () => {
  test.use({ viewport: { width: 1440, height: 900 } });
  /** Presses Tab until `target` has the focus; fails when it is not reached. */
  async function tabTo(page: Page, target: Locator, max = 60) {
    for (let i = 0; i < max; i += 1) {
      await page.keyboard.press('Tab');
      if (await target.evaluate((el) => el === document.activeElement)) return;
    }
    throw new Error('not reachable with Tab');
  }

  test('the tab, the filters and the project link', async ({ page }) => {
    await page.goto(`/admin/linking?q=${TAG}`, { waitUntil: 'domcontentloaded' });
    await signInAs(page, 'Admin');
    await expect(page.getByRole('article')).toHaveCount(2);
    await tabTo(page, page.getByRole('tab', { name: 'Items to link' }));
    await page.keyboard.press('ArrowRight');
    const tab = page.getByRole('tab', { name: 'DATOMS sites' });
    await expect(tab).toBeFocused();
    const outline = await tab.evaluate((el) => {
      const s = getComputedStyle(el);
      return `${s.outlineStyle} ${s.outlineWidth} ${s.boxShadow}`;
    });
    expect(outline).not.toBe('none 0px none');
    await tabTo(page, page.getByLabel('In the DATOMS list'));
    await page.keyboard.type('All');
    await expect(page).toHaveURL(/status=all/);
    await tabTo(page, page.getByLabel('Search id or name'));
    await page.keyboard.type(`${TAG}-one`);
    await expect(page).toHaveURL(new RegExp(`status=all&q=${TAG}-one$`));
    await expect(page.getByRole('row')).toHaveCount(2);
    await tabTo(page, page.getByRole('table').getByRole('link').first());
    await page.keyboard.press('Enter');
    await expect(page.getByText(`${TAG} single site`)).toBeVisible();
  });

  test('BUG B6: closing a dialog, or loading the last page, does not lose the place', async ({
    page,
  }) => {
    await withDb((q) =>
      q(
        `INSERT INTO core.source_site (source_system, external_id, name, first_seen_at, last_seen_at)
         SELECT 'datoms', $1 || '-more-' || n, $1 || ' more', now(), now() FROM generate_series(1, 26) AS n`,
        [TAG],
      ),
    );
    await page.goto(`/admin/linking?q=${GONE}`, { waitUntil: 'domcontentloaded' });
    await signInAs(page, 'Admin');
    const focused = () =>
      page.evaluate(() => {
        const el = document.activeElement;
        return el === null || el === document.body ? 'nothing' : (el.textContent ?? '').trim();
      });
    const open = page.getByRole('button', { name: /Confirm link/ });
    await open.focus();
    await page.keyboard.press('Enter');
    const dialog = page.getByRole('alertdialog');
    await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    const afterDialog = await focused();

    await page.goto(`/admin/linking?tab=sites&q=${TAG}-more`, { waitUntil: 'domcontentloaded' });
    const more = page.getByRole('button', { name: 'Load more sites' });
    await more.focus();
    await page.keyboard.press('Enter');
    await expect(page.getByText('26 sites shown, by name')).toBeVisible();
    const afterLoad = await focused();
    expect({ afterDialog, afterLoad }).toEqual({
      afterDialog: expect.stringContaining('Confirm link'),
      afterLoad: expect.not.stringMatching(/^nothing$/),
    });
  });
});

test.describe('the real API, 1440 px', () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test('thousands of sites, 60 with one name: 25 at a time, each once', async ({ page }) => {
    await withDb((q) =>
      q(
        `INSERT INTO core.source_site (source_system, external_id, name, first_seen_at, last_seen_at)
         SELECT 'datoms', $1 || '-bulk-' || n, CASE WHEN n <= 60 THEN $2 ELSE $1 || ' bulk ' || n END, now(), now()
           FROM generate_series(1, 3000) AS n`,
        [TAG, SAME_NAME],
      ),
    );
    await page.goto('/admin/linking?tab=sites&linked=false', { waitUntil: 'domcontentloaded' });
    await signInAs(page, 'Admin');
    await expect(page.getByText('25 sites shown, by name, more available')).toBeVisible();
    await expect(page.getByRole('row')).toHaveCount(26);
    await page.getByLabel('Search id or name').fill(SAME_NAME);
    await expect(page).toHaveURL(/q=/);
    const more = page.getByRole('button', { name: 'Load more sites' });
    for (const shown of [50, 60]) {
      await expect(more).toBeEnabled();
      await more.click();
      await expect(page.getByText(new RegExp(`^${shown} sites shown`))).toBeVisible();
    }
    await expect(more).toHaveCount(0);
    const ids = await page.getByRole('row').locator('code').allTextContents();
    expect(ids).toHaveLength(60);
    expect(new Set(ids).size).toBe(60);
  });

  test('BUG B7: a project with no DATOMS source shows no DATOMS site', async ({ page }) => {
    // Sample 3 has one source, of the system `sample` (db/seeds/dev-sample-projects.sql).
    const { rows } = await withDb((q) =>
      q(
        `SELECT source_system FROM core.project_source WHERE project_id = $1 AND unlinked_at IS NULL`,
        [SAMPLE(3)],
      ),
    );
    expect(rows).toEqual([{ source_system: 'sample' }]);
    await page.goto('/', { waitUntil: 'domcontentloaded' });
    await signInAs(page, 'Admin');
    await page.goto(`/projects/${SAMPLE(3)}`, { waitUntil: 'domcontentloaded' });
    await expect(page.getByRole('heading', { level: 1, name: 'Sample project 03' })).toBeVisible();
    expect(await page.getByText(/^DATOMS.* sites?/).allTextContents()).toEqual([]);
    // Q180 (a): the line names the source as Nexus holds it.
    await expect(page.getByText(/^Sample data \(local and dev only\) site:/)).toContainText(
      'Sample project 03',
    );
  });

  test('who sees what: own sites on the project page, no admin request, nothing left after a change of user', async ({
    page,
  }) => {
    const requests: string[] = [];
    page.on('request', (r) => {
      if (/\/v1\/(admin|projects\/)/.test(r.url())) requests.push(new URL(r.url()).pathname);
    });
    await page.goto(`/admin/linking?tab=sites&q=${TAG}`, { waitUntil: 'domcontentloaded' });
    await signInAs(page, 'Admin');
    await expect(page.getByText(`${TAG} other site`)).toBeVisible();

    requests.length = 0;
    await signInAs(page, 'Project manager');
    await expect(page.getByRole('heading', { level: 1, name: 'Page not found' })).toBeVisible();
    await expect(page.locator('body')).not.toContainText(TAG);
    await page.goto(`/projects/${SAMPLE(1)}`, { waitUntil: 'domcontentloaded' });
    await expect(page.getByText(`${TAG} single site`)).toBeVisible();
    await expect(page.locator('body')).not.toContainText('other site');
    // Sample 5 is another project: 404, with nothing of it.
    const [answer] = await Promise.all([
      page.waitForResponse((r) => r.url().endsWith(`/v1/projects/${SAMPLE(5)}`)),
      page.goto(`/projects/${SAMPLE(5)}`, { waitUntil: 'domcontentloaded' }),
    ]);
    expect(answer.status()).toBe(404);
    await expect(page.getByRole('heading', { level: 1 })).toContainText(/not found/i);
    await expect(page.locator('body')).not.toContainText(TAG);

    await page.goto(`/projects/${SAMPLE(1)}`, { waitUntil: 'domcontentloaded' });
    await expect(page.getByText(`${TAG} single site`)).toBeVisible();
    await signInAs(page, 'Viewer');
    await expect(page.getByRole('heading', { level: 1 })).toContainText(/not found/i);
    await expect(page.locator('body')).not.toContainText(TAG);
    expect(requests.filter((r) => r.startsWith('/v1/admin'))).toEqual([]);
  });
});
