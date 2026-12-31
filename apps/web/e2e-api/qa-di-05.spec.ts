import { mkdirSync } from 'node:fs';
import process from 'node:process';
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import { withPerProjectAccess } from './access-mode';
import { type Query, withDb } from './db';

// These tests are about project scope: they run with per-project access, the way back of ADR 0024 (access-mode.ts).
withPerProjectAccess();

// QA DI-05: what jsdom cannot prove about "Report a data issue" and "My reports", against the REAL local API
// (AUTH_MODE=dev) and this run's own database (`nexus_e2e_api_<suffix>`, see db.ts): every button that had no browser
// test (explorer series, Box 2 and Box 3 headers, a Box 3 value, an energy row, the asset panel) by keyboard with
// focus return, sizes, contrast and overflow at 390, 768 and 1440 px; a slow and a lost answer; a session that
// ended; the permission removed for real; the limits as PostgreSQL counts them; equal times across a page border.
// The project manager is used because the viewer has no explorer; the seed gives them sample project 01. No DATOMS
// call is made.
test.skip(process.env['E2E_DB_READY'] !== '1', 'Local PostgreSQL is not available.');

const TAG = 'e2e-qa-di-05';
const apiOrigin = `http://localhost:${process.env['E2E_API_PORT'] ?? 3300}`;
const PROJECT_01 = '00000000-0000-4000-8000-00000000e001';
const PROJECT_02 = '00000000-0000-4000-8000-00000000e002';
/** The seeded group of the project managers (db/seeds/dev-roles.sql). */
const MANAGERS = '00000000-0000-4000-8000-00000000a003';
const GENERATOR = 'QA DI generator';
const CRANE = 'QA DI crane';

const shotsDir = process.env['E2E_SHOTS_DIR'];
if (shotsDir) mkdirSync(shotsDir, { recursive: true });
const shot = (page: Page, name: string) =>
  shotsDir ? page.screenshot({ path: `${shotsDir}/${name}.png` }) : undefined;

let generatorId = '';
let craneId = '';

async function cleanup(q: Query) {
  const ids = '(SELECT id FROM core.asset WHERE external_id LIKE $1)';
  // Every report of this run's own database: a report from a box header names no asset.
  await q('DELETE FROM events.data_issue_read');
  await q('DELETE FROM events.data_issue');
  for (const table of [
    'telemetry.latest_packet',
    'telemetry.asset_parameter',
    'core.asset_project_period',
  ])
    await q(`DELETE FROM ${table} WHERE asset_id IN ${ids}`, [`${TAG}-%`]);
  await q('DELETE FROM core.asset WHERE external_id LIKE $1', [`${TAG}-%`]);
  await q('DELETE FROM telemetry.parameter WHERE source_type_name = $1', [`${TAG} DG`]);
}

const seed = () =>
  withDb(async (q) => {
    await cleanup(q);
    const add = async (n: number, name: string, type: string) => {
      const { rows } = await q(
        `INSERT INTO core.asset (project_id, asset_type_id, kind, name, source_system, external_id, source_type_name,
                                 source_type_id)
         VALUES ($1, (SELECT id FROM core.asset_type WHERE code = $2), 'physical', $3, 'sample', $4, $5, '18')
         RETURNING id`,
        [PROJECT_01, type, name, `${TAG}-${n}`, `${TAG} DG`],
      );
      const { id } = rows[0] as { id: string };
      await q(
        "UPDATE core.asset_project_period SET valid_from = now() - interval '3 days' WHERE asset_id = $1",
        [id],
      );
      return id;
    };
    generatorId = await add(1, GENERATOR, 'diesel_generator');
    craneId = await add(2, CRANE, 'tower_crane');
    await q(
      `WITH p AS (
         INSERT INTO telemetry.parameter (source_system, source_type_name, key, display_name, unit, category)
         VALUES ('sample', $2, 'qa_kw', 'Active power', 'kW', 'energy') RETURNING id)
       INSERT INTO telemetry.asset_parameter (asset_id, parameter_id) SELECT $1, id FROM p`,
      [generatorId, `${TAG} DG`],
    );
    for (const id of [generatorId, craneId])
      await q(
        `INSERT INTO telemetry.latest_packet (asset_id, ts, values)
         VALUES ($1, date_trunc('milliseconds', now()) - interval '20 seconds', '{"qa_kw": 250.5}'::jsonb)`,
        [id],
      );
  });

