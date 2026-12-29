import { mkdirSync } from 'node:fs';
import process from 'node:process';
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { withPerProjectAccess } from './access-mode';
import { type Query, withDb } from './db';

// These tests are about project scope: they run with per-project access, the way back of ADR 0024 (access-mode.ts).
withPerProjectAccess();

// QA DI-06, DI-07 and DI-08: data issue reports from end to end against the REAL local API (AUTH_MODE=dev) and this
// run's own database (`nexus_e2e_api_<suffix>`, see db.ts): one report from the device card to "reopened" with every
// person in it, the numbers against the rows, 1,205 unread, two people at once, access taken away for real, Back and
// Forward, keyboard only, awkward text at every size, and how often an open tab asks. No DATOMS call is made.
// The demo site user (sample projects 02 and 05) is given the project_manager role where a project manager of
// another project is needed.
test.skip(process.env['E2E_DB_READY'] !== '1', 'Local PostgreSQL is not available.');

const TAG = 'e2e-qa-di-06';
const apiOrigin = `http://localhost:${process.env['E2E_API_PORT'] ?? 3300}`;
const PROJECT_01 = '00000000-0000-4000-8000-00000000e001';
const PROJECT_05 = '00000000-0000-4000-8000-00000000e005';
const MANAGERS = '00000000-0000-4000-8000-00000000a003';
const VIEWERS = '00000000-0000-4000-8000-00000000a005';
const GENERATOR = 'QA DI-06 generator';
const TAB = '/notifications/data-issues';

const shotsDir = process.env['E2E_SHOTS_DIR'];
if (shotsDir) mkdirSync(shotsDir, { recursive: true });
const shot = (page: Page, name: string) =>
  shotsDir ? page.screenshot({ path: `${shotsDir}/${name}.png`, fullPage: true }) : undefined;

let generatorId = '';

async function cleanup(q: Query) {
  await q('DELETE FROM events.data_issue_read');
  await q('DELETE FROM events.data_issue');
  await q('DELETE FROM events.event WHERE external_id LIKE $1', [`${TAG}-%`]);
  await q('DELETE FROM events.read_marker');
  await q('DELETE FROM events.event_read');
  const ids = '(SELECT id FROM core.asset WHERE external_id LIKE $1)';
  for (const table of [
    'telemetry.latest_packet',
    'telemetry.asset_parameter',
    'core.asset_project_period',
  ])
    await q(`DELETE FROM ${table} WHERE asset_id IN ${ids}`, [`${TAG}-%`]);
  await q('DELETE FROM core.asset WHERE external_id LIKE $1', [`${TAG}-%`]);
  await q('DELETE FROM telemetry.parameter WHERE source_type_name = $1', [`${TAG} DG`]);
  await q('DELETE FROM access.project_access WHERE entra_group_id = $1', [VIEWERS]);
}

/** A generator with one value in project 01, two DATOMS fault events of it, and project 01 for the viewers. */
const seed = () =>
  withDb(async (q) => {
    await cleanup(q);
    await q("SELECT core.create_range_partitions('events.event', 'month', current_date - 3, 2)");
    const { rows } = await q(
      `INSERT INTO core.asset (project_id, asset_type_id, kind, name, source_system, external_id, source_type_name,
                               source_type_id)
       VALUES ($1, (SELECT id FROM core.asset_type WHERE code = 'diesel_generator'), 'physical', $2, 'sample', $3, $4,
               '18')
       RETURNING id`,
      [PROJECT_01, GENERATOR, `${TAG}-1`, `${TAG} DG`],
    );
    generatorId = (rows[0] as { id: string }).id;
    await q(
      "UPDATE core.asset_project_period SET valid_from = now() - interval '3 days' WHERE asset_id = $1",
      [generatorId],
    );
    await q(
      `WITH p AS (
         INSERT INTO telemetry.parameter (source_system, source_type_name, key, display_name, unit, category)
         VALUES ('sample', $2, 'qa_kw', 'Active power', 'kW', 'energy') RETURNING id)
       INSERT INTO telemetry.asset_parameter (asset_id, parameter_id) SELECT $1, id FROM p`,
      [generatorId, `${TAG} DG`],
    );
    await q(
      `INSERT INTO telemetry.latest_packet (asset_id, ts, values)
       VALUES ($1, date_trunc('milliseconds', now()) - interval '20 seconds', '{"qa_kw": 250.5}'::jsonb)`,
      [generatorId],
    );
    for (const n of [1, 2])
      await q(
        `INSERT INTO events.event (occurred_at, source_system, external_id, asset_id, category, title, message,
                                   source_state, payload)
         VALUES (now() - $1::int * interval '1 hour', 'sample', $2, $3, 'fault', 'QA rule', 'QA message', 'violation',
                 $4::jsonb)`,
        [
          n,
          `${TAG}-e${n}`,
          generatorId,
          JSON.stringify({
            entityType: 'asset',
            entityExternalId: `${TAG}-1`,
            recordedAt: null,
            ruleName: 'QA rule',
            ruleParams: [],
          }),
        ],
      );
    await q('INSERT INTO access.project_access (project_id, entra_group_id) VALUES ($1, $2)', [
      PROJECT_01,
      VIEWERS,
    ]);
  });

