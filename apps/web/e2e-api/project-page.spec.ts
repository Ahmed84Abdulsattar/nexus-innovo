import { mkdirSync } from 'node:fs';
import process from 'node:process';
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { withPerProjectAccess } from './access-mode';
import { type Query, withDb } from './db';

// These tests are about project scope: they run with per-project access, the way back of ADR 0024 (access-mode.ts).
withPerProjectAccess();

// The project page (S4-04, S4-05, S4-07) against the REAL local API (AUTH_MODE=dev) and this
// run's own database (`nexus_e2e_api_<suffix>`, see db.ts). The spec seeds three assets into sample project 01 (tagged,
// and removed afterwards), because the worker only writes live state while it runs. The page reads
// the Nexus API only. No ArcGIS key is set in this run, so the map says "Map key not configured";
// the pins are checked through "N on the map", the count of markers handed to the map.
// Needs PostgreSQL on localhost:5432 (docker compose up -d, or scripts/pg-local.ps1 start).
test.skip(process.env['E2E_DB_READY'] !== '1', 'Local PostgreSQL is not available.');

const TAG = 'e2e-s4-04';
const apiOrigin = `http://localhost:${process.env['E2E_API_PORT'] ?? 3300}`;
const PROJECT_01 = '00000000-0000-4000-8000-00000000e001';
const VIEWER_GROUP = '00000000-0000-4000-8000-00000000a005';

const shotsDir = process.env['E2E_SHOTS_DIR'];
if (shotsDir) mkdirSync(shotsDir, { recursive: true });
const shot = (page: Page, name: string) =>
  shotsDir ? page.screenshot({ path: `${shotsDir}/${name}.png`, fullPage: true }) : undefined;

