import { mkdirSync } from 'node:fs';
import process from 'node:process';
import { expect, test, type Page } from '@playwright/test';
import { withPerProjectAccess } from './access-mode';
import { type Query, withDb } from './db';

// These tests are about project scope: they run with per-project access, the way back of ADR 0024 (access-mode.ts).
withPerProjectAccess();

// D21-04h QA, real API (Q89, Q90; Ahmed 2026-12-07):
// - Q90: for an asset moved from project 01 to 02, the site user (project 02 only) sees on the device card and on
//   "See all" (`/notifications?asset=<id>`) only the event after the move; the admin's asset side panel links to the
//   asset only, while the project page's own box keeps `?project=`.
// - Q89: "Mark all read" shows the new confirm text and posts `before` = the `asOf` of the list on screen; the dialog
//   has no sideways scroll at 390 px. Screenshots of the dialog at 1440 and 390 px when E2E_SHOTS_DIR is set.
test.skip(process.env['E2E_DB_READY'] !== '1', 'Local PostgreSQL is not available.');

const TAG = 'qa-d21-04h';
const PROJECT_01 = '00000000-0000-4000-8000-00000000e001';
const PROJECT_02 = '00000000-0000-4000-8000-00000000e002';
const MOVED = 'QA-h moved generator';
const BEFORE = 'QA-h before the move';
const AFTER = 'QA-h after the move';

const shotsDir = process.env['E2E_SHOTS_DIR'];
if (shotsDir) mkdirSync(shotsDir, { recursive: true });
const shot = (page: Page, name: string, fullPage = true) =>
  shotsDir ? page.screenshot({ path: `${shotsDir}/${name}.png`, fullPage }) : undefined;

let movedId = '';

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
      [PROJECT_02, MOVED, `${TAG}-asset`],
    )) as { rows: { id: string }[] };
    movedId = asset.rows[0]!.id;
    // In project 01 from 3 days ago until 1 day ago, then in project 02.
    await q('DELETE FROM core.asset_project_period WHERE asset_id = $1', [movedId]);
    await q(
      `INSERT INTO core.asset_project_period (asset_id, project_id, valid_from, valid_to)
       VALUES ($1, $2, now() - interval '3 days', now() - interval '1 day'),
              ($1, $3, now() - interval '1 day', NULL)`,
      [movedId, PROJECT_01, PROJECT_02],
    );
    const insert = (n: number, hoursAgo: number, message: string) =>
      q(
        `INSERT INTO events.event (occurred_at, source_system, external_id, asset_id, category, title, message,
                                   source_state, payload)
         VALUES (now() - $1::float8 * interval '1 hour', 'sample', $2, $3, 'fault', $4, $4, 'violation', $5::jsonb)`,
        [
          hoursAgo,
          `${TAG}-${n}`,
          movedId,
          message,
          JSON.stringify({
            entityType: 'asset',
            entityExternalId: `${TAG}-asset`,
            recordedAt: null,
            ruleName: message,
            ruleParams: [],
          }),
        ],
      );
    await insert(1, 30, BEFORE);
    await insert(2, 2, AFTER);
  });
}

async function signInAs(page: Page, who: 'Admin' | 'Site user') {
  const header = page.getByRole('banner');
  await header.getByRole('button', { name: 'User menu' }).click();
  await page.getByRole('menuitem', { name: `Sign in as ${who}` }).click();
  await expect(header.getByText(`Demo ${who}`)).toBeAttached();
}

const noSidewaysScroll = (page: Page) =>
  page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
const rows = (page: Page) => page.locator('main tr:visible, main article:visible');

test.beforeAll(seed);
test.beforeEach(async () =>
  withDb(async (q) => {
    await q('DELETE FROM events.read_marker');
    await q('DELETE FROM events.event_read');
  }),
);
test.afterAll(async () => withDb(cleanup));