type DemoUser = 'admin' | 'leadership' | 'project_manager' | 'site_user' | 'viewer';
const headersFor = new Map<DemoUser, Record<string, string>>();
async function headersOf(request: APIRequestContext, user: DemoUser) {
  let headers = headersFor.get(user);
  if (!headers) {
    const token = await request.post(`${apiOrigin}/v1/dev/token`, { data: { user } });
    const { accessToken } = (await token.json()) as { accessToken: string };
    headers = { Authorization: `Bearer ${accessToken}` };
    headersFor.set(user, headers);
  }
  return headers;
}
const get = async (request: APIRequestContext, user: DemoUser, path: string) =>
  request.get(`${apiOrigin}/v1/${path}`, { headers: await headersOf(request, user) });
const idOf = async (request: APIRequestContext, user: DemoUser) =>
  ((await (await get(request, user, 'me')).json()) as { id: string }).id;

interface Listed {
  id: string;
  description: string;
}
async function listOf(request: APIRequestContext, user: DemoUser, query = '') {
  const answer = await get(request, user, `data-issues?limit=100${query}`);
  return { status: answer.status(), items: ((await answer.json()) as { items?: Listed[] }).items };
}
async function countOf(request: APIRequestContext, user: DemoUser, what: 'events' | 'data-issues') {
  const answer = await get(request, user, `${what}/unread-count`);
  return ((await answer.json()) as { count?: number }).count ?? `HTTP ${answer.status()}`;
}

/** The demo site user's direct project_manager role, on or off. */
async function otherManager(request: APIRequestContext, on: boolean) {
  const id = await idOf(request, 'site_user');
  const roles = `${apiOrigin}/v1/admin/users/${id}/roles`;
  const headers = await headersOf(request, 'admin');
  const answer = on
    ? await request.post(roles, { headers, data: { roleCode: 'project_manager' } })
    : await request.delete(`${roles}/project_manager`, { headers });
  expect([201, 204, 404, 409]).toContain(answer.status());
}

/** Reports on project 01, the newest `minutesAgo` old, written straight to the database (no per-user limit). */
const insert = (reporter: string, minutesAgo: number, count = 1, text = 'No.') =>
  withDb(
    async (q) =>
      (
        await q(
          `WITH made AS (
             INSERT INTO events.data_issue (project_id, context, description, reported_by, reported_at)
             SELECT $1::uuid, 'project', $5::text || ' ' || n || '.', $2::uuid,
                    now() - ($3::int + n - 1) * interval '1 minute'
               FROM generate_series(1, $4::int) n
             RETURNING id, reported_at)
           SELECT id FROM made ORDER BY reported_at DESC`,
          [PROJECT_01, reporter, minutesAgo, count, text],
        )
      ).rows as { id: string }[],
  );

async function signInAs(page: Page, label: string) {
  if (page.url() === 'about:blank') await page.goto('/');
  const header = page.getByRole('banner');
  await header.getByRole('button', { name: 'User menu' }).click();
  await page.getByRole('menuitem', { name: `Sign in as ${label}` }).click();
  await expect(header.getByText(`Demo ${label}`)).toBeAttached();
}
const bellOf = (page: Page) =>
  page.getByRole('banner').getByRole('link', { name: /^Notifications/ });
const tabsOf = (page: Page) => page.getByRole('navigation', { name: 'Notification lists' });
const rowOf = (page: Page, text: string) => page.getByRole('article').filter({ hasText: text });
const resolveDialog = (page: Page) => page.getByRole('dialog', { name: 'Mark resolved' });
const noteOf = (page: Page) =>
  resolveDialog(page).getByRole('textbox', { name: 'Note (optional)' });
const inDialog = (page: Page, name: string) =>
  page.getByRole('dialog').getByRole('button', { name, exact: true });

