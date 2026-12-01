import { mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import process from 'node:process';
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import type * as PgModule from 'pg';

// QA S5-06 (2026-12-01): the energy page against the real API at 1440, 1024 and 390 px, with a
// reported 0.004 and a very large value, the network polling pattern, and screenshots.
test.skip(process.env['E2E_DB_READY'] !== '1', 'Local PostgreSQL is not available.');

const TAG = 'qa-s5-06';
const ADMIN_URL =
  process.env['DATABASE_ADMIN_URL'] ?? 'postgres://nexus@localhost:5432/nexus_e2e_api';
const PROJECT_01 = '00000000-0000-4000-8000-00000000e001';
const shotsDir = process.env['E2E_SHOTS_DIR'];
if (shotsDir) mkdirSync(shotsDir, { recursive: true });
const shot = (page: Page, name: string) =>
  shotsDir ? page.screenshot({ path: `${shotsDir}/${name}.png`, fullPage: true }) : undefined;

async function withDb<T>(work: (q: (t: string, a?: unknown[]) => Promise<unknown>) => Promise<T>) {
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
    return await work((t, a) => client.query(t, a));
  } finally {
    await client.end();
  }
}

async function cleanup(q: (t: string, a?: unknown[]) => Promise<unknown>) {
  const ids = '(SELECT id FROM core.asset WHERE external_id LIKE $1)';
  for (const table of [
    'telemetry.rollup_5m',
    'telemetry.latest_packet',
    'telemetry.asset_status_current',
    'core.asset_project_period',
  ]) {
    await q(`DELETE FROM ${table} WHERE asset_id IN ${ids}`, [`${TAG}-%`]);
  }
  await q('DELETE FROM core.asset WHERE external_id LIKE $1', [`${TAG}-%`]);
  await q('DELETE FROM telemetry.parameter WHERE source_type_name LIKE $1', [`${TAG}%`]);
}

test.beforeAll(async () => {
  await withDb(async (q) => {
    await cleanup(q);
    await q(
      "SELECT core.create_range_partitions('telemetry.rollup_5m', 'month', (now() - interval '2 days')::date, 2)",
    );
    await q(
      `INSERT INTO telemetry.parameter (source_system, source_type_name, key, display_name, unit, category)
       VALUES ('sample', $1, 'watt', 'QA Active Power', 'kW', 'energy')`,
      [`${TAG} DG`],
    );
    for (const [n, name, value] of [
      [1, 'QA tiny DG', 0.004],
      [2, 'QA huge DG', 987654321.5],
    ] as const) {
      const r = (await q(
        `INSERT INTO core.asset (project_id, asset_type_id, kind, name, source_system, external_id,
                                 source_type_name, source_type_id, first_seen_at, created_at)
         VALUES ($1, (SELECT id FROM core.asset_type WHERE code = 'diesel_generator'), 'physical', $2,
                 'sample', $3, $4, '2001', now() - interval '3 days', now() - interval '3 days')
         RETURNING id`,
        [PROJECT_01, name, `${TAG}-${n}`, `${TAG} DG`],
      )) as { rows: { id: string }[] };
      const id = r.rows[0]!.id;
      await q(
        `INSERT INTO telemetry.latest_packet (asset_id, ts, values) VALUES ($1, now() - interval '30 seconds', $2::jsonb)`,
        [id, JSON.stringify({ watt: value })],
      );
      // 5-minute buckets of the tiny DG over the last 6 hours with a 1-hour gap.
      if (n === 1) {
        await q(
          `INSERT INTO telemetry.rollup_5m (asset_id, bucket, stats, packets)
           SELECT $1, b, jsonb_build_object('watt', jsonb_build_object('min', 0.001, 'avg', 0.004, 'max', 0.009, 'last', 0.004, 'n', 5)), 5
           FROM generate_series(date_trunc('hour', now()) - interval '6 hours',
                                date_trunc('hour', now()) - interval '5 minutes', interval '5 minutes') b
           WHERE NOT (b >= date_trunc('hour', now()) - interval '4 hours'
                  AND b < date_trunc('hour', now()) - interval '3 hours')`,
          [id],
        );
      }
    }
  });
});
test.afterAll(() => withDb(cleanup));

async function signInAsAdmin(page: Page) {
  const header = page.getByRole('banner');
  await header.getByRole('button', { name: 'User menu' }).click();
  await page.getByRole('menuitem', { name: 'Sign in as Admin' }).click();
  await expect(header.getByText('Demo Admin')).toBeAttached();
}

async function smallTargets(page: Page) {
  return page.evaluate(() =>
    [...document.querySelectorAll<HTMLElement>('main button, main a, main select, main input')]
      .filter((el) => el.offsetParent !== null && (el as HTMLInputElement).type !== 'checkbox')
      .map((el) => ({
        text: (el.textContent ?? '').trim().slice(0, 30),
        h: el.getBoundingClientRect().height,
      }))
      .filter((x) => x.h < 43.5),
  );
}