interface Stored {
  project_id: string;
  asset_id: string | null;
  parameter_key: string | null;
  data_from: Date | null;
  data_to: Date | null;
  context: string;
  description: string;
  length: number;
}
const stored = () =>
  withDb(
    async (q) =>
      (
        await q(
          `SELECT project_id, asset_id, parameter_key, data_from, data_to, context, description,
                  char_length(description) AS length
             FROM events.data_issue ORDER BY reported_at, id`,
        )
      ).rows as Stored[],
  );

async function headersOf(request: APIRequestContext, user: string) {
  const token = await request.post(`${apiOrigin}/v1/dev/token`, { data: { user } });
  const { accessToken } = (await token.json()) as { accessToken: string };
  return { Authorization: `Bearer ${accessToken}` };
}

async function signIn(page: Page, theme = 'light') {
  await page.addInitScript((value) => localStorage.setItem('nexus.theme', value), theme);
  await page.goto('/');
  const header = page.getByRole('banner');
  await header.getByRole('button', { name: 'User menu' }).click();
  await page.getByRole('menuitem', { name: 'Sign in as Project manager' }).click();
  await expect(header.getByText('Demo Project manager')).toBeAttached();
}

const openerOf = (page: Page, about: string) =>
  page.getByRole('button', { name: `Report a data issue: ${about}`, exact: true });
const dialogOf = (page: Page) => page.getByRole('dialog', { name: 'Report a data issue' });
const boxOf = (page: Page) => dialogOf(page).getByRole('textbox', { name: 'Description' });

/** No sideways scroll of the page, and the box of `opener` is at least 44 px both ways and inside the window. */
async function checkOpener(page: Page, opener: Locator) {
  await opener.scrollIntoViewIfNeeded();
  const box = (await opener.boundingBox())!;
  expect(Math.round(box.width)).toBeGreaterThanOrEqual(44);
  expect(Math.round(box.height)).toBeGreaterThanOrEqual(44);
  const width = await page.evaluate(() => window.innerWidth);
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(width);
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth),
  ).toBeLessThanOrEqual(0);
}
async function axeOf(page: Page, root: string) {
  const { violations } = await new AxeBuilder({ page }).include(root).analyze();
  expect(violations.map((v) => `${v.id}: ${v.nodes[0]?.html ?? ''}`)).toEqual([]);
}
/** The dialog fits the window, scrolls only downwards, and its targets are 44 px high. */
async function checkDialog(page: Page) {
  const dialog = dialogOf(page);
  const { fits, sideways, small } = await dialog.evaluate((el) => {
    const r = el.getBoundingClientRect();
    return {
      fits: r.left >= 0 && r.top >= 0 && r.right <= innerWidth && r.bottom <= innerHeight,
      sideways: el.scrollWidth - el.clientWidth,
      small: [...el.querySelectorAll('button, a, textarea')]
        .filter((t) => t.getBoundingClientRect().height < 43.5)
        .map((t) => t.outerHTML),
    };
  });
  expect({ fits, sideways, small }).toEqual({ fits: true, sideways: 0, small: [] });
  await axeOf(page, '[data-report-dialog]');
}

test.beforeEach(seed);
test.afterAll(async () => {
  await withDb(cleanup);
});

