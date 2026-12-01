import { mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import process from 'node:process';
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import type * as PgModule from 'pg';

// The energy page (S5-06 to S5-08) against the REAL local API (AUTH_MODE=dev) and the dedicated
// `nexus_e2e_api` database. The spec seeds four energy assets into sample project 01 with their
// latest packets, DATOMS statuses and rollup rows (5-minute, hourly and daily, each with a gap), all
// tagged and removed afterwards. The page reads the Nexus API only.
// Needs PostgreSQL on localhost:5432 (docker compose up -d, or scripts/pg-local.ps1 start).
test.skip(process.env['E2E_DB_READY'] !== '1', 'Local PostgreSQL is not available.');

const TAG = 'e2e-s5-06';
const ADMIN_URL =
  process.env['DATABASE_ADMIN_URL'] ?? 'postgres://nexus@localhost:5432/nexus_e2e_api';
const apiOrigin = `http://localhost:${process.env['E2E_API_PORT'] ?? 3300}`;
const PROJECT_01 = '00000000-0000-4000-8000-00000000e001';
const VIEWER_GROUP = '00000000-0000-4000-8000-00000000a005';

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
  const typeLike = [`${TAG}%`];
  const ids = '(SELECT id FROM core.asset WHERE external_id LIKE $1)';
  for (const table of [
    'telemetry.rollup_5m',
    'telemetry.rollup_1h',
    'telemetry.rollup_1d',
    'telemetry.latest_packet',
    'telemetry.asset_status_current',
    'core.asset_project_period',
  ]) {
    await q(`DELETE FROM ${table} WHERE asset_id IN ${ids}`, assetLike);
  }
  await q('DELETE FROM core.asset WHERE external_id LIKE $1', assetLike);
  await q('DELETE FROM telemetry.parameter WHERE source_type_name LIKE $1', typeLike);
  await q(
    "DELETE FROM telemetry.status_map WHERE source_system = 'sample' AND source_value LIKE $1",
    typeLike,
  );
}

interface Param {
  key: string;
  name: string;
  unit: string;
  /** The level the seeded rollups move around. */
  base: number;
}

interface NewAsset {
  n: number;
  name: string;
  type: string;
  sourceType: string;
  status: string | null;
  values: Record<string, number>;
  /** Parameters with rollup rows (5-minute, hourly, daily). */
  rolled: Param[];
}

const DG_PARAMS: Param[] = [
  { key: 'watt', name: 'Generator Total Active Power', unit: 'kW', base: 250 },
  { key: 'enrg', name: 'Generator Active Energy', unit: 'kWh', base: 1200 },
];
const SOLAR_PARAMS: Param[] = [
  { key: 'inv_power', name: 'Inverter Total Power', unit: 'kW', base: 80 },
  { key: 'sol_enrg', name: 'Solar Generation', unit: 'kWh', base: 1500 },
];
const MAINS_PARAMS: Param[] = [
  { key: 'mt_power', name: 'Total Active Power', unit: 'kW', base: 120 },
];

const ASSETS: NewAsset[] = [
  {
    n: 1,
    name: 'E2E DG A',
    type: 'diesel_generator',
    sourceType: `${TAG} DG`,
    status: `${TAG}-running`,
    values: { watt: 250.5, enrg: 1200 },
    rolled: DG_PARAMS,
  },
  {
    n: 2,
    name: 'E2E DG B',
    type: 'diesel_generator',
    sourceType: `${TAG} DG`,
    status: `${TAG}-stopped`,
    values: { watt: 0 },
    rolled: [],
  },
  {
    n: 3,
    name: 'E2E solar',
    type: 'solar',
    sourceType: `${TAG} Solar`,
    status: `${TAG}-running`,
    values: { inv_power: 84.2, sol_enrg: 1500 },
    rolled: SOLAR_PARAMS,
  },
  {
    n: 4,
    name: 'E2E mains',
    type: 'mains',
    sourceType: `${TAG} Mains`,
    status: null,
    values: { mt_power: 120.75 },
    rolled: MAINS_PARAMS,
  },
];

/**
 * The stats JSON of one bucket (alias `b`) built in SQL from bound values only: `$2` is the parameter
 * list as JSON (`[{key, base}]`) and `$3` the period in seconds of a smooth wave, chosen per bucket
 * width so each resolution draws a readable curve. No value is pasted into the SQL text.
 */
const STATS_SQL = `(SELECT jsonb_object_agg(p.key, jsonb_build_object(
     'min', p.base * 0.92 + w.v, 'avg', p.base + w.v, 'max', p.base * 1.08 + w.v, 'last', p.base, 'n', 5))
   FROM jsonb_to_recordset($2::jsonb) AS p(key text, base float8),
        LATERAL (SELECT 10 * sin(2 * pi() * extract(epoch from b) / $3::float8) AS v) w)`;
