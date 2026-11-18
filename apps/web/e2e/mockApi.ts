import type { Page } from '@playwright/test';
import { configBody } from '../src/test/handlers';
import { SAMPLE_PROJECTS, summarize } from '../src/test/sampleProjects';

/**
 * Answers the three portfolio calls from the browser side with a map key, for the real-map specs.
 * The dev mocks never hold a key (S1-11), and Playwright does not see requests the MSW service worker
 * answers, so the specs that use this one set `serviceWorkers: 'block'`. Never log or trace the key.
 */
export async function mockPortfolioApi(page: Page, apiKey: string): Promise<void> {
  await page.route('**/v1/config', (route) => route.fulfill({ json: configBody(apiKey) }));
  await page.route('**/v1/projects/summary', (route) =>
    route.fulfill({ json: summarize(SAMPLE_PROJECTS) }),
  );
  await page.route(/\/v1\/projects(\?.*)?$/, (route) =>
    route.fulfill({ json: { items: SAMPLE_PROJECTS, nextCursor: null } }),
  );
}