for (const run of [
  { name: '1440', width: 1440, height: 900, theme: 'light' },
  { name: '1440-dark', width: 1440, height: 900, theme: 'dark' },
  { name: '768', width: 768, height: 1024, theme: 'light' },
  { name: '390', width: 390, height: 844, theme: 'light' },
  { name: '390-dark', width: 390, height: 844, theme: 'dark' },
]) {
  test.describe(`at ${run.name} px`, () => {
    test.use({ viewport: { width: run.width, height: run.height } });
    const phone = run.width < 768;

    test('every button without a browser test: by keyboard, focus back, and the row it stores', async ({
      page,
    }) => {
      await signIn(page, run.theme);
      const dialog = dialogOf(page);

      /** Opens by keyboard, leaves with Escape, opens again, writes, sends by keyboard, and closes. */
      const byKeyboard = async (about: string, text: string, shotName?: string) => {
        const opener = openerOf(page, about);
        await expect(opener).toBeVisible();
        await checkOpener(page, opener);
        await opener.focus();
        await page.keyboard.press('Enter');
        await expect(boxOf(page)).toBeFocused();
        await checkDialog(page);
        if (shotName) await shot(page, `qa-di-05-${shotName}-${run.name}`);
        await page.keyboard.press('Escape');
        await expect(dialog).toHaveCount(0);
        await expect(opener).toBeFocused();

        await page.keyboard.press('Space');
        await expect(boxOf(page)).toBeFocused();
        await page.keyboard.type(text);
        // Description, My reports, Cancel, Send.
        for (const name of ['My reports', 'Cancel', 'Send']) {
          await page.keyboard.press('Tab');
          // By role: a button's label sits in its own span (the busy width stack, UI-01), so the text is not
          // the focused element.
          const role = name === 'My reports' ? 'link' : 'button';
          await expect(dialog.getByRole(role, { name, exact: true })).toBeFocused();
        }
        await page.keyboard.press('Enter');
        await expect(dialog.getByText(/^Sent\./)).toBeFocused();
        await page.keyboard.press('Escape');
        await expect(dialog).toHaveCount(0);
        await expect(opener).toBeFocused();
      };

      // The project page: both box headers, then a value of Box 3.
      await page.goto(`/projects/${PROJECT_01}`);
      if (phone) await page.getByRole('tab', { name: 'Boxes' }).click();
      await byKeyboard('Equipment', 'Box 2 header');
      await byKeyboard('Energy', 'Box 3 header');
      if (phone)
        await page
          .getByRole('region', { name: 'Energy' })
          .getByRole('button', { name: 'Details' })
          .click();
      await byKeyboard(`Active power, ${GENERATOR}`, 'Box 3 value', 'box3');
      await axeOf(page, 'main');
      await shot(page, `qa-di-05-boxes-${run.name}`);

      // The asset panel; on a phone it is a sheet, so the report dialog opens above another dialog.
      await page.goto(`/projects/${PROJECT_01}?asset=${craneId}`);
      await byKeyboard(CRANE, 'Asset panel', 'panel');
      if (phone) await expect(page.getByRole('dialog', { name: CRANE })).toBeVisible();

      await page.goto(`/projects/${PROJECT_01}/energy`);
      await byKeyboard(GENERATOR, 'Energy row', 'energy');
      await axeOf(page, 'main');

      // The explorer: the range on screen is a fixed one, so the stored times can be checked exactly.
      const dubai = (ms: number) => new Date(ms + 4 * 3_600_000).toISOString().slice(0, 16);
      const to = Math.floor(Date.now() / 3_600_000) * 3_600_000;
      const from = to - 5 * 3_600_000;
      await page.goto(
        `/explorer?project=${PROJECT_01}&asset=${generatorId}&s=${generatorId}:qa_kw` +
          `&range=custom&from=${dubai(from)}&to=${dubai(to)}`,
      );
      await byKeyboard(`${GENERATOR} · Active power`, 'Explorer series', 'explorer');
      await axeOf(page, 'main');

      const rows = await stored();
      const base = { project_id: PROJECT_01, asset_id: null, parameter_key: null, data_to: null };
      const read = expect.any(Date) as Date;
      expect(rows.map(({ length: _length, ...row }) => row)).toEqual([
        { ...base, context: 'equipment_box', data_from: null, description: 'Box 2 header' },
        { ...base, context: 'energy_box', data_from: null, description: 'Box 3 header' },
        {
          ...base,
          context: 'energy',
          asset_id: generatorId,
          parameter_key: 'qa_kw',
          data_from: read,
          description: 'Box 3 value',
        },
        {
          ...base,
          context: 'asset_panel',
          asset_id: craneId,
          data_from: read,
          description: 'Asset panel',
        },
        {
          ...base,
          context: 'energy',
          asset_id: generatorId,
          data_from: read,
          description: 'Energy row',
        },
        {
          ...base,
          context: 'explorer',
          asset_id: generatorId,
          parameter_key: 'qa_kw',
          data_from: new Date(from),
          data_to: new Date(to),
          description: 'Explorer series',
        },
      ]);

      // My reports lists the six, newest first, and nothing moves sideways.
      await page.goto('/data-issues/mine');
      await expect(page.getByRole('article')).toHaveCount(6);
      await expect(page.getByRole('article').first()).toContainText('Explorer series');
      await axeOf(page, 'main');
    });

    test('awkward text and names stay inside the dialog and My reports, in their own direction', async ({
      page,
    }) => {
      const longName = `QA DI ${'W'.repeat(150)}`;
      await withDb((q) =>
        q('UPDATE core.asset SET name = $2 WHERE id = $1', [generatorId, longName]),
      );
      await signIn(page, run.theme);
      await page.goto(`/projects/${PROJECT_01}/energy`);
      const opener = openerOf(page, longName);
      await opener.click();
      const arabic = 'الوقود صفر (12.5)';
      const typed = `${arabic}\n${'W'.repeat(400)}\n<img src=x onerror=alert(1)> https://example.com/${'a'.repeat(200)}\n${'\u{1F600}'.repeat(40)}`;
      await boxOf(page).fill(typed);
      await checkDialog(page);
      await shot(page, `qa-di-05-awkward-${run.name}`);
      await dialogOf(page).getByRole('button', { name: 'Send' }).click();
      await expect(dialogOf(page).getByText(/^Sent\./)).toBeVisible();
      await dialogOf(page).getByRole('link', { name: 'My reports' }).click();

      const card = page.getByRole('article');
      await expect(card).toHaveCount(1);
      const text = card.locator('[data-user-text]');
      expect(await text.textContent()).toBe(typed);
      const layout = await card.evaluate((el) => {
        const user = el.querySelector('[data-user-text]')!;
        const right = el.getBoundingClientRect().right;
        return {
          direction: getComputedStyle(user).direction,
          isolation: getComputedStyle(user).unicodeBidi,
          around: getComputedStyle(user.previousElementSibling!).direction,
          images: el.querySelectorAll('img, a').length,
          outside: [...el.querySelectorAll('*')].filter(
            (c) => c.getBoundingClientRect().right > right + 1,
          ).length,
          hidden: user.scrollWidth - user.clientWidth,
          page: document.documentElement.scrollWidth - innerWidth,
        };
      });
      expect(layout).toEqual({
        direction: 'rtl',
        isolation: 'isolate',
        around: 'ltr',
        images: 0,
        outside: 0,
        hidden: 0,
        page: 0,
      });
      await axeOf(page, 'main');
      await shot(page, `qa-di-05-mine-awkward-${run.name}`);
    });
  });
}

