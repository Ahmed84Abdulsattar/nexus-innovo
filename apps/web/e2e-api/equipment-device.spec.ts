import { mkdirSync } from 'node:fs';
import process from 'node:process';
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { withPerProjectAccess } from './access-mode';
import { type Query, withDb } from './db';

// These tests are about project scope: they run with per-project access, the way back of ADR 0024 (access-mode.ts).
withPerProjectAccess();

// The equipment table (S6-06) and the device card (S6-07) against the REAL local API (AUTH_MODE=dev) and this
// run's own database (`nexus_e2e_api_<suffix>`, see db.ts). The spec seeds two assets into sample project 01 with a nameplate
// (`asset_info`), a latest packet, a current status and observed status history (tagged, and removed afterwards),
// because the worker only writes live state while it runs. The page reads the Nexus API only.
// Needs PostgreSQL on localhost:5432 (docker compose up -d, or scripts/pg-local.ps1 start).
test.skip(process.env['E2E_DB_READY'] !== '1', 'Local PostgreSQL is not available.');

const TAG = 'e2e-s6-06';
const apiOrigin = `http://localhost:${process.env['E2E_API_PORT'] ?? 3300}`;
const PROJECT_01 = '00000000-0000-4000-8000-00000000e001';
const VIEWER_GROUP = '00000000-0000-4000-8000-00000000a005';

const shotsDir = process.env['E2E_SHOTS_DIR'];
if (shotsDir) mkdirSync(shotsDir, { recursive: true });
const shot = (page: Page, name: string) =>
  shotsDir ? page.screenshot({ path: `${shotsDir}/${name}.png`, fullPage: true }) : undefined;

/** Yesterday in Dubai (UTC+4 all year), the day the seeded history is on. */
const YESTERDAY = new Date(Date.now() + 4 * 3_600_000 - 86_400_000).toISOString().slice(0, 10);

async function cleanup(q: Query) {
  const assetLike = [`${TAG}-%`];
  const typeLike = [`${TAG}%`];
  const ids = '(SELECT id FROM core.asset WHERE external_id LIKE $1)';
  for (const table of [
    'telemetry.latest_packet',
    'telemetry.asset_status_current',
    'telemetry.asset_status_history',
    'telemetry.asset_location_current',
    'core.asset_project_period',
  ]) {
    await q(`DELETE FROM ${table} WHERE asset_id IN ${ids}`, assetLike);
  }
  await q('DELETE FROM core.asset WHERE external_id LIKE $1', assetLike);
  await q('DELETE FROM telemetry.parameter WHERE source_type_name LIKE $1', typeLike);
  await q('DELETE FROM core.nameplate_field WHERE source_type_name LIKE $1', typeLike);
  await q(
    "DELETE FROM telemetry.status_map WHERE source_system = 'sample' AND source_value LIKE $1",
    typeLike,
  );
}

const RUNNING = `${TAG}-running`;
const STOPPED = `${TAG}-stopped`;
const GENERATOR = 'E2E S6 generator';
const CRANE = 'E2E S6 crane';

/** Filled by seed(): the id of the generator, which the card tests open. */
let generatorId = '';