/** No sideways scroll, nothing outside the window, 44 px targets and axe (contrast included) inside `root`. */
async function checkPage(page: Page, root: string) {
  const found = await page.locator(root).evaluate((el) => {
    const targets = [
      ...el.querySelectorAll('button, a, select, textarea, input:not([type=checkbox])'),
      // The label is the target of a checkbox.
      ...[...el.querySelectorAll('input[type=checkbox]')].map((box) => box.closest('label')!),
    ].map((target) => ({ html: target.outerHTML, box: target.getBoundingClientRect() }));
    const shown = targets.filter(({ box }) => box.width > 0);
    return {
      sideways: Math.max(
        0,
        document.documentElement.scrollWidth - window.innerWidth,
        el.scrollWidth - el.clientWidth,
      ),
      small: shown
        .filter(({ box }) => box.height < 43.5 || box.width < 43.5)
        .map(({ html }) => html),
      outside: shown
        .filter(({ box }) => box.left < 0 || box.right > window.innerWidth + 0.5)
        .map(({ html }) => html),
    };
  });
  expect(found).toEqual({ sideways: 0, small: [], outside: [] });
  const axe = await new AxeBuilder({ page }).include(root).analyze();
  expect(axe.violations.map((v) => `${v.id}: ${v.nodes[0]?.html ?? ''}`)).toEqual([]);
}

test.beforeEach(seed);
test.afterAll(async ({ request }) => {
  await otherManager(request, false);
  await withDb(cleanup);
});

