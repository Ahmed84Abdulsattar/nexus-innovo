import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { mockDeviceCard } from '../src/test/equipment';
import { configBody } from '../src/test/handlers';
import { mockAssets, mockEnergySummary, mockEquipmentSummary } from '../src/test/projectLive';
import { SAMPLE_PROJECTS, summarize } from '../src/test/sampleProjects';

// QA of WEB-GAPS-1216 in a real browser: what screen-gaps.spec.ts does not cover. Hostile names and values,
// scroll positions through a refresh, and everything by keyboard only. The API is page.route.
test.describe.configure({ timeout: 180_000 });
test.use({ serviceWorkers: 'block' });

const PROJECT = SAMPLE_PROJECTS[0]!;
const CRANE = mockAssets(PROJECT.id).find((a) => a.name === 'Tower crane TC-01')!;
const KEYS = [
  'portfolio.read',
  'project.read',
  'asset.read',
  'admin.users.manage',
  'admin.projects.manage',
  'admin.integrations',
];
const LONG = 'Client'.repeat(40);
const RTL = 'شركة الخليج للإنشاءات والمقاولات العامة ذ.م.م';
const HTML = '<b>Person</b> & <script>alert(1)</script>';

async function open(page: Page, path: string) {
  const state = { value: 11, asked: [] as string[] };
  await page.route('**/v1/**', async (route) => {
    const url = new URL(route.request().url());
    const at = url.pathname;
    const json = (body: unknown, status = 200) => route.fulfill({ status, json: body });
    if (at === '/v1/dev/token') {
      return json({
        tokenType: 'Bearer',
        accessToken: 'mock',
        expiresIn: 3600,
        user: { key: 'admin', name: 'Demo Admin' },
      });
    }
    if (at === '/v1/me') {
      if (!route.request().headers()['authorization']) return json({ title: 'Unauthorized' }, 401);
      return json({
        id: 'f1000000-0000-4000-8000-000000000001',
        name: 'Demo Admin',
        email: null,
        roles: ['admin'],
        permissions: KEYS,
        projectScope: { all: true, projectIds: [] },
      });
    }
    state.asked.push(`${at}${url.search}`);
    if (at === '/v1/config') return json(configBody(''));
    if (at === '/v1/projects/summary') return json(summarize(SAMPLE_PROJECTS));
    if (at === '/v1/projects') return json({ items: SAMPLE_PROJECTS, nextCursor: null });
    const base = `/v1/projects/${PROJECT.id}`;
    const found = mockAssets(PROJECT.id).find((a) => at === `/v1/assets/${a.id}`);
    if (found) {
      const card = mockDeviceCard(PROJECT.id, found);
      const first = card.latest.values[0]!;
      card.latest.values = [
        { ...first, key: 'probe', displayName: 'Probe load', unit: 'kW', value: state.value },
        { ...first, key: 'x'.repeat(200), displayName: null, value: 'y'.repeat(300) },
        { ...first, key: 'rtl', displayName: 'الوقود', value: HTML },
        ...Array.from({ length: 50 }, (_, i) => ({ ...first, key: `k_${i}`, displayName: null })),
      ];
      return json(card);
    }
    if (at === `${base}/equipment/summary`) return json(mockEquipmentSummary(PROJECT.id));
    if (at === `${base}/energy/summary`) return json(mockEnergySummary(PROJECT.id));
    if (at === `${base}/assets`) return json({ items: mockAssets(PROJECT.id), nextCursor: null });
    if (at === base) {
      return json({
        ...PROJECT,
        address: null,
        timezone: 'Asia/Dubai',
        boundary: null,
        clientName: LONG,
        consultantName: RTL,
        managerName: HTML,
        updatedAt: new Date().toISOString(),
      });
    }
    return json({ title: 'Not Found', status: 404 }, 404);
  });
  await page.goto('/');
  await page.getByRole('banner').getByRole('button', { name: 'User menu' }).click();
  await page.getByRole('menuitem', { name: 'Sign in as Admin' }).click();
  await expect(page.getByRole('navigation', { name: 'Main' })).toBeVisible({ timeout: 60_000 });
  await page.goto(path);
  return state;
}

const sideways = (page: Page) =>
  page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
async function axeBothThemes(page: Page, root: string) {
  for (const theme of ['light', 'dark']) {
    await page.evaluate((t) => (document.documentElement.dataset['theme'] = t), theme);
    const { violations } = await new AxeBuilder({ page }).include(root).analyze();
    expect(violations.map((v) => `${theme} ${v.id}: ${v.nodes[0]?.html ?? ''}`)).toEqual([]);
  }
}

