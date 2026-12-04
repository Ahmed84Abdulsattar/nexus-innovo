import { mkdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import process from 'node:process';
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import type * as PgModule from 'pg';

// The data explorer (S7-03) against the REAL local API (AUTH_MODE=dev) and the dedicated
// `nexus_e2e_api` database. The spec seeds one generator in sample project 01 with its parameters,
// a latest packet and 5-minute, hourly and daily rollups (tagged, and removed afterwards), because
// the worker only writes them while it runs. The page reads the Nexus API only.
// Needs PostgreSQL on localhost:5432 (docker compose up -d, or scripts/pg-local.ps1 start).
test.skip(process.env['E2E_DB_READY'] !== '1', 'Local PostgreSQL is not available.');

const TAG = 'e2e-s7-03';
const ADMIN_URL =
  process.env['DATABASE_ADMIN_URL'] ?? 'postgres://nexus@localhost:5432/nexus_e2e_api';
const PROJECT_01 = '00000000-0000-4000-8000-00000000e001';
const DG_NAME = 'E2E explorer DG';
/** A long asset name (DATOMS names are free text) for the tooltip width check. */
const LONG_NAME =
  'E2E explorer generator with a very long DATOMS name, North Tower Block C, temporary supply panel 4';

const shotsDir = process.env['E2E_SHOTS_DIR'];
if (shotsDir) mkdirSync(shotsDir, { recursive: true });
const shot = (page: Page, name: string) =>
  shotsDir ? page.screenshot({ path: `${shotsDir}/${name}.png`, fullPage: true }) : undefined;

/** `pg` is a dependency of the API, not of the web app: resolve it from there. */
async function withDb<T>(
  work: (query: (text: string, args?: unknown[]) => Promise<unknown>) => Promise<T>,
) {
  // The spec writes and deletes rows: it only ever talks to a database on this machine.
  const url = new URL(ADMIN_URL);
  if (url.hostname !== 'localhost' && url.hostname !== '127.0.0.1') {
    throw new Error(`Refusing to seed ${url.hostname}: the e2e database must be on localhost.`);
  }
  if (url.pathname !== '/nexus_e2e_api' || url.search !== '') {
    throw new Error('The e2e spec seeds only the dedicated nexus_e2e_api database.');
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

type Query = (text: string, args?: unknown[]) => Promise<unknown>;

async function cleanup(q: Query) {
  const assetLike = [`${TAG}-%`];
  const ids = '(SELECT id FROM core.asset WHERE external_id LIKE $1)';
  for (const table of [
    'telemetry.rollup_5m',
    'telemetry.rollup_1h',
    'telemetry.rollup_1d',
    'telemetry.asset_parameter',
    'telemetry.latest_packet',
    'core.asset_project_period',
  ]) {
    await q(`DELETE FROM ${table} WHERE asset_id IN ${ids}`, assetLike);
  }
  await q('DELETE FROM core.asset WHERE external_id LIKE $1', assetLike);
  await q('DELETE FROM telemetry.parameter WHERE source_type_name LIKE $1', [`${TAG}%`]);
}

/** Stats of one bucket for `kw` and `hz`; the value depends on the position so buckets differ. */
const STATS = `jsonb_build_object(
  'kw', jsonb_build_object('min', 200 + (s % 40) - 5, 'avg', 200 + (s % 40), 'max', 200 + (s % 40) + 7, 'last', 201, 'n', 5),
  'hz', jsonb_build_object('min', 49.8, 'avg', 50 + (s % 3) / 10.0, 'max', 50.3, 'last', 50.1, 'n', 5))`;

async function seed() {
  await withDb(async (q) => {
    await cleanup(q);
    // Partitions for the seeded history (the migration made them from its own month onwards).
    for (const table of ['telemetry.rollup_5m', 'telemetry.rollup_1h']) {
      await q(`SELECT core.create_range_partitions($1, 'month', current_date - 45, 4)`, [table]);
    }
    await q(`SELECT core.create_range_partitions('audit.log', 'month', current_date, 2)`);
    await q(
      `INSERT INTO telemetry.parameter (source_system, source_type_name, key, display_name, unit, category)
       VALUES ('sample', $1, 'kw', 'Active power', 'kW', 'electrical'),
              ('sample', $1, 'hz', 'Frequency', 'Hz', 'electrical'),
              ('sample', $1, 'fuel', 'Fuel level', '%', 'engine')`,
      [`${TAG} DG`],
    );
    dgId = await seedAsset(q, DG_NAME, 1);
    // Two days of 5-minute buckets, so the previous 24 h has data for the tooltip check.
    longId = await seedAsset(q, LONG_NAME, 2, 575);
  });
}

/** One generator with its parameters, a latest packet and 5-minute, hourly and daily rollups. */
async function seedAsset(q: Query, name: string, n: number, slots = 287): Promise<string> {
  const result = (await q(
    `INSERT INTO core.asset (project_id, asset_type_id, kind, name, source_system, external_id,
                               source_type_name, source_type_id, created_at)
       VALUES ($1, (SELECT id FROM core.asset_type WHERE code = 'diesel_generator'), 'physical', $2,
               'sample', $3, $4, '1001', now() - interval '60 days')
       RETURNING id`,
    [PROJECT_01, name, `${TAG}-${n}`, `${TAG} DG`],
  )) as { rows: { id: string }[] };
  const id = result.rows[0]!.id;
  await q(
    `INSERT INTO telemetry.asset_parameter (asset_id, parameter_id)
       SELECT $1, id FROM telemetry.parameter WHERE source_type_name = $2`,
    [id, `${TAG} DG`],
  );
  // Latest packet: kw and a reported 0 for fuel; hz is not in it (its tile shows "—").
  await q(
    `INSERT INTO telemetry.latest_packet (asset_id, ts, values)
       VALUES ($1, now() - interval '20 seconds', '{"kw": 250.5, "fuel": 0}'::jsonb)`,
    [id],
  );
  // `slots` 5-minute buckets (287 = 24 h) with a gap (slots 100 to 119), 30 days of hours, 40 days.
  await q(
    `INSERT INTO telemetry.rollup_5m (asset_id, bucket, stats, packets)
       SELECT $1, date_bin('5 minutes', now(), timestamptz '2000-01-01') - make_interval(mins => 5 * s), ${STATS}, 5
         FROM generate_series(1, $2::int) s WHERE s NOT BETWEEN 100 AND 119`,
    [id, slots],
  );
  await q(
    `INSERT INTO telemetry.rollup_1h (asset_id, bucket, stats, packets)
       SELECT $1, date_trunc('hour', now()) - make_interval(hours => s), ${STATS}, 60
         FROM generate_series(1, 30 * 24) s WHERE s NOT BETWEEN 200 AND 230`,
    [id],
  );
  await q(
    `INSERT INTO telemetry.rollup_1d (asset_id, bucket, stats, packets)
       SELECT $1, (date_trunc('day', now() AT TIME ZONE 'Asia/Dubai') - make_interval(days => s)) AT TIME ZONE 'Asia/Dubai',
              ${STATS}, 1440
         FROM generate_series(1, 40) s`,
    [id],
  );
  return id;
}

let dgId = '';
let longId = '';

async function signInAs(page: Page, who: 'Admin' | 'Viewer') {
  const header = page.getByRole('banner');
  await header.getByRole('button', { name: 'User menu' }).click();
  await page.getByRole('menuitem', { name: `Sign in as ${who}` }).click();
  await expect(header.getByText(`Demo ${who}`)).toBeAttached();
}

async function checkTargetsAndOverflow(page: Page) {
  const small = await page.evaluate(() =>
    [...document.querySelectorAll<HTMLElement>('main button, main a, main summary, main select')]
      .filter((el) => el.offsetParent !== null)
      .map((el) => ({
        text: (el.textContent ?? '').trim().slice(0, 30),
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

test.beforeAll(seed);
test.afterAll(async () => {
  await withDb(cleanup);
});

for (const viewport of [
  { name: '1440', width: 1440, height: 900 },
  { name: '390', width: 390, height: 844 },
]) {
  test.describe(`at ${viewport.name} px`, () => {
    test.use({ viewport: { width: viewport.width, height: viewport.height } });

    test('admin picks a site and a device, charts a parameter, switches range, compares and exports', async ({
      page,
    }) => {
      await page.goto('/explorer', { waitUntil: 'domcontentloaded' });
      await signInAs(page, 'Admin');
      await expect(page.getByRole('heading', { name: 'Data explorer', level: 1 })).toBeVisible();

      // Pickers: the site, then the device; both are kept in the URL.
      await page.getByLabel('Site (project)', { exact: true }).selectOption(PROJECT_01);
      const device = page.getByLabel('Device', { exact: true });
      await expect(device).toBeEnabled();
      await device.selectOption(dgId);
      await expect(page).toHaveURL(new RegExp(`project=${PROJECT_01}.*asset=${dgId}`));

      // Tiles: grouped by the API's category, values as reported, "—" for a key not in the packet.
      const electrical = page.getByRole('list', { name: 'electrical parameters' });
      await expect(electrical.getByRole('button', { name: /^Active power/ })).toContainText(
        '250.5',
      );
      await expect(electrical.getByRole('button', { name: /^Frequency/ })).toContainText('—');
      const engine = page.getByRole('list', { name: 'engine parameters' });
      await expect(engine.getByRole('button', { name: /^Fuel level/ })).toContainText('0');
      await shot(page, `explorer-${viewport.name}-tiles`);

      // A tile charts its parameter (24 h, 5-minute buckets, the seeded gap stays a gap).
      await electrical.getByRole('button', { name: /^Active power/ }).click();
      await expect(page).toHaveURL(/[?&]s=/);
      const chartImage = page.getByRole('img', { name: /Chart: kW/ });
      await expect(chartImage).toBeVisible();
      await expect(chartImage.locator('canvas').first()).toBeVisible();
      await expect(page.getByText(/5 minutes buckets/)).toBeVisible();
      await page.getByText(/E2E explorer DG · Active power \(kW\) \(\d+ buckets\)/).click();
      await expect(page.getByText(/\(a gap, not a zero\)/).first()).toBeVisible();
      await shot(page, `explorer-${viewport.name}-chart-24h`);

      // Range: 30 days comes back in hourly buckets.
      await page.getByRole('button', { name: '30 days' }).click();
      await expect(page).toHaveURL(/range=30d/);
      await expect(page.getByText(/1 hour buckets/)).toBeVisible();

      // Compare: a second parameter from a tile, on its own axis.
      await electrical.getByRole('button', { name: 'Add Frequency to the chart' }).click();
      await expect(page.getByText('2 of 8 series')).toBeVisible();
      await expect(page.getByRole('img', { name: /Chart: kW and Hz/ })).toBeVisible();
      await page.getByRole('checkbox', { name: 'Show the previous period' }).check();
      await expect(page).toHaveURL(/compare=previous/);
      await expect(page.getByText(/Active power \(kW\) \(previous period\)/).first()).toBeVisible();
      await shot(page, `explorer-${viewport.name}-compare`);

      const axe = await new AxeBuilder({ page }).analyze();
      expect(axe.violations.map((v) => `${v.id}: ${v.nodes.length}`)).toEqual([]);
      await checkTargetsAndOverflow(page);

      // Export: the API's CSV, saved as a file with its header row.
      const [download] = await Promise.all([
        page.waitForEvent('download'),
        page.getByRole('button', { name: 'Download CSV' }).click(),
      ]);
      expect(download.suggestedFilename()).toMatch(/^nexus-explorer-\d{4}-\d{2}-\d{2}\.csv$/);
      const file = await download.path();
      const text = readFileSync(file, 'utf8');
      expect(text.split('\r\n')[0]).toBe(
        'asset_id,asset_name,parameter,display_name,unit,range,bucket_start_utc,bucket_start_dubai,resolution,min,avg,max,last,count,packets,expected_packets',
      );
      expect(text).toContain(`"${DG_NAME}"`);
      expect(text).toContain('"previous_period"');
      await expect(page.getByText('The CSV was downloaded.')).toBeVisible();
    });

    test('a viewer without explorer.use gets the not-found page', async ({ page }) => {
      await page.goto('/explorer', { waitUntil: 'domcontentloaded' });
      await signInAs(page, 'Viewer');
      await expect(page.getByRole('heading', { name: 'Page not found', level: 1 })).toBeVisible();
      await expect(page.getByRole('heading', { name: 'Data explorer' })).toHaveCount(0);
      await shot(page, `explorer-${viewport.name}-viewer-404`);
    });
  });
}

// QA (S7-03): a tooltip with long names, two series and the previous period must stay on screen.
for (const viewport of [
  { name: '1440', width: 1440, height: 900 },
  { name: '1024', width: 1024, height: 768 },
  { name: '390', width: 390, height: 844 },
]) {
  test.describe(`tooltip at ${viewport.name} px`, () => {
    test.use({ viewport: { width: viewport.width, height: viewport.height } });

    test('the tooltip wraps inside the viewport and the page never scrolls sideways', async ({
      page,
    }) => {
      const search = new URLSearchParams({ project: PROJECT_01, asset: longId });
      search.append('s', `${longId}:kw`);
      search.append('s', `${longId}:hz`);
      search.set('compare', 'previous');
      await page.goto('/explorer', { waitUntil: 'domcontentloaded' });
      await signInAs(page, 'Admin');
      await page.goto(`/explorer?${search.toString()}`, { waitUntil: 'domcontentloaded' });
      await expect(page.getByText('2 of 8 series')).toBeVisible();

      const chart = page.getByRole('img', { name: /Chart: kW and Hz/ });
      await expect(chart.locator('canvas').first()).toBeVisible();
      await chart.scrollIntoViewIfNeeded();
      const box = (await chart.boundingBox())!;
      // The ECharts HTML tooltip is the div with its z-index 9999999 inside the chart box.
      const tooltip = chart.locator('div[style*="9999999"]').filter({ hasText: 'previous period' });

      // Points inside the plot area (between the axis labels): left, middle and near the right edge.
      for (const at of [0.2, 0.5, 0.85]) {
        await page.mouse.move(box.x + box.width * at, box.y + box.height * 0.6, { steps: 4 });
        await expect(tooltip).toBeVisible();
        await expect(tooltip).toContainText('avg');
        await expect(tooltip).toContainText(LONG_NAME.slice(0, 40));
        const tip = (await tooltip.boundingBox())!;
        expect(tip.x, `left edge at ${at}`).toBeGreaterThanOrEqual(0);
        expect(tip.x + tip.width, `right edge at ${at}`).toBeLessThanOrEqual(viewport.width);
        const overflow = await page.evaluate(
          () => document.documentElement.scrollWidth - window.innerWidth,
        );
        expect(overflow, `page overflow at ${at}`).toBeLessThanOrEqual(0);
      }
      await shot(page, `explorer-${viewport.name}-tooltip`);
    });
  });
}
