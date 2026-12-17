import { mkdirSync } from 'node:fs';
import process from 'node:process';
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import { type Query, withDb } from './db';

// "Report a data issue" and "My reports" (DI-05) against the REAL local API (AUTH_MODE=dev) and this run's own
// database (`nexus_e2e_api_<suffix>`, see db.ts). The spec seeds one generator with two reported values into sample
// project 01 and grants that project to the viewer group. The viewer reports; the project manager, a recipient in
// the seeded roles, resolves through the API, because the recipients' page is DI-06. No DATOMS call is made.
test.skip(process.env['E2E_DB_READY'] !== '1', 'Local PostgreSQL is not available.');

const TAG = 'e2e-di-05';
const apiOrigin = `http://localhost:${process.env['E2E_API_PORT'] ?? 3300}`;
const PROJECT_01 = '00000000-0000-4000-8000-00000000e001';
const VIEWER_GROUP = '00000000-0000-4000-8000-00000000a005';
const GENERATOR = 'E2E DI generator';

const shotsDir = process.env['E2E_SHOTS_DIR'];
if (shotsDir) mkdirSync(shotsDir, { recursive: true });
const shot = (page: Page, name: string) =>
  shotsDir ? page.screenshot({ path: `${shotsDir}/${name}.png` }) : undefined;

let generatorId = '';

async function cleanup(q: Query) {
  const like = [`${TAG}-%`];
  const ids = '(SELECT id FROM core.asset WHERE external_id LIKE $1)';
  await q(
    `DELETE FROM events.data_issue_read WHERE data_issue_id IN
       (SELECT id FROM events.data_issue WHERE asset_id IN ${ids})`,
    like,
  );
  for (const table of [
    'events.data_issue',
    'telemetry.latest_packet',
    'telemetry.asset_parameter',
    'core.asset_project_period',
  ]) {
    await q(`DELETE FROM ${table} WHERE asset_id IN ${ids}`, like);
  }
  await q('DELETE FROM core.asset WHERE external_id LIKE $1', like);
  await q('DELETE FROM telemetry.parameter WHERE source_type_name = $1', [`${TAG} DG`]);
}

async function seed() {
  await withDb(async (q) => {
    await cleanup(q);
    const asset = (await q(
      `INSERT INTO core.asset (project_id, asset_type_id, kind, name, source_system, external_id, source_type_name,
                               source_type_id)
       VALUES ($1, (SELECT id FROM core.asset_type WHERE code = 'diesel_generator'), 'physical', $2, 'sample', $3, $4,
               '18')
       RETURNING id`,
      [PROJECT_01, GENERATOR, `${TAG}-1`, `${TAG} DG`],
    )) as { rows: { id: string }[] };
    generatorId = asset.rows[0]!.id;
    // The reading is from before the asset row: the API checks a report's time against the project period.
    await q(
      "UPDATE core.asset_project_period SET valid_from = now() - interval '2 days' WHERE asset_id = $1",
      [generatorId],
    );
    await q(
      `WITH p AS (
         INSERT INTO telemetry.parameter (source_system, source_type_name, key, display_name, unit, category)
         VALUES ('sample', $2, 'e2e_fuel', 'Fuel level', '%', 'fuel'),
                ('sample', $2, 'e2e_kw', 'Active power', 'kW', 'energy')
         RETURNING id)
       INSERT INTO telemetry.asset_parameter (asset_id, parameter_id) SELECT $1, id FROM p`,
      [generatorId, `${TAG} DG`],
    );
    await q(
      `INSERT INTO telemetry.latest_packet (asset_id, ts, values)
       VALUES ($1, now() - interval '20 seconds', '{"e2e_fuel": 0, "e2e_kw": 250.5}'::jsonb)`,
      [generatorId],
    );
  });
}

const storedReports = () =>
  withDb(
    async (q) =>
      (
        (await q(
          `SELECT id, context, parameter_key, description, data_from IS NOT NULL AS has_time
             FROM events.data_issue WHERE asset_id = $1 ORDER BY reported_at`,
          [generatorId],
        )) as {
          rows: {
            id: string;
            context: string;
            parameter_key: string | null;
            description: string;
            has_time: boolean;
          }[];
        }
      ).rows,
  );

async function headersOf(request: APIRequestContext, user: 'admin' | 'project_manager') {
  const token = await request.post(`${apiOrigin}/v1/dev/token`, { data: { user } });
  const { accessToken } = (await token.json()) as { accessToken: string };
  return { Authorization: `Bearer ${accessToken}` };
}

