import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { SAMPLE_PROJECTS } from '../src/test/sampleProjects';
import { axeSummary } from './axe-summary';
import { mockPortfolioApi, mockProjectApi } from './mockApi';
import { settle, textLeftAtZeroOpacity } from './settle';

/*
 * UI-01 motion, with motion on (the other suites run with reduced motion, so axe never measures text mid-fade).
 * The page records what it animates through the Web Animations API.
 */

const PROJECT = SAMPLE_PROJECTS[0]!.id;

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
    expect(axeSummary(results)).toEqual([]);
    expect(await textLeftAtZeroOpacity(page)).toEqual([]);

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

test.describe('motion on, project page on a phone', () => {
  test.use({ reducedMotion: 'no-preference', viewport: { width: 390, height: 844 } });

  test('project page with motion on: the side panel, Back, axe after it settles, nothing left at opacity 0', async ({
    page,
  }) => {
    await mockPortfolioApi(page, '');
    await mockProjectApi(page, '', PROJECT);
    await page.goto(`/projects/${PROJECT}`);
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible({ timeout: 60_000 });
    await settle(page);
    expect(await textLeftAtZeroOpacity(page)).toEqual([]);

    // The asset panel is a side panel (a dialog) on a phone: it slides in, then axe.
    await page.getByRole('tab', { name: 'List' }).click();
    await page.getByRole('list', { name: 'Assets' }).getByRole('button').first().click();
    const panel = page.getByRole('dialog');
    await expect(panel).toBeVisible();
    await settle(page);
    expect(axeSummary(await new AxeBuilder({ page }).analyze())).toEqual([]);
    expect(await textLeftAtZeroOpacity(page)).toEqual([]);
    await page.keyboard.press('Escape');
    await expect(panel).toHaveCount(0);

    // Away and Back: the page settles from above, and nothing is left faded.
    await page.getByRole('link', { name: 'Portfolio' }).first().click();
    await expect(page.getByRole('heading', { level: 1, name: 'Portfolio' })).toBeVisible();
    await page.goBack();
    await expect(page.getByRole('tab', { name: 'List' })).toBeVisible();
    await settle(page);
    expect(axeSummary(await new AxeBuilder({ page }).analyze())).toEqual([]);
    expect(await textLeftAtZeroOpacity(page)).toEqual([]);
  });
});

test('a busy button keeps its width: nothing next to it moves when the work starts and ends', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/dev/components');
  // The label changes (Saving…, Saved), so hold the element itself, not a locator by name.
  const located = page.getByRole('button', { name: 'Save (succeeds)' });
  await expect(located).toBeVisible();
  const button = (await located.elementHandle())!;
  const before = (await button.boundingBox())!;
  await button.click();
  await expect.poll(() => button.getAttribute('aria-busy')).toBe('true');
  const busy = (await button.boundingBox())!;
  await expect.poll(() => button.textContent(), { timeout: 5000 }).toContain('Saved');
  const success = (await button.boundingBox())!;
  for (const box of [busy, success]) {
    expect(box.width).toBeCloseTo(before.width, 0);
    expect(box.x).toBeCloseTo(before.x, 0);
  }
});
