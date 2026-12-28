import { expect, test, type Page } from '@playwright/test';
import { SAMPLE_PROJECTS } from '../src/test/sampleProjects';
import { mockPortfolioApi, mockProjectApi } from './mockApi';

/**
 * QA S4-06 (ADR 0017) in a real browser, at 390 px and 1440 px, with the API answered by
 * `page.route` (no map key, so no ArcGIS) and a fake clock: each refreshed read is asked once a
 * minute, nothing while the tab is hidden, and the layout does not overflow after a refresh.
 */
test.use({ serviceWorkers: 'block' });

const PROJECT = SAMPLE_PROJECTS[0]!.id;

function countGets(page: Page) {
  const seen: string[] = [];
  page.on('request', (request) => {
    if (request.method() === 'GET' && request.url().includes('/v1/')) {
      seen.push(new URL(request.url()).pathname);
    }
  });
  const finished: string[] = [];
  page.on('requestfinished', (request) => {
    if (request.method() === 'GET' && request.url().includes('/v1/')) {
      finished.push(new URL(request.url()).pathname);
    }
  });
  return {
    count: (path: string) => seen.filter((p) => p === path).length,
    all: seen,
    /**
     * Waits until `times` reads of each path have been answered. Do this before every move of the clock: a tick
     * that comes while the read before it is still on its way asks nothing (TanStack Query joins the two), and
     * the answer then starts the minute again, so the read the test waits for is never sent. A real minute is far
     * longer than an answer; the fake one is not, on a slow machine (seen in CI).
     */
    answered: async (times: number, ...paths: string[]) => {
      for (const path of paths) {
        await expect.poll(() => finished.filter((p) => p === path).length).toBe(times);
      }
    },
  };
}

/** The browser's own Page Visibility API is driven by the window; fake a hidden tab instead. */
const setHidden = (page: Page, hidden: boolean) =>
  page.evaluate((h) => {
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => (h ? 'hidden' : 'visible'),
    });
    document.dispatchEvent(new Event('visibilitychange'));
  }, hidden);

const overflow = (page: Page) =>
  page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);

for (const [width, height] of [
  [390, 844],
  [1440, 900],
] as const) {
  test(`project page refreshes once a minute and stops while hidden (${width}px)`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height });
    await page.clock.install();
    await mockProjectApi(page, '', PROJECT);
    const gets = countGets(page);
    await page.goto(`/projects/${PROJECT}`);
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible({ timeout: 60_000 });
    const base = `/v1/projects/${PROJECT}`;
    await expect.poll(() => gets.count(`${base}/assets`)).toBe(1);
    await expect.poll(() => gets.count(`${base}/equipment/summary`)).toBe(1);
    await expect.poll(() => gets.count(`${base}/energy/summary`)).toBe(1);
    const reads = [`${base}/assets`, `${base}/equipment/summary`, `${base}/energy/summary`, base];
    await gets.answered(1, ...reads);

    await page.clock.fastForward(60_000);
    await expect.poll(() => gets.count(`${base}/assets`)).toBe(2);
    await expect.poll(() => gets.count(`${base}/equipment/summary`)).toBe(2);
    await expect.poll(() => gets.count(`${base}/energy/summary`)).toBe(2);
    // The header's project read refreshes with the rest (QA finding 5).
    await expect.poll(() => gets.count(base)).toBe(2);
    await gets.answered(2, ...reads);
    expect(await overflow(page)).toBeLessThanOrEqual(0);
    await page.screenshot({ path: `e2e/results/qa-s4-06-project-${width}.png`, fullPage: true });

    await setHidden(page, true);
    const hidden = gets.all.length;
    await page.clock.fastForward(3 * 60_000);
    // Give any (wrong) request time to show up before checking that none did.
    await page.waitForTimeout(500);
    expect(gets.all.slice(hidden)).toEqual([]);

    await setHidden(page, false);
    await page.clock.fastForward(60_000);
    await expect.poll(() => gets.count(`${base}/assets`)).toBe(3);
    // No burst for the 3 missed minutes.
    await page.waitForTimeout(500);
    expect(gets.count(`${base}/assets`)).toBe(3);
  });

  test(`portfolio refreshes once a minute without overflow (${width}px)`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await page.clock.install();
    await mockPortfolioApi(page, '');
    const gets = countGets(page);
    await page.goto('/');
    await expect(page.getByRole('heading', { level: 1, name: 'Portfolio' })).toBeVisible({
      timeout: 60_000,
    });
    await expect.poll(() => gets.count('/v1/projects')).toBe(1);
    await expect.poll(() => gets.count('/v1/projects/summary')).toBe(1);
    await gets.answered(1, '/v1/projects', '/v1/projects/summary');
    // fastForward fires a due timer at most once, so one minute per call.
    await page.clock.fastForward(60_000);
    await expect.poll(() => gets.count('/v1/projects')).toBe(2);
    await gets.answered(2, '/v1/projects', '/v1/projects/summary');
    await page.clock.fastForward(60_000);
    await expect.poll(() => gets.count('/v1/projects')).toBe(3);
    await expect.poll(() => gets.count('/v1/projects/summary')).toBe(3);
    expect(await overflow(page)).toBeLessThanOrEqual(0);
    await page.screenshot({ path: `e2e/results/qa-s4-06-portfolio-${width}.png`, fullPage: true });
  });
}

// FINDING R3 (medium, WCAG 2.4.3), re-check of 7319cfe, fixed: the note's button is never
// disabled (Chromium drops focus from a disabled button to <body>); while an automatic refresh
// runs it is aria-disabled and ignores clicks, so a keyboard user resting on it keeps focus.
test('focus on "Try again" survives the next automatic refresh (1440px)', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.clock.install();
  await mockProjectApi(page, '', PROJECT);
  await page.goto(`/projects/${PROJECT}`);
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible({ timeout: 60_000 });
  const box = page.getByRole('region', { name: 'Equipment' });
  await expect(box).toContainText('Newest data');
  const url = `**/v1/projects/${PROJECT}/equipment/summary`;
  await page.unroute(url);
  await page.route(url, (route) =>
    route.fulfill({ status: 500, json: { title: 'Server error', status: 500 } }),
  );
  await page.clock.runFor(60_000 + 15_000);
  const retry = box.getByRole('button', { name: 'Try again' });
  await retry.focus();
  await expect(retry).toBeFocused();
  await page.clock.runFor(60_000);
  const inBox = await box.evaluate((el) => el.contains(document.activeElement));
  expect(inBox).toBe(true);
  await expect(retry).toBeFocused();
  await expect(retry).toHaveAccessibleName('Try again: Equipment');
});
