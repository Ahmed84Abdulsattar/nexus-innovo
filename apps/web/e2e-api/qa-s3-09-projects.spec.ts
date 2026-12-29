import AxeBuilder from '@axe-core/playwright';
import { mkdirSync } from 'node:fs';
import process from 'node:process';
import { expect, test, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import { withPerProjectAccess } from './access-mode';
import { withDb } from './db';

// These tests are about project scope: they run with per-project access, the way back of ADR 0024 (access-mode.ts).
withPerProjectAccess();

// QA of the admin Projects screen (S3-09 step 4) against the REAL local API and this run's own database: what is
// stored after the browser flow (project periods, placements, linking items, audit rows, earlier readings), who is
// refused, 500 units moved behind the page, a site that is never linked by accident, and every question at three
// widths. The happy path is in admin-projects.spec.ts. Sites, linking items, readings and equipment are rows the
// worker writes in production: they are seeded, tagged and removed afterwards. Needs PostgreSQL on localhost:5432.
test.skip(process.env['E2E_DB_READY'] !== '1', 'Local PostgreSQL is not available.');

const apiOrigin = `http://localhost:${process.env['E2E_API_PORT'] ?? 3300}`;
const TAG = 'qa-s3-09';
const PROJECT = `${TAG} Marina Block`;
const CODE = 'QA-S309';
const OTHER = `${TAG} Creek Yard`;
const THIRD = `${TAG} Palm Depot`;
const SITE = `${TAG}-site`;
const SITE_NAME = `${TAG} Water Plant`;
const UNIT = `${TAG} Unit in no project`;
const PLACED = `${TAG} Unit with a place`;
const KEY = 'qa_load_kw';
/** Sample project 1, in the access of the demo project manager (dev-sample-projects.sql). */
const PM_PROJECT = '00000000-0000-4000-8000-00000000e001';

const shotsDir = process.env['E2E_SHOTS_DIR'];
if (shotsDir) mkdirSync(shotsDir, { recursive: true });

const rowsOf = async <T>(text: string, ...args: unknown[]): Promise<T[]> =>
  withDb(async (q) => (await q(text, args)).rows as T[]);

async function cleanup() {
  await withDb(async (q) => {
    const tagged = [`${TAG}%`];
    const ids = '(SELECT id FROM core.asset WHERE external_id LIKE $1)';
    await q(`DELETE FROM telemetry.rollup_5m WHERE asset_id IN ${ids}`, tagged);
    await q(`DELETE FROM core.asset_project_period WHERE asset_id IN ${ids}`, tagged);
    await q('DELETE FROM core.asset WHERE external_id LIKE $1', tagged);
    await q('DELETE FROM telemetry.parameter WHERE source_type_name LIKE $1', tagged);
    await q('DELETE FROM integration.link_todo WHERE external_id LIKE $1', tagged);
    await q('DELETE FROM core.project_source WHERE external_id LIKE $1', tagged);
    await q('DELETE FROM core.source_site WHERE external_id LIKE $1', tagged);
    await q('DELETE FROM core.zone WHERE name LIKE $1', tagged);
    await q('DELETE FROM core.level WHERE name LIKE $1', tagged);
    await q('DELETE FROM core.building WHERE name LIKE $1', tagged);
    await q('DELETE FROM core.project WHERE name LIKE $1', tagged);
    await q(
      `DELETE FROM access.role_permission
        WHERE role_code = 'project_manager' AND permission_key = 'admin.projects.manage'`,
    );
  });
}

const addProject = async (name: string) =>
  (
    await rowsOf<{ id: string }>(
      "INSERT INTO core.project (name, state, state_origin) VALUES ($1, 'active', 'admin') RETURNING id",
      name,
    )
  )[0]!.id;

const addAsset = async (n: string, name: string, projectId: string | null) =>
  (
    await rowsOf<{ id: string }>(
      `INSERT INTO core.asset (project_id, asset_type_id, kind, name, source_system, external_id, source_type_name,
                               source_type_id, first_seen_at)
       VALUES ($1, (SELECT id FROM core.asset_type WHERE code = 'diesel_generator'), 'physical', $2, 'datoms', $3, $4,
               '18', now() - interval '2 days')
       RETURNING id`,
      projectId,
      name,
      `${TAG}-${n}`,
      `${TAG} DG`,
    )
  )[0]!.id;

async function seed() {
  await rowsOf(
    `INSERT INTO core.source_site (source_system, external_id, name, site_type_id, site_type_name, latitude, longitude,
                                   first_seen_at, last_seen_at)
     VALUES ('datoms', $1, $2, '12', 'Water Treatment Plant', 25.204849, 55.2708, now() - interval '3 days', now())`,
    SITE,
    SITE_NAME,
  );
  await rowsOf(
    `INSERT INTO integration.link_todo (source_system, entity_type, external_id, payload)
     VALUES ('datoms', 'site', $1, '{"reason":"site_not_linked"}'),
            ('datoms', 'asset', $2, '{"reason":"no_site"}')`,
    SITE,
    `${TAG}-unit`,
  );
  const other = await addProject(OTHER);
  await addProject(THIRD);
  const unit = await addAsset('unit', UNIT, null);
  const placed = await addAsset('placed', PLACED, other);
  const [place] = await rowsOf<{ b: string; l: string; z: string }>(
    `WITH b AS (INSERT INTO core.building (project_id, name) VALUES ($1, $2) RETURNING id),
          l AS (INSERT INTO core.level (building_id, name) SELECT id, $2 FROM b RETURNING id),
          z AS (INSERT INTO core.zone (project_id, name) VALUES ($1, $2) RETURNING id)
     SELECT b.id AS b, l.id AS l, z.id AS z FROM b, l, z`,
    other,
    `${TAG} place`,
  );
  await rowsOf(
    'UPDATE core.asset SET building_id = $2, level_id = $3, zone_id = $4 WHERE id = $1',
    placed,
    place!.b,
    place!.l,
    place!.z,
  );
  return { other, unit, placed, place: place! };
}

async function tokenOf(request: APIRequestContext, user: string) {
  const token = await request.post(`${apiOrigin}/v1/dev/token`, { data: { user } });
  const { accessToken } = (await token.json()) as { accessToken: string };
  return { Authorization: `Bearer ${accessToken}` };
}

/** Gives the demo project manager (samples 1 to 4 only) the permission of this screen: a scoped administrator. */
async function makeScopedAdmin(request: APIRequestContext) {
  await rowsOf(
    `INSERT INTO access.role_permission (role_code, permission_key) VALUES ('project_manager', 'admin.projects.manage')`,
  );
  const headers = await tokenOf(request, 'project_manager');
  await expect
    .poll(async () => (await request.get(`${apiOrigin}/v1/admin/projects`, { headers })).status())
    .toBe(200);
  return headers;
}

const startAs = (page: Page, who: string) =>
  page.addInitScript((user) => sessionStorage.setItem('nexus.devAuth.user', user), who);
const open = (page: Page, path: string) => page.goto(path, { waitUntil: 'domcontentloaded' });
const dialogOf = (page: Page) => page.getByRole('alertdialog');
const said = (page: Page, text: RegExp) => expect(page.getByText(text)).toBeVisible();

const theme = (page: Page, name: 'light' | 'dark') =>
  page.evaluate(async (value) => {
    document.documentElement.setAttribute('data-theme', value);
    const running = document.getAnimations().filter((a) => a instanceof CSSTransition);
    await Promise.allSettled(running.map((a) => a.finished));
  }, name);

/** Axe clean in both themes; buttons, links and fields 44 px high; nothing wider than the screen; a screenshot. */
async function look(page: Page, where: Locator, name: string) {
  for (const scheme of ['dark', 'light'] as const) {
    await theme(page, scheme);
    const axe = await new AxeBuilder({ page }).analyze();
    expect(
      axe.violations.map((v) => `${scheme} ${v.id}: ${v.nodes.map((n) => n.html).join(' ')}`),
    ).toEqual([]);
    if (shotsDir) await page.screenshot({ path: `${shotsDir}/${name}-${scheme}.png` });
  }
  const small = await where.evaluate((root) =>
    [...root.querySelectorAll<HTMLElement>('button, a, select, input, textarea')]
      // The one link inside a sentence has its own test below (BUG B5).
      .filter((el) => !el.matches('p a'))
      .map((el) => (el.matches('[type=checkbox], [type=radio]') ? el.closest('label')! : el))
      .filter((el) => el.offsetParent !== null || el.closest('[role=alertdialog]') !== null)
      .map((el) => ({
        text: (el.textContent || el.id).trim().slice(0, 30),
        h: el.getBoundingClientRect().height,
      }))
      .filter((x) => x.h > 0 && x.h < 43.5),
  );
  expect(small).toEqual([]);
  const box = (await where.boundingBox())!;
  const width = page.viewportSize()!.width;
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(width);
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth),
  ).toBeLessThanOrEqual(0);
}