test.describe('on a short phone', () => {
  test.use({ viewport: { width: 360, height: 480 } });
  test('Send can be reached when the keyboard leaves half a screen', async ({ page }) => {
    await signIn(page);
    await page.goto(`/assets/${generatorId}`);
    await openerOf(page, 'Active power').click();
    await boxOf(page).fill('Short screen');
    await checkDialog(page);
    await dialogOf(page).getByRole('button', { name: 'Send' }).click();
    await expect(dialogOf(page).getByText(/^Sent\./)).toBeInViewport();
  });
});

test.describe('sending, against the real API', () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test('a double click on a slow network stores one report', async ({ page }) => {
    await signIn(page);
    await page.goto(`/assets/${generatorId}`);
    let posts = 0;
    await page.route('**/v1/data-issues', async (route) => {
      posts += 1;
      await new Promise((resolve) => setTimeout(resolve, 1500));
      await route.continue();
    });
    await openerOf(page, 'Active power').click();
    await boxOf(page).fill('Slow');
    const send = dialogOf(page).getByRole('button', { name: 'Send' });
    await send.dblclick();
    await page.keyboard.press('Enter');
    await expect(dialogOf(page).getByText(/^Sent\./)).toBeVisible();
    expect(posts).toBe(1);
    expect(await stored()).toHaveLength(1);
  });

  test('the answer is lost after the report was stored: "Try again" does not store a second one', async ({
    page,
  }) => {
    await signIn(page);
    await page.goto(`/assets/${generatorId}`);
    await openerOf(page, GENERATOR).click();
    await boxOf(page).fill('Lost answer');
    await page.route('**/v1/data-issues', async (route) => {
      await route.fetch();
      await route.abort();
    });
    await dialogOf(page).getByRole('button', { name: 'Send' }).click();
    await expect(dialogOf(page).getByRole('alert')).toContainText(
      'may or may not have been stored',
    );
    expect(await stored()).toHaveLength(1);
    await page.unroute('**/v1/data-issues');
    const answer = page.waitForResponse((r) => r.url().endsWith('/v1/data-issues'));
    await dialogOf(page).getByRole('button', { name: 'Try again' }).click();
    expect((await answer).status()).toBe(200);
    await expect(dialogOf(page).getByText(/^Sent\./)).toBeVisible();
    expect(await stored()).toHaveLength(1);
  });

  test('a session that ended is said, and the text is still there after closing, Back and Forward', async ({
    page,
  }) => {
    await signIn(page);
    await page.goto(`/projects/${PROJECT_01}/equipment`);
    await page.getByRole('link', { name: GENERATOR }).click();
    await openerOf(page, 'Active power').click();
    await boxOf(page).fill('Session ended');
    // A token the API no longer takes: its own 401.
    await page.route('**/v1/data-issues', (route) =>
      route.continue({ headers: { ...route.request().headers(), authorization: 'Bearer ended' } }),
    );
    await dialogOf(page).getByRole('button', { name: 'Send' }).click();
    await expect(dialogOf(page).getByRole('alert')).toContainText('Your sign-in has ended');
    await page.unroute('**/v1/data-issues');
    await page.goBack();
    await expect(dialogOf(page)).toHaveCount(0);
    await page.goForward();
    await openerOf(page, 'Active power').click();
    await expect(boxOf(page)).toHaveValue('Session ended');
    await dialogOf(page).getByRole('button', { name: 'Send' }).click();
    await expect(dialogOf(page).getByText(/^Sent\./)).toBeVisible();
    expect(await stored()).toHaveLength(1);
  });

  test('the permission is taken away while the dialog is open: refused, nothing stored, and then no way in', async ({
    page,
  }) => {
    const key = "role_code = 'project_manager' AND permission_key = 'data_issue.report'";
    await signIn(page);
    await page.goto(`/assets/${generatorId}`);
    await openerOf(page, 'Active power').click();
    await boxOf(page).fill('No permission');
    try {
      await withDb((q) => q(`DELETE FROM access.role_permission WHERE ${key}`));
      await expect(async () => {
        await dialogOf(page)
          .getByRole('button', { name: /^(Send|Try again)$/ })
          .click();
        await expect(dialogOf(page).getByRole('alert')).toContainText(
          'You can no longer send data issue reports. Nothing was sent.',
          { timeout: 5000 },
        );
      }).toPass({ timeout: 30_000 });
      await expect(boxOf(page)).toHaveValue('No permission');
      expect(await stored()).toHaveLength(0);
      const asked: string[] = [];
      page.on('request', (r) => asked.push(r.url()));
      await page.goto(`/assets/${generatorId}`);
      await expect(page.getByRole('heading', { level: 1, name: GENERATOR })).toBeVisible();
      await expect(page.getByRole('button', { name: /^Report a data issue/ })).toHaveCount(0);
      await page.goto('/data-issues/mine');
      await expect(page.getByRole('heading', { name: 'Page not found' })).toBeVisible();
      // Project managers still receive reports (`data_issue.read`), so the bell asks its count (DI-07); nothing else.
      const reports = asked.filter((url) => url.includes('/v1/data-issues'));
      expect(reports.filter((url) => !url.endsWith('/v1/data-issues/unread-count'))).toEqual([]);
    } finally {
      await withDb((q) =>
        q(
          `INSERT INTO access.role_permission (role_code, permission_key)
           VALUES ('project_manager', 'data_issue.report') ON CONFLICT DO NOTHING`,
        ),
      );
    }
  });

  test('project access removed while the dialog is open: one refusal, the text stays, My reports is empty', async ({
    page,
  }) => {
    await signIn(page);
    await page.goto(`/assets/${generatorId}`);
    const send = dialogOf(page).getByRole('button', { name: /^(Send|Try again)$/ });
    await openerOf(page, GENERATOR).click();
    await boxOf(page).fill('Before');
    await send.click();
    await dialogOf(page).getByRole('button', { name: 'Close' }).click();
    await openerOf(page, GENERATOR).click();
    await boxOf(page).fill('After');
    const grant = [PROJECT_01, MANAGERS];
    await withDb((q) =>
      q('DELETE FROM access.project_access WHERE project_id = $1 AND entra_group_id = $2', grant),
    );
    try {
      await send.click();
      await expect(dialogOf(page).getByRole('alert')).toContainText('no longer available to you');
      await expect(boxOf(page)).toHaveValue('After');
      expect((await stored()).map((r) => r.description)).toEqual(['Before']);
      await page.goto('/data-issues/mine');
      await expect(page.getByText('You have not reported any data issues.')).toBeVisible();
      await expect(page.getByText('Sample project 01')).toHaveCount(0);
    } finally {
      await withDb((q) =>
        q('INSERT INTO access.project_access (project_id, entra_group_id) VALUES ($1, $2)', grant),
      );
    }
  });

  test('the limit is counted as PostgreSQL counts it: 1,000 emoji pass, one more never leaves the page', async ({
    page,
  }) => {
    await signIn(page);
    await page.goto(`/assets/${generatorId}`);
    await openerOf(page, 'Active power').click();
    const posts: string[] = [];
    page.on('request', (r) => {
      if (r.method() === 'POST' && r.url().endsWith('/v1/data-issues')) posts.push(r.url());
    });
    const send = dialogOf(page).getByRole('button', { name: 'Send' });
    await boxOf(page).fill('\u{1F600}'.repeat(1001));
    await expect(dialogOf(page).locator('[data-count]')).toHaveText('1,001 of 1,000 characters');
    await send.click();
    await expect(boxOf(page)).toBeFocused();
    expect(posts).toEqual([]);
    await boxOf(page).fill('\u{1F600}'.repeat(1000));
    await expect(dialogOf(page).locator('[data-count]')).toHaveText('1,000 of 1,000 characters');
    await send.click();
    await expect(dialogOf(page).getByText(/^Sent\./)).toBeVisible();
    await dialogOf(page).getByRole('button', { name: 'Close' }).click();

    await openerOf(page, 'Active power').click();
    await boxOf(page).fill('a\u0007b\u202Ec\u200B\t<b>d</b>\ne\u0301');
    await expect(dialogOf(page).locator('[data-count]')).toHaveText('14 of 1,000 characters');
    await send.click();
    await expect(dialogOf(page).getByText(/^Sent\./)).toBeVisible();
    expect((await stored()).map((r) => [r.length, r.description])).toEqual([
      [1000, '\u{1F600}'.repeat(1000)],
      [14, 'abc <b>d</b>\n\u00E9'],
    ]);
  });
});