async function clearViewerGrants(request: APIRequestContext) {
  const headers = await headersOf(request, 'admin');
  const list = await request.get(`${apiOrigin}/v1/admin/project-access?groupId=${VIEWER_GROUP}`, {
    headers,
  });
  const { items } = (await list.json()) as { items: { id: string }[] };
  for (const grant of items) {
    await request.delete(`${apiOrigin}/v1/admin/project-access/${grant.id}`, { headers });
  }
}

async function signInAsViewer(page: Page) {
  const header = page.getByRole('banner');
  await header.getByRole('button', { name: 'User menu' }).click();
  await page.getByRole('menuitem', { name: 'Sign in as Viewer' }).click();
  await expect(header.getByText('Demo Viewer')).toBeAttached();
}

/** No sideways scroll, 44 px targets and axe (contrast included) inside `root`. */
async function checkPage(page: Page, root: 'main' | '[role=dialog]') {
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
    true,
  );
  expect(
    await page.locator(root).evaluate((el) => el.scrollWidth <= el.clientWidth),
    `${root} scrolls sideways`,
  ).toBe(true);
  const small = await page
    .locator(`${root} button:visible, ${root} a:visible, ${root} textarea:visible`)
    .evaluateAll((elements) =>
      elements.filter((el) => el.getBoundingClientRect().height < 44).map((el) => el.outerHTML),
    );
  expect(small).toEqual([]);
  const axe = await new AxeBuilder({ page }).include(root).analyze();
  expect(axe.violations.map((v) => `${v.id}: ${v.nodes[0]?.html ?? ''}`)).toEqual([]);
}

test.beforeEach(async ({ request }) => {
  await seed();
  await clearViewerGrants(request);
  const grant = await request.post(`${apiOrigin}/v1/admin/project-access`, {
    headers: await headersOf(request, 'admin'),
    data: { projectId: PROJECT_01, groupId: VIEWER_GROUP },
  });
  expect(grant.status()).toBe(201);
});
test.afterAll(async ({ request }) => {
  await clearViewerGrants(request);
  await withDb(cleanup);
});

