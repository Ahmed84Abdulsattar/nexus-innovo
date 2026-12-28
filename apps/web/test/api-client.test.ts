import { http, HttpResponse } from 'msw';
import { afterEach, describe, expect, it } from 'vitest';
import { fetchConfig, fetchProject, fetchProjects, fetchProjectsSummary } from '../src/api/queries';
import { configBody } from '../src/test/handlers';
import { SAMPLE_PROJECTS, summarize } from '../src/test/sampleProjects';
import { server } from '../src/test/server';
import {
  ApiError,
  createApiClient,
  resolveApiBase,
  setAccessTokenProvider,
  shouldSendToken,
} from '../src/api/client';

const json = (body: unknown, status: number, type = 'application/json') =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': type } });

function recorder(response: () => Response = () => json({ status: 'ok' }, 200)) {
  const seen: Request[] = [];
  const fetcher = (input: RequestInfo | URL) => {
    seen.push(input as Request);
    return Promise.resolve(response());
  };
  return { seen, fetcher: fetcher as typeof fetch };
}

afterEach(() => setAccessTokenProvider(() => Promise.resolve(undefined)));

it('sends the bearer token to the API origin under /v1', async () => {
  const { seen, fetcher } = recorder();
  const client = createApiClient({
    baseUrl: 'http://api.test/v1',
    apiOrigin: 'http://api.test',
    fetch: fetcher,
  });
  setAccessTokenProvider(() => Promise.resolve('tok'));
  const { data } = await client.GET('/health/live');
  expect(data).toEqual({ status: 'ok' });
  expect(seen[0]?.url).toBe('http://api.test/v1/health/live');
  // Under /v1 on the API origin: the token is sent. (The typed path is reused only as a stand-in.)
  expect(seen[0]?.headers.get('authorization')).toBe('Bearer tok');
});

it('sends no token to /health/live, even on the API origin', async () => {
  const { seen, fetcher } = recorder();
  const client = createApiClient({
    baseUrl: 'http://api.test',
    apiOrigin: 'http://api.test',
    fetch: fetcher,
  });
  setAccessTokenProvider(() => Promise.resolve('tok'));
  await client.GET('/health/live');
  expect(seen[0]?.url).toBe('http://api.test/health/live');
  expect(seen[0]?.headers.get('authorization')).toBeNull();
});

it('decides per request: API origin yes, other origin no, /health no', () => {
  const api = 'http://api.test';
  expect(shouldSendToken('http://api.test/v1/projects', api)).toBe(true);
  expect(shouldSendToken('http://api.test/health/live', api)).toBe(false);
  expect(shouldSendToken('http://api.test/health', api)).toBe(false);
  expect(shouldSendToken('http://api.test/healthy', api)).toBe(true);
  expect(shouldSendToken('http://evil.test/v1/projects', api)).toBe(false);
  expect(shouldSendToken('https://api.test/v1/projects', api)).toBe(false);
  expect(shouldSendToken('http://api.test:8080/v1/projects', api)).toBe(false);
});

it('does not send the token to a client built for another origin', async () => {
  const { seen, fetcher } = recorder();
  const client = createApiClient({
    baseUrl: 'http://other.test/v1',
    apiOrigin: 'http://api.test',
    fetch: fetcher,
  });
  setAccessTokenProvider(() => Promise.resolve('tok'));
  await client.GET('/health/live');
  expect(seen[0]?.url).toBe('http://other.test/v1/health/live');
  expect(seen[0]?.headers.get('authorization')).toBeNull();
});

it('resolves the API origin: a trailing /v1 is ignored, a relative value uses the page origin', () => {
  expect(resolveApiBase('/v1', true, 'https://app.test').href).toBe('https://app.test/');
  expect(resolveApiBase('http://api.test/v1', false).href).toBe('http://api.test/');
  expect(resolveApiBase('http://api.test', false).href).toBe('http://api.test/');
  expect(resolveApiBase('https://api.test/v1', true, 'https://app.test').origin).toBe(
    'https://api.test',
  );
  expect(() => resolveApiBase(undefined, true, 'https://app.test')).toThrow(/VITE_API_BASE_URL/);
  expect(resolveApiBase(undefined, false, 'http://localhost:5173').href).toBe(
    'http://localhost:5173/',
  );
});

