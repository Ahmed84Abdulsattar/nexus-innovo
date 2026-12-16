import { mkdirSync } from 'node:fs';
import process from 'node:process';
import { expect, test, type Page } from '@playwright/test';
import { type Query, withDb } from './db';

// D21-04g QA, real API: the project page "Recent events" box and the asset side panel with seeded events, the
// "Unread only" filter with "Mark read", Dubai times in a browser set to UTC, and "—" (never "Hidden for privacy")
// for a message DATOMS did not send. Screenshots at 1440 and 390 px when E2E_SHOTS_DIR is set.
test.skip(process.env['E2E_DB_READY'] !== '1', 'Local PostgreSQL is not available.');

const TAG = 'qa-d21-04';
const PROJECT_01 = '00000000-0000-4000-8000-00000000e001';
const ASSET = 'QA D21 pump';

const shotsDir = process.env['E2E_SHOTS_DIR'];
if (shotsDir) mkdirSync(shotsDir, { recursive: true });
const shot = (page: Page, name: string) =>
  shotsDir ? page.screenshot({ path: `${shotsDir}/${name}.png`, fullPage: true }) : undefined;

const dubai = new Intl.DateTimeFormat('en-GB', {
  day: '2-digit',
  month: 'short',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
  timeZone: 'Asia/Dubai',
});
let occurredAt = '';

async function cleanup(q: Query) {
  await q("DELETE FROM events.event WHERE source_system = 'sample' AND external_id LIKE $1", [
    `${TAG}-%`,
  ]);
  const ids = '(SELECT id FROM core.asset WHERE external_id LIKE $1)';
  await q(`DELETE FROM core.asset_project_period WHERE asset_id IN ${ids}`, [`${TAG}-%`]);
  await q('DELETE FROM core.asset WHERE external_id LIKE $1', [`${TAG}-%`]);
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
    const asset = (await q(
      `INSERT INTO core.asset (project_id, asset_type_id, kind, name, source_system, external_id, source_type_name,
                               source_type_id)
       VALUES ($1, (SELECT id FROM core.asset_type WHERE code = 'diesel_generator'), 'physical', $2, 'sample', $3,
               'QA DG', '18')
       RETURNING id`,
      [PROJECT_01, ASSET, `${TAG}-asset`],
    )) as { rows: { id: string }[] };
    const assetId = asset.rows[0]!.id;
    await q(
      "UPDATE core.asset_project_period SET valid_from = now() - interval '3 days' WHERE asset_id = $1",
      [assetId],
    );
    const insert = (n: number, minutesAgo: number, message: string | null, rule: string | null) =>
      q(
        `INSERT INTO events.event (occurred_at, source_system, external_id, asset_id, category, title, message,
                                   source_state, payload)
         VALUES (date_trunc('minute', now()) - $1::int * interval '1 minute', 'sample', $2, $3, 'fault', $4, $5,
                 'violation', $6::jsonb)
         RETURNING to_char(occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS at`,
        [
          minutesAgo,
          `${TAG}-${n}`,
          assetId,
          rule ?? '',
          message,
          JSON.stringify({
            entityType: 'asset',
            entityExternalId: `${TAG}-asset`,
            recordedAt: null,
            ruleName: rule,
            ruleParams: [],
          }),
        ],
      ) as Promise<{ rows: { at: string }[] }>;
    occurredAt = (await insert(1, 30, 'QA pump pressure low', 'QA pressure rule')).rows[0]!.at;
    await insert(2, 90, null, null); // DATOMS sent neither: "—", never "Hidden for privacy"
  });
}

async function signInAs(page: Page, who: 'Admin') {
  const header = page.getByRole('banner');
  await header.getByRole('button', { name: 'User menu' }).click();
  await page.getByRole('menuitem', { name: `Sign in as ${who}` }).click();
  await expect(header.getByText(`Demo ${who}`)).toBeAttached();
}

const noSidewaysScroll = (page: Page) =>
  page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);

test.beforeAll(seed);
test.afterAll(async () => withDb(cleanup));

for (const viewport of [
  { name: '1440', width: 1440, height: 900 },
  { name: '390', width: 390, height: 844 },
]) {
  test.describe(`at ${viewport.name} px`, () => {
    // A browser in UTC: the times must still be Dubai times (CLAUDE.md rule 9).
    test.use({ viewport: { width: viewport.width, height: viewport.height }, timezoneId: 'UTC' });
    const phone = viewport.width < 768;

    test('project page: the Recent events box and the asset side panel list the events, in Dubai time', async ({
      page,
    }) => {
      await withDb(async (q) => {
        await q('DELETE FROM events.read_marker');
        await q('DELETE FROM events.event_read');
      });
      await page.goto(`/projects/${PROJECT_01}`, { waitUntil: 'domcontentloaded' });
      await signInAs(page, 'Admin');
      await expect(
        page.getByRole('heading', { name: 'Sample project 01', level: 1 }),
      ).toBeVisible();
      if (phone) await page.getByRole('tab', { name: 'Boxes' }).click();
      const box = page.getByRole('region', { name: 'Recent events' });
      await expect(box.getByText('QA pump pressure low')).toBeVisible();
      await expect(box).toContainText(dubai.format(Date.parse(occurredAt)));
      // The event without a message or rule name: "—", never "Hidden for privacy".
      await expect(box).not.toContainText('Hidden for privacy');
      await expect(box.getByRole('link', { name: 'See all in Notifications' })).toHaveAttribute(
        'href',
        `/notifications?project=${PROJECT_01}`,
      );
      expect(await noSidewaysScroll(page)).toBe(true);
      await box.scrollIntoViewIfNeeded();
      await shot(page, `qa-project-events-box-${viewport.name}`);

      if (phone) await page.getByRole('tab', { name: 'List' }).click();
      const rows = page.getByRole('list', { name: 'Assets', exact: true }).getByRole('listitem');
      await rows.filter({ hasText: ASSET }).getByRole('button').click();
      const panel = phone
        ? page.getByRole('dialog', { name: ASSET })
        : page.getByRole('region', { name: 'Selected asset' });
      const events = panel.getByRole('region', { name: 'Recent DATOMS events' });
      await expect(events.getByText('QA pump pressure low')).toBeVisible();
      expect(await noSidewaysScroll(page)).toBe(true);
      await shot(page, `qa-project-panel-events-${viewport.name}`);
    });

    test('Notifications: "Unread only" and "Mark read"; the bell follows', async ({ page }) => {
      await withDb(async (q) => {
        await q('DELETE FROM events.read_marker');
        await q('DELETE FROM events.event_read');
      });
      await page.goto('/');
      await signInAs(page, 'Admin');
      await page.goto(`/notifications?project=${PROJECT_01}&unread=1`);
      const bell = page.getByRole('banner').getByRole('link', { name: /^Notifications/ });
      await expect(bell).toHaveAccessibleName(
        /\d+ unread DATOMS events?, .*unread data issue reports?$/,
      );
      const before = (await bell.getAttribute('aria-label')) ?? '';
      const item = page
        .locator('main tr:visible, main article:visible')
        .filter({ hasText: 'QA pump pressure low' });
      await expect(item).toBeVisible();
      await expect(item).toContainText(dubai.format(Date.parse(occurredAt)));
      await item.getByRole('button', { name: 'Mark read' }).click();
      await expect(item).toHaveCount(0);
      await expect(bell).not.toHaveAttribute('aria-label', before);
      expect(await noSidewaysScroll(page)).toBe(true);
      await shot(page, `qa-notifications-unread-${viewport.name}`);
    });
  });
}
