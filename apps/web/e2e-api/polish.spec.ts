import { mkdirSync } from 'node:fs';
import process from 'node:process';
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { type Query, withDb } from './db';

// App-wide polish (S7-06 phone and tablet, S7-07 stale and missing data, S8-03 accessibility) against the
// REAL local API (AUTH_MODE=dev) and this run's own database (`nexus_e2e_api_<suffix>`, see db.ts). Signed in
// as the admin, every route is opened at 390, 768 and 1440 px and checked for: no sideways scroll of the page,
// axe (its default rules, WCAG 2.1 AA and best practice), every visible control at least 44 x 44 px, and a visible focus ring. The spec seeds
// four assets into sample project 01, one per freshness state (fresh, stale, no data for 24 h, no data yet), one
// with a long unbroken DATOMS name, all tagged and removed afterwards.
// Needs PostgreSQL on localhost:5432 (docker compose up -d, or scripts/pg-local.ps1 start).
test.skip(process.env['E2E_DB_READY'] !== '1', 'Local PostgreSQL is not available.');

const TAG = 'e2e-s7-06';
const PROJECT_01 = '00000000-0000-4000-8000-00000000e001';
const RUNNING = `${TAG}-running`;
const OFFLINE = `${TAG}-offline`;
/** A long DATOMS name with a 60-character run and no space: it must wrap, never widen the page. */
const LONG_NAME =
  'E2E S7 Diesel generator Block-A north tower temporary supply DG_SET_0001_PRIMARY_STANDBY_UNIT_WITH_A_VERY_LONG_ID';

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

/** Filled by seed(): the generator with the long name, which the device card and explorer open. */
let longId = '';

async function seed() {
  await withDb(async (q) => {
    await cleanup(q);
    await q(
      `INSERT INTO telemetry.status_map (source_system, source_value, display_status)
       VALUES ('sample', $1, 'running'), ('sample', $2, 'off')`,
      [RUNNING, OFFLINE],
    );
    await q(
      `INSERT INTO telemetry.parameter (source_system, source_type_name, key, display_name, unit, category)
       VALUES ('sample', $1, 'watt', 'Generator Total Active Power', 'kW', 'energy'),
              ('sample', $1, 'enrg', 'Generator Active Energy', 'kWh', 'energy')`,
      [`${TAG} DG`],
    );
    const assets: {
      n: number;
      name: string;
      status: string | null;
      /** Age of the latest packet; null for no packet at all. */
      age: string | null;
      values: Record<string, number>;
    }[] = [
      { n: 1, name: LONG_NAME, status: RUNNING, age: '20 seconds', values: { watt: 250.5 } },
      { n: 2, name: 'E2E S7 stale DG', status: RUNNING, age: '10 minutes', values: { watt: 0 } },
      { n: 3, name: 'E2E S7 silent DG', status: OFFLINE, age: '3 days', values: { enrg: 1200 } },
      { n: 4, name: 'E2E S7 new DG', status: null, age: null, values: {} },
    ];
    for (const a of assets) {
      const result = (await q(
        `INSERT INTO core.asset (project_id, asset_type_id, kind, name, source_system, external_id,
                                 source_type_name, source_type_id)
         VALUES ($1, (SELECT id FROM core.asset_type WHERE code = 'diesel_generator'), 'physical', $2,
                 'sample', $3, $4, '18')
         RETURNING id`,
        [PROJECT_01, a.name, `${TAG}-${a.n}`, `${TAG} DG`],
      )) as { rows: { id: string }[] };
      const id = result.rows[0]!.id;
      if (a.n === 1) longId = id;
      if (a.status) {
        await q(
          `INSERT INTO telemetry.asset_status_current (asset_id, source_value, since, observed_at)
           VALUES ($1, $2, now() - interval '2 hours', now())`,
          [id, a.status],
        );
      }
      if (a.age) {
        await q(
          `INSERT INTO telemetry.latest_packet (asset_id, ts, values)
           VALUES ($1, now() - $2::interval, $3::jsonb)`,
          [id, a.age, JSON.stringify(a.values)],
        );
      }
    }
  });
}

test.beforeAll(seed);
test.afterAll(async () => {
  await withDb(cleanup);
});