it('throws ApiError carrying the problem+json body on a non-2xx response', async () => {
  const problem = { type: 'about:blank', title: 'Not Found', status: 404, detail: 'Nope.' };
  const { fetcher } = recorder(() => json(problem, 404, 'application/problem+json'));
  const client = createApiClient({ baseUrl: 'http://api.test/v1', fetch: fetcher });
  const error = await client.GET('/health/live').catch((e: unknown) => e);
  expect(error).toBeInstanceOf(ApiError);
  expect((error as ApiError).status).toBe(404);
  expect((error as ApiError).problem).toEqual(problem);
});

describe('the app-wide client uses the generated /v1 paths exactly once (S1-11)', () => {
  it.each(['http://localhost:3999', 'http://localhost:3999/v1'])(
    'requests /v1/config, never /v1/v1/config, when VITE_API_BASE_URL is %s',
    async (configured) => {
      const seen: string[] = [];
      const client = createApiClient({
        baseUrl: resolveApiBase(configured, false).origin,
        fetch: ((input: Request) => {
          seen.push(input.url);
          return Promise.resolve(json({}, 200));
        }) as typeof fetch,
      });
      await client.GET('/v1/config');
      await client.GET('/v1/projects/{projectId}', { params: { path: { projectId: 'p1' } } });
      await client.GET('/health/live');
      expect(seen).toEqual([
        'http://localhost:3999/v1/config',
        'http://localhost:3999/v1/projects/p1',
        'http://localhost:3999/health/live',
      ]);
    },
  );
});

it('the query functions call the generated paths through the typed client and carry the token', async () => {
  setAccessTokenProvider(() => Promise.resolve('tok'));
  const seen: { path: string; auth: string | null }[] = [];
  const note = (request: Request) =>
    seen.push({ path: new URL(request.url).pathname, auth: request.headers.get('authorization') });
  const first = SAMPLE_PROJECTS[0]!;
  server.use(
    http.get('*/v1/config', ({ request }) => (note(request), HttpResponse.json(configBody('')))),
    http.get(
      '*/v1/projects/summary',
      ({ request }) => (note(request), HttpResponse.json(summarize(SAMPLE_PROJECTS))),
    ),
    http.get(
      '*/v1/projects/:id',
      ({ request }) => (
        note(request),
        HttpResponse.json({
          ...first,
          address: null,
          timezone: 'Asia/Dubai',
          boundary: null,
          clientName: null,
          consultantName: null,
          managerName: null,
          updatedAt: '2026-11-01T00:00:00.000Z',
        })
      ),
    ),
    http.get(
      '*/v1/projects',
      ({ request }) => (note(request), HttpResponse.json({ items: [first], nextCursor: null })),
    ),
  );
  await fetchConfig();
  await fetchProjects();
  await fetchProjectsSummary();
  await fetchProject(first.id);
  expect(seen.map((s) => s.path)).toEqual([
    '/v1/config',
    '/v1/projects',
    '/v1/projects/summary',
    '/v1/projects/' + first.id,
  ]);
  expect(seen.every((s) => s.auth === 'Bearer tok')).toBe(true);
});

// P2-48a: the API always sends arcgis.buildingShapes, but the web app reads it as optional (an API from before
// P2-48a, or a tab that outlived a release). Missing means no building shapes on the portfolio map.
describe('GET /v1/config: arcgis.buildingShapes', () => {
  const answer = (arcgis: Record<string, unknown>) =>
    server.use(http.get('*/v1/config', () => HttpResponse.json({ ...configBody(), arcgis })));

  it('gives the two numbers the API sends', async () => {
    const config = await fetchConfig();
    expect(config.arcgis.buildingShapes).toEqual({
      portfolioMinScale: 10000,
      portfolioMaxProjects: 4,
    });
  });

  it('reads an answer without it: the rest is there, and no number is made up', async () => {
    const phase1: Record<string, unknown> = { ...configBody().arcgis };
    delete phase1['buildingShapes'];
    answer(phase1);
    const config = await fetchConfig();
    expect(config.arcgis.buildingShapes).toBeUndefined();
    expect('buildingShapes' in config.arcgis).toBe(false);
    expect(config.arcgis.basemaps.map2d).toBe('arcgis/light-gray');
    expect(config.enums.projectStates.length).toBeGreaterThan(0);
  });

  it('refuses one that is there and wrong: an error, not a guess', async () => {
    answer({
      ...configBody().arcgis,
      buildingShapes: { portfolioMinScale: 10, portfolioMaxProjects: 4 },
    });
    await expect(fetchConfig()).rejects.toThrow();
    answer({ ...configBody().arcgis, buildingShapes: { portfolioMinScale: 10000 } });
    await expect(fetchConfig()).rejects.toThrow();
  });
});