let seeded: Awaited<ReturnType<typeof seed>>;
test.beforeEach(async () => {
  await cleanup();
  seeded = await seed();
});
test.afterAll(cleanup);

test.describe('at 1440 px', () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test('what the database holds after an admin created a project, linked a site and moved equipment', async ({
    page,
    request,
  }) => {
    const { other, unit, placed, place } = seeded;
    const admin = await tokenOf(request, 'admin');
    const adminId = (
      (await (await request.get(`${apiOrigin}/v1/me`, { headers: admin })).json()) as { id: string }
    ).id;
    const todo = async (externalId: string) =>
      (
        await rowsOf<{ status: string; resolved_by: string | null; resolved_at: Date | null }>(
          'SELECT status, resolved_by, resolved_at FROM integration.link_todo WHERE external_id = $1',
          externalId,
        )
      )[0]!;
    const periods = (assetId: string) =>
      rowsOf<{
        project_id: string;
        valid_from: Date;
        valid_to: Date | null;
        building_id: string | null;
        level_id: string | null;
        zone_id: string | null;
      }>(
        `SELECT project_id, valid_from, valid_to, building_id, level_id, zone_id
           FROM core.asset_project_period WHERE asset_id = $1 ORDER BY valid_from`,
        assetId,
      );
    await startAs(page, 'admin');

    // Create.
    await open(page, '/admin/projects/new');
    await page.getByLabel('Name', { exact: true }).fill(`  ${PROJECT} `);
    await page.getByLabel('Code', { exact: true }).fill(CODE);
    await page.getByLabel('Latitude').fill('0');
    await page.getByLabel('Longitude').fill('-55.5');
    await page.getByRole('button', { name: 'Create project' }).click();
    await expect(page.getByRole('heading', { level: 1, name: PROJECT })).toBeVisible();
    const id = new URL(page.url()).pathname.split('/').at(-1)!;
    const stored = () =>
      rowsOf<{ retired_at: Date | null }>(
        `SELECT name, code, latitude::float8 AS latitude, longitude::float8 AS longitude, retired_at
           FROM core.project WHERE id = $1`,
        id,
      );
    expect((await stored())[0]).toEqual({
      name: PROJECT,
      code: CODE,
      latitude: 0,
      longitude: -55.5,
      retired_at: null,
    });

    // Link the site.
    await page.getByRole('tab', { name: 'DATOMS sites' }).click();
    await page.getByRole('button', { name: 'Link a site' }).click();
    await page.getByLabel('Find a site').fill(SITE);
    await page
      .getByLabel('DATOMS site', { exact: true })
      .selectOption({ label: `${SITE_NAME} (${SITE})` });
    await page.getByRole('button', { name: 'Link this site' }).click();
    expect(await todo(SITE)).toMatchObject({ status: 'open' });
    await dialogOf(page).getByRole('button', { name: 'Link site' }).click();
    await said(page, /^Linked site /);
    expect(await todo(SITE)).toMatchObject({ status: 'linked', resolved_by: adminId });

    // Add one unit that is in no project and take one from another project, in one change.
    await page.getByRole('tab', { name: 'Equipment' }).click();
    await page.getByRole('button', { name: 'Add equipment' }).click();
    const add = page.getByRole('region', { name: 'Add equipment' });
    await add.getByLabel('Search name').fill(TAG);
    await add.getByLabel('Which assets').selectOption({ label: 'All' });
    await add.getByRole('checkbox', { name: UNIT }).check();
    await add.getByRole('checkbox', { name: PLACED }).check();
    await add.getByRole('button', { name: 'Add to this project' }).click();
    await dialogOf(page).getByRole('button', { name: 'Move and add' }).click();
    await said(page, /^Added 2 assets to/);

    const [before, now, ...more] = await periods(placed);
    expect(more).toEqual([]);
    // The old period is closed and keeps the place; the new one starts at that moment, without a place.
    expect(before).toMatchObject({
      project_id: other,
      building_id: place.b,
      level_id: place.l,
      zone_id: place.z,
    });
    expect(now).toMatchObject({
      project_id: id,
      valid_to: null,
      building_id: null,
      level_id: null,
      zone_id: null,
    });
    expect(before!.valid_to).toEqual(now!.valid_from);
    expect(
      await rowsOf(
        'SELECT project_id, building_id, level_id, zone_id, retired_at FROM core.asset WHERE id = $1',
        placed,
      ),
    ).toEqual([
      { project_id: id, building_id: null, level_id: null, zone_id: null, retired_at: null },
    ]);
    expect(await periods(unit)).toMatchObject([{ project_id: id, valid_to: null }]);
    expect(await todo(`${TAG}-unit`)).toMatchObject({ status: 'linked', resolved_by: adminId });

    // Remove one again: its period closes, none opens, and its linking item is open again.
    const own = page.getByRole('region', { name: 'Equipment of this project' });
    await own.getByRole('checkbox', { name: UNIT }).check();
    await own.getByRole('button', { name: 'Remove from this project' }).click();
    await dialogOf(page).getByRole('button', { name: 'Remove', exact: true }).click();
    await said(page, /^Removed 1 asset from/);
    const closed = await periods(unit);
    expect(closed).toHaveLength(1);
    expect(closed[0]!.valid_to).not.toBeNull();
    expect(await todo(`${TAG}-unit`)).toEqual({
      status: 'open',
      resolved_by: null,
      resolved_at: null,
    });

    // Unlink with a reason: the row stays, the site is to be linked again.
    await page.getByRole('tab', { name: 'DATOMS sites' }).click();
    await page.getByRole('button', { name: /^Unlink/ }).click();
    await dialogOf(page)
      .getByLabel(/Reason/)
      .fill('موقع خاطئ');
    await dialogOf(page).getByRole('button', { name: 'Unlink site' }).click();
    await expect(page.getByRole('region', { name: 'Removed links' })).toContainText('موقع خاطئ');
    expect(
      await rowsOf(
        `SELECT project_id, link_method, linked_by, unlinked_by, unlink_reason, unlinked_at IS NULL AS active
           FROM core.project_source WHERE external_id = $1`,
        SITE,
      ),
    ).toEqual([
      {
        project_id: id,
        link_method: 'admin',
        linked_by: adminId,
        unlinked_by: adminId,
        unlink_reason: 'موقع خاطئ',
        active: false,
      },
    ]);
    expect(await todo(SITE)).toMatchObject({ status: 'open', resolved_by: null });

    // Retire: no page for anyone, the rows stay. Restore brings it back.
    await page.getByRole('button', { name: 'Retire project' }).click();
    await dialogOf(page).getByRole('button', { name: 'Retire project' }).click();
    await said(page, /is retired\. Nothing was deleted\./);
    expect((await stored())[0]).toMatchObject({ code: CODE });
    expect((await stored())[0]!.retired_at).not.toBeNull();
    expect((await periods(placed)).at(-1)).toMatchObject({ project_id: id, valid_to: null });
    const normal = () => request.get(`${apiOrigin}/v1/projects/${id}`, { headers: admin });
    expect((await normal()).status()).toBe(404);
    await open(page, `/projects/${id}`);
    await expect(page.getByRole('heading', { level: 1, name: /not found/i })).toBeVisible();
    await expect(page.getByText(PROJECT)).toHaveCount(0);
    await open(page, `/admin/projects/${id}`);
    await page.getByRole('button', { name: 'Restore project' }).click();
    await dialogOf(page).getByRole('button', { name: 'Restore project' }).click();
    await said(page, /is active again/);
    expect((await normal()).status()).toBe(200);

    // The audit log: one row for each change, by this admin, on this project.
    expect(
      await rowsOf(
        `SELECT details->>'change' AS change, user_id, target_type FROM audit.log
          WHERE action = 'admin.project_changed' AND target_id = $1 ORDER BY id`,
        id,
      ),
    ).toEqual(
      [
        'created',
        'source_linked',
        'assets_assigned',
        'assets_unassigned',
        'source_unlinked',
        'retired',
        'unretired',
      ].map((change) => ({ change, user_id: adminId, target_type: 'project' })),
    );
  });

  test('readings before a move stay with the old project for the people of the new one', async ({
    page,
    request,
  }) => {
    const { placed } = seeded;
    await rowsOf(
      "SELECT core.create_range_partitions('telemetry.rollup_5m', 'month', (now() - interval '2 days')::date, 2)",
    );
    await rowsOf(
      `INSERT INTO telemetry.parameter (source_system, source_type_name, key, display_name, unit, category)
       VALUES ('datoms', $1, $2, 'Load', 'kW', 'energy')`,
      `${TAG} DG`,
      KEY,
    );
    await rowsOf(
      `INSERT INTO telemetry.rollup_5m (asset_id, bucket, stats, packets)
       SELECT $1, b, jsonb_build_object($2::text, '{"min":1,"avg":2,"max":3,"last":2,"n":5}'::jsonb), 5
         FROM generate_series(date_trunc('hour', now()) - interval '5 hours',
                              date_trunc('hour', now()) - interval '1 hour', interval '5 minutes') b`,
      placed,
      KEY,
    );
    const points = async (user: string) => {
      const answer = await request.get(
        `${apiOrigin}/v1/assets/${placed}/trend?parameter=${KEY}&range=day`,
        { headers: await tokenOf(request, user) },
      );
      const status = answer.status();
      if (status !== 200) return { status, points: 0 };
      return { status, points: ((await answer.json()) as { points: unknown[] }).points.length };
    };
    expect(await points('admin')).toEqual({ status: 200, points: 49 });
    expect(await points('project_manager')).toMatchObject({ status: 404 });

    await startAs(page, 'admin');
    await open(page, `/admin/projects/${PM_PROJECT}?tab=equipment`);
    await page.getByRole('button', { name: 'Add equipment' }).click();
    const add = page.getByRole('region', { name: 'Add equipment' });
    await add.getByLabel('Which assets').selectOption({ label: 'In a project' });
    await add.getByLabel('Search name').fill(PLACED);
    await add.getByRole('checkbox', { name: PLACED }).check();
    await add.getByRole('button', { name: 'Add to this project' }).click();
    await expect(dialogOf(page)).toContainText('Past readings stay with the old project');
    await dialogOf(page).getByRole('button', { name: 'Move', exact: true }).click();
    await said(page, /^Added 1 asset to/);

    // The project manager sees the unit now, and none of the readings from before.
    expect(await points('project_manager')).toEqual({ status: 200, points: 0 });
    expect(await points('admin')).toEqual({ status: 200, points: 49 });
  });

  test('a person without the permission is refused by every endpoint of the screen, and nothing changes', async ({
    request,
  }) => {
    const { other, unit } = seeded;
    const any = '00000000-0000-4000-8000-00000000ffff';
    const calls = [
      ['get', '/admin/projects'],
      ['post', '/admin/projects', { name: `${TAG} by a viewer` }],
      ['get', `/admin/projects/${other}`],
      ['patch', `/admin/projects/${other}`, { retired: true }],
      ['get', `/admin/projects/${other}/sources`],
      ['post', `/admin/projects/${other}/sources`, { sourceSystem: 'datoms', externalId: SITE }],
      ['patch', `/admin/projects/${other}/sources/${any}`, { feedsFields: true }],
      ['post', `/admin/projects/${other}/sources/${any}/unlink`, {}],
      ['post', `/admin/projects/${other}/assets`, { assetIds: [unit] }],
      ['post', `/admin/projects/${other}/assets/remove`, { assetIds: [unit] }],
      ['get', '/admin/assets'],
      ['get', '/admin/districts'],
      ['get', '/admin/source-sites'],
    ] as const;
    for (const user of ['viewer', 'site_user', 'project_manager', 'leadership']) {
      const headers = await tokenOf(request, user);
      for (const [method, path, data] of calls) {
        const answer = await request[method](`${apiOrigin}/v1${path}`, {
          headers,
          ...(data ? { data } : {}),
        });
        expect(`${user} ${method} ${path} ${answer.status()}`).toBe(
          `${user} ${method} ${path} 403`,
        );
        expect(await answer.text()).not.toContain(TAG);
      }
    }
    expect(
      await rowsOf('SELECT name FROM core.project WHERE name LIKE $1 ORDER BY name', `${TAG}%`),
    ).toEqual([{ name: OTHER }, { name: THIRD }]);
    expect(await rowsOf('SELECT project_id FROM core.asset WHERE id = $1', unit)).toEqual([
      { project_id: null },
    ]);
  });

  test('a scoped administrator: own projects only, no linking; the permission taken away stops the next save', async ({
    page,
    request,
  }) => {
    await makeScopedAdmin(request);
    await startAs(page, 'project_manager');
    await open(page, '/admin/projects');
    await expect(page.getByText('4 projects shown, by name')).toBeVisible();
    await expect(page.getByRole('link', { name: 'New project' })).toHaveCount(0);
    await expect(page.getByText(OTHER)).toHaveCount(0);
    for (const path of [`/admin/projects/${seeded.other}`, '/admin/projects/new']) {
      await open(page, path);
      await expect(page.getByRole('heading', { name: 'Page not found' })).toBeVisible();
    }
    await open(page, `/admin/projects/${PM_PROJECT}?tab=sites`);
    await expect(page.getByRole('heading', { name: 'Linked sites' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Link a site' })).toHaveCount(0);
    await page.getByRole('tab', { name: 'Equipment' }).click();
    await page.getByRole('button', { name: 'Add equipment' }).click();
    const add = page.getByRole('region', { name: 'Add equipment' });
    await add.getByLabel('Search name').fill(TAG);
    await expect(add.getByText('No assets match')).toBeVisible();

    await page.getByRole('tab', { name: 'Details' }).click();
    await expect(page.getByLabel('Name', { exact: true })).toHaveAttribute('readonly', '');
    await page.getByLabel('Client').fill(`${TAG} after the permission went`);
    await rowsOf(
      `DELETE FROM access.role_permission
        WHERE role_code = 'project_manager' AND permission_key = 'admin.projects.manage'`,
    );
    const headers = await tokenOf(request, 'project_manager');
    await expect
      .poll(async () => (await request.get(`${apiOrigin}/v1/admin/projects`, { headers })).status())
      .toBe(403);
    await page.getByRole('button', { name: 'Save changes' }).click();
    // The refused save is followed by a refused read, so the project leaves the screen.
    await expect(page.getByRole('heading', { name: 'Page not found' })).toBeVisible();
    expect(
      await rowsOf('SELECT client_name FROM core.project WHERE client_name LIKE $1', `${TAG}%`),
    ).toEqual([]);
  });

  test('500 units moved by someone else after they were chosen: one question, then all or nothing', async ({
    page,
  }) => {
    test.setTimeout(400_000);
    const { other } = seeded;
    const target = await addProject(PROJECT);
    await rowsOf(
      `INSERT INTO core.asset (kind, name, source_system, external_id, source_type_name)
       SELECT 'physical', $1 || ' bulk ' || lpad(n::text, 4, '0'), 'datoms', $1 || '-bulk-' || n, 'DG Set'
         FROM generate_series(1, 510) n`,
      TAG,
    );
    const countIn = async (projectId: string | null) =>
      (
        await rowsOf<{ n: number }>(
          `SELECT count(*)::int AS n FROM core.asset
            WHERE external_id LIKE $1 AND project_id IS NOT DISTINCT FROM $2`,
          `${TAG}-bulk-%`,
          projectId,
        )
      )[0]!.n;
    await startAs(page, 'admin');
    await open(page, `/admin/projects/${target}?tab=equipment`);
    await page.getByRole('button', { name: 'Add equipment' }).click();
    const add = page.getByRole('region', { name: 'Add equipment' });
    // The list before the search also has 50 rows: wait until it only has these.
    const searched = page.waitForResponse((r) => r.url().includes('bulk'));
    await add.getByLabel('Search name').fill(`${TAG} bulk`);
    await searched;
    await expect(add.getByRole('checkbox', { name: `${TAG} bulk 0001` })).toBeVisible();
    for (let shown = 50; shown < 510; shown += 50) {
      await expect(add.getByText(`${shown} assets shown, by name, more available`)).toBeVisible();
      await add.getByRole('button', { name: 'Load more assets' }).click();
    }
    await expect(add.getByText('510 assets shown, by name')).toBeVisible();
    await add.getByRole('button', { name: 'Choose all shown' }).click();
    await expect(add.getByText(/^500 chosen/)).toBeVisible();
    // Someone else moves all but one.
    await rowsOf(
      'UPDATE core.asset SET project_id = $2 WHERE external_id LIKE $1 AND external_id <> $3',
      `${TAG}-bulk-%`,
      other,
      `${TAG}-bulk-1`,
    );
    await add.getByRole('button', { name: 'Add to this project' }).click();
    await expect(dialogOf(page)).toContainText(`499 assets leave ${OTHER}`);
    await expect(dialogOf(page)).toContainText('1 asset in no project yet is added too');
    expect(await countIn(target)).toBe(0);
    await dialogOf(page).getByRole('button', { name: 'Move and add' }).click();
    await said(page, /^Added 500 assets to/);
    expect(await countIn(target)).toBe(500);
    expect(await countIn(other)).toBe(10);
    const audits = await rowsOf<{ count: string; listed: number }>(
      `SELECT details->'after'->>'count' AS count, octet_length(details::text) AS listed FROM audit.log
        WHERE target_id = $1 AND details->>'change' = 'assets_assigned'`,
      target,
    );
    expect(audits).toHaveLength(1);
    expect(audits[0]!.count).toBe('500');
    // The two open lists and the question stay usable.
    await expect(
      page.getByRole('list', { name: 'Assets in this project' }).getByRole('listitem'),
    ).toHaveCount(50);
  });

  test('BUG B1 a unit whose name has a no-break space, moved by someone else, is asked about', async ({
    page,
  }) => {
    const target = await addProject(PROJECT);
    const name = `${TAG} Unit\u00a077`;
    const id = await addAsset('nbsp', name, null);
    await startAs(page, 'admin');
    await open(page, `/admin/projects/${target}?tab=equipment`);
    await page.getByRole('button', { name: 'Add equipment' }).click();
    const add = page.getByRole('region', { name: 'Add equipment' });
    await add.getByLabel('Search name').fill(TAG);
    await add.getByRole('checkbox', { name: /Unit\s77/ }).check();
    await rowsOf('UPDATE core.asset SET project_id = $2 WHERE id = $1', id, seeded.other);
    await add.getByRole('button', { name: 'Add to this project' }).click();
    await said(page, /The equipment changed in the meantime/);
    await expect(page.getByText(/retired or no longer available to you/)).toHaveCount(0);
    await expect(dialogOf(page)).toContainText(`1 asset leaves ${OTHER}`);
  });
});

for (const width of [1440, 768, 390]) {
  test.describe(`at ${width} px`, () => {
    test.use({ viewport: { width, height: width === 390 ? 844 : width === 768 ? 1024 : 900 } });

    test('a double click links nothing; with the keyboard alone a site is linked after the question', async ({
      page,
    }) => {
      const target = await addProject(PROJECT);
      const links = async () =>
        (
          await rowsOf(
            'SELECT 1 AS one FROM core.project_source WHERE external_id = $1 AND unlinked_at IS NULL',
            SITE,
          )
        ).length;
      await startAs(page, 'admin');
      await open(page, `/admin/projects/${target}?tab=sites`);
      const opener = page.getByRole('button', { name: 'Link a site' });
      await opener.click();
      await page.getByRole('radio', { name: 'Type a site id' }).check();
      await page.getByRole('textbox', { name: 'Site id' }).fill(SITE);
      await page.getByLabel('Source system').fill('datoms');
      const submit = page.getByRole('button', { name: 'Link this site' });
      // With the button in every place of the screen where it can be scrolled to.
      for (const block of ['start', 'center', 'end'] as const) {
        await submit.evaluate((el, at) => el.scrollIntoView({ block: at }), block);
        await submit.dblclick();
        // Either the second click closed the question, or it is still open.
        if (await dialogOf(page).isVisible()) await page.keyboard.press('Escape');
        await expect(dialogOf(page)).toHaveCount(0);
        expect(await links()).toBe(0);
      }
      await page.reload({ waitUntil: 'domcontentloaded' });

      // The keyboard alone, from the first tab on.
      const focused = page.locator(':focus');
      await page.getByRole('tab', { name: 'DATOMS sites' }).focus();
      const tabTo = async (target: Locator) => {
        for (let i = 0; i < 15; i += 1) {
          if (await target.evaluate((el) => el === document.activeElement)) return;
          await page.keyboard.press('Tab');
        }
        throw new Error('Not reached with Tab.');
      };
      await tabTo(opener);
      await page.keyboard.press('Enter');
      await tabTo(page.getByRole('radio', { name: 'Choose from the DATOMS sites' }));
      await page.keyboard.press('ArrowDown');
      await tabTo(page.getByRole('textbox', { name: 'Site id' }));
      await page.keyboard.type(SITE);
      await tabTo(page.getByLabel('Source system'));
      await page.keyboard.type('datoms');
      await page.keyboard.press('Enter');
      await expect(dialogOf(page)).toBeVisible();
      await expect(dialogOf(page).getByRole('button', { name: 'Cancel' })).toBeFocused();
      await page.keyboard.press('Escape');
      await expect(page.getByLabel('Source system')).toBeFocused();
      await page.keyboard.press('Enter');
      await expect(dialogOf(page).getByRole('button', { name: 'Cancel' })).toBeFocused();
      expect(await links()).toBe(0);
      await page.keyboard.press('Tab');
      await expect(dialogOf(page).getByRole('button', { name: 'Link site' })).toBeFocused();
      await page.keyboard.press('Enter');
      await said(page, /^Linked site /);
      await expect(focused).toContainText('Linked site');
      expect(await links()).toBe(1);
    });

    test('every question and refusal fits, is clean for axe and has 44 px targets', async ({
      page,
    }) => {
      test.setTimeout(400_000);
      const shot = (where: Locator, name: string) =>
        look(page, where, `qa-projects-${width}-${name}`);
      const target = await addProject(PROJECT);
      await rowsOf(
        "UPDATE core.project SET project_type = 'Depot', type_origin = 'source' WHERE id = $1",
        target,
      );
      await rowsOf(
        `INSERT INTO core.project_source (project_id, source_system, external_id, link_method, feeds_fields, source_name)
         VALUES ($1, 'datoms', $2, 'created', true, $3)`,
        target,
        SITE,
        SITE_NAME,
      );
      await addAsset('own', `${TAG} ${'LONG_NAME_'.repeat(9)}END`, target);
      await startAs(page, 'admin');
      await open(page, `/admin/projects/${target}`);
      const main = page.getByRole('main');
      const dialog = dialogOf(page);
      const cancel = async () => {
        await dialog.getByRole('button', { name: 'Cancel' }).click();
        await expect(dialog).toHaveCount(0);
      };

      // Refused fields: the boundary opens "Advanced".
      await page.getByLabel('Latitude').fill('91');
      await page.getByLabel('Name', { exact: true }).fill('');
      await page.getByText('Advanced: time zone and boundary').click();
      await page.getByLabel('Boundary (GeoJSON)').fill('{"type":"Point"');
      await page.getByRole('button', { name: 'Save changes' }).click();
      await expect(page.getByLabel('Name', { exact: true })).toBeFocused();
      await shot(main, 'refused');
      await page.getByRole('button', { name: 'Undo changes' }).click();
      // The API's own words for a ring that is not closed.
      await page
        .getByLabel('Boundary (GeoJSON)')
        .fill('{"type":"Polygon","coordinates":[[[55,25],[55,26],[56,26],[56,25]]]}');
      await page.getByRole('button', { name: 'Save changes' }).click();
      await expect(page.getByLabel('Boundary (GeoJSON)')).toHaveAccessibleDescription(
        /must be closed/,
      );
      await expect(page.getByLabel('Boundary (GeoJSON)')).toBeFocused();
      await page.getByRole('button', { name: 'Undo changes' }).click();

      // Taking the type over from DATOMS.
      await page.getByLabel('Type', { exact: true }).fill('Yard');
      const save = page.getByRole('button', { name: 'Save changes' });
      await save.click();
      await expect(dialog).toContainText('Take over the type from DATOMS?');
      await shot(dialog, 'take-over');
      await cancel();
      await expect(save).toBeFocused();
      await page.getByRole('button', { name: 'Undo changes' }).click();

      // Why it cannot be retired, then the way there.
      const retire = page.getByRole('region', { name: 'Retire this project' });
      await expect(retire).toContainText('so it cannot be retired here yet');
      await retire.getByRole('link', { name: 'DATOMS sites' }).click();
      const unlink = page.getByRole('button', { name: /^Unlink/ });
      await unlink.click();
      await expect(dialog).toContainText('Nothing is deleted');
      await shot(dialog, 'unlink');
      await dialog.getByRole('button', { name: 'Unlink site' }).click();
      await expect(page.locator(':focus')).toContainText('Unlinked');

      // The typed way, refused on its fields.
      await page.getByRole('button', { name: 'Link a site' }).click();
      await page.getByRole('radio', { name: 'Type a site id' }).check();
      await page.getByRole('textbox', { name: 'Site id' }).fill('not an id');
      await page.getByLabel('Source system').fill('DATOMS');
      await page.getByRole('button', { name: 'Link this site' }).click();
      await expect(page.getByRole('textbox', { name: 'Site id' })).toHaveAttribute(
        'aria-invalid',
        'true',
      );
      await expect(page.getByLabel('Source system')).toHaveAttribute('aria-invalid', 'true');
      await shot(main, 'typed-refused');

      await page.getByRole('tab', { name: 'Equipment' }).click();
      await page.getByRole('checkbox', { name: /LONG_NAME/ }).check();
      const remove = page.getByRole('button', { name: 'Remove from this project' });
      await remove.click();
      await expect(dialog).toContainText('LONG_NAME');
      await shot(dialog, 'remove');
      await cancel();
      await expect(remove).toBeFocused();

      const button = page.getByRole('button', { name: 'Retire project' });
      await button.click();
      await expect(dialog).toContainText('Its 1 asset stays in it');
      await shot(dialog, 'retire');
      await cancel();
      await expect(button).toBeFocused();
    });
  });
}

test.describe('on a phone', () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test('BUG B5 the "DATOMS sites" link of the Retire box is 44 px high', async ({ page }) => {
    const target = await addProject(PROJECT);
    await rowsOf(
      `INSERT INTO core.project_source (project_id, source_system, external_id, link_method)
         VALUES ($1, 'datoms', $2, 'created')`,
      target,
      SITE,
    );
    await startAs(page, 'admin');
    await open(page, `/admin/projects/${target}`);
    const link = page
      .getByRole('region', { name: 'Retire this project' })
      .getByRole('link', { name: 'DATOMS sites' });
    await expect(link).toBeVisible();
    expect((await link.boundingBox())!.height).toBeGreaterThanOrEqual(43.5);
  });
});
