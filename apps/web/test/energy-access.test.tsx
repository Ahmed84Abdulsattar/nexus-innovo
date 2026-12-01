import { QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { RouterProvider } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PermissionKey } from '@nexus/shared';
import { MAX_AUTO_PAGES, nextCursor, stoppedEarly } from '../src/api/queries';
import { server } from '../src/test/server';
import { energyPath, MIXED, project, renderEnergy, serveEnergyData } from './energy-helpers';

// Access and load rules of the energy page (S5-06 security review): the route guard needs both
// project.read and asset.read; access revoked while the page is open; polling ends with the page; the
// self-loading lists stop at a page cap or a repeated cursor.

// jsdom has no canvas: the chart module is a no-op here (the charts are tested in energy-charts).
vi.mock('../src/features/energy/charts/echarts', () => ({
  createChart: () => ({ setOption: () => {}, resize: () => {}, dispose: () => {} }),
}));

afterEach(() => {
  vi.useRealTimers();
});

/** Records the path of every request MSW sees until `stop()` is called. */
function recordRequests() {
  const paths: string[] = [];
  const listener = ({ request }: { request: Request }) => {
    paths.push(new URL(request.url).pathname);
  };
  server.events.on('request:start', listener);
  return { paths, stop: () => server.events.removeListener('request:start', listener) };
}

const live = (id: string) => ['projects', 'live', id];
const problem = (status: number, title: string) =>
  HttpResponse.json({ type: 'about:blank', title, status, correlationId: 'test' }, { status });

describe('the page loops', () => {
  const page = (cursor: string | null) => ({ nextCursor: cursor });

  it('stop at MAX_AUTO_PAGES pages', () => {
    const pages = Array.from({ length: MAX_AUTO_PAGES - 1 }, (_, i) => page(String(i)));
    expect(nextCursor(page('next'), pages, undefined, [undefined])).toBe('next');
    const full = [...pages, page('more')];
    expect(nextCursor(page('more'), full, undefined, [undefined])).toBeUndefined();
    expect(MAX_AUTO_PAGES).toBe(40);
  });

  it('stop when the API repeats a cursor it already gave', () => {
    expect(nextCursor(page('b'), [page('a'), page('b')], 'a', [undefined, 'a'])).toBe('b');
    expect(nextCursor(page('a'), [page('a'), page('a')], 'a', [undefined, 'a'])).toBeUndefined();
    expect(nextCursor(page(null), [page(null)], undefined, [undefined])).toBeUndefined();
  });

  it('say when they stopped before the end', () => {
    expect(stoppedEarly({ pages: [page('x')] }, false)).toBe(true);
    expect(stoppedEarly({ pages: [page(null)] }, false)).toBe(false);
    expect(stoppedEarly({ pages: [page('x')] }, true)).toBe(false);
    expect(stoppedEarly(undefined, false)).toBe(false);
  });
});

describe('the route guard', () => {
  /** Signs in a demo user whose /v1/me grants exactly `permissions`, then opens `path`. */
  async function openAs(path: string, permissions: PermissionKey[]) {
    server.use(
      http.post('*/v1/dev/token', () =>
        HttpResponse.json({
          tokenType: 'Bearer',
          accessToken: 'token',
          expiresIn: 3600,
          user: { key: 'viewer', name: 'Demo Viewer' },
        }),
      ),
      http.get('*/v1/me', () =>
        HttpResponse.json({
          id: '00000000-0000-4000-8000-000000000001',
          name: 'Demo Viewer',
          email: null,
          roles: ['viewer'],
          permissions,
          projectScope: { all: false, projectIds: [] },
        }),
      ),
    );
    vi.stubEnv('VITE_AUTH_MODE', 'dev');
    vi.resetModules();
    const [{ createTestRouter }, { createQueryClient }, devAuth] = await Promise.all([
      import('../src/app/router'),
      import('../src/app/queryClient'),
      import('../src/auth/devAuth'),
    ]);
    await devAuth.signInAs('viewer');
    render(
      <QueryClientProvider client={createQueryClient({ retry: false })}>
        <RouterProvider router={createTestRouter(path)} />
      </QueryClientProvider>,
    );
    return devAuth;
  }

  afterEach(async () => {
    const devAuth = await import('../src/auth/devAuth');
    devAuth.resetDevAuthForTests();
    sessionStorage.clear();
    vi.unstubAllEnvs();
  });

  it.each([
    ['without asset.read', ['portfolio.read', 'project.read'] as PermissionKey[]],
    ['without project.read', ['portfolio.read', 'asset.read'] as PermissionKey[]],
  ])(
    '%s, /energy is the not-found page and asks the API for nothing',
    async (_name, keys) => {
      const requests = recordRequests();
      await openAs(energyPath, keys);
      expect(await screen.findByRole('heading', { name: 'Page not found' })).toBeInTheDocument();
      requests.stop();
      expect(requests.paths.filter((p) => p.startsWith('/v1/projects'))).toEqual([]);
      expect(requests.paths.filter((p) => p.startsWith('/v1/assets'))).toEqual([]);
    },
    60_000,
  );

  it('with both keys the energy page opens', async () => {
    await openAs(energyPath, ['portfolio.read', 'project.read', 'asset.read']);
    expect(await screen.findByRole('heading', { name: project.name, level: 1 })).toBeVisible();
  }, 60_000);
});

