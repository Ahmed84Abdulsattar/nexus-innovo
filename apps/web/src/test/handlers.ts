import { http, HttpResponse } from 'msw';
import type { components } from '../api/schema';
import {
  SAMPLE_PROJECTS,
  SAMPLE_STATE_LABELS,
  summarize,
  type SampleProject,
} from './sampleProjects';
import { dataIssueHandlers, receivedHandlers } from './dataIssues';
import { energyHandlers } from './energy';
import { equipmentHandlers } from './equipment';
import { eventsHandlers } from './events';
import { explorerHandlers } from './explorer';
import { projectLiveHandlers } from './projectLive';

type ConfigBody = components['schemas']['ConfigResponseDto_Output'];

/**
 * Same shape and defaults as the API's GET /v1/config (apps/api/src/modules/config). The key is an
 * argument: the mocks never read one from the environment (S1-11), so in mock mode the map says
 * "Map key not configured". Use `pnpm dev:local` for the real key from the API.
 */
export function configBody(apiKey = ''): ConfigBody {
  return {
    arcgis: {
      apiKey,
      basemaps: {
        map2d: 'arcgis/light-gray',
        satellite: 'arcgis/imagery',
        scene3d: 'arcgis/imagery',
      },
      extent: { xmin: 51.0, ymin: 22.0, xmax: 57.0, ymax: 26.6 },
      initialView: { latitude: 24.4, longitude: 54.4, zoom: 7 },
      buildingShapes: { portfolioMinScale: 10000, portfolioMaxProjects: 4 },
    },
    enums: {
      projectStates: Object.entries(SAMPLE_STATE_LABELS).map(([key, label]) => ({ key, label })),
      displayStatuses: [],
    },
    featureFlags: { weather: false, manpower: false, materials: false, gallery: false },
  };
}

export const configHandler = (apiKey: () => string = () => '') =>
  http.get('*/v1/config', () => HttpResponse.json(configBody(apiKey())));

const compare = (key: 'name' | 'state' | 'updatedAt') => (a: SampleProject, b: SampleProject) => {
  // The sample data has no updatedAt; the name stands in for it.
  const field = key === 'updatedAt' ? 'name' : key;
  return a[field].localeCompare(b[field]) || a.id.localeCompare(b.id);
};

/**
 * GET /v1/projects as the API does it: filters `state`, `type`, `district`, `q`, a `sort`, and
 * keyset-style paging (`limit`, `cursor`; here the cursor is just the offset). Tests can read the
 * requests with `server.use` to assert the parameters.
 */
export const projectsHandler = (items: readonly SampleProject[] = SAMPLE_PROJECTS) =>
  http.get('*/v1/projects', ({ request }) => {
    const url = new URL(request.url);
    const q = url.searchParams.get('q')?.toLowerCase();
    const state = url.searchParams.get('state');
    const type = url.searchParams.get('type')?.toLowerCase();
    const district = url.searchParams.get('district');
    const sort = url.searchParams.get('sort') ?? 'name';
    const limit = Number(url.searchParams.get('limit') ?? 50);
    const offset = Number(url.searchParams.get('cursor') ?? 0);
    const key = sort.replace(/^-/, '') as 'name' | 'state' | 'updatedAt';
    const sorted = items
      .filter(
        (p) =>
          (!q || p.name.toLowerCase().includes(q) || (p.code ?? '').toLowerCase().includes(q)) &&
          (!state || p.state === state) &&
          (!type || p.type?.toLowerCase() === type) &&
          (!district || p.districtId === district),
      )
      .sort(compare(key));
    if (sort.startsWith('-')) sorted.reverse();
    const page = sorted.slice(offset, offset + limit);
    const next = offset + limit < sorted.length ? String(offset + limit) : null;
    return HttpResponse.json({ items: page, nextCursor: next });
  });

export const projectsSummaryHandler = (items: readonly SampleProject[] = SAMPLE_PROJECTS) =>
  http.get('*/v1/projects/summary', () => HttpResponse.json(summarize(items)));

export const handlers = [
  configHandler(),
  projectsSummaryHandler(),
  projectsHandler(),
  ...energyHandlers(),
  // Before the equipment fake: GET /v1/assets/{id}/events is the events fake's.
  ...eventsHandlers(),
  ...dataIssueHandlers(),
  ...receivedHandlers(),
  ...projectLiveHandlers(),
  // The equipment fake answers GET /v1/assets/{id} first; the explorer tests put theirs in front.
  ...equipmentHandlers(),
  ...explorerHandlers(),
];