for (const viewport of [
  { name: '1440', width: 1440, height: 900 },
  { name: '390', width: 390, height: 844 },
]) {
  test.describe(`at ${viewport.name} px`, () => {
    test.use({ viewport: { width: viewport.width, height: viewport.height } });
    const phone = viewport.width < 768;

    test('Q90: a user of project 02 only sees the same single period on the card and on "See all"', async ({
      page,
    }) => {
      await page.goto('/');
      await signInAs(page, 'Site user');
      await page.goto(`/assets/${movedId}`);
      const panel = page.getByRole('region', { name: 'Recent DATOMS events' });
      await expect(panel.getByText(AFTER).first()).toBeVisible();
      await expect(panel.getByText(BEFORE)).toHaveCount(0);
      const seeAll = panel.getByRole('link', { name: 'See all in Notifications' });
      await expect(seeAll).toHaveAttribute('href', `/notifications?asset=${movedId}`);
      await seeAll.click();
      await expect(page).toHaveURL(new RegExp(`/notifications\\?asset=${movedId}$`));
      await expect(rows(page).filter({ hasText: AFTER })).toHaveCount(1);
      await expect(rows(page).filter({ hasText: BEFORE })).toHaveCount(0);
      expect(await noSidewaysScroll(page)).toBe(true);
    });

    test('Q90: the side panel links to the asset only; the project box keeps ?project=', async ({
      page,
    }) => {
      await page.goto(`/projects/${PROJECT_02}`, { waitUntil: 'domcontentloaded' });
      await signInAs(page, 'Admin');
      await expect(
        page.getByRole('heading', { name: 'Sample project 02', level: 1 }),
      ).toBeVisible();
      if (phone) await page.getByRole('tab', { name: 'Boxes' }).click();
      const box = page.getByRole('region', { name: 'Recent events' });
      await expect(box.getByRole('link', { name: 'See all in Notifications' })).toHaveAttribute(
        'href',
        `/notifications?project=${PROJECT_02}`,
      );
      if (phone) await page.getByRole('tab', { name: 'List' }).click();
      const list = page.getByRole('list', { name: 'Assets', exact: true }).getByRole('listitem');
      await list.filter({ hasText: MOVED }).getByRole('button').click();
      const side = phone
        ? page.getByRole('dialog', { name: MOVED })
        : page.getByRole('region', { name: 'Selected asset' });
      const events = side.getByRole('region', { name: 'Recent DATOMS events' });
      // The admin sees both periods in the panel, and "See all" names the asset only.
      await expect(events.getByText(AFTER).first()).toBeVisible();
      await expect(events.getByText(BEFORE).first()).toBeVisible();
      await expect(events.getByRole('link', { name: 'See all in Notifications' })).toHaveAttribute(
        'href',
        `/notifications?asset=${movedId}`,
      );
    });

    test('Q89: the confirm text, the dialog at this width, and `before` = the asOf of the list', async ({
      page,
    }) => {
      // Every first page of the list the browser got (no cursor), in order, with its asOf.
      const asOfs: string[] = [];
      page.on('response', async (res) => {
        const url = new URL(res.url());
        if (
          res.request().method() === 'GET' &&
          url.pathname === '/v1/events' &&
          !url.searchParams.has('cursor') &&
          res.ok()
        ) {
          // A response still arriving when the test ends (a 60 s refresh) has no body to read: ignore it.
          const body = (await res.json().catch(() => ({}))) as { asOf?: string };
          if (body.asOf) asOfs.push(body.asOf);
        }
      });
      await page.goto('/');
      await signInAs(page, 'Admin');
      // Q100: only a view over the bell's whole 30-day window offers "Mark all read".
      await page.goto(`/notifications?project=${PROJECT_02}&range=30d`);
      await expect(rows(page).filter({ hasText: AFTER })).toHaveCount(1);
      await expect.poll(() => asOfs.length).toBeGreaterThan(0);

      await page.getByRole('button', { name: 'Mark all read' }).click();
      const dialog = page.getByRole('alertdialog', { name: 'Mark all read?' });
      await expect(dialog).toBeVisible();
      await expect(dialog).toContainText(
        'This marks every event of Sample project 02 that Nexus had received when this list was loaded as read, for you only. Events that arrive later stay unread.',
      );
      expect(await noSidewaysScroll(page)).toBe(true);
      const box = await dialog.boundingBox();
      expect(box).not.toBeNull();
      expect((box?.x ?? -1) >= 0 && (box?.x ?? 0) + (box?.width ?? 0) <= viewport.width).toBe(true);
      await shot(page, `qa-h-mark-all-dialog-${viewport.name}`, false);

      const seen = asOfs[asOfs.length - 1];
      const [post] = await Promise.all([
        page.waitForRequest(
          (r) => r.method() === 'POST' && new URL(r.url()).pathname === '/v1/events/read',
        ),
        dialog.getByRole('button', { name: 'Mark all read' }).click(),
      ]);
      expect(post.postDataJSON()).toEqual({ all: true, projectId: PROJECT_02, before: seen });
      await expect(page.getByText('Unread', { exact: true })).toHaveCount(0);
    });
  });
}