test('one report from the device card to "reopened": who sees it, who does not, and nothing else changes', async ({
  page,
  request,
}) => {
  const text = `${TAG} the power is wrong`;
  /** What a report must never change: the asset, its values and parameters, the events, their read state and counts. */
  const untouched = async () => ({
    rows: await withDb(async (q) => {
      const sums: unknown[] = [];
      for (const table of [
        'core.asset',
        'core.asset_project_period',
        'telemetry.latest_packet',
        'telemetry.asset_parameter',
        'events.event',
        'events.event_read',
        'events.read_marker',
      ])
        sums.push(
          (
            await q(
              `SELECT '${table}' AS name, md5(coalesce(string_agg(t::text, '|' ORDER BY t::text), '')) AS sum
                 FROM ${table} t`,
            )
          ).rows[0],
        );
      return sums;
    }),
    counts: [
      await countOf(request, 'admin', 'events'),
      await countOf(request, 'leadership', 'events'),
      await countOf(request, 'project_manager', 'events'),
    ],
  });
  await otherManager(request, true);
  const before = await untouched();
  expect(before.counts).toEqual([2, 2, 2]);

  // The viewer sends it from the value on the device card.
  await signInAs(page, 'Viewer');
  await page.goto(`/assets/${generatorId}`);
  await page
    .getByRole('button', { name: 'Report a data issue: Active power', exact: true })
    .click();
  const report = page.getByRole('dialog', { name: 'Report a data issue' });
  await report.getByRole('textbox', { name: 'Description' }).fill(text);
  await report.getByRole('button', { name: 'Send' }).click();
  await expect(report.getByText(/^Sent\./)).toBeVisible();
  await report.getByRole('button', { name: 'Close' }).click();

  // Admin, leadership and the project manager of project 01 have it; the other project manager has nothing, also
  // when asking for that project; the viewer is no recipient.
  for (const user of ['admin', 'leadership', 'project_manager'] as const) {
    expect((await listOf(request, user)).items?.map((i) => i.description)).toEqual([text]);
    expect(await countOf(request, user, 'data-issues')).toBe(1);
  }
  expect(await listOf(request, 'site_user', '&status=all')).toEqual({ status: 200, items: [] });
  expect(await countOf(request, 'site_user', 'data-issues')).toBe(0);
  expect((await listOf(request, 'site_user', `&projectId=${PROJECT_01}`)).status).toBe(404);
  expect((await listOf(request, 'viewer')).status).toBe(403);
  await otherManager(request, false);
  expect((await listOf(request, 'site_user')).status).toBe(403);

  // The project manager: two numbers on the bell, the report with what the viewer saw, read, resolved with a note.
  await signInAs(page, 'Project manager');
  await page.goto('/notifications');
  await expect(bellOf(page)).toHaveAccessibleName(
    'Notifications, 2 unread DATOMS events, 1 unread data issue report',
  );
  await tabsOf(page).getByRole('link', { name: 'Data issue reports, 1 unread' }).click();
  const row = rowOf(page, text);
  for (const part of [GENERATOR, 'Active power', 'Sample project 01', 'Device card', 'Demo Viewer'])
    await expect(row).toContainText(part);
  await row.getByRole('button', { name: 'Mark read' }).click();
  await expect(row.getByText('Read', { exact: true })).toBeVisible();
  await expect(bellOf(page)).toHaveAccessibleName(
    'Notifications, 2 unread DATOMS events, no unread data issue reports',
  );
  // Read for this person only.
  expect(await countOf(request, 'admin', 'data-issues')).toBe(1);
  await row.getByRole('button', { name: 'Mark resolved' }).click();
  await noteOf(page).fill('Meter replaced');
  await inDialog(page, 'Mark resolved').click();
  await expect(row).toContainText('(you)');
  // A resolved report counts for nobody.
  expect(await countOf(request, 'admin', 'data-issues')).toBe(0);

  // The viewer follows it, and is never told who resolved it: not on the page, not in the answer.
  await signInAs(page, 'Viewer');
  const answer = page.waitForResponse(
    (r) => r.url().includes('/v1/data-issues/mine') && r.request().method() === 'GET',
  );
  await page.goto('/data-issues/mine');
  const body = await (await answer).text();
  const mine = rowOf(page, text);
  await expect(mine.getByText('Resolved', { exact: true })).toBeVisible();
  await expect(mine).toContainText('Meter replaced');
  await expect(page.getByRole('main')).not.toContainText(/Demo Project/i);
  expect(body).toContain('Meter replaced');
  expect(body).not.toMatch(/resolvedBy|Demo Project|reporter/i);
  expect(body).not.toContain(await idOf(request, 'project_manager'));
  await shot(page, 'qa-di-06-mine-resolved');

  // Leadership opens it again: the note is gone for the viewer, and it is unread only for who never read it (Q122).
  await signInAs(page, 'Leadership');
  await page.goto(`${TAB}?status=resolved`);
  await row.getByRole('button', { name: 'Reopen' }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Reopen' }).click();
  await expect(row.getByText('Open', { exact: true })).toBeVisible();
  expect(await countOf(request, 'admin', 'data-issues')).toBe(1);
  expect(await countOf(request, 'project_manager', 'data-issues')).toBe(0);
  await signInAs(page, 'Viewer');
  await page.goto('/data-issues/mine');
  await expect(mine.getByText('Open', { exact: true })).toBeVisible();
  await expect(mine).not.toContainText('Meter replaced');

  expect(await untouched()).toEqual(before);

  // The asset moves to a project this manager does not have: the report stays with project 01, its link is the card's
  // own not-found page, and it can still be resolved.
  await withDb((q) =>
    q('UPDATE core.asset SET project_id = $2 WHERE id = $1', [generatorId, PROJECT_05]),
  );
  await signInAs(page, 'Project manager');
  await page.goto(TAB);
  await expect(row).toContainText('Sample project 01');
  await row.getByRole('link', { name: GENERATOR }).click();
  await expect(page.getByRole('heading', { name: 'Asset not found' })).toBeVisible();
  await page.goBack();
  await row.getByRole('button', { name: 'Mark resolved' }).click();
  await inDialog(page, 'Mark resolved').click();
  await expect(row).toContainText('(you)');
});

test('the bell’s number is the number of rows it opens: own, old, read, resolved and reopened reports', async ({
  page,
  request,
}) => {
  const viewer = await idOf(request, 'viewer');
  const manager = await idOf(request, 'project_manager');
  const day = 24 * 60;
  await insert(viewer, 5, 3, 'Counted');
  await insert(viewer, 30 * day - 10, 1, 'Just inside the window');
  await insert(viewer, 30 * day + 10, 1, 'Too old');
  await insert(manager, 20, 2, 'My own');
  const [read, resolved, reopened, seenAndReopened] = await insert(viewer, 40, 4, 'Changed');
  const patch = async (id: string, data: object) =>
    expect(
      (
        await request.patch(`${apiOrigin}/v1/data-issues/${id}`, {
          headers: await headersOf(request, 'admin'),
          data,
        })
      ).status(),
    ).toBe(200);
  const marked = await request.post(`${apiOrigin}/v1/data-issues/read`, {
    headers: await headersOf(request, 'project_manager'),
    data: { ids: [read!.id, seenAndReopened!.id] },
  });
  expect(marked.ok()).toBe(true);
  await patch(resolved!.id, { status: 'resolved' });
  for (const id of [reopened!.id, seenAndReopened!.id]) {
    await patch(id, { status: 'resolved', note: 'x' });
    await patch(id, { status: 'open' });
  }
  // Without unread DATOMS events the bell opens the reports.
  await withDb((q) => q('DELETE FROM events.event WHERE external_id LIKE $1', [`${TAG}-%`]));

  await signInAs(page, 'Project manager');
  await expect(bellOf(page)).toHaveAccessibleName(
    'Notifications, no unread DATOMS events, 5 unread data issue reports',
  );
  await bellOf(page).click();
  await expect(page).toHaveURL(new RegExp(`${TAB}\\?unread=1$`));
  const rows = page.getByRole('article');
  await expect(rows).toHaveCount(5);
  await expect(rows.getByText('Unread', { exact: true })).toHaveCount(5);
  const texts = await rows.locator('[data-user-text]').allTextContents();
  expect(texts.sort()).toEqual([
    'Changed 3.',
    'Counted 1.',
    'Counted 2.',
    'Counted 3.',
    'Just inside the window 1.',
  ]);
  // Own reports are in the plain list, as read, with no "Mark read".
  // Not `uncheck()`: the box follows the URL, which changes a moment after the click.
  const unreadOnly = page.getByRole('checkbox', { name: 'Unread only' });
  await unreadOnly.click();
  await expect(unreadOnly).not.toBeChecked();
  const own = rowOf(page, 'My own 1.');
  await expect(own).toContainText('(you)');
  await expect(own.getByText('Read', { exact: true })).toBeVisible();
  await expect(own.getByRole('button', { name: 'Mark read' })).toHaveCount(0);
});

test('1,205 unread: "99+" in both places, and "Mark all read" marks every open one and nothing else', async ({
  page,
  request,
}) => {
  const viewer = await idOf(request, 'viewer');
  const manager = await idOf(request, 'project_manager');
  await insert(viewer, 1, 1_205);
  await insert(viewer, 31 * 24 * 60, 1, 'Too old');
  await insert(manager, 1, 1, 'My own');
  await withDb((q) =>
    q(
      `UPDATE events.data_issue SET status = 'resolved', resolved_by = $1
        WHERE description IN ('No. 2.', 'No. 3.')`,
      [manager],
    ),
  );
  await signInAs(page, 'Project manager');
  await page.goto(TAB);
  await expect(bellOf(page)).toHaveAccessibleName(/, more than 99 unread data issue reports$/);
  await expect(
    tabsOf(page).getByRole('link', { name: 'Data issue reports, more than 99 unread' }),
  ).toContainText('99+');
  await page.getByRole('button', { name: 'Mark all read' }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Mark all read' }).click();
  await expect(page.getByText('1203 reports marked read.')).toBeVisible();
  await expect(bellOf(page)).toHaveAccessibleName(/, no unread data issue reports$/);
  const { rows } = await withDb((q) =>
    q('SELECT count(*)::int AS n FROM events.data_issue_read WHERE user_id = $1', [manager]),
  );
  expect(rows).toEqual([{ n: 1_203 }]);
  expect(await countOf(request, 'admin', 'data-issues')).toBe(100);
});

test('two people resolve one report at the same moment: one is told "Already resolved", with the other’s note', async ({
  browser,
  request,
}) => {
  const [report] = await insert(await idOf(request, 'viewer'), 5, 1, 'Both');
  const names = ['Project manager', 'Leadership'];
  const people: Page[] = [];
  for (const label of names) {
    const page = await (await browser.newContext()).newPage();
    await signInAs(page, label);
    await page.goto(TAB);
    await rowOf(page, 'Both 1.').getByRole('button', { name: 'Mark resolved' }).click();
    await noteOf(page).fill(`Note of ${label}`);
    people.push(page);
  }
  await Promise.all(people.map((page) => inDialog(page, 'Mark resolved').click()));
  const already = people.map((page) => page.getByRole('dialog', { name: 'Already resolved' }));
  await expect
    .poll(async () => (await already[0]!.count()) + (await already[1]!.count()), {
      timeout: 20_000,
    })
    .toBe(1);
  const loser = (await already[0]!.count()) === 1 ? 0 : 1;
  await expect(already[loser]!).toContainText(`Note of ${names[1 - loser]}`);
  await expect(already[loser]!).toContainText('Your note was not saved.');
  await expect(already[loser]!).toContainText(`Note of ${names[loser]}`);
  await already[loser]!.getByRole('button', { name: 'Close' }).click();
  for (const page of people) {
    await expect(rowOf(page, 'Both 1.')).toContainText(`Note of ${names[1 - loser]}`);
    await page.context().close();
  }
  const { rows } = await withDb((q) =>
    q('SELECT resolution_note AS note FROM events.data_issue WHERE id = $1', [report!.id]),
  );
  expect(rows).toEqual([{ note: `Note of ${names[1 - loser]}` }]);
});

test('the project is taken away while a note is typed: refused, the note kept, and the list empties', async ({
  page,
  request,
}) => {
  await insert(await idOf(request, 'viewer'), 5, 2, 'Project 01');
  await signInAs(page, 'Project manager');
  await page.goto(TAB);
  await rowOf(page, 'Project 01 1.').getByRole('button', { name: 'Mark resolved' }).click();
  await noteOf(page).fill('Long note');
  const grant = [PROJECT_01, MANAGERS];
  await withDb((q) =>
    q('DELETE FROM access.project_access WHERE project_id = $1 AND entra_group_id = $2', grant),
  );
  try {
    await inDialog(page, 'Mark resolved').click();
    await expect(resolveDialog(page).getByRole('alert')).toContainText(
      'This report is no longer available to you. Nothing was changed.',
    );
    await expect(noteOf(page)).toHaveValue('Long note');
    await inDialog(page, 'Cancel').click();
    await expect(page.getByRole('article')).toHaveCount(0);
    await expect(bellOf(page)).toHaveAccessibleName(/, no unread data issue reports$/);
    expect(await page.evaluate(() => document.activeElement?.tagName)).not.toBe('BODY');
  } finally {
    await withDb((q) =>
      q('INSERT INTO access.project_access (project_id, entra_group_id) VALUES ($1, $2)', grant),
    );
  }
  const { rows } = await withDb((q) => q('SELECT DISTINCT status FROM events.data_issue'));
  expect(rows).toEqual([{ status: 'open' }]);
});

test('Back and Forward keep the filters; custom dates are typed with the keyboard and the API takes today', async ({
  page,
  request,
}) => {
  await insert(await idOf(request, 'viewer'), 1, 1, 'Today');
  await signInAs(page, 'Project manager');
  const refused: string[] = [];
  page.on('response', (r) => {
    if (r.url().includes('/v1/data-issues') && r.status() >= 400) refused.push(r.url());
  });
  await page.goto('/notifications?range=24h');
  await tabsOf(page)
    .getByRole('link', { name: /^Data issue reports/ })
    .click();
  await page.getByLabel('Status').selectOption('all');
  await page.getByRole('combobox', { name: /^Reported/ }).selectOption('custom');
  // Today alone: "to" is the end of today in Dubai, so it is in the future.
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Dubai' }).format(new Date());
  const from = page.getByLabel('From', { exact: true });
  await expect(page).toHaveURL(new RegExp(`status=all&range=custom&from=${today}&to=${today}$`));
  await expect(rowOf(page, 'Today 1.')).toBeVisible();
  // The browser's own date field, digit by digit (day and month the same, so any locale will do); the year goes through 0002, 0020 and 0202.
  await from.focus();
  await page.keyboard.type('11112026', { delay: 30 });
  await expect(from).toHaveValue('2026-11-11');
  await expect(page).toHaveURL(new RegExp(`range=custom&from=2026-11-11&to=${today}$`));
  await expect(rowOf(page, 'Today 1.')).toBeVisible();
  const filtered = page.url();

  await tabsOf(page).getByRole('link', { name: 'DATOMS events' }).click();
  await expect(page).toHaveURL(/\/notifications$/);
  await page.goBack();
  await expect(page).toHaveURL(filtered);
  await expect(from).toHaveValue('2026-11-11');
  await page.goBack();
  await expect(page).toHaveURL(/\/notifications\?range=24h$/);
  await page.goForward();
  await expect(page).toHaveURL(filtered);
  await expect(rowOf(page, 'Today 1.')).toBeVisible();
  // The bell's link replaces every filter, also on the page it points at.
  await withDb((q) => q('DELETE FROM events.event WHERE external_id LIKE $1', [`${TAG}-%`]));
  await page.reload();
  await expect(bellOf(page)).toHaveAccessibleName(/no unread DATOMS events, 1 unread/);
  await bellOf(page).click();
  await expect(page).toHaveURL(new RegExp(`${TAB}\\?unread=1$`));
  await expect(from).toHaveCount(0);
  await expect(page.getByLabel('Status')).toHaveValue('');
  expect(refused).toEqual([]);
});

for (const run of [
  { name: '1440-dark', width: 1440, height: 900, theme: 'dark' },
  { name: '768', width: 768, height: 1024, theme: 'light' },
  { name: '390', width: 390, height: 844, theme: 'light' },
  { name: '390-dark', width: 390, height: 844, theme: 'dark' },
]) {
  test.describe(`at ${run.name} px`, () => {
    test.use({ viewport: { width: run.width, height: run.height } });

    test('awkward reports, keyboard only: from the tab to read, resolve and reopen', async ({
      page,
      request,
    }) => {
      const viewer = await idOf(request, 'viewer');
      await withDb(async (q) => {
        await q('UPDATE core.asset SET name = $2 WHERE id = $1', [
          generatorId,
          `مولد ${'G'.repeat(120)} <b>7</b>`,
        ]);
        await q(
          `INSERT INTO events.data_issue (project_id, asset_id, parameter_key, data_from, data_to, context,
                                          description, reported_by)
           VALUES ($1, $2, $3, now() - interval '2 days', now() - interval '1 day', 'explorer', $4, $5)`,
          [
            PROJECT_01,
            generatorId,
            'k'.repeat(128),
            `العداد 12 <img src=x onerror=alert(1)>\n${'W'.repeat(400)}\nline 3\nLAST`,
            viewer,
          ],
        );
      });
      await insert(viewer, 5, 1, 'Second');
      await page.addInitScript((theme) => localStorage.setItem('nexus.theme', theme), run.theme);
      await signInAs(page, 'Project manager');
      await page.goto('/notifications');
      await expect(tabsOf(page).getByRole('link')).toHaveCount(2);
      const row = rowOf(page, 'LAST');

      /** Tab until `name` has the focus (in the card with `inside`), and see that it shows it. */
      const tabTo = async (name: RegExp, inside = '') => {
        for (let n = 0; n < 60; n += 1) {
          await page.keyboard.press('Tab');
          const at = await page.evaluate((text) => {
            const el = document.activeElement as HTMLElement;
            const style = getComputedStyle(el);
            return {
              name: (el.getAttribute('aria-label') ?? el.textContent ?? '').trim(),
              ring: style.outlineStyle !== 'none' || style.boxShadow !== 'none',
              here: text === '' || (el.closest('article')?.textContent ?? '').includes(text),
            };
          }, inside);
          if (name.test(at.name) && at.here) {
            expect(at.ring, `"${at.name}" shows the focus`).toBe(true);
            return;
          }
        }
        throw new Error(`Tab never reached ${name}`);
      };

      await tabTo(/^Data issue reports/);
      await page.keyboard.press('Enter');
      await expect(page).toHaveURL(new RegExp(`${TAB}$`));
      await expect(row).toBeVisible();
      await expect(row.locator('img, b')).toHaveCount(0);
      await checkPage(page, 'main');
      await shot(page, `qa-di-06-list-${run.name}`);

      await tabTo(/^Details$/, 'LAST');
      await page.keyboard.press('Enter');
      await expect(row.getByText('Read', { exact: true })).toBeVisible();
      await checkPage(page, 'main');
      await shot(page, `qa-di-06-open-${run.name}`);
      // The text is whole now, and no line leaves its card.
      const cut = await row.locator('[data-user-text]').evaluate((el) => ({
        sideways: el.scrollWidth - el.clientWidth,
        lines: el.scrollHeight - el.clientHeight,
      }));
      expect(cut.sideways).toBeLessThanOrEqual(0);
      expect(cut.lines).toBeLessThanOrEqual(0);

      await tabTo(/^Mark resolved$/, 'LAST');
      await page.keyboard.press('Enter');
      await expect(noteOf(page)).toBeFocused();
      await page.keyboard.type(`تم ${'N'.repeat(300)}`);
      await checkPage(page, '[role=dialog]');
      await shot(page, `qa-di-06-resolve-${run.name}`);
      await tabTo(/^Mark resolved$/);
      await page.keyboard.press('Enter');
      await expect(resolveDialog(page)).toHaveCount(0);
      await expect(row.getByRole('button', { name: 'Reopen' })).toBeFocused();
      await checkPage(page, 'main');

      await page.keyboard.press('Enter');
      const reopen = page.getByRole('alertdialog', { name: 'Reopen this report?' });
      await expect(reopen.getByRole('button', { name: 'Cancel' })).toBeFocused();
      await checkPage(page, '[role=alertdialog]');
      await shot(page, `qa-di-06-reopen-${run.name}`);
      await page.keyboard.press('Escape');
      await expect(row.getByRole('button', { name: 'Reopen' })).toBeFocused();

      // The filters with the two date fields, wrong dates said in words.
      await page.goto(`${TAB}?status=all&range=custom&from=2026-12-01&to=2026-12-02`);
      await page.getByLabel('From', { exact: true }).fill('2026-12-05');
      await expect(page.getByText('These dates are not a range')).toBeVisible();
      await checkPage(page, 'main');
      await shot(page, `qa-di-06-dates-${run.name}`);
    });
  });
}

test('DI-08: how often one open tab asks, and that a hidden one stops', async ({
  context,
  request,
}) => {
  await insert(await idOf(request, 'viewer'), 1, 120);
  const asked = new Map<Page, string[]>();
  const open = async (path: string) => {
    const page = await context.newPage();
    const seen: string[] = [];
    asked.set(page, seen);
    page.on('request', (r) => {
      const { pathname } = new URL(r.url());
      if (r.method() === 'GET' && /^\/v1\/(events|data-issues)/.test(pathname))
        seen.push(pathname.replace('/v1/', ''));
    });
    // Only the page's clock is moved; the API and the database keep real time.
    await page.clock.install();
    await page.goto('/');
    await signInAs(page, 'Project manager');
    await page.goto(path);
    return page;
  };

  const list = await open(TAB);
  await expect(list.getByRole('article')).toHaveCount(50);
  for (const shown of [100, 120]) {
    await list.getByRole('button', { name: 'Load more' }).click();
    await expect(list.getByRole('article')).toHaveCount(shown);
  }
  const mine = await open('/data-issues/mine');
  await expect(bellOf(mine)).toHaveAccessibleName(/more than 99 unread data issue reports$/);

  const minutes = 5;
  const perMinute = async (page: Page) => {
    const seen = asked.get(page)!;
    await page.waitForTimeout(1_500);
    seen.length = 0;
    for (let minute = 0; minute < minutes; minute += 1) {
      await page.clock.runFor(60_000);
      // The answers are real, so the next minute waits for them.
      await page.waitForTimeout(1_500);
    }
    const counts: Record<string, number> = {};
    for (const path of seen) counts[path] = (counts[path] ?? 0) + 1;
    return Object.fromEntries(Object.entries(counts).map(([path, n]) => [path, n / minutes]));
  };
  const listTab = await perMinute(list);
  const mineTab = await perMinute(mine);
  console.log(`requests per minute, reports tab with 3 pages loaded: ${JSON.stringify(listTab)}`);
  console.log(`requests per minute, "My reports": ${JSON.stringify(mineTab)}`);
  // One request for each loaded page of the list.
  expect(listTab).toEqual({
    'events/unread-count': 1,
    'data-issues/unread-count': 1,
    'data-issues': 3,
  });
  expect(mineTab).toEqual({
    'events/unread-count': 1,
    'data-issues/unread-count': 1,
    'data-issues/mine': 1,
  });

  // Hidden: nothing is asked; shown again: the two counts at once.
  const setVisible = (state: 'hidden' | 'visible') =>
    list.evaluate((value) => {
      Object.defineProperty(document, 'visibilityState', { value, configurable: true });
      document.dispatchEvent(new Event('visibilitychange', { bubbles: true }));
    }, state);
  await setVisible('hidden');
  asked.get(list)!.length = 0;
  await list.clock.runFor(600_000);
  await list.waitForTimeout(1_000);
  expect(asked.get(list)).toEqual([]);
  await setVisible('visible');
  await expect
    .poll(() => [...asked.get(list)!].sort())
    .toEqual(['data-issues/unread-count', 'events/unread-count']);
});

test('BUG B4: after a role is revoked in the user drawer, the keyboard stays in the open drawer', async ({
  page,
  request,
}) => {
  await otherManager(request, true);
  await signInAs(page, 'Admin');
  await page.goto('/admin/users');
  await page.getByRole('button', { name: /Demo Site User/i }).click();
  const drawer = page.getByRole('dialog');
  await drawer.getByRole('button', { name: /^Revoke Project manager role$/i }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Revoke role' }).click();
  await expect(page.getByRole('alertdialog')).toHaveCount(0);
  await expect(drawer.getByText('No direct roles.')).toBeVisible();
  const place = () =>
    page.evaluate(() => {
      const el = document.activeElement!;
      return el.closest('[role=dialog]')
        ? 'drawer'
        : `${el.tagName}: ${(el.getAttribute('aria-label') ?? el.textContent ?? '').slice(0, 40)}`;
    });
  const places = [await place()];
  for (let n = 0; n < 4; n += 1) {
    await page.keyboard.press('Tab');
    places.push(await place());
  }
  expect(places).toEqual(Array(5).fill('drawer'));
});