describe('access revoked while the page is open', () => {
  it('a 404 from a poll shows not-found and drops the cached project data and trends', async () => {
    serveEnergyData(MIXED);
    const { client } = renderEnergy();
    await screen.findByRole('region', { name: 'DG Set energy assets' });
    const trendKey = ['assets', MIXED[2]!.assetId, 'trend', 'mt_power', 'week'];
    client.setQueryData(trendKey, { points: [] });

    server.use(
      http.get('*/v1/projects/:projectId/energy/summary', () => problem(404, 'Not found')),
      http.get('*/v1/projects/:projectId/energy/assets', () => problem(404, 'Not found')),
      http.get('*/v1/projects/:projectId/assets', () => problem(404, 'Not found')),
      http.get('*/v1/projects/:projectId', () => problem(404, 'Not found')),
    );
    await act(() => client.refetchQueries({ queryKey: [...live(project.id), 'energy'] }));

    expect(await screen.findByRole('heading', { name: 'Project not found' })).toBeVisible();
    expect(screen.queryByText('DG-3020')).toBeNull();
    expect(client.getQueryCache().findAll({ queryKey: live(project.id) })).toEqual([]);
    expect(client.getQueryData(trendKey)).toBeUndefined();
  });

  it('a 403 from a poll shows the error, not the rows loaded before, and drops the trends', async () => {
    serveEnergyData(MIXED);
    const { client } = renderEnergy();
    await screen.findByRole('region', { name: 'DG Set energy assets' });
    const trendKey = ['assets', MIXED[0]!.assetId, 'trend', 'enrg', 'year'];
    client.setQueryData(trendKey, { points: [] });

    server.use(http.get('*/v1/projects/:projectId/energy/assets', () => problem(403, 'Forbidden')));
    await act(() => client.refetchQueries({ queryKey: [...live(project.id), 'energy-assets'] }));

    const alert = await screen.findByRole('alert');
    expect(within(alert).getByText('No access')).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'DG Set energy assets' })).toBeNull();
    expect(screen.queryByText('Only the first', { exact: false })).toBeNull();
    expect(screen.queryByRole('region', { name: 'Load' })).toBeNull();
    await waitFor(() => expect(client.getQueryData(trendKey)).toBeUndefined());
  });
});

describe('polling', () => {
  it('asks again every 60 s while the page is open and stops when it closes', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    serveEnergyData(MIXED);
    const requests = recordRequests();
    const { unmount } = renderEnergy();
    await screen.findByRole('region', { name: 'DG Set energy assets' });
    const polled = () => requests.paths.filter((p) => /\/energy\/(summary|assets)$/.test(p)).length;
    const listed = () => requests.paths.filter((p) => /\/projects\/[^/]+\/assets$/.test(p)).length;
    const first = polled();
    const listedFirst = listed();

    await act(() => vi.advanceTimersByTimeAsync(61_000));
    await waitFor(() => expect(polled()).toBeGreaterThan(first));
    // The asset list ("Status since") is not polled.
    expect(listed()).toBe(listedFirst);

    unmount();
    const atClose = polled();
    await act(() => vi.advanceTimersByTimeAsync(5 * 61_000));
    expect(polled()).toBe(atClose);
    requests.stop();
  });
});