for (const run of [
  { name: '1440', width: 1440, height: 900, theme: 'light' },
  { name: '390', width: 390, height: 844, theme: 'light' },
  { name: '390-dark', width: 390, height: 844, theme: 'dark' },
]) {
  test.describe(`at ${run.name} px`, () => {
    test.use({ viewport: { width: run.width, height: run.height } });

    test('viewer reports a value by keyboard, keeps the text on an error, and follows it in My reports', async ({
      page,
      request,
    }) => {
      await page.addInitScript((theme) => localStorage.setItem('nexus.theme', theme), run.theme);
      await page.goto('/');
      await signInAsViewer(page);
      await page.goto(`/assets/${generatorId}`);
      await expect(page.getByRole('heading', { level: 1, name: GENERATOR })).toBeVisible();
      const opener = page.getByRole('button', { name: 'Report a data issue: Fuel level' });
      await expect(opener).toBeVisible();
      await checkPage(page, 'main');
      await shot(page, `di-05-card-${run.name}`);

      await opener.focus();
      await page.keyboard.press('Enter');
      const dialog = page.getByRole('dialog', { name: 'Report a data issue' });
      const box = dialog.getByRole('textbox', { name: 'Description' });
      await expect(box).toBeFocused();
      await expect(dialog).toContainText('Sample project 01');
      await expect(dialog).toContainText('Value on the page: 0 %');

      // No answer from the API: the dialog says so and keeps the text; "Try again" then stores it once.
      const text = `<b>not bold</b> https://example.com ${'W'.repeat(120)}\nالوقود صفر ${run.name}`;
      await box.fill(text);
      await page.route('**/v1/data-issues', (route) => route.abort());
      await dialog.getByRole('button', { name: 'Send' }).click();
      await expect(dialog.getByRole('alert')).toContainText('may or may not have been stored');
      await expect(box).toHaveValue(text);
      await checkPage(page, '[role=dialog]');
      await shot(page, `di-05-dialog-${run.name}`);
      await page.unroute('**/v1/data-issues');
      await dialog.getByRole('button', { name: 'Try again' }).click();
      await expect(dialog.getByText(/^Sent\./)).toBeVisible();
      await checkPage(page, '[role=dialog]');
      await page.keyboard.press('Escape');
      await expect(dialog).toHaveCount(0);
      await expect(opener).toBeFocused();

      // The same report again within a minute is the stored one (200), shown as sent.
      await opener.click();
      await box.fill(text);
      const answer = page.waitForResponse(
        (r) => r.url().endsWith('/v1/data-issues') && r.request().method() === 'POST',
      );
      await dialog.getByRole('button', { name: 'Send' }).click();
      expect((await answer).status()).toBe(200);
      await expect(dialog.getByText(/^Sent\./)).toBeVisible();
      const stored = await storedReports();
      expect(stored.map(({ id: _id, ...row }) => row)).toEqual([
        { context: 'device_card', parameter_key: 'e2e_fuel', description: text, has_time: true },
      ]);

      // A recipient resolves it with a note; the reporter sees the status and the note, never who did it.
      const resolved = await request.patch(`${apiOrigin}/v1/data-issues/${stored[0]!.id}`, {
        headers: await headersOf(request, 'project_manager'),
        data: { status: 'resolved', note: 'Sensor replaced' },
      });
      expect(resolved.ok()).toBe(true);
      await dialog.getByRole('link', { name: 'My reports' }).click();
      await expect(page).toHaveURL(/\/data-issues\/mine$/);
      await expect(page.getByRole('heading', { level: 1, name: 'My reports' })).toBeVisible();
      const row = page.getByRole('article').filter({ hasText: run.name });
      await expect(row).toHaveCount(1);
      await expect(row).toContainText('Sensor replaced');
      await expect(row).toContainText('<b>not bold</b>');
      await expect(row.locator('b, a')).toHaveCount(0);
      await expect(row).not.toContainText('Demo');
      await checkPage(page, 'main');
      await shot(page, `di-05-mine-${run.name}`);
    });

    test('energy: a Box 3 value and an energy row send the time of the last real values, shown in My reports', async ({
      page,
    }) => {
      // The newest readings carried no values (Q93): the page shows the values of an hour ago with their own time.
      const valuesTs = await withDb(
        async (q) =>
          (
            (await q(
              `UPDATE telemetry.latest_packet SET values_ts = date_trunc('milliseconds', now()) - interval '1 hour'
                WHERE asset_id = $1 RETURNING values_ts`,
              [generatorId],
            )) as { rows: { values_ts: Date }[] }
          ).rows[0]!.values_ts,
      );
      await page.addInitScript((theme) => localStorage.setItem('nexus.theme', theme), run.theme);
      await page.goto('/');
      await signInAsViewer(page);
      const dialog = page.getByRole('dialog', { name: 'Report a data issue' });
      const report = async (opener: Locator, text: string) => {
        await opener.click();
        await expect(dialog.locator(`time[datetime="${valuesTs.toISOString()}"]`)).not.toHaveCount(
          0,
        );
        await dialog.getByRole('textbox').fill(text);
        await dialog.getByRole('button', { name: 'Send' }).click();
        await expect(dialog.getByText(/^Sent\./)).toBeVisible();
      };

      await page.goto(`/projects/${PROJECT_01}/energy?q=E2E+DI`);
      await report(
        page.getByRole('button', { name: `Report a data issue: ${GENERATOR}` }),
        `Energy row ${run.name}`,
      );
      await page.goto(`/projects/${PROJECT_01}`);
      const value = page.getByRole('button', {
        name: `Report a data issue: Active power, ${GENERATOR}`,
      });
      if (run.width < 768) {
        // On a phone the boxes are a tab, and each box is closed until "Details" is pressed.
        await page.getByRole('tab', { name: 'Boxes' }).click();
        await page
          .getByRole('region', { name: 'Energy' })
          .getByRole('button', { name: 'Details' })
          .click();
      }
      await report(value, `Box 3 ${run.name}`);

      const stored = await withDb(
        async (q) =>
          (
            (await q(
              `SELECT context, parameter_key, data_from, data_to FROM events.data_issue
                WHERE asset_id = $1 ORDER BY reported_at`,
              [generatorId],
            )) as { rows: Record<string, unknown>[] }
          ).rows,
      );
      const time = { context: 'energy', data_from: valuesTs, data_to: null };
      expect(stored).toEqual([
        { ...time, parameter_key: null },
        { ...time, parameter_key: 'e2e_kw' },
      ]);

      await dialog.getByRole('link', { name: 'My reports' }).click();
      for (const text of [`Energy row ${run.name}`, `Box 3 ${run.name}`]) {
        const row = page.getByRole('article').filter({ hasText: text });
        await expect(row.locator(`time[datetime="${valuesTs.toISOString()}"]`)).toBeVisible();
      }
    });

    test('a time from before the asset moved to the project: "Send without the time" stores one report', async ({
      page,
    }) => {
      await page.addInitScript((theme) => localStorage.setItem('nexus.theme', theme), run.theme);
      await page.goto('/');
      await signInAsViewer(page);
      await page.goto(`/assets/${generatorId}`);
      const opener = page.getByRole('button', { name: 'Report a data issue: Fuel level' });
      await opener.click();
      // While the page is open the asset turns out to have moved here from another project only now. A move, because
      // an asset still in its first project may be reported with any earlier time (Q143).
      await withDb(async (q) => {
        await q('UPDATE core.asset_project_period SET valid_from = now() WHERE asset_id = $1', [
          generatorId,
        ]);
        await q(
          `INSERT INTO core.asset_project_period (asset_id, project_id, valid_from, valid_to)
           SELECT p.asset_id, (SELECT id FROM core.project WHERE id <> $2 ORDER BY id LIMIT 1),
                  p.valid_from - interval '2 days', p.valid_from
             FROM core.asset_project_period p WHERE p.asset_id = $1`,
          [generatorId, PROJECT_01],
        );
        // The asset still reports its parameters after the move: a project sees only names reported while it had the
        // asset (Q70).
        await q(
          `UPDATE telemetry.asset_parameter SET first_seen_at = now() - interval '3 days', last_seen_at = now()
            WHERE asset_id = $1`,
          [generatorId],
        );
      });
      const dialog = page.getByRole('dialog', { name: 'Report a data issue' });
      await dialog.getByRole('textbox').fill('No time');
      await dialog.getByRole('button', { name: 'Send' }).click();
      const withoutTime = dialog.getByRole('button', { name: 'Send without the time' });
      await expect(withoutTime).toBeVisible();
      await expect(dialog.getByRole('textbox')).toHaveValue('No time');
      await withoutTime.scrollIntoViewIfNeeded();
      await checkPage(page, '[role=dialog]');
      await shot(page, `di-05-no-time-${run.name}`);
      await withoutTime.dblclick();
      await expect(dialog.getByText(/^Sent without the time\./)).toBeVisible();
      expect((await storedReports()).map(({ id: _id, ...row }) => row)).toEqual([
        {
          context: 'device_card',
          parameter_key: 'e2e_fuel',
          description: 'No time',
          has_time: false,
        },
      ]);
    });

    test('each line of a report keeps its own direction: Arabic first, then English', async ({
      page,
    }) => {
      await page.addInitScript((theme) => localStorage.setItem('nexus.theme', theme), run.theme);
      await page.goto('/');
      await signInAsViewer(page);
      await page.goto(`/projects/${PROJECT_01}/equipment?q=E2E+DI`);
      await page.getByRole('button', { name: `Report a data issue: ${GENERATOR}` }).click();
      const dialog = page.getByRole('dialog', { name: 'Report a data issue' });
      await dialog.getByRole('textbox').fill('الوقود صفر\nTank (left): 12.5 %.');
      await dialog.getByRole('button', { name: 'Send' }).click();
      await dialog.getByRole('link', { name: 'My reports' }).click();
      const text = page.getByRole('article').locator('[data-user-text]');
      // Where each character is drawn: the Arabic line starts at the right edge; the English one starts at the left
      // edge and ends with its full stop (right-to-left, the full stop would be drawn first, at the left).
      const at = await text.evaluate((el) => {
        const node = document.createTreeWalker(el, NodeFilter.SHOW_TEXT).nextNode()!;
        const words = node.textContent!;
        const box = el.getBoundingClientRect();
        const charAt = (index: number) => {
          const range = document.createRange();
          range.setStart(node, index);
          range.setEnd(node, index + 1);
          return range.getBoundingClientRect();
        };
        return {
          arabic: Math.round(box.right - charAt(0).right),
          english: Math.round(charAt(words.indexOf('T')).left - box.left),
          stopIsLast: charAt(words.length - 1).left > charAt(words.indexOf('%')).left,
        };
      });
      expect(at).toEqual({ arabic: 0, english: 0, stopIsLast: true });
      await shot(page, `di-05-lines-${run.name}`);
    });

    test('an equipment row reports the project and the asset', async ({ page }) => {
      await page.addInitScript((theme) => localStorage.setItem('nexus.theme', theme), run.theme);
      await page.goto('/');
      await signInAsViewer(page);
      await page.goto(`/projects/${PROJECT_01}/equipment?q=E2E+DI`);
      const opener = page.getByRole('button', { name: `Report a data issue: ${GENERATOR}` });
      await expect(opener).toBeVisible();
      await checkPage(page, 'main');
      await shot(page, `di-05-equipment-${run.name}`);
      await opener.click();
      const dialog = page.getByRole('dialog', { name: 'Report a data issue' });
      await dialog.getByRole('textbox').fill('Wrong type');
      await dialog.getByRole('button', { name: 'Send' }).click();
      await expect(dialog.getByText(/^Sent\./)).toBeVisible();
      expect((await storedReports()).map(({ id: _id, ...row }) => row)).toEqual([
        { context: 'equipment', parameter_key: null, description: 'Wrong type', has_time: false },
      ]);
    });
  });
}