for (const vp of [
  { name: '1440', width: 1440, height: 900 },
  { name: '1024', width: 1024, height: 768 },
  { name: '390', width: 390, height: 844 },
]) {
  test(`QA at ${vp.name} px: tiny and huge values, axe, targets, overflow`, async ({ page }) => {
    await page.setViewportSize({ width: vp.width, height: vp.height });
    await page.goto(`/projects/${PROJECT_01}/energy`, { waitUntil: 'domcontentloaded' });
    await signInAsAdmin(page);
    await expect(page.getByRole('heading', { name: 'Sample project 01', level: 1 })).toBeVisible();
    const main = page.getByRole('main');
    await expect(main.getByText('QA tiny DG').first()).toBeVisible();
    const text = (await main.innerText()).replace(/\s+/g, ' ');
    const tinyIdx = text.indexOf('QA tiny DG');

    console.log(`[qa ${vp.name}] tiny row:`, text.slice(tinyIdx, tinyIdx + 160));
    const hugeIdx = text.indexOf('QA huge DG');

    console.log(`[qa ${vp.name}] huge row:`, text.slice(hugeIdx, hugeIdx + 160));
    await shot(page, `qa-energy-${vp.name}-full`);
    const axe = await new AxeBuilder({ page }).analyze();
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    const small = await smallTargets(page);

    console.log(
      `[qa ${vp.name}] axe:`,
      axe.violations.map((v) => `${v.id}:${v.nodes.length}`),
    );

    console.log(`[qa ${vp.name}] overflow:`, overflow, 'small targets:', JSON.stringify(small));
    expect.soft(axe.violations.map((v) => `${v.id}: ${v.nodes.length}`)).toEqual([]);
    expect.soft(overflow).toBeLessThanOrEqual(0);
    expect.soft(small).toEqual([]);
    expect.soft(text.slice(tinyIdx, tinyIdx + 200)).toContain('0.004');
    expect.soft(text.slice(hugeIdx, hugeIdx + 200)).toContain('987,654,321.5');
  });
}

test('QA: the tiny DG trend tooltip and data table keep 0.004', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`/projects/${PROJECT_01}/energy`, { waitUntil: 'domcontentloaded' });
  await signInAsAdmin(page);
  const load = page.getByRole('region', { name: 'Load' });
  // The first asset (QA huge DG) has no rollups: "No history stored for this range", no chart.
  await expect(load.getByText('No history stored for this range')).toBeVisible();
  await load.getByRole('checkbox', { name: 'QA tiny DG' }).check();
  await load.getByRole('checkbox', { name: 'QA huge DG' }).uncheck();
  await expect(load.getByRole('img', { name: /QA tiny DG/ })).toBeVisible();
  await load.getByRole('button', { name: 'Show the numbers as a table' }).click();
  const table = load.getByRole('region', { name: 'QA tiny DG buckets' });
  await expect(table).toBeVisible();
  const firstRow = await table.getByRole('row').nth(1).innerText();

  console.log('[qa] tiny DG bucket row:', firstRow.replace(/\s+/g, ' '));
  await load.scrollIntoViewIfNeeded();
  await shot(page, 'qa-energy-1440-tiny-trend');
  expect.soft(firstRow).toContain('0.004');
});

test('QA: polling sends only summary and energy assets every 60 s, and stops after leaving', async ({
  page,
}) => {
  test.setTimeout(420_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  const calls: { t: number; path: string }[] = [];
  page.on('request', (r) => {
    const url = new URL(r.url());
    if (url.pathname.startsWith('/v1/')) calls.push({ t: Date.now(), path: url.pathname });
  });
  await page.goto(`/projects/${PROJECT_01}/energy`, { waitUntil: 'domcontentloaded' });
  await signInAsAdmin(page);
  await expect(page.getByRole('main').getByText('QA tiny DG').first()).toBeVisible();
  await page.waitForTimeout(5_000);
  const opened = Date.now();
  const before = calls.length;
  await page.waitForTimeout(65_000);
  const during = calls.slice(before).map((c) => c.path);

  console.log('[qa] requests in 65 s while open:', JSON.stringify(during));
  // Leave the page (SPA navigation) and watch for 65 s.
  await page.getByRole('link', { name: 'Back to project' }).click();
  await expect(page).toHaveURL(new RegExp(`/projects/${PROJECT_01}$`));
  await page.waitForTimeout(3_000);
  const left = calls.length;
  await page.waitForTimeout(65_000);
  const after = calls.slice(left).map((c) => c.path);

  console.log('[qa] energy requests in 65 s after leaving:', JSON.stringify(after), opened);
  expect.soft(during.filter((p) => p.endsWith('/energy/summary')).length).toBeGreaterThanOrEqual(1);
  expect.soft(during.filter((p) => p.endsWith('/energy/assets')).length).toBeGreaterThanOrEqual(1);
  expect.soft(during.filter((p) => /\/projects\/[^/]+\/assets$/.test(p))).toEqual([]);
  expect.soft(during.filter((p) => p.includes('/trend'))).toEqual([]);
  expect.soft(after.filter((p) => p.endsWith('/energy/assets'))).toEqual([]);
});