const statsArgs = (params: Param[], periodSeconds: number) => [
  JSON.stringify(params.map((p) => ({ key: p.key, base: p.base }))),
  periodSeconds,
];

async function seed() {
  await withDb(async (q) => {
    await cleanup(q);
    // The rollup partitions for the seeded windows (idempotent).
    await q(
      "SELECT core.create_range_partitions('telemetry.rollup_5m', 'month', (now() - interval '2 days')::date, 2)",
    );
    await q(
      "SELECT core.create_range_partitions('telemetry.rollup_1h', 'month', (now() - interval '8 days')::date, 2)",
    );
    await q(
      `INSERT INTO telemetry.status_map (source_system, source_value, display_status)
       VALUES ('sample', $1, 'running'), ('sample', $2, 'off')`,
      [`${TAG}-running`, `${TAG}-stopped`],
    );
    for (const [sourceType, params] of [
      [`${TAG} DG`, DG_PARAMS],
      [`${TAG} Solar`, SOLAR_PARAMS],
      [`${TAG} Mains`, MAINS_PARAMS],
    ] as const) {
      for (const p of params) {
        await q(
          `INSERT INTO telemetry.parameter (source_system, source_type_name, key, display_name, unit, category)
           VALUES ('sample', $1, $2, $3, $4, 'energy')`,
          [sourceType, p.key, p.name, p.unit],
        );
      }
    }
    for (const a of ASSETS) {
      // First seen 420 days ago, so the project period covers the whole year of rollups.
      const result = (await q(
        `INSERT INTO core.asset (project_id, asset_type_id, kind, name, source_system, external_id,
                                 source_type_name, source_type_id, first_seen_at, created_at)
         VALUES ($1, (SELECT id FROM core.asset_type WHERE code = $2), 'physical', $3, 'sample', $4, $5, '2001',
                 now() - interval '420 days', now() - interval '420 days')
         RETURNING id`,
        [PROJECT_01, a.type, a.name, `${TAG}-${a.n}`, a.sourceType],
      )) as { rows: { id: string }[] };
      const id = result.rows[0]!.id;
      if (a.status !== null) {
        await q(
          `INSERT INTO telemetry.asset_status_current (asset_id, source_value, since, observed_at)
           VALUES ($1, $2, now() - interval '3 hours', now() - interval '3 hours')`,
          [id, a.status],
        );
      }
      await q(
        `INSERT INTO telemetry.latest_packet (asset_id, ts, values)
         VALUES ($1, now() - interval '30 seconds', $2::jsonb)`,
        [id, JSON.stringify(a.values)],
      );
      if (a.rolled.length === 0) continue;
      // 5-minute buckets over the last 22 hours, with no data from 10 to 8 hours ago (a gap).
      await q(
        `INSERT INTO telemetry.rollup_5m (asset_id, bucket, stats, packets)
         SELECT $1, b, ${STATS_SQL}, 5
         FROM generate_series(date_trunc('hour', now()) - interval '22 hours',
                              date_trunc('hour', now()) - interval '5 minutes', interval '5 minutes') b
         WHERE NOT (b >= date_trunc('hour', now()) - interval '10 hours'
                AND b < date_trunc('hour', now()) - interval '8 hours')`,
        [id, ...statsArgs(a.rolled, 12 * 3_600)],
      );
      // Hourly buckets over the last 7 days, with a 6-hour gap 3 days ago; some with half coverage.
      await q(
        `INSERT INTO telemetry.rollup_1h (asset_id, bucket, stats, packets)
         SELECT $1, b, ${STATS_SQL}, CASE WHEN extract(hour from b)::int % 5 = 0 THEN 30 ELSE 60 END
         FROM generate_series(date_trunc('hour', now()) - interval '167 hours',
                              date_trunc('hour', now()) - interval '1 hour', interval '1 hour') b
         WHERE NOT (b >= date_trunc('hour', now()) - interval '72 hours'
                AND b < date_trunc('hour', now()) - interval '66 hours')`,
        [id, ...statsArgs(a.rolled, 2 * 86_400)],
      );
      // Daily buckets (Dubai midnights) over the last 380 days, with 10 missing days.
      await q(
        `INSERT INTO telemetry.rollup_1d (asset_id, bucket, stats, packets)
         SELECT $1, b, ${STATS_SQL}, 1440
         FROM (SELECT (d::date)::timestamp AT TIME ZONE 'Asia/Dubai' AS b, d
               FROM generate_series((now() AT TIME ZONE 'Asia/Dubai')::date - 380,
                                    (now() AT TIME ZONE 'Asia/Dubai')::date - 1, interval '1 day') d) days
         WHERE NOT (d >= (now() AT TIME ZONE 'Asia/Dubai')::date - 20
                AND d < (now() AT TIME ZONE 'Asia/Dubai')::date - 10)`,
        [id, ...statsArgs(a.rolled, 60 * 86_400)],
      );
    }
  });
}