for (const [width, height] of [
  [1440, 900],
  [390, 844],
] as const) {
  const phone = width < 768;
  test.describe(`at ${width} px`, () => {
    test.use({ viewport: { width, height } });

    test('people line: long, right-to-left and HTML-like names fit and stay text', async ({
      page,
    }) => {
      await open(page, `/projects/${PROJECT.id}`);
      const people = page.getByLabel('Project people');
      await expect(people).toContainText(LONG, { timeout: 60_000 });
      await expect(people).toContainText(`Consultant: ${RTL}`);
      await expect(people).toContainText(`Project manager: ${HTML}`);
      expect(await sideways(page)).toBeLessThanOrEqual(0);
      const box = (await people.boundingBox())!;
      for (const name of await people.locator('bdi').all()) {
        const b = (await name.boundingBox())!;
        expect(b.x).toBeGreaterThanOrEqual(box.x - 1);
        expect(b.x + b.width).toBeLessThanOrEqual(box.x + box.width + 1);
      }
      await axeBothThemes(page, '[aria-label="Project people"]');
      await page.screenshot({ path: `e2e-nav/results/qa-gaps-people-${width}.png` });
    });

    // TEMPORARY (P1-FLAKE-NAV experiment): the two moments it failed in CI, second by second.
    const moments = [
      ...Array.from({ length: 8 }, (_, i) => Date.parse('2026-12-28T10:22:31Z') + i * 1000),
      ...Array.from({ length: 8 }, (_, i) => Date.parse('2026-12-28T10:32:38Z') + i * 1000),
    ];
    for (const moment of moments)
      test(`side panel: hostile values fit, and a refresh keeps the scroll position ${new Date(moment).toISOString()}`, async ({
        page,
      }) => {
        Date.now = () => moment;
        await page.clock.install({ time: moment });
        const state = await open(page, `/projects/${PROJECT.id}?asset=${CRANE.id}`);
        const root = phone
          ? page.getByRole('dialog', { name: CRANE.name })
          : page.getByRole('region', { name: 'Selected asset' });
        await expect(root.getByText('11 kW')).toBeVisible({ timeout: 60_000 });
        expect(await sideways(page)).toBeLessThanOrEqual(0);
        // Each element whose content is wider than its box, described, so a failure says which one and why:
        // where it is, its text, both widths, its font, and whether fonts or animations were still on their way.
        // A shown element with text and no width at all counts too: a name squeezed to 0 px by a long value
        // passed here, and failed only at the minutes whose time text left it 1 to 3 px (P1-FLAKE-NAV).
        const spill = await root.locator('dl, dt, dd').evaluateAll((all) => {
          const path = (el: Element) => {
            const parts: string[] = [];
            for (let at: Element | null = el; at && parts.length < 4; at = at.parentElement) {
              const index = at.parentElement ? [...at.parentElement.children].indexOf(at) + 1 : 1;
              parts.unshift(`${at.tagName.toLowerCase()}:nth-child(${index})`);
            }
            return parts.join(' > ');
          };
          const fonts = [...document.fonts].map(
            (face) =>
              `${face.family} ${face.weight} ${face.unicodeRange.slice(0, 14)} ${face.status}`,
          );
          return all
            .filter((el) => {
              if (el.getClientRects().length === 0) return false;
              if (el.clientWidth === 0) return (el.textContent ?? '').trim() !== '';
              return el.scrollWidth > el.clientWidth + 1;
            })
            .map((el) => ({
              selector: path(el),
              text: (el.textContent ?? '').slice(0, 80),
              scrollWidth: el.scrollWidth,
              clientWidth: el.clientWidth,
              boxWidth: el.getBoundingClientRect().width,
              children: [...el.children].map(
                (c) => `${c.tagName.toLowerCase()} ${c.getBoundingClientRect().width}`,
              ),
              font: getComputedStyle(el).fontFamily.slice(0, 40),
              fontsStatus: document.fonts.status,
              fontsInUse: fonts.filter((line) => !line.endsWith(' unloaded')),
              animations: document
                .getAnimations()
                .map((an) => `${an.playState} ${(an as CSSAnimation).animationName ?? ''}`),
            }));
        });
        expect(spill).toEqual([]);
        await root.getByText('k_49').scrollIntoViewIfNeeded();
        // Every scrolled element, so the panel's own box on a wide screen and the sheet on a phone.
        const scrolls = () =>
          page.evaluate(() =>
            [...document.querySelectorAll('*')]
              .filter((e) => e.scrollTop > 0)
              .map((e) => e.scrollTop),
          );
        const before = await scrolls();
        expect(before.length).toBeGreaterThan(0);
        state.value = 22;
        await page.clock.fastForward(60_000);
        await expect(root.getByText('22 kW')).toBeAttached();
        expect(await scrolls()).toEqual(before);
        await axeBothThemes(page, phone ? '[role="dialog"]' : '[aria-label="Selected asset"]');
        await page.screenshot({ path: `e2e-nav/results/qa-gaps-panel-${width}.png` });
      });

    test('keyboard only: search from the admin page, then Back; open an admin screen', async ({
      page,
    }) => {
      const state = await open(page, '/admin');
      await expect(page.getByRole('list', { name: 'Admin screens' })).toBeVisible({
        timeout: 60_000,
      });
      await axeBothThemes(page, 'body');
      const header = page.getByRole('banner');
      const target = phone
        ? header.getByRole('button', { name: 'Search projects' })
        : header.getByRole('searchbox', { name: 'Search projects' });
      for (let i = 0; i < 6; i += 1) {
        await page.keyboard.press('Tab');
        if (await target.evaluate((el) => el === document.activeElement)) break;
      }
      await expect(target).toBeFocused();
      if (phone) await page.keyboard.press('Enter');
      await page.keyboard.insertText('برج & #1');
      await page.keyboard.press('Enter');
      await expect.poll(() => new URL(page.url()).searchParams.get('q')).toBe('برج & #1');
      await expect
        .poll(() =>
          state.asked.some((p) => new URLSearchParams(p.split('?')[1]).get('q') === 'برج & #1'),
        )
        .toBe(true);
      expect(await sideways(page)).toBeLessThanOrEqual(0);
      await page.goBack();
      await expect(page).toHaveURL(/\/admin$/);
      const users = page.getByRole('list', { name: 'Admin screens' }).getByRole('link').first();
      for (let i = 0; i < 25; i += 1) {
        if (await users.evaluate((el) => el === document.activeElement)) break;
        await page.keyboard.press('Tab');
      }
      await expect(users).toBeFocused();
      const ring = await users.evaluate((el) => getComputedStyle(el).outlineStyle);
      expect(ring).not.toBe('none');
      await page.keyboard.press('Enter');
      await expect(page).toHaveURL(/\/admin\/users$/);
    });
  });
}
