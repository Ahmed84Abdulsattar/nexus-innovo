import AxeBuilder from '@axe-core/playwright';
import { mkdirSync } from 'node:fs';
import process from 'node:process';
import { expect, test, type Page } from '@playwright/test';
import { withDb } from './db';

// Integration health (S3-06) against the REAL local API (AUTH_MODE=dev) and this run's own database. The spec
// seeds `integration.sync_run`, `api_call` and `link_todo` rows (tagged, and removed afterwards), because
// the worker only writes them while it runs. The page reads Nexus's API only. Needs PostgreSQL on
// localhost:5432.
test.skip(process.env['E2E_DB_READY'] !== '1', 'Local PostgreSQL is not available.');

const TAG = 'e2e-s3-06';

const shotsDir = process.env['E2E_SHOTS_DIR'];
if (shotsDir) mkdirSync(shotsDir, { recursive: true });
const shot = (page: Page, name: string) =>
  shotsDir ? page.screenshot({ path: `${shotsDir}/${name}.png`, fullPage: true }) : undefined;

const pollDetails = {
  e2eTag: TAG,
  job: 'live_poll',
  requestMode: 'fleet',
  requested: 22,
  rows: 22,
  written: 20,
  unchanged: 2,
  rejectedFuture: 0,
  unknownIds: 0,
  retiredSkipped: 0,
  noData: 0,
  invalid: 0,
  historySkipped: 0,
  newParameters: 0,
  newAssetParameters: 0,
  oldestTsWritten: new Date(Date.now() - 90_000).toISOString(),
  lateBuckets: [],
  slowdown: 1,
  durationMs: 840,
  warnings: [{ code: 'slow_poll', durationMs: 70000 }],
};

async function seed() {
  await withDb(async (q) => {
    await q(
      `SELECT core.create_range_partitions('integration.api_call', 'day', current_date - 1, 3)`,
    );
    const run = (
      job: string,
      ago: string,
      status: string,
      lag: number | null,
      details: unknown,
      error: unknown,
    ) =>
      q(
        `INSERT INTO integration.sync_run
           (source_system, job, started_at, finished_at, status, lag_seconds, details, error, api_calls, credits_used)
         VALUES (CASE WHEN $1 IN ('maintenance', 'rollup') THEN 'nexus' ELSE 'datoms' END, $1, now() - $2::interval, now() - $2::interval + interval '1 second', $3, $4, $5::jsonb, $6::jsonb, 1, 22)`,
        [
          job,
          ago,
          status,
          lag,
          details ? JSON.stringify(details) : null,
          error ? JSON.stringify(error) : null,
        ],
      );
    await run('live_poll', '20 seconds', 'partial', 12, pollDetails, null);
    await run('live_poll', '2 minutes', 'failed', null, null, {
      message: `${TAG} upstream refused`,
    });
    await run('live_poll', '3 minutes', 'ok', 9, { ...pollDetails, warnings: [] }, null);
    for (const [ago, status] of [
      ['10 seconds', 'ok'],
      ['1 hour', 'ok'],
    ] as const) {
      await run(
        'rollup',
        ago,
        status,
        null,
        {
          job: 'rollup',
          e2eTag: TAG,
          buckets: 1,
          bucketRows: 22,
          lateBuckets: 0,
          lateRows: 0,
          hours: 0,
          hourRows: 0,
          days: 0,
          dayRows: 0,
          doneThrough: {
            fiveMin: new Date(Date.now() - 300_000).toISOString(),
            hour: null,
            day: null,
          },
          pendingLate: 0,
          parked: 0,
          retrying: 0,
          budgetReached: false,
          durationMs: 500,
          warnings: [],
        },
        null,
      );
    }
    // D21-03g: the events job switched off by a 403 (the key lacks events_read), as the worker records it.
    await run(
      'events_sync',
      '5 minutes',
      'skipped',
      null,
      {
        e2eTag: TAG,
        job: 'events_sync',
        mode: 'live',
        state: 'forbidden',
        windows: [],
        calls: 1,
        received: 0,
        inserted: 0,
        alreadyStored: 0,
        linked: 0,
        unresolved: 0,
        invalid: 0,
        paramsDropped: 0,
        positionRedacted: 0,
        historySkipped: 0,
        timeChanged: 0,
        readThrough: null,
        warnings: [{ code: 'events_forbidden' }],
      },
      null,
    );
    // D21-06h: the newest catalogue run read the whole site list, and a project left the map.
    await run(
      'catalogue_sync',
      '1 minute',
      'partial',
      null,
      {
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
      },
      null,
    );
    await q(
      `INSERT INTO integration.api_call (at, source_system, endpoint, http_status, credits, rate_limit, correlation_id)
       VALUES (now() - interval '30 seconds', 'datoms', 'telemetry.bulk', 200, 22,
               '{"unit":"credits","limit":200,"remaining":150,"mode":"fleet"}', $1),
              (now() - interval '2 minutes', 'datoms', 'assets.list', 429, 0, null, $1),
              (now() - interval '1 minute', 'datoms', 'sites.list', 200, 0, null, $1),
              (now() - interval '5 minutes', 'datoms', 'events.list', 403, 0, '{"mode":"events"}', $1)`,
      [TAG],
    );
    await q(
      `INSERT INTO integration.link_todo (source_system, entity_type, external_id, payload)
       VALUES ('datoms', 'asset', $1, '{}')`,
      [`${TAG}-asset`],
    );
  });
}

