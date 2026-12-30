import { mkdirSync } from 'node:fs';
import process from 'node:process';
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { withPerProjectAccess } from './access-mode';
import { type Query, withDb } from './db';

// These tests are about project scope: they run with per-project access, the way back of ADR 0024 (access-mode.ts).
withPerProjectAccess();

// Notifications (D21-04c to D21-04e) against the REAL local API (AUTH_MODE=dev) and this run's own database
// (`nexus_e2e_api_<suffix>`, see db.ts). The spec seeds DATOMS events straight into events.event (migrations 0015 and
// 0016) across two sample projects: a moved asset (project 01 until T, then 02), a site event of 02, an unresolved
// event (visible to nobody), an unknown category, a rule name DATOMS did not send and a message the worker withheld
// (`payload.redaction`), because the worker's events job needs a DATOMS key with events_read (Q77). The page reads
// the Nexus API only.
test.skip(process.env['E2E_DB_READY'] !== '1', 'Local PostgreSQL is not available.');

const TAG = 'e2e-d21-04';
const PROJECT_01 = '00000000-0000-4000-8000-00000000e001';
const PROJECT_02 = '00000000-0000-4000-8000-00000000e002';
const MOVED = 'E2E D21 moved generator';
const STAYS = 'E2E D21 crane';

const shotsDir = process.env['E2E_SHOTS_DIR'];
if (shotsDir) mkdirSync(shotsDir, { recursive: true });
const shot = (page: Page, name: string) =>
  shotsDir ? page.screenshot({ path: `${shotsDir}/${name}.png`, fullPage: true }) : undefined;

let movedId = '';

async function cleanup(q: Query) {
  await q("DELETE FROM events.event WHERE source_system = 'sample' AND external_id LIKE $1", [
    `${TAG}-%`,
  ]);
  const ids = '(SELECT id FROM core.asset WHERE external_id LIKE $1)';
  await q(`DELETE FROM core.asset_project_period WHERE asset_id IN ${ids}`, [`${TAG}-%`]);
  await q('DELETE FROM core.asset WHERE external_id LIKE $1', [`${TAG}-%`]);
  await resetReadState(q);
}

/** Read state is per user; the tests mark events read, so each test starts with none (this run's own database). */
async function resetReadState(q: Query) {
  await q('DELETE FROM events.read_marker');
  await q('DELETE FROM events.event_read');
}

