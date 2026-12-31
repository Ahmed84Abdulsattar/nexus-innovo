import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';

/*
 * UI-01 motion, with motion on (the other suites run with reduced motion, so axe never measures text mid-fade).
 * The page records what it animates through the Web Animations API.
 */

type Recorded = { properties: string[]; first: Record<string, string> };

async function record(page: Page) {
  await page.addInitScript(() => {
    const seen: { properties: string[]; first: Record<string, string> }[] = [];
    (window as unknown as { __animations: typeof seen }).__animations = seen;
    const original = Element.prototype.animate;
    Element.prototype.animate = function (this: Element, frames, options) {
      const list = (Array.isArray(frames) ? frames : []) as Record<string, string>[];
      seen.push({
        properties: [...new Set(list.flatMap((f) => Object.keys(f)))].filter(
          (k) => k !== 'offset' && k !== 'easing',
        ),
        first: list[0] ?? {},
      });
      return original.call(this, frames, options);
    };
  });
}

const animations = (page: Page) =>
  page.evaluate(() => (window as unknown as { __animations: Recorded[] }).__animations);
/** Waits for every animation that ends (a spinner or a skeleton sheen loops, so it is left out). */
const settle = (page: Page) =>
  page.evaluate(() =>
    Promise.all(
      document
        .getAnimations()
        .filter((a) => a.effect?.getTiming().iterations !== Infinity)
        .map((a) => a.finished.catch(() => null)),
    ),
  );

test.describe('motion on', () => {
  test.use({ reducedMotion: 'no-preference', viewport: { width: 1440, height: 900 } });

  test('dark from the first paint, pages rise in, Back reverses, transform and opacity only', async ({
    page,
  }) => {
    await record(page);
    const response = await page.goto('/dev/components');
    // The served page already says dark, before any script runs: no flash of the light theme.
    expect(await response?.text()).toContain('data-theme="dark"');
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    await expect(page.getByRole('heading', { name: 'Components' })).toBeVisible();

    await page.evaluate(
      () => ((window as unknown as { __animations: Recorded[] }).__animations.length = 0),
    );
    await page.getByRole('link', { name: 'Portfolio' }).first().click();
    await expect(page).toHaveURL(/\/$/);
    await expect.poll(async () => (await animations(page)).length).toBeGreaterThan(0);
    const forward = await animations(page);
    for (const a of forward)
      expect(['opacity', 'transform']).toEqual(expect.arrayContaining(a.properties));
    expect(forward.some((a) => a.first['transform'] === 'translateY(10px)')).toBe(true);

    await settle(page);
    const results = await new AxeBuilder({ page }).analyze();
    expect(results.violations.map((v) => v.id)).toEqual([]);

    await page.evaluate(
      () => ((window as unknown as { __animations: Recorded[] }).__animations.length = 0),
    );
    await page.goBack();
    await expect(page.getByRole('heading', { name: 'Components' })).toBeVisible();
    await expect.poll(async () => (await animations(page)).length).toBeGreaterThan(0);
    expect((await animations(page)).some((a) => a.first['transform'] === 'translateY(-10px)')).toBe(
      true,
    );
  });
});

test.describe('reduced motion', () => {
  test.use({ reducedMotion: 'reduce', viewport: { width: 1440, height: 900 } });

  test('a page change moves nothing', async ({ page }) => {
    await record(page);
    await page.goto('/dev/components');
    await expect(page.getByRole('heading', { name: 'Components' })).toBeVisible();
    await page.getByRole('link', { name: 'Portfolio' }).first().click();
    await expect(page).toHaveURL(/\/$/);
    await page.waitForTimeout(600);
    const moved = (await animations(page)).filter((a) => a.properties.includes('transform'));
    expect(moved).toEqual([]);
  });
});