test.describe('My reports, against the real API', () => {
  test.use({ viewport: { width: 390, height: 844 } });

  /** `count` reports of the project manager, all at the same moment, written straight into this run's database. */
  const insertMine = async (request: APIRequestContext, count: number, text: string) => {
    const me = await request.get(`${apiOrigin}/v1/me`, {
      headers: await headersOf(request, 'project_manager'),
    });
    const { id } = (await me.json()) as { id: string };
    await withDb((q) =>
      q(
        `INSERT INTO events.data_issue (project_id, asset_id, context, description, reported_by, reported_at)
         SELECT $1, $2, 'device_card', $3 || ' ' || s, $4, date_trunc('second', now()) - interval '1 minute'
           FROM generate_series(1, $5::int) s`,
        [PROJECT_01, generatorId, text, id, count],
      ),
    );
  };

  test('equal times across the page border, nobody else’s, in the order of the API', async ({
    page,
    request,
  }) => {
    const admin = await headersOf(request, 'admin');
    const other = await request.post(`${apiOrigin}/v1/data-issues`, {
      headers: admin,
      data: { projectId: PROJECT_01, context: 'project', description: 'From the admin' },
    });
    expect(other.status()).toBe(201);
    await signIn(page);
    await insertMine(request, 53, 'Same moment');
    await page.goto('/data-issues/mine');
    await expect(page.getByRole('article')).toHaveCount(50);
    const more = page.getByRole('button', { name: 'Load more' });
    await more.focus();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('article')).toHaveCount(53);
    await expect(more).toHaveCount(0);
    const texts = await page.locator('[data-user-text]').allTextContents();
    expect(new Set(texts).size).toBe(53);
    expect(texts.every((t) => t.startsWith('Same moment'))).toBe(true);
    await expect(page.getByText('From the admin')).toHaveCount(0);
  });

  const place = (page: Page) => page.evaluate(() => document.activeElement?.tagName ?? 'none');

  test('the link in the dialog leaves the keyboard on My reports', async ({ page, request }) => {
    await signIn(page);
    await insertMine(request, 1, 'Place');
    await page.goto(`/assets/${generatorId}`);
    await openerOf(page, 'Active power').click();
    await dialogOf(page).getByRole('link', { name: 'My reports' }).focus();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('article')).toBeVisible();
    expect(await place(page)).toBe('MAIN');
  });

  test('BUG B5: "Load more" by keyboard can be pressed again, and the last page keeps the focus on the page', async ({
    page,
    request,
  }) => {
    await signIn(page);
    await insertMine(request, 101, 'Place');
    await page.goto('/data-issues/mine');
    const more = page.getByRole('button', { name: 'Load more' });
    await more.focus();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('article')).toHaveCount(100);
    await expect.soft(more, 'after a page that is not the last').toBeFocused({ timeout: 5000 });
    await more.focus();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('article')).toHaveCount(101);
    expect.soft(await place(page), 'after the last page').not.toBe('BODY');
  });

  test('a report stays with its project after the asset moved, and after it retired', async ({
    page,
    request,
  }) => {
    await signIn(page);
    await insertMine(request, 1, 'Filed for project 01');
    await withDb((q) =>
      q('UPDATE core.asset SET project_id = $2 WHERE id = $1', [generatorId, PROJECT_02]),
    );
    const card = page.getByRole('article');
    await page.goto('/data-issues/mine');
    await expect(card).toContainText('Sample project 01');
    await expect(card).toContainText(GENERATOR);
    await expect(page.getByText('Sample project 02')).toHaveCount(0);
    await withDb((q) => q('UPDATE core.asset SET retired_at = now() WHERE id = $1', [generatorId]));
    await page.reload();
    await expect(card).toContainText('Sample project 01');
    await expect(card).toContainText(GENERATOR);
  });
});