async function seed() {
  await withDb(async (q) => {
    await cleanup(q);
    await q("SELECT core.create_range_partitions('events.event', 'month', current_date - 3, 2)");
    await q(
      "SELECT core.create_range_partitions('events.event_read', 'month', current_date - 3, 2)",
    );
    const insertAsset = async (n: number, name: string, project: string) => {
      const result = (await q(
        `INSERT INTO core.asset (project_id, asset_type_id, kind, name, source_system, external_id, source_type_name,
                                 source_type_id)
         VALUES ($1, (SELECT id FROM core.asset_type WHERE code = 'diesel_generator'), 'physical', $2, 'sample', $3,
                 'E2E DG', '18')
         RETURNING id`,
        [project, name, `${TAG}-${n}`],
      )) as { rows: { id: string }[] };
      return result.rows[0]!.id;
    };
    movedId = await insertAsset(1, MOVED, PROJECT_02);
    const craneId = await insertAsset(2, STAYS, PROJECT_01);
    // The moved asset: in project 01 from 3 days ago until T (1 day ago), then in project 02.
    await q('DELETE FROM core.asset_project_period WHERE asset_id = $1', [movedId]);
    await q(
      `INSERT INTO core.asset_project_period (asset_id, project_id, valid_from, valid_to)
       VALUES ($1, $2, now() - interval '3 days', now() - interval '1 day'),
              ($1, $3, now() - interval '1 day', NULL)`,
      [movedId, PROJECT_01, PROJECT_02],
    );
    await q(
      "UPDATE core.asset_project_period SET valid_from = now() - interval '3 days' WHERE asset_id = $1",
      [craneId],
    );

    const event = async (
      n: number,
      hoursAgo: number,
      fields: {
        assetId?: string | null;
        projectId?: string | null;
        category: string;
        trigger: string;
        rule: string | null;
        message: string | null;
        params?: unknown[];
        /** `payload.redaction` as the worker writes it when it withheld something (ADR 0015 section 7). */
        redaction?: Record<string, unknown>;
      },
    ) =>
      q(
        `INSERT INTO events.event (occurred_at, source_system, external_id, project_id, asset_id, category, title,
                                   message, source_state, payload)
         VALUES (now() - $1::float8 * interval '1 hour', 'sample', $2, $3, $4, $5, $6, $7, $8, $9::jsonb)`,
        [
          hoursAgo,
          `${TAG}-${n}`,
          fields.projectId ?? null,
          fields.assetId ?? null,
          fields.category,
          fields.rule ?? '',
          fields.message,
          fields.trigger,
          JSON.stringify({
            entityType: fields.assetId ? 'asset' : 'site',
            entityExternalId: `${TAG}-entity-${n}`,
            recordedAt: null,
            ruleName: fields.rule,
            ruleParams: fields.params ?? [],
            ...(fields.redaction ? { redaction: fields.redaction } : {}),
          }),
        ],
      );
    // Moved asset: two events while in 01 (a violation and its revocation), one after the move (02).
    await event(1, 40, {
      assetId: movedId,
      category: 'violation',
      trigger: 'violation',
      rule: 'E2E fuel low',
      message: 'E2E fuel below 20 %',
      params: [{ param: 'fuel_lvl', value: 0, operator: '<', threshold: 20, unit: '%' }],
    });
    await event(2, 30, {
      assetId: movedId,
      category: 'violation',
      trigger: 'revocation',
      rule: 'E2E fuel low',
      message: 'E2E fuel back above 20 %',
    });
    await event(3, 2, {
      assetId: movedId,
      category: 'fault',
      trigger: 'violation',
      rule: 'E2E low oil',
      message: 'E2E low oil pressure',
    });
    await event(4, 3, {
      assetId: craneId,
      category: 'e2e_unknown_category',
      trigger: 'e2e_unknown_trigger',
      rule: null,
      message: null,
    });
    // The worker withheld this message (a position in the text); the rule name was kept.
    await event(7, 3.5, {
      assetId: craneId,
      category: 'violation',
      trigger: 'violation',
      rule: 'E2E withheld message rule',
      message: null,
      redaction: { messageWithheld: true, ruleNameWithheld: false },
    });
    // A site event of project 02, and an unresolved event that nobody may see.
    await event(5, 4, {
      projectId: PROJECT_02,
      category: 'maintenance',
      trigger: 'violation',
      rule: 'E2E site check',
      message: '',
    });
    await event(6, 5, {
      category: 'fault',
      trigger: 'violation',
      rule: 'E2E unresolved',
      message: 'E2E nobody sees this',
    });
    // Enough events in project 01 for a second page (50 a page).
    for (let n = 100; n < 160; n += 1) {
      await event(n, 6 + (n - 100) / 10, {
        assetId: craneId,
        category: 'activity',
        trigger: 'violation',
        rule: null,
        message: `E2E crane activity ${n}`,
      });
    }
  });
}

async function signInAs(page: Page, who: 'Admin' | 'Site user' | 'Viewer') {
  const header = page.getByRole('banner');
  await header.getByRole('button', { name: 'User menu' }).click();
  await page.getByRole('menuitem', { name: `Sign in as ${who}` }).click();
  await expect(header.getByText(`Demo ${who}`)).toBeAttached();
}

async function checkPage(page: Page) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
    true,
  );
  // Every button, link and select in the main area is at least 44 px high. Only the elements still in the page are
  // measured: one React took away after the locator found it is 0 px high and no longer shown (P2-26, Q741). A
  // failure names the element by its HTML.
  const small = await page
    .locator('main button:visible, main a:visible, main select:visible')
    .evaluateAll((elements) =>
      elements
        .filter((el) => el.isConnected)
        .map((el) => ({ html: el.outerHTML.slice(0, 200), h: el.getBoundingClientRect().height }))
        .filter((e) => e.h < 44),
    );
  expect(small).toEqual([]);
  const axe = await new AxeBuilder({ page }).include('main').analyze();
  expect(axe.violations.map((v) => v.id)).toEqual([]);
}

test.beforeAll(seed);
test.beforeEach(async () => withDb(resetReadState));
test.afterAll(async () => withDb(cleanup));

