import type { Page } from '@playwright/test';
import { configBody } from '../src/test/handlers';
import { mockAssets, mockEnergySummary, mockEquipmentSummary } from '../src/test/projectLive';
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

/**
 * Answers the project page calls from the browser side with a map key (same reason as above): the
 * config, the project, its equipment and energy boxes and its assets. The assets carry positions
 * near the project, so the map shows pins (`mockAssets`: 7 assets, 6 with a position).
 */
export async function mockProjectApi(page: Page, apiKey: string, projectId: string): Promise<void> {
  const project = SAMPLE_PROJECTS.find((p) => p.id === projectId)!;
  await page.route('**/v1/config', (route) => route.fulfill({ json: configBody(apiKey) }));
  await page.route(`**/v1/projects/${projectId}`, (route) =>
    route.fulfill({
      json: {
        ...project,
        address: null,
        timezone: 'Asia/Dubai',
        boundary: null,
        clientName: null,
        consultantName: null,
        managerName: null,
        updatedAt: new Date().toISOString(),
      },
    }),
  );
  await page.route(`**/v1/projects/${projectId}/equipment/summary`, (route) =>
    route.fulfill({ json: mockEquipmentSummary(projectId) }),
  );
  await page.route(`**/v1/projects/${projectId}/energy/summary`, (route) =>
    route.fulfill({ json: mockEnergySummary(projectId) }),
  );
  await page.route(new RegExp(`/v1/projects/${projectId}/assets(\\?.*)?$`), (route) =>
    route.fulfill({ json: { items: mockAssets(projectId), nextCursor: null } }),
  );
}