/** Every route, with what its first screen shows when it is ready. */
const routes = () =>
  [
    { name: 'portfolio', path: '/', ready: 'Portfolio' },
    { name: 'project', path: `/projects/${PROJECT_01}`, ready: 'Sample project 01' },
    { name: 'equipment', path: `/projects/${PROJECT_01}/equipment`, ready: 'Equipment' },
    { name: 'energy', path: `/projects/${PROJECT_01}/energy`, ready: 'Sample project 01' },
    { name: 'device-card', path: `/assets/${longId}`, ready: LONG_NAME },
    {
      name: 'explorer',
      path: `/explorer?project=${PROJECT_01}&asset=${longId}&s=${longId}:watt`,
      ready: 'Data explorer',
    },
    { name: 'admin-users', path: '/admin/users', ready: 'Users and roles' },
    { name: 'admin-linking', path: '/admin/linking', ready: 'Device linking' },
    { name: 'admin-integrations', path: '/admin/integrations', ready: 'Integration health' },
    { name: 'admin-projects', path: '/admin/projects', ready: 'Projects' },
    { name: 'not-found', path: '/no-such-page', ready: /not found/i },
  ] as const;

/** Sign in as the demo admin before the app starts: the dev session restores the remembered user. */
async function asAdmin(page: Page) {
  await page.addInitScript(() => sessionStorage.setItem('nexus.devAuth.user', 'admin'));
}

async function openRoute(page: Page, path: string, ready: string | RegExp) {
  await page.goto(path, { waitUntil: 'domcontentloaded' });
  await expect(page.getByRole('banner').getByText('Demo Admin')).toBeAttached();
  await expect(page.getByRole('heading', { level: 1, name: ready }).first()).toBeVisible();
  // Let the lists below the heading load (loading states are named "Loading ...").
  await expect(page.getByRole('status').filter({ hasText: /^Loading/ })).toHaveCount(0);
}

const overflow = (page: Page) =>
  page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);

/**
 * Visible controls under 44 x 44 px. A checkbox or radio counts by its label (the label is the target).
 * Exempt, as WCAG 2.5.8 allows: links inside a sentence, and visually hidden skip links until focused.
 */
const smallTargets = (page: Page) =>
  page.evaluate(() => {
    const out: string[] = [];
    const selector =
      'a[href], button, input:not([type="hidden"]), select, textarea, summary, [role="button"], [role="tab"], [role="link"]';
    for (const el of document.querySelectorAll<HTMLElement>(selector)) {
      if (el.closest('[aria-hidden="true"], [inert]')) continue;
      let target: HTMLElement = el;
      if (el instanceof HTMLInputElement && (el.type === 'checkbox' || el.type === 'radio')) {
        target = el.closest('label') ?? el;
      }
      const r = target.getBoundingClientRect();
      if (r.width <= 1 || r.height <= 1) continue; // not shown, or sr-only
      const style = getComputedStyle(target);
      if (style.visibility === 'hidden') continue;
      const inline =
        el.tagName === 'A' &&
        style.display === 'inline' &&
        [...(el.parentElement?.childNodes ?? [])].some(
          (n) => n.nodeType === Node.TEXT_NODE && (n.textContent ?? '').trim() !== '',
        );
      if (inline) continue;
      if (r.width < 44 || r.height < 44) {
        const name = (el.getAttribute('aria-label') ?? el.textContent ?? '').trim().slice(0, 40);
        out.push(
          `${el.tagName.toLowerCase()} "${name}" ${Math.round(r.width)}x${Math.round(r.height)}`,
        );
      }
    }
    return out;
  });

/** Tabs through the page: every stop is visible on screen and has a focus outline or ring. */
async function focusProblems(page: Page, stops = 25): Promise<string[]> {
  const out: string[] = [];
  await page.locator('body').click({ position: { x: 1, y: 1 } });
  for (let i = 0; i < stops; i++) {
    await page.keyboard.press('Tab');
    const problem = await page.evaluate(() => {
      const el = document.activeElement as HTMLElement | null;
      if (!el || el === document.body) return null;
      // A native date field: Chromium moves focus into the field's own parts and marks the part in
      // focus itself (the host then does not always report :focus to a script), so it is not read here.
      if (el instanceof HTMLInputElement && /^(date|datetime-local|time)$/.test(el.type))
        return null;
      const s = getComputedStyle(el);
      const ring =
        (s.outlineStyle !== 'none' && parseFloat(s.outlineWidth) >= 2) ||
        (s.boxShadow !== 'none' && s.boxShadow !== '');
      const r = el.getBoundingClientRect();
      const name = (el.getAttribute('aria-label') ?? el.textContent ?? '').trim().slice(0, 40);
      if (!ring) {
        const type = el.getAttribute('type') ?? '';
        return `no focus ring: ${el.tagName.toLowerCase()}${type ? `[${type}]` : ''} "${name}" (outline ${s.outlineStyle} ${s.outlineWidth}, focus ${el.matches(':focus')}, focus-visible ${el.matches(':focus-visible')}, in ${el.parentElement?.tagName ?? ''} ${el.closest('[role]')?.getAttribute('role') ?? ''})`;
      }
      if (r.width <= 1 && r.height <= 1) return `focus on a hidden element: "${name}"`;
      return null;
    });
    if (problem) out.push(problem);
  }
  return out;
}