async function cleanup(q: Query) {
  const assetLike = [`${TAG}-%`];
  const typeLike = [`${TAG}%`];
  const ids = '(SELECT id FROM core.asset WHERE external_id LIKE $1)';
  for (const table of [
    'telemetry.latest_packet',
    'telemetry.asset_status_current',
    'telemetry.asset_location_current',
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

interface NewAsset {
  n: number;
  name: string;
  type: string;
  sourceType: string;
  status: string | null;
  ageSeconds: number;
  /** Offset from the project's position; null = no stored position. */
  at: [number, number] | null;
  values?: Record<string, number>;
}

const ASSETS: NewAsset[] = [
  {
    n: 1,
    name: 'E2E tower crane',
    type: 'tower_crane',
    sourceType: `${TAG} Crane`,
    status: `${TAG}-running`,
    ageSeconds: 20,
    at: [24.4455, 54.3805],
  },
  {
    n: 2,
    name: 'E2E diesel generator',
    type: 'diesel_generator',
    sourceType: `${TAG} DG`,
    status: `${TAG}-running`,
    ageSeconds: 20,
    at: [24.4448, 54.3792],
    values: { kw: 250.5 },
  },
  {
    n: 3,
    name: 'E2E truck',
    type: 'truck',
    sourceType: `${TAG} Truck`,
    status: null,
    ageSeconds: 3 * 86_400,
    at: null,
  },
];

async function seed() {
  await withDb(async (q) => {
    await cleanup(q);
    // The counts below ("3 assets, 2 on the map", "2 assets") are exact: this run's database is created fresh (the
    // seed puts no asset in any project) and every spec removes its own rows. Say so plainly if one did not.
    const { rows: others } = await q('SELECT external_id FROM core.asset WHERE project_id = $1', [
      PROJECT_01,
    ]);
    if (others.length > 0) {
      throw new Error(
        `Sample project 01 already has ${others.length} asset(s) (${JSON.stringify(others)}): an earlier spec of this run left them.`,
      );
    }
    await q(
      `INSERT INTO telemetry.status_map (source_system, source_value, display_status)
       VALUES ('sample', $1, 'running'), ('sample', $2, 'off')`,
      [`${TAG}-running`, `${TAG}-stopped`],
    );
    await q(
      `INSERT INTO telemetry.parameter (source_system, source_type_name, key, display_name, unit, category)
       VALUES ('sample', $1, 'kw', 'Active power', 'kW', 'energy')`,
      [`${TAG} DG`],
    );
    for (const a of ASSETS) {
      const result = (await q(
        `INSERT INTO core.asset (project_id, asset_type_id, kind, name, source_system, external_id,
                                 source_type_name, source_type_id)
         VALUES ($1, (SELECT id FROM core.asset_type WHERE code = $2), 'physical', $3, 'sample', $4, $5, '18')
         RETURNING id`,
        [PROJECT_01, a.type, a.name, `${TAG}-${a.n}`, a.sourceType],
      )) as { rows: { id: string }[] };
      const id = result.rows[0]!.id;
      if (a.status !== null) {
        await q(
          `INSERT INTO telemetry.asset_status_current (asset_id, source_value, since, observed_at)
           VALUES ($1, $2, now() - interval '2 hours', now() - interval '2 hours')`,
          [id, a.status],
        );
      }
      await q(
        `INSERT INTO telemetry.latest_packet (asset_id, ts, values)
         VALUES ($1, now() - make_interval(secs => $2::double precision), $3::jsonb)`,
        [id, a.ageSeconds, JSON.stringify(a.values ?? {})],
      );
      if (a.at) {
        await q(
          `INSERT INTO telemetry.asset_location_current (asset_id, latitude, longitude, observed_at)
           VALUES ($1, $2, $3, now() - interval '10 minutes')`,
          [id, a.at[0], a.at[1]],
        );
      }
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

/** Removes any grant on the viewer group (an earlier spec or a failed attempt in this run could leave one), as the admin. */
async function clearViewerGrants(request: APIRequestContext) {
  const token = await request.post(`${apiOrigin}/v1/dev/token`, { data: { user: 'admin' } });
  const { accessToken } = (await token.json()) as { accessToken: string };
  const headers = { Authorization: `Bearer ${accessToken}` };
  const list = await request.get(`${apiOrigin}/v1/admin/project-access?groupId=${VIEWER_GROUP}`, {
    headers,
  });
  const { items } = (await list.json()) as { items: { id: string }[] };
  for (const grant of items) {
    await request.delete(`${apiOrigin}/v1/admin/project-access/${grant.id}`, { headers });
  }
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
    const phone = viewport.width < 768;
    const tab = async (page: Page, name: 'Map' | 'List' | 'Boxes') => {
      if (phone) await page.getByRole('tab', { name }).click();
    };

    test('admin sees the boxes and the asset list of sample project 01, and selecting an asset opens its panel', async ({
      page,
    }) => {
      await page.goto(`/projects/${PROJECT_01}`, { waitUntil: 'domcontentloaded' });
      await signInAs(page, 'Admin');
      await expect(
        page.getByRole('heading', { name: 'Sample project 01', level: 1 }),
      ).toBeVisible();
      await expect(page.getByText('Map key not configured')).toBeVisible();

      // Boxes: Box 2 holds the two non-energy assets, Box 3 the generator with its value.
      await tab(page, 'Boxes');
      const equipment = page.getByRole('region', { name: 'Equipment' });
      await expect(equipment.getByText('Tower crane')).toBeAttached();
      await expect(equipment).toContainText(/2\s*assets/);
      await expect(equipment.getByText(/1 no data for 24 h/)).toBeAttached();
      const energy = page.getByRole('region', { name: 'Energy' });
      if (phone) await energy.getByRole('button', { name: 'Details' }).click();
      const energyRows = energy.getByRole('list', { name: 'Energy assets', exact: true });
      await expect(energyRows).toContainText('E2E diesel generator');
      await expect(energyRows).toContainText('Active power');
      await expect(energyRows).toContainText('250.5 kW');
      await expect(energyRows).toContainText(`${TAG}-running`);
      await shot(page, `project-${viewport.name}-boxes`);

      // List: three assets, two pins; the truck has no position and no status.
      await tab(page, 'List');
      const rows = page.getByRole('list', { name: 'Assets', exact: true }).getByRole('listitem');
      await expect(rows).toHaveCount(3);
      await expect(page.getByText('3 assets, 2 on the map')).toBeVisible();
      const truck = rows.filter({ hasText: 'E2E truck' });
      await expect(truck).toContainText('No position');
      await expect(truck).toContainText('No status yet');
      await expect(truck).toContainText('No data for 24 h');
      await shot(page, `project-${viewport.name}-list`);

      // Select the generator: the panel shows its DATOMS status, times and values as reported.
      await rows.filter({ hasText: 'E2E diesel generator' }).getByRole('button').click();
      const panel = phone
        ? page.getByRole('dialog', { name: 'E2E diesel generator' })
        : page.getByRole('region', { name: 'Selected asset' });
      await expect(panel).toBeVisible();
      await expect(panel).toContainText('Diesel generator');
      await expect(panel).toContainText(`${TAG}-running`);
      await expect(panel).toContainText('observed by Nexus');
      await expect(panel).toContainText('Location time');
      await expect(panel).toContainText('Updated');
      await expect(panel.getByLabel('E2E diesel generator latest values')).toContainText(
        '250.5 kW',
      );
      await expect(page).toHaveURL(/[?&]asset=/);
      await shot(page, `project-${viewport.name}-panel`);

      // The truck has no pin, but its panel opens and says why.
      await panel.getByRole('button', { name: /close/i }).click();
      await rows.filter({ hasText: 'E2E truck' }).getByRole('button').click();
      const truckPanel = phone
        ? page.getByRole('dialog', { name: 'E2E truck' })
        : page.getByRole('region', { name: 'Selected asset' });
      await expect(truckPanel).toContainText('No position');
      await expect(truckPanel).toContainText('No status yet');
      await expect(truckPanel).toContainText('No data for 24 h');

      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      );
      expect(overflow).toBeLessThanOrEqual(0);
    });

    test('a viewer gets the not-found page for a project outside their scope', async ({
      page,
      request,
    }) => {
      await clearViewerGrants(request);
      await page.goto(`/projects/${PROJECT_01}`, { waitUntil: 'domcontentloaded' });
      await signInAs(page, 'Viewer');
      await expect(page.getByRole('heading', { name: 'Project not found' })).toBeVisible();
      // Nothing of the project leaks: no name, no boxes, no assets.
      await expect(page.getByText('Sample project 01')).toHaveCount(0);
      await expect(page.getByRole('region', { name: 'Equipment' })).toHaveCount(0);
      await expect(page.getByText('E2E diesel generator')).toHaveCount(0);
      await shot(page, `project-${viewport.name}-viewer-404`);

      // The API itself answers 404 (not 403) for the assets of that project.
      const token = await request.post(`${apiOrigin}/v1/dev/token`, { data: { user: 'viewer' } });
      const { accessToken } = (await token.json()) as { accessToken: string };
      const response = await request.get(`${apiOrigin}/v1/projects/${PROJECT_01}/assets`, {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      expect(response.status()).toBe(404);
    });
  });
}

// S4-06 (ADR 0017): the page refreshes its reads every 60 s, so a status the worker writes shows up
// without a reload. This run has no ArcGIS key, so the pin itself is not drawn; its colour comes from
// the same list item (`statusDisplay`), which the component test test/live-refresh.test.tsx follows
// into the map adapter. Here the status text in the list, the panel and Box 2 is checked instead.
test.describe('live refresh at 1440 px (S4-06)', () => {
  test.use({ viewport: { width: 1440, height: 900 } });
  const setCraneStatus = (status: string) =>
    withDb(async (q) => {
      await q(
        `UPDATE telemetry.asset_status_current
            SET source_value = $1, since = now(), observed_at = now()
          WHERE asset_id = (SELECT id FROM core.asset WHERE external_id = $2)`,
        [status, `${TAG}-1`],
      );
    });

  test('a status changed in the database shows in the list, panel and box without a reload', async ({
    page,
  }) => {
    test.setTimeout(300_000);
    await page.goto(`/projects/${PROJECT_01}`, { waitUntil: 'domcontentloaded' });
    await signInAs(page, 'Admin');
    const rows = page.getByRole('list', { name: 'Assets', exact: true }).getByRole('listitem');
    const crane = rows.filter({ hasText: 'E2E tower crane' });
    await expect(crane).toContainText(`${TAG}-running`);
    await crane.getByRole('button').click();
    const panel = page.getByRole('region', { name: 'Selected asset' });
    await expect(panel).toContainText(`${TAG}-running`);
    // A reload would drop this marker.
    await page.evaluate(() => {
      (window as unknown as { s406?: boolean }).s406 = true;
    });

    try {
      await setCraneStatus(`${TAG}-stopped`);
      // One refresh is at most 60 s away; allow a second one.
      await expect(panel).toContainText(`${TAG}-stopped`, { timeout: 130_000 });
      await expect(crane).toContainText(`${TAG}-stopped`);
      await expect(page.getByRole('region', { name: 'Equipment' })).toContainText(`${TAG}-stopped`);
      expect(await page.evaluate(() => (window as unknown as { s406?: boolean }).s406)).toBe(true);
      // The selection is kept.
      await expect(page).toHaveURL(/[?&]asset=/);
      await expect(page.getByText('3 assets, 2 on the map')).toBeVisible();
    } finally {
      await setCraneStatus(`${TAG}-running`);
    }
  });
});