for (const viewport of [
  { name: '1440', width: 1440, height: 900 },
  { name: '390', width: 390, height: 844 },
]) {
  test.describe(`at ${viewport.name} px`, () => {
    test.use({ viewport: { width: viewport.width, height: viewport.height } });

    test('admin: filter, page, mark one read (the bell drops), mark all read for one project', async ({
      page,
    }) => {
      await page.goto('/');
      await signInAs(page, 'Admin');
      const bell = page.getByRole('banner').getByRole('link', { name: /^Notifications/ });
      // Wait for the count: only a bell with a count opens the unread view.
      await expect(bell).toHaveAccessibleName(
        /\d+ unread DATOMS events?, .*unread data issue reports?$/,
      );
      const before = (await bell.getAttribute('aria-label')) ?? '';
      await bell.click();
      // Q101: with a count the bell opens the unread events of the whole unread window.
      await expect(page).toHaveURL(/\/notifications\?range=30d&unread=1$/);
      await expect(page.getByRole('heading', { level: 1, name: 'Notifications' })).toBeVisible();
      await expect(page.getByRole('checkbox', { name: 'Unread only' })).toBeChecked();
      // Back to the default view (7 days, every event) for the rest of the flow.
      // A click, then the URL: the box is controlled by the URL, so it changes only after the navigation.
      await page.getByRole('checkbox', { name: 'Unread only' }).click();
      await expect(page).toHaveURL(/\/notifications\?range=30d$/);
      // 30 days is not the default, so there is a filter to clear: the wait for it to go below means something.
      await expect(
        page.getByRole('main').getByRole('button', { name: 'Clear filters' }),
      ).toBeVisible();
      await page.getByRole('combobox', { name: 'Time' }).selectOption('7d');
      await expect(page).toHaveURL(/\/notifications$/);
      // The URL changes first; the page renders the default view a moment later (P2-26, Q741: the 44 px check of
      // a 390 px run once measured "Clear filters" and the 30-day "Load more" while React took them away). Wait
      // for that view: the box shows 7 days and, with every filter at its default, there is nothing to clear.
      await expect(page.getByRole('combobox', { name: 'Time' })).toHaveValue('7d');
      await expect(
        page.getByRole('main').getByRole('button', { name: 'Clear filters' }),
      ).toHaveCount(0);
      await expect(page.getByText('E2E nobody sees this')).toHaveCount(0);
      // A table row at 1440 px, a card at 390 px (the Category filter also lists the value, hidden in its menu).
      const item = (text: string) =>
        page.locator('main tr:visible, main article:visible').filter({ hasText: text });
      await expect(item('e2e_unknown_category')).toBeVisible();
      // "Hidden for privacy" comes from the API's withheld flags only (security review L3): the withheld message
      // says so, the rule name DATOMS did not send is "—".
      await expect(item('E2E withheld message rule')).toContainText('Hidden for privacy');
      await expect(item('e2e_unknown_trigger')).toContainText('—');
      await expect(item('e2e_unknown_trigger')).not.toContainText('Hidden for privacy');
      await checkPage(page);
      await shot(page, `notifications-admin-${viewport.name}`);

      await page
        .getByRole('combobox', { name: 'Project' })
        .selectOption({ label: 'Sample project 01' });
      await expect(page).toHaveURL(new RegExp(`project=${PROJECT_01}`));
      await page.getByRole('button', { name: 'Load more' }).click();
      await expect(page.getByText('E2E crane activity 100')).toBeVisible();

      await page.getByRole('combobox', { name: 'Category' }).selectOption('violation');
      await expect(page).toHaveURL(/category=violation/);
      await expect(page.getByText('E2E fuel below 20 %')).toBeVisible();
      await expect(page.getByText('E2E fuel back above 20 %')).toBeVisible();
      // The list before the filter stays until the new one is there; its first event is not one the bell counts.
      await expect(page.getByText(/E2E crane activity/)).toHaveCount(0);
      await page.getByRole('button', { name: 'Mark read' }).first().click();
      await expect(bell).not.toHaveAttribute('aria-label', before);

      // A category filter: "Mark these read" marks the loaded events one by one, never a marker (security review L3).
      await page.getByRole('button', { name: 'Mark these read' }).click();
      await page
        .getByRole('alertdialog', { name: 'Mark these read?' })
        .getByRole('button', { name: 'Mark these read' })
        .click();
      await expect(page.getByText('Unread', { exact: true })).toHaveCount(0);
      expect(
        await withDb(
          async (q) =>
            (
              (await q('SELECT count(*)::int AS n FROM events.read_marker')) as {
                rows: { n: number }[];
              }
            ).rows[0]!.n,
        ),
      ).toBe(0);

      // The project filter only, over the bell's 30-day window (Q100: a narrower period is "Mark these read"):
      // "Mark all read" moves that project's marker.
      await page.getByRole('combobox', { name: 'Category' }).selectOption('');
      await expect(page).not.toHaveURL(/category=/);
      await expect(page.getByRole('button', { name: 'Mark these read' })).toBeVisible();
      // The 30-day list itself must have been read before the late event is stored. The 7-day list stays on screen
      // until the new one is there and holds the same first events, so what is visible proves nothing: on a CI
      // runner the event was stored before the list was asked for, and "Mark all read" rightly covered it.
      const thirtyDayList = page.waitForResponse((response) => {
        const url = new URL(response.url());
        const days =
          (Date.parse(url.searchParams.get('to') ?? '') -
            Date.parse(url.searchParams.get('from') ?? '')) /
          86_400_000;
        return (
          url.pathname === '/v1/events' &&
          url.searchParams.get('projectId') === PROJECT_01 &&
          !url.searchParams.has('category') &&
          days > 29 &&
          response.ok()
        );
      });
      await page.getByRole('combobox', { name: 'Time' }).selectOption('30d');
      await expect(page).toHaveURL(new RegExp(`\\?project=${PROJECT_01}&range=30d$`));
      await thirtyDayList;
      await expect(item('E2E crane activity 120')).toBeVisible();
      // Q89: after the list was loaded, Nexus stores a violation DATOMS recorded late (it happened an hour ago).
      // "Mark all read" covers only what the list was read with, so the late event stays unread.
      await withDb(async (q) => {
        await q("DELETE FROM events.event WHERE source_system = 'sample' AND external_id = $1", [
          `${TAG}-late`,
        ]);
        await q(
          `INSERT INTO events.event (occurred_at, source_system, external_id, asset_id, category, title, message,
                                     source_state, payload)
           SELECT now() - interval '1 hour', 'sample', $1, id, 'violation', 'E2E recorded late', 'E2E recorded late',
                  'violation', '{"entityType":"asset","ruleName":"E2E recorded late","ruleParams":[]}'::jsonb
             FROM core.asset WHERE external_id = $2`,
          [`${TAG}-late`, `${TAG}-2`],
        );
      });
      await page.getByRole('button', { name: 'Mark all read' }).click();
      await page
        .getByRole('alertdialog', { name: 'Mark all read?' })
        .getByRole('button', { name: 'Mark all read' })
        .click();
      await expect(item('E2E recorded late').first()).toBeVisible();
      await expect(page.getByText('Unread', { exact: true })).toHaveCount(1);
      await expect(item('E2E recorded late').first()).toContainText('Unread');
    });

    test('site user: only project 02, and none of the moved asset from before the move', async ({
      page,
    }) => {
      await page.goto('/');
      await signInAs(page, 'Site user');
      await page
        .getByRole('navigation', { name: 'Main' })
        .getByRole('link', { name: 'Notifications' })
        .click();
      await expect(page.getByText('E2E low oil pressure')).toBeVisible();
      await expect(page.getByText('E2E site check').first()).toBeVisible();
      await expect(page.getByText('E2E fuel below 20 %')).toHaveCount(0);
      await expect(page.getByText(/E2E crane activity/)).toHaveCount(0);
      await expect(page.getByText('E2E nobody sees this')).toHaveCount(0);
    });

    test('the device card shows recent events; "See all" lists the same events of the asset', async ({
      page,
    }) => {
      await page.goto('/');
      await signInAs(page, 'Admin');
      await page.goto(`/assets/${movedId}`);
      const panel = page.getByRole('region', { name: 'Recent DATOMS events' });
      await expect(panel.getByText('E2E low oil pressure')).toBeVisible();
      // The moved asset's events from both projects: before the move (01) and after it (02).
      await expect(panel.getByText('E2E fuel below 20 %')).toBeVisible();
      await checkPage(page);
      await shot(page, `device-card-events-${viewport.name}`);

      // Q90: "See all" filters by the asset only, so the list shows the same three events.
      const seeAll = panel.getByRole('link', { name: 'See all in Notifications' });
      await expect(seeAll).toHaveAttribute('href', `/notifications?asset=${movedId}`);
      await seeAll.click();
      await expect(page).toHaveURL(new RegExp(`/notifications\\?asset=${movedId}$`));
      const rows = page.locator('main tr:visible, main article:visible');
      for (const text of [
        'E2E low oil pressure',
        'E2E fuel below 20 %',
        'E2E fuel back above 20 %',
      ]) {
        await expect(rows.filter({ hasText: text })).toHaveCount(1);
      }
    });

    test('a viewer has no bell, no item, a not-found page and the API answers 403', async ({
      page,
      request,
    }) => {
      await page.goto('/');
      await signInAs(page, 'Viewer');
      await expect(
        page.getByRole('banner').getByRole('link', { name: /^Notifications/ }),
      ).toHaveCount(0);
      await expect(
        page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Notifications' }),
      ).toHaveCount(0);
      await page.goto('/notifications');
      await expect(page.getByRole('heading', { level: 1, name: 'Page not found' })).toBeVisible();
      const apiOrigin = `http://localhost:${process.env['E2E_API_PORT'] ?? 3300}`;
      const token = await request.post(`${apiOrigin}/v1/dev/token`, { data: { user: 'viewer' } });
      const { accessToken } = (await token.json()) as { accessToken: string };
      const response = await request.get(`${apiOrigin}/v1/events`, {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      expect(response.status()).toBe(403);
    });
  });
}