async function signInAs(page: Page, who: 'Admin' | 'Viewer') {
  const header = page.getByRole('banner');
  await header.getByRole('button', { name: 'User menu' }).click();
  await page.getByRole('menuitem', { name: `Sign in as ${who}` }).click();
  // The name is hidden below lg (the header shows only the menu button), so check it is present.
  await expect(header.getByText(`Demo ${who}`)).toBeAttached();
}

async function adminHeaders(request: APIRequestContext) {
  const token = await request.post(`${apiOrigin}/v1/dev/token`, { data: { user: 'admin' } });
  const { accessToken } = (await token.json()) as { accessToken: string };
  return { Authorization: `Bearer ${accessToken}` };
}

/**
 * Removes any grant on the viewer group (an earlier crashed run could leave one), as the admin.
 * The viewer group is shared with portfolio, project-page and users-roles: this relies on
 * `workers: 1` (playwright.api.config.ts), so no other spec runs while a grant is in place.
 */
async function clearViewerGrants(request: APIRequestContext) {
  const headers = await adminHeaders(request);
  const list = await request.get(`${apiOrigin}/v1/admin/project-access?groupId=${VIEWER_GROUP}`, {
    headers,
  });
  const { items } = (await list.json()) as { items: { id: string }[] };
  for (const grant of items) {
    await request.delete(`${apiOrigin}/v1/admin/project-access/${grant.id}`, { headers });
  }
}

async function grantViewer(request: APIRequestContext) {
  const response = await request.post(`${apiOrigin}/v1/admin/project-access`, {
    headers: await adminHeaders(request),
    data: { projectId: PROJECT_01, groupId: VIEWER_GROUP },
  });
  expect(response.status()).toBeLessThan(300);
}

/** Every visible button, link and select in main is at least 44 px high. */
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

test.beforeAll(seed);
test.afterAll(async ({ request }) => {
  // The seeded rows go first: they must not stay behind even when the API is not answering.
  await withDb(cleanup);
  await clearViewerGrants(request);
});