const VIEWPORTS = [
  { name: '1440', width: 1440, height: 900 },
  { name: '768', width: 768, height: 1024 },
  { name: '390', width: 390, height: 844 },
] as const;

for (const viewport of VIEWPORTS) {
  test.describe(`at ${viewport.name} px`, () => {
    test.use({ viewport: { width: viewport.width, height: viewport.height } });

    test('every route: no sideways scroll, axe clean, 44 px targets, visible focus', async ({
      page,
    }) => {
      test.setTimeout(600_000);
      await asAdmin(page);
      for (const route of routes()) {
        await test.step(route.name, async () => {
          await openRoute(page, route.path, route.ready);
          expect
            .soft(await overflow(page), `${route.name}: sideways scroll`)
            .toBeLessThanOrEqual(0);
          const axe = await new AxeBuilder({ page }).analyze();
          expect
            .soft(
              axe.violations.map(
                (v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`,
              ),
              `${route.name}: axe`,
            )
            .toEqual([]);
          expect.soft(await smallTargets(page), `${route.name}: targets under 44 px`).toEqual([]);
          await shot(page, `${route.name}-${viewport.name}`);
          expect.soft(await focusProblems(page), `${route.name}: focus`).toEqual([]);
        });
      }
    });
  });
}

test.describe('dark theme at 1440 px', () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test('every route is axe clean in the dark theme', async ({ page }) => {
    test.setTimeout(600_000);
    await asAdmin(page);
    await page.addInitScript(() => localStorage.setItem('nexus.theme', 'dark'));
    for (const route of routes()) {
      await test.step(route.name, async () => {
        await openRoute(page, route.path, route.ready);
        await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
        const axe = await new AxeBuilder({ page }).analyze();
        expect
          .soft(
            axe.violations.map(
              (v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`,
            ),
            `${route.name}: axe (dark)`,
          )
          .toEqual([]);
      });
    }
  });
});

test.describe('phone tabs and freshness labels', () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test('the project and portfolio tabs switch with 44 px targets, and every freshness state reads the same', async ({
    page,
  }) => {
    await asAdmin(page);
    await openRoute(page, `/projects/${PROJECT_01}`, 'Sample project 01');
    for (const name of ['Map', 'List', 'Boxes'] as const) {
      const tab = page.getByRole('tab', { name });
      const box = (await tab.boundingBox())!;
      expect(box.height).toBeGreaterThanOrEqual(44);
      await tab.click();
      await expect(tab).toHaveAttribute('aria-selected', 'true');
      expect(await overflow(page)).toBeLessThanOrEqual(0);
      await shot(page, `project-390-tab-${name.toLowerCase()}`);
    }
    // The seed runs once for the whole file; refresh the fresh asset's packet so a long run still reads "Updated".
    await withDb((q) =>
      q(
        `UPDATE telemetry.latest_packet SET ts = now() - interval '20 seconds' WHERE asset_id = $1`,
        [longId],
      ),
    );
    await page.reload();
    await page.getByRole('tab', { name: 'List' }).click();
    const rows = page.getByRole('list', { name: 'Assets', exact: true }).getByRole('listitem');
    await page.getByRole('searchbox', { name: 'Search assets by name' }).fill('E2E S7');
    await expect(rows).toHaveCount(4);
    await expect(rows.filter({ hasText: 'E2E S7 stale DG' })).toContainText('Stale');
    // A reported 0 stays 0, the DATOMS status keeps its own label next to the freshness label.
    const silent = rows.filter({ hasText: 'E2E S7 silent DG' });
    await expect(silent).toContainText(OFFLINE);
    await expect(silent).toContainText('No data for 24 h');
    await expect(silent).toContainText('last data');
    await expect(rows.filter({ hasText: 'E2E S7 new DG' })).toContainText('No data yet');
    await expect(rows.filter({ hasText: 'E2E S7 Diesel' })).toContainText('Updated');

    await openRoute(page, '/', 'Portfolio');
    for (const name of ['Map', 'List'] as const) {
      const tab = page.getByRole('tab', { name });
      expect((await tab.boundingBox())!.height).toBeGreaterThanOrEqual(44);
      await tab.click();
      await expect(tab).toHaveAttribute('aria-selected', 'true');
      expect(await overflow(page)).toBeLessThanOrEqual(0);
    }
  });
});

test.describe('tablet landscape at 1024 px', () => {
  test.use({ viewport: { width: 1024, height: 768 } });

  test('every route keeps a long DATOMS name inside the page', async ({ page }) => {
    test.setTimeout(300_000);
    await asAdmin(page);
    for (const route of routes()) {
      await test.step(route.name, async () => {
        await openRoute(page, route.path, route.ready);
        expect.soft(await overflow(page), `${route.name}: sideways scroll`).toBeLessThanOrEqual(0);
        await shot(page, `${route.name}-1024`);
      });
    }
  });
});

/**
 * Labels (`dt`) whose words are broken inside a word because a value beside them took the width
 * ("Gen / erat / or"). Words over 24 characters (long DATOMS keys) may break; ordinary words must not.
 */
const brokenLabels = (page: Page) =>
  page.evaluate(() => {
    const out: string[] = [];
    const probe = document.createElement('span');
    probe.style.cssText =
      'position:absolute;left:-9999px;top:0;visibility:hidden;white-space:nowrap';
    document.body.append(probe);
    for (const dt of document.querySelectorAll<HTMLElement>('dt')) {
      const r = dt.getBoundingClientRect();
      if (r.width <= 1 || r.height <= 1) continue;
      const s = getComputedStyle(dt);
      probe.style.font = s.font;
      probe.style.letterSpacing = s.letterSpacing;
      probe.style.textTransform = s.textTransform;
      // An inline label ("Client: " in a sentence-like row) has no box of its own (clientWidth is 0): its
      // words wrap in the nearest ancestor that is not inline, so that box is the room they have.
      let box: HTMLElement = dt;
      while (getComputedStyle(box).display === 'inline' && box.parentElement) {
        box = box.parentElement;
      }
      const b = getComputedStyle(box);
      const room = box.clientWidth - parseFloat(b.paddingLeft) - parseFloat(b.paddingRight);
      for (const word of (dt.textContent ?? '').split(/\s+/)) {
        if (word === '' || word.length > 24) continue;
        probe.textContent = word;
        if (probe.getBoundingClientRect().width > room + 0.5) {
          out.push(
            `"${(dt.textContent ?? '').trim().slice(0, 40)}" is ${Math.round(room)} px wide`,
          );
          break;
        }
      }
    }
    probe.remove();
    return out;
  });

for (const viewport of [VIEWPORTS[2], VIEWPORTS[1]] as const) {
  test.describe(`QA: dark theme and card labels at ${viewport.name} px`, () => {
    test.use({ viewport: { width: viewport.width, height: viewport.height } });

    test('every route in the dark theme: no sideways scroll, axe clean', async ({ page }) => {
      test.setTimeout(600_000);
      await asAdmin(page);
      await page.addInitScript(() => localStorage.setItem('nexus.theme', 'dark'));
      for (const route of routes()) {
        await test.step(route.name, async () => {
          await openRoute(page, route.path, route.ready);
          await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
          expect
            .soft(await overflow(page), `${route.name}: sideways scroll (dark)`)
            .toBeLessThanOrEqual(0);
          const axe = await new AxeBuilder({ page }).analyze();
          expect
            .soft(
              axe.violations.map(
                (v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`,
              ),
              `${route.name}: axe (dark)`,
            )
            .toEqual([]);
        });
      }
    });

    test('card labels are never broken inside a word, whatever the freshness label beside them', async ({
      page,
    }) => {
      test.setTimeout(300_000);
      await asAdmin(page);
      const pages = ['project', 'equipment', 'energy', 'device-card', 'explorer'];
      for (const route of routes().filter((r) => pages.includes(r.name))) {
        await test.step(route.name, async () => {
          await openRoute(page, route.path, route.ready);
          expect
            .soft(await brokenLabels(page), `${route.name}: labels broken inside a word`)
            .toEqual([]);
          await shot(page, `qa-labels-${route.name}-${viewport.name}`);
        });
      }
    });
  });
}