async function cleanup() {
  await withDb(async (q) => {
    await q(
      `DELETE FROM integration.sync_run WHERE details->>'e2eTag' = $1 OR error->>'message' LIKE $2`,
      [TAG, `${TAG}%`],
    );
    await q(`DELETE FROM integration.api_call WHERE correlation_id = $1`, [TAG]);
    await q(`DELETE FROM integration.link_todo WHERE external_id LIKE $1`, [`${TAG}%`]);
  });
}

async function signInAs(page: Page, who: 'Admin' | 'Viewer') {
  const header = page.getByRole('banner');
  await header.getByRole('button', { name: 'User menu' }).click();
  await page.getByRole('menuitem', { name: `Sign in as ${who}` }).click();
  await expect(header.getByText(`Demo ${who}`)).toBeAttached();
}

test.beforeAll(async () => {
  await cleanup();
  await seed();
});
test.afterAll(async () => {
  await cleanup();
});

for (const viewport of [
  { name: '1440', width: 1440, height: 900 },
  { name: '390', width: 390, height: 844 },
]) {
  test.describe(`at ${viewport.name} px`, () => {
    test.use({ viewport: { width: viewport.width, height: viewport.height } });

    test('the admin sees a card per job, the budget and the to-do counts; the viewer gets not-found', async ({
      page,
    }) => {
      await page.goto('/admin/integrations', { waitUntil: 'domcontentloaded' });
      await signInAs(page, 'Admin');
      await expect(
        page.getByRole('heading', { level: 1, name: 'Integration health' }),
      ).toBeVisible();
      for (const name of [
        'Catalogue sync',
        'Asset state',
        'Live poll',
        'Rollup',
        'Maintenance',
        'Events sync',
      ]) {
        await expect(page.getByRole('heading', { level: 2, name })).toBeVisible();
      }
      // D21-03g: the events card says in words that events are switched off, with the recorded time.
      const events = page.locator('[data-job="events_sync"]');
      const off = events.getByRole('group', { name: 'DATOMS events are switched off' });
      await expect(off).toBeVisible();
      await expect(off).toContainText('events_read');
      await expect(off).toContainText('Recorded as events_forbidden by the run at');
      await expect(off).toContainText('(Dubai)');
      const budget = page.locator('section', {
        has: page.getByRole('heading', { name: 'DATOMS call budget' }),
      });
      // A table column from md up, a row of each window card on phones: one of them is visible.
      await expect(
        budget.getByText('Events calls').filter({ visible: true }).first(),
      ).toBeVisible();
      // D21-06h: the sites step, the warning in words and the sites calls.
      const catalogue = page.locator('[data-job="catalogue_sync"]');
      await expect(catalogue).toContainText('4 listed of 4, complete');
      await expect(catalogue).toContainText('1 project left the maps and lists');
      await expect(budget.getByText('Sites calls').filter({ visible: true }).first()).toBeVisible();
      const poll = page.locator('[data-job="live_poll"]');
      await expect(poll).toContainText('Last run');
      await expect(poll).toContainText('partial');
      await expect(poll).toContainText('Slow poll');
      await expect(poll).toContainText('(Dubai)');
      // The newest poll finished seconds ago: no "stopped" alert.
      await expect(page.getByRole('alert')).toHaveCount(0);
      await expect(page.getByRole('heading', { name: 'DATOMS call budget' })).toBeVisible();
      await expect(page.getByRole('list', { name: 'Open link to-dos by kind' })).toContainText(
        'Asset',
      );
      await shot(page, `integrations-${viewport.name}-cards`);

      // The run history of the live poll: the seeded failed run and its stored error.
      await poll.getByText(/Run history: live poll/).click();
      await poll.getByLabel('Status').selectOption('failed');
      await poll
        .getByRole('button', { name: /^Details of run/ })
        .first()
        .click();
      const drawer = page.getByRole('dialog');
      await expect(drawer.getByRole('group', { name: 'Error' })).toContainText(
        `${TAG} upstream refused`,
      );
      await shot(page, `integrations-${viewport.name}-drawer`);
      await page.keyboard.press('Escape');
      await poll.getByLabel('Status').selectOption('');
      await expect(poll.getByRole('button', { name: /^Details of run/ }).first()).toBeVisible();
      await shot(page, `integrations-${viewport.name}-history`);

      const axe = await new AxeBuilder({ page }).analyze();
      expect(axe.violations.map((v) => `${v.id}: ${v.nodes.length}`)).toEqual([]);

      // 44 px targets: every button and link on the page.
      const small = await page.evaluate(() =>
        [
          ...document.querySelectorAll<HTMLElement>(
            'main button, main a, main summary, main select',
          ),
        ]
          .filter((el) => el.offsetParent !== null)
          .map((el) => ({
            text: (el.textContent ?? '').trim().slice(0, 30),
            h: el.getBoundingClientRect().height,
          }))
          .filter((x) => x.h < 43.5),
      );
      expect(small).toEqual([]);

      // No sideways scroll of the page itself.
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - window.innerWidth,
      );
      expect(overflow).toBeLessThanOrEqual(0);

      // Last, because it leaves the page.
      await catalogue.getByRole('link', { name: 'See the DATOMS sites' }).click();
      await expect(page.getByRole('tab', { name: 'DATOMS sites' })).toHaveAttribute(
        'aria-selected',
        'true',
      );

      await signInAs(page, 'Viewer');
      await expect(page.getByRole('heading', { level: 1, name: 'Page not found' })).toBeVisible();
    });
  });
}