for (const viewport of [
  { name: '1440', width: 1440, height: 900 },
  { name: '390', width: 390, height: 844 },
]) {
  test.describe(`at ${viewport.name} px`, () => {
    test.use({ viewport: { width: viewport.width, height: viewport.height } });
    const phone = viewport.width < 768;

    test('admin sees the ribbon, the table values as reported, and switches the trend ranges', async ({
      page,
    }) => {
      await page.goto(`/projects/${PROJECT_01}/energy`, { waitUntil: 'domcontentloaded' });
      await signInAs(page, 'Admin');
      await expect(
        page.getByRole('heading', { name: 'Sample project 01', level: 1 }),
      ).toBeVisible();

      // Ribbon: the counts as reported, by type and by DATOMS label; nothing summed.
      const byType = page.getByRole('list', { name: 'Energy assets by type' });
      await expect(byType).toContainText('Diesel generator');
      await expect(byType).toContainText('Solar');
      await expect(byType).toContainText('Mains');
      const byStatus = page.getByRole('list', { name: 'Energy assets by DATOMS status' });
      await expect(byStatus).toContainText(`${TAG}-running`);
      await expect(byStatus).toContainText(`${TAG}-stopped`);
      await expect(byStatus).toContainText('No status yet');
      await expect(page.getByRole('region', { name: 'Energy assets', exact: true })).toContainText(
        'Newest data',
      );

      // Table: values exactly as reported, with the API's display names and units.
      const dgGroup = page
        .locator('section')
        .filter({ has: page.getByRole('heading', { name: /^Diesel generator/ }) })
        .last();
      const dgA = phone
        ? dgGroup.getByRole('listitem').filter({ hasText: 'E2E DG A' })
        : dgGroup.getByRole('row').filter({ hasText: 'E2E DG A' });
      await expect(dgA).toContainText('250.5 kW');
      await expect(dgA).toContainText('1,200 kWh');
      await expect(dgA).toContainText(`${TAG}-running`);
      await expect(dgA.getByRole('link', { name: 'E2E DG A' })).toHaveAttribute(
        'href',
        /^\/assets\/[0-9a-f-]{36}$/,
      );
      const dgB = phone
        ? dgGroup.getByRole('listitem').filter({ hasText: 'E2E DG B' })
        : dgGroup.getByRole('row').filter({ hasText: 'E2E DG B' });
      await expect(dgB).toContainText('0 kW');
      await expect(dgB).toContainText('—');
      if (!phone) {
        await expect(dgGroup.getByRole('columnheader')).toContainText([
          'Name',
          'DATOMS status',
          'Status since',
          'Last data',
          'Generator Active Energy',
          'Generator Total Active Power',
        ]);
        await dgGroup.getByRole('button', { name: /Generator Total Active Power/ }).click();
        await expect(page).toHaveURL(/sort=v%3Awatt/);
      }
      await shot(page, `energy-${viewport.name}-table`);

      // Charts: the load of the first generator; every range shows its resolution.
      const load = page.getByRole('region', { name: 'Load' });
      await expect(
        load.getByRole('img', { name: /Load trend over the last 24 hours/ }),
      ).toBeVisible();
      await expect(load).toContainText('5-minute buckets');
      await expect(load).toContainText(/buckets with data/);
      await load.scrollIntoViewIfNeeded();
      await shot(page, `energy-${viewport.name}-day`);
      const ranges = page.getByRole('group', { name: 'Trend range' });
      for (const [name, text] of [
        ['Week', 'hourly buckets'],
        ['Month', 'daily buckets (Dubai days)'],
        ['Year', 'daily buckets (Dubai days)'],
      ] as const) {
        await ranges.getByRole('button', { name }).click();
        await expect(ranges.getByRole('button', { name })).toHaveAttribute('aria-pressed', 'true');
        await expect(page).toHaveURL(new RegExp(`range=${name.toLowerCase()}`));
        await expect(load).toContainText(text);
        await expect(load.getByRole('img', { name: new RegExp(`Load trend`) })).toBeVisible();
      }
      // The year has 10 seeded gaps of 365 days: fewer buckets than the window holds.
      await expect(load).toContainText(/\d+ of 365 buckets with data/);
      await shot(page, `energy-${viewport.name}-year`);
      const solar = page.getByRole('region', { name: 'Solar generation' });
      await expect(solar).toContainText('E2E solar');

      const axe = await new AxeBuilder({ page }).analyze();
      expect(axe.violations.map((v) => `${v.id}: ${v.nodes.length}`)).toEqual([]);
      expect(await smallTargets(page)).toEqual([]);
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      );
      expect(overflow).toBeLessThanOrEqual(0);
    });

    test('a viewer with the project sees the table but no history, and no trend is asked for', async ({
      page,
      request,
    }) => {
      await clearViewerGrants(request);
      await grantViewer(request);
      try {
        const trendCalls: string[] = [];
        page.on('request', (r) => {
          if (/\/v1\/assets\/[^/]+\/trend/.test(r.url())) trendCalls.push(r.url());
        });
        await page.goto(`/projects/${PROJECT_01}/energy`, { waitUntil: 'domcontentloaded' });
        await signInAs(page, 'Viewer');
        await expect(page.getByText("Your role can't see history")).toBeVisible();
        await expect(page.getByText('E2E DG A').first()).toBeVisible();
        await expect(page.getByRole('group', { name: 'Trend range' })).toHaveCount(0);
        await shot(page, `energy-${viewport.name}-viewer-no-history`);
        expect(trendCalls).toEqual([]);
      } finally {
        await clearViewerGrants(request);
      }
    });

    test('a viewer gets the not-found page for a project outside their scope', async ({
      page,
      request,
    }) => {
      await clearViewerGrants(request);
      await page.goto(`/projects/${PROJECT_01}/energy`, { waitUntil: 'domcontentloaded' });
      await signInAs(page, 'Viewer');
      await expect(page.getByRole('heading', { name: 'Project not found' })).toBeVisible();
      await expect(page.getByText('Sample project 01')).toHaveCount(0);
      await expect(page.getByText('E2E DG A')).toHaveCount(0);
      await shot(page, `energy-${viewport.name}-viewer-404`);

      // The API itself answers 404 (not 403, and no rows) for the energy assets of that project.
      const token = await request.post(`${apiOrigin}/v1/dev/token`, { data: { user: 'viewer' } });
      const { accessToken } = (await token.json()) as { accessToken: string };
      const response = await request.get(`${apiOrigin}/v1/projects/${PROJECT_01}/energy/assets`, {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      expect(response.status()).toBe(404);
    });
  });
}