async function seed() {
  await withDb(async (q) => {
    await cleanup(q);
    // Yesterday's history may lie in last month: make sure its partition exists (idempotent).
    await q(
      "SELECT core.create_range_partitions('telemetry.asset_status_history', 'month', $1::date, 2)",
      [YESTERDAY],
    );
    await q(
      `INSERT INTO telemetry.status_map (source_system, source_value, display_status)
       VALUES ('sample', $1, 'running'), ('sample', $2, 'off')`,
      [RUNNING, STOPPED],
    );
    await q(
      `INSERT INTO telemetry.parameter (source_system, source_type_name, key, display_name, unit, category)
       VALUES ('sample', $1, 'kw', 'Active power', 'kW', 'energy'),
              ('sample', $1, 'flt_oil', 'Low oil pressure fault', NULL, $2)`,
      [`${TAG} DG`, `${TAG}_flags`],
    );
    // Q84: display hints are data. A time in Unix seconds, a 0 time and a duration in seconds.
    await q(
      `INSERT INTO telemetry.parameter
         (source_system, source_type_name, key, display_name, unit, category, display_format)
       VALUES ('sample', $1, 'e2e_t_start', 'Filling start', NULL, 'fuel', 'unix_seconds'),
              ('sample', $1, 'e2e_t_end', 'Drain start', NULL, 'fuel', 'unix_seconds'),
              ('sample', $1, 'e2e_idle', 'Idle run hour', 'Sec', 'fuel', 'duration_seconds')`,
      [`${TAG} DG`],
    );
    // Q85: nameplate units and labels are data, per source system and DATOMS category name.
    await q(
      `INSERT INTO core.nameplate_field (source_system, source_type_name, key, label, unit)
       VALUES ('sample', $1, 'capacity', 'Fuel tank capacity', 'L'),
              ('sample', $1, 'battery_voltage', NULL, 'V')`,
      [`${TAG} DG`],
    );
    const insert = async (
      n: number,
      name: string,
      type: string,
      sourceType: string,
      nameplate: Record<string, unknown>,
    ) => {
      const result = (await q(
        `INSERT INTO core.asset (project_id, asset_type_id, kind, name, source_system, external_id,
                                 source_type_name, source_type_id, make, model, serial_no, rated_kva,
                                 asset_info, source_lifecycle_status, source_created_at)
         VALUES ($1, (SELECT id FROM core.asset_type WHERE code = $2), 'physical', $3, 'sample', $4, $5, '18',
                 $6, $7, $8, $9, $10::jsonb, $11, $12)
         RETURNING id`,
        [
          PROJECT_01,
          type,
          name,
          `${TAG}-${n}`,
          sourceType,
          nameplate['make'] ?? null,
          nameplate['model'] ?? null,
          nameplate['serial'] ?? null,
          nameplate['kva'] ?? null,
          JSON.stringify(nameplate['info'] ?? {}),
          nameplate['lifecycle'] ?? null,
          nameplate['created'] ?? null,
        ],
      )) as { rows: { id: string }[] };
      return result.rows[0]!.id;
    };

    generatorId = await insert(1, GENERATOR, 'diesel_generator', `${TAG} DG`, {
      make: 'Cummins',
      model: 'C500 D5',
      serial: 'SN-0042',
      kva: 500,
      info: {
        kva: 500,
        phase: '3',
        emission_norm: 'CPCB II',
        sl_no: null,
        capacity: 1000,
        battery_voltage: 24,
      },
      lifecycle: 'active',
      created: '2025-03-01T06:00:00Z',
    });
    const craneId = await insert(2, CRANE, 'tower_crane', `${TAG} Crane`, {});

    // Current status and the latest packet (the generator fresh, the crane 3 days old: offline).
    await q(
      `INSERT INTO telemetry.asset_status_current (asset_id, source_value, since, observed_at, details)
       VALUES ($1, $2, ($3::date + interval '10 hours')::timestamp AT TIME ZONE 'Asia/Dubai', now(), $4::jsonb),
              ($5, $6, now() - interval '3 days', now() - interval '3 days', NULL)`,
      [generatorId, RUNNING, YESTERDAY, JSON.stringify({ mode: 'auto' }), craneId, STOPPED],
    );
    await q(
      `INSERT INTO telemetry.latest_packet (asset_id, ts, values)
       VALUES ($1, now() - interval '20 seconds', $2::jsonb),
              ($3, now() - interval '3 days', '{}'::jsonb)`,
      [
        generatorId,
        JSON.stringify({
          kw: 250.5,
          flt_oil: 0,
          e2e_raw: 7,
          e2e_t_start: 1_760_000_000,
          e2e_t_end: 0,
          e2e_idle: 12_300,
        }),
        craneId,
      ],
    );
    // Observed history, yesterday (Dubai): stopped 06:00 to 09:00, nothing seen 09:00 to 10:00, then running
    // (still in force). Today the running segment covers the whole day up to now.
    await q(
      `INSERT INTO telemetry.asset_status_history (asset_id, started_at, ended_at, source_value)
       VALUES ($1, ($2::date + interval '6 hours')::timestamp AT TIME ZONE 'Asia/Dubai',
                   ($2::date + interval '9 hours')::timestamp AT TIME ZONE 'Asia/Dubai', $3),
              ($1, ($2::date + interval '10 hours')::timestamp AT TIME ZONE 'Asia/Dubai', NULL, $4)`,
      [generatorId, YESTERDAY, STOPPED, RUNNING],
    );
    // The periods start when the asset was created (now): the admin, with all projects, sees the
    // whole history; move them back so a viewer granted the project sees it too.
    await q(
      `UPDATE core.asset_project_period SET valid_from = $2::date - 2
        WHERE asset_id IN (SELECT id FROM core.asset WHERE external_id LIKE $1)`,
      [`${TAG}-%`, YESTERDAY],
    );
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

/** Removes any grant on the viewer group (an earlier spec or a failed attempt in this run could leave one), as the admin. */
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
  expect(response.status()).toBe(201);
}

/** ICU versions differ on "29 Nov 10:00" and "29 Nov, 10:00"; match both. */
const dayTime = (time: string) => `\\d{2} [A-Z][a-z]{2},? ${time}`;

test.beforeAll(seed);
test.afterAll(async ({ request }) => {
  await clearViewerGrants(request);
  await withDb(cleanup);
});

for (const viewport of [
  { name: '1440', width: 1440, height: 900 },
  // 1024: the tablet layout, where the table scrolls inside its own region, never the page.
  { name: '1024', width: 1024, height: 768 },
  { name: '390', width: 390, height: 844 },
]) {
  test.describe(`at ${viewport.name} px`, () => {
    test.use({ viewport: { width: viewport.width, height: viewport.height } });
    const phone = viewport.width < 768;

    test('admin filters the equipment table, opens the device card and reads its values and timeline', async ({
      page,
    }) => {
      await page.goto(`/projects/${PROJECT_01}/equipment`, { waitUntil: 'domcontentloaded' });
      await signInAs(page, 'Admin');
      await expect(page.getByRole('heading', { name: 'Equipment', level: 1 })).toBeVisible();

      // Search narrows to the two seeded assets (debounced; the URL keeps it).
      await page.getByRole('searchbox', { name: 'Search by name' }).fill('E2E S6');
      await expect(page).toHaveURL(/[?&]q=E2E\+S6/);
      const rows = phone
        ? page.getByRole('list', { name: 'Equipment' }).getByRole('listitem')
        : page
            .getByRole('table')
            .getByRole('row')
            .filter({ has: page.getByRole('link') });
      await expect(rows).toHaveCount(2);
      const generator = rows.filter({ hasText: GENERATOR });
      await expect(generator).toContainText('Cummins C500 D5');
      await expect(generator).toContainText('SN-0042');
      await expect(generator).toContainText('500');
      await expect(generator).toContainText(`${TAG} DG`); // DATOMS category as reported
      await expect(generator).toContainText(RUNNING);
      await expect(generator).toContainText('Updated');
      const crane = rows.filter({ hasText: CRANE });
      await expect(crane).toContainText(STOPPED);
      await expect(crane).toContainText('No data for 24 h');

      // The status filter offers the labels present and filters through the API.
      const status = page.getByRole('combobox', { name: 'DATOMS status' });
      await expect(status.locator('option', { hasText: STOPPED })).toBeAttached();
      await status.selectOption(STOPPED);
      await expect(page).toHaveURL(/[?&]status=e2e-s6-06-stopped/);
      await expect(rows).toHaveCount(1);
      await expect(rows.first()).toContainText(CRANE);
      await status.selectOption('');
      await expect(rows).toHaveCount(2);

      // The nameplate shows every asset_info key as DATOMS sent it.
      if (phone) {
        await generator.getByText('Nameplate', { exact: true }).click();
      } else {
        await page.getByRole('button', { name: `Show nameplate of ${GENERATOR}` }).click();
      }
      const plate = page.getByLabel(`${GENERATOR} nameplate`);
      await expect(plate).toContainText('emission_norm');
      await expect(plate).toContainText('CPCB II');
      await expect(plate).toContainText('sl_no');
      // Q85: the API's unit follows the value and its label names the key; no unit where none is sent.
      await expect(plate).toContainText('Fuel tank capacity');
      await expect(plate).toContainText('1,000 L');
      await expect(plate).toContainText('24 V');
      const axe = await new AxeBuilder({ page }).analyze();
      expect(axe.violations.map((v) => v.id)).toEqual([]);
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      );
      expect(overflow).toBeLessThanOrEqual(0);
      await shot(page, `equipment-${viewport.name}`);

      // Open the card from the row.
      await generator.getByRole('link', { name: GENERATOR }).click();
      await expect(page).toHaveURL(new RegExp(`/assets/${generatorId}$`));
      await expect(page.getByRole('heading', { name: GENERATOR, level: 1 })).toBeVisible();

      const identity = page.getByRole('region', { name: 'Identity and nameplate' });
      await expect(identity).toContainText('SN-0042');
      await expect(identity).toContainText('CPCB II');
      await expect(identity).toContainText('01 Mar 2025');
      await expect(identity.getByLabel('Nameplate fields')).toContainText('1,000 L');
      const statusPanel = page.getByRole('region', { name: 'Status', exact: true });
      await expect(statusPanel).toContainText(RUNNING);
      await expect(statusPanel).toContainText('observed by Nexus');
      await expect(statusPanel.getByLabel('Status details')).toContainText('auto');

      const values = page.getByRole('region', { name: 'Latest values' });
      await expect(values.getByLabel(`${GENERATOR} Energy`)).toContainText('Active power');
      await expect(values.getByLabel(`${GENERATOR} Energy`)).toContainText('250.5 kW');
      // The fault flag is an ordinary reading in its own group; a reported 0 stays 0.
      await expect(values.getByLabel(`${GENERATOR} E2e-s6-06 flags`)).toContainText(
        'Low oil pressure fault',
      );
      // A key with no dictionary row keeps its raw key.
      await expect(values.getByLabel(`${GENERATOR} Other values`)).toContainText('e2e_raw');
      // Q84: a Unix time reads as a Dubai date-time, a duration as hours and minutes ("Sec" not
      // added), the reported value stays in the title, and a reported 0 time stays 0.
      const fuel = values.getByLabel(`${GENERATOR} Fuel`);
      const started = fuel.getByText(/09 Oct 2025,? 12:53:20/);
      await expect(started).toHaveAttribute('title', 'Reported value: 1760000000');
      await expect(fuel.getByText('3 h 25 min', { exact: true })).toHaveAttribute(
        'title',
        'Reported value: 12300 Sec',
      );
      await expect(fuel).not.toContainText('1970');
      await expect(fuel).not.toContainText('min Sec');

      // Today: the running status has been in force since yesterday 10:00.
      const timeline = page.getByRole('region', { name: 'Status timeline' });
      await expect(timeline).toContainText('observed by Nexus');
      const band = timeline.getByRole('toolbar', { name: /^Status timeline/ });
      await expect(band.getByRole('button')).toHaveCount(1);
      await expect(band.getByRole('button').first()).toHaveAttribute(
        'aria-label',
        new RegExp(`^${RUNNING}, ${dayTime('10:00')} to still in force$`),
      );
      await shot(page, `device-card-${viewport.name}`);

      // The admin has telemetry.history: pick yesterday. The hour with no observed status is a gap.
      await timeline.getByLabel('Day').fill(YESTERDAY);
      await expect(page).toHaveURL(new RegExp(`[?&]date=${YESTERDAY}`));
      const labels = band.getByRole('button');
      await expect(labels).toHaveCount(4);
      await expect(labels.nth(0)).toHaveAttribute(
        'aria-label',
        'No observed status, 00:00 to 06:00',
      );
      await expect(labels.nth(1)).toHaveAttribute('aria-label', `${STOPPED}, 06:00 to 09:00`);
      await expect(labels.nth(2)).toHaveAttribute(
        'aria-label',
        'No observed status, 09:00 to 10:00',
      );
      await expect(labels.nth(3)).toHaveAttribute(
        'aria-label',
        `${RUNNING}, 10:00 to still in force`,
      );
      // Every hit area is at least 44 x 44 px, inside the band.
      const bandBox = (await band.boundingBox())!;
      for (const box of await Promise.all((await labels.all()).map((l) => l.boundingBox()))) {
        expect(box!.width).toBeGreaterThanOrEqual(44);
        expect(box!.height).toBeGreaterThanOrEqual(44);
        expect(box!.x).toBeGreaterThanOrEqual(bandBox.x - 0.5);
        expect(box!.x + box!.width).toBeLessThanOrEqual(bandBox.x + bandBox.width + 0.5);
      }
      // One tab stop: the arrow keys move from piece to piece and show the times.
      await labels.nth(0).focus();
      await page.keyboard.press('ArrowRight');
      await page.keyboard.press('ArrowRight');
      await expect(labels.nth(2)).toBeFocused();
      await expect(labels.nth(2)).toHaveAttribute('tabindex', '0');
      await expect(labels.nth(0)).toHaveAttribute('tabindex', '-1');
      await expect(timeline.getByText('09:00 to 10:00', { exact: false }).first()).toBeVisible();
      const cardAxe = await new AxeBuilder({ page }).analyze();
      expect(cardAxe.violations.map((v) => v.id)).toEqual([]);
      const cardOverflow = await page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      );
      expect(cardOverflow).toBeLessThanOrEqual(0);
      await shot(page, `device-card-${viewport.name}-yesterday`);
    });

    test('a viewer gets not-found out of scope; in scope, today only and a clear 403 for another day', async ({
      page,
      request,
    }) => {
      await clearViewerGrants(request);
      await page.goto(`/assets/${generatorId}`, { waitUntil: 'domcontentloaded' });
      await signInAs(page, 'Viewer');
      await expect(page.getByRole('heading', { name: 'Asset not found' })).toBeVisible();
      await expect(page.getByText(GENERATOR)).toHaveCount(0);
      await page.goto(`/projects/${PROJECT_01}/equipment`, { waitUntil: 'domcontentloaded' });
      await expect(page.getByRole('heading', { name: 'Project not found' })).toBeVisible();
      await shot(page, `device-card-${viewport.name}-viewer-404`);

      // The API itself answers 404 (not 403) for the card of an asset outside the viewer's scope.
      const token = await request.post(`${apiOrigin}/v1/dev/token`, { data: { user: 'viewer' } });
      const { accessToken } = (await token.json()) as { accessToken: string };
      const response = await request.get(`${apiOrigin}/v1/assets/${generatorId}`, {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      expect(response.status()).toBe(404);

      // In scope, the viewer (no telemetry.history) sees today's timeline with no date picker.
      await grantViewer(request);
      try {
        await page.goto(`/assets/${generatorId}`, { waitUntil: 'domcontentloaded' });
        const timeline = page.getByRole('region', { name: 'Status timeline' });
        await expect(timeline.getByRole('toolbar', { name: /^Status timeline/ })).toBeVisible();
        await expect(timeline.getByLabel('Day')).toHaveCount(0);
        // A link with another day: the page asks for none (no telemetry.history) and says why.
        const dated: string[] = [];
        page.on('request', (r) => {
          if (r.url().includes(`/v1/assets/${generatorId}?`)) dated.push(r.url());
        });
        await page.goto(`/assets/${generatorId}?date=${YESTERDAY}`, {
          waitUntil: 'domcontentloaded',
        });
        await expect(timeline.getByRole('alert')).toContainText(
          'Earlier days are not available to your role',
        );
        await expect(page.getByRole('region', { name: 'Latest values' })).toContainText('250.5 kW');
        expect(dated).toEqual([]);
        await shot(page, `device-card-${viewport.name}-viewer-403`);

        // The API itself refuses another day to the viewer, in scope: 403 (Q68), today stays 200.
        const viewerToken = await request.post(`${apiOrigin}/v1/dev/token`, {
          data: { user: 'viewer' },
        });
        const { accessToken: viewerAccess } = (await viewerToken.json()) as {
          accessToken: string;
        };
        const auth = { Authorization: `Bearer ${viewerAccess}` };
        const pastDay = await request.get(
          `${apiOrigin}/v1/assets/${generatorId}?date=${YESTERDAY}`,
          { headers: auth },
        );
        expect(pastDay.status()).toBe(403);
        const today = await request.get(`${apiOrigin}/v1/assets/${generatorId}`, {
          headers: auth,
        });
        expect(today.status()).toBe(200);
      } finally {
        await clearViewerGrants(request);
      }
    });
  });
}
