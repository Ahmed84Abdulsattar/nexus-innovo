import { focusManager, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createQueryClient } from '../src/app/queryClient';
import { LIVE_REFRESH_MS } from '../src/api/queries';
import type { MapAdapterProps } from '../src/components/map/adapter';
import type { MapMarker } from '../src/components/map/types';
import { PortfolioPage } from '../src/features/portfolio/PortfolioPage';
import { ProjectPage } from '../src/features/project/ProjectPage';
import { configHandler, projectsHandler } from '../src/test/handlers';
import { mockAssets, mockEnergySummary } from '../src/test/projectLive';
import { SAMPLE_PROJECTS } from '../src/test/sampleProjects';
import { server } from '../src/test/server';

/**
 * S4-06 (ADR 0017): the project page and the portfolio map refresh their reads every 60 s while the
 * tab is visible, stop while it is hidden, and update the pins in place. The map adapter is replaced
 * at the components/map boundary; it counts its mounts, so a re-created map would show up here.
 */
const adapter = vi.hoisted(() => ({
  props: undefined as MapAdapterProps | undefined,
  mounts: 0,
  unmounts: 0,
}));
vi.mock('../src/components/map/arcgis/ArcgisMap', async () => {
  const { useEffect } = await import('react');
  return {
    default: function FakeAdapter(props: MapAdapterProps) {
      adapter.props = props;
      useEffect(() => {
        adapter.mounts += 1;
        return () => {
          adapter.unmounts += 1;
        };
      }, []);
      return <div data-testid="adapter" data-mode={props.mode} />;
    },
  };
});

const project = SAMPLE_PROJECTS[0]!;
const crane = mockAssets(project.id).find((a) => a.name === 'Tower crane TC-01')!;
const pins = () => adapter.props?.layers[0]?.markers ?? [];
const pin = (id: string): MapMarker | undefined => pins().find((m) => m.id === id);

/** Every GET path the page asks for, in order. */
function countRequests() {
  const seen: string[] = [];
  server.events.on('request:start', ({ request }) => {
    if (request.method === 'GET') seen.push(new URL(request.url).pathname);
  });
  return {
    count: (path: string) => seen.filter((p) => p === path).length,
    all: seen,
  };
}

function setHidden(hidden: boolean) {
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    get: () => (hidden ? 'hidden' : 'visible'),
  });
  document.dispatchEvent(new Event('visibilitychange'));
}

const tick = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

beforeEach(() => {
  adapter.props = undefined;
  adapter.mounts = 0;
  adapter.unmounts = 0;
  vi.useFakeTimers({ shouldAdvanceTime: true });
  server.use(configHandler(() => 'test-key'));
});

afterEach(() => {
  server.events.removeAllListeners();
  vi.useRealTimers();
  // Back to the document's own visibility.
  delete (document as { visibilityState?: unknown }).visibilityState;
  focusManager.setFocused(undefined);
});

function renderAt(path: string, element: React.ReactNode, route: string) {
  const client = createQueryClient({ retry: false });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path={route} element={element} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe('project page: 60 s refresh (S4-06)', () => {
  const base = `/v1/projects/${project.id}`;
  const renderProject = (query = '') =>
    renderAt(`/projects/${project.id}${query}`, <ProjectPage />, 'projects/:projectId');

  it('refreshes the header, the pins and both boxes every 60 s', async () => {
    const requests = countRequests();
    renderProject();
    await screen.findByRole('list', { name: 'Assets' });
    await screen.findByRole('list', { name: 'Energy assets' });
    await waitFor(() => expect(pins().length).toBeGreaterThan(0));
    expect(requests.count(`${base}/assets`)).toBe(1);
    expect(requests.count(`${base}/equipment/summary`)).toBe(1);
    expect(requests.count(`${base}/energy/summary`)).toBe(1);

    await tick(LIVE_REFRESH_MS);
    await waitFor(() => expect(requests.count(`${base}/assets`)).toBe(2));
    await waitFor(() => expect(requests.count(`${base}/equipment/summary`)).toBe(2));
    await waitFor(() => expect(requests.count(`${base}/energy/summary`)).toBe(2));
    // The project itself (name, state, district in the header) refreshes too.
    await waitFor(() => expect(requests.count(base)).toBe(2));

    await tick(LIVE_REFRESH_MS);
    await waitFor(() => expect(requests.count(`${base}/assets`)).toBe(3));
    // One timer per query: the energy summary also has readers without a timer.
    await waitFor(() => expect(requests.count(`${base}/energy/summary`)).toBe(3));
    await waitFor(() => expect(requests.count(`${base}/equipment/summary`)).toBe(3));
  });

  it('stops while the tab is hidden', async () => {
    const requests = countRequests();
    renderProject();
    await screen.findByRole('list', { name: 'Assets' });
    await waitFor(() => expect(requests.count(`${base}/assets`)).toBe(1));
    await tick(LIVE_REFRESH_MS);
    await waitFor(() => expect(requests.count(`${base}/assets`)).toBe(2));
    await waitFor(() => expect(requests.count(`${base}/energy/summary`)).toBe(2));
    await waitFor(() => expect(requests.count(`${base}/equipment/summary`)).toBe(2));
    const before = requests.all.length;

    act(() => setHidden(true));
    await tick(3 * LIVE_REFRESH_MS);
    expect(requests.all.length).toBe(before);

    // Visible again: the reads come back (on the visibility change, then every 60 s).
    act(() => setHidden(false));
    await tick(LIVE_REFRESH_MS);
    await waitFor(() => expect(requests.count(`${base}/assets`)).toBeGreaterThan(2));
  });

  it('a changed status recolours the pin in place: same map, same mode, selection and panel', async () => {
    let status: { source: string; display: 'running' | 'off' } = {
      source: 'running',
      display: 'running',
    };
    server.use(
      http.get('*/v1/projects/:projectId/assets', ({ params }) =>
        HttpResponse.json({
          items: mockAssets(String(params['projectId'])).map((a) =>
            a.id === crane.id
              ? { ...a, statusSourceValue: status.source, statusDisplay: status.display }
              : a,
          ),
          nextCursor: null,
        }),
      ),
    );
    renderProject(`?asset=${crane.id}`);
    const panel = await screen.findByRole('region', { name: 'Selected asset' });
    await waitFor(() => expect(pin(crane.id)?.colorKey).toBe('running'));
    expect(pin(crane.id)?.selected).toBe(true);
    // The panel's status row: the same list item as the pin (the timeline below has its own words).
    const statusRow = within(panel).getByText('DATOMS status').closest('div')!;
    expect(within(statusRow).getByText('running')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('radio', { name: 'Satellite' }));
    expect(screen.getByTestId('adapter')).toHaveAttribute('data-mode', 'satellite');
    const focus = adapter.props?.focus;
    const pinCount = pins().length;

    status = { source: 'stopped', display: 'off' };
    await tick(LIVE_REFRESH_MS);
    await waitFor(() => expect(pin(crane.id)?.colorKey).toBe('off'));

    // The status is text too (never colour alone), in the open panel.
    expect(within(statusRow).getByText('stopped')).toBeInTheDocument();
    expect(pin(crane.id)?.selected).toBe(true);
    expect(pins()).toHaveLength(pinCount);
    // The map was not re-created, and the camera was not moved.
    expect(adapter.mounts).toBe(1);
    expect(adapter.unmounts).toBe(0);
    expect(screen.getByTestId('adapter')).toHaveAttribute('data-mode', 'satellite');
    expect(adapter.props?.focus).toBe(focus);
    expect(screen.getByRole('region', { name: 'Selected asset' })).toBe(panel);
  });

  it('updates the header (name and state) with the refresh', async () => {
    let name = project.name;
    server.use(
      http.get('*/v1/projects/:projectId', () =>
        HttpResponse.json({
          ...project,
          name,
          address: null,
          timezone: 'Asia/Dubai',
          boundary: null,
          clientName: null,
          consultantName: null,
          managerName: null,
          updatedAt: new Date().toISOString(),
        }),
      ),
    );
    renderProject();
    expect(await screen.findByRole('heading', { name: project.name, level: 1 })).toBeVisible();
    name = `${project.name} (renamed)`;
    await tick(LIVE_REFRESH_MS);
    expect(await screen.findByRole('heading', { name, level: 1 })).toBeVisible();
    expect(adapter.mounts).toBe(1);
  });

  it('phone: "Details" tapped while a box loads stays open when the data arrives', async () => {
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    server.use(
      http.get('*/v1/projects/:projectId/energy/summary', async ({ params }) => {
        await gate;
        return HttpResponse.json(mockEnergySummary(String(params['projectId'])));
      }),
    );
    renderProject();
    const box = () => screen.getByRole('region', { name: 'Energy' });
    await waitFor(() => expect(within(box()).getByText('Loading')).toBeInTheDocument());
    fireEvent.click(within(box()).getByRole('button', { name: 'Details' }));
    release();
    await within(box()).findByRole('list', { name: 'Energy assets' });
    expect(within(box()).getByRole('button', { name: 'Hide details' })).toHaveAttribute(
      'aria-expanded',
      'true',
    );
  });

  it('updates the box numbers and the last data time with the refresh', async () => {
    renderProject();
    // Looked up each time: the box is a new element once it has loaded.
    const footer = () =>
      within(screen.getByRole('region', { name: 'Equipment' })).getByText(/^Newest data /)
        .textContent;
    await waitFor(() => expect(footer()).toMatch(/Newest data .*\d\d:\d\d/));
    const first = footer();

    // The mock's packet times are relative to now, so a minute later the newest is a minute later.
    await tick(LIVE_REFRESH_MS);
    await waitFor(() => expect(footer()).not.toBe(first));
  });

  it('shows not-found when a refresh answers 404 (access removed), and draws no cached pins', async () => {
    renderProject();
    await screen.findByRole('list', { name: 'Assets' });
    await waitFor(() => expect(pins().length).toBeGreaterThan(0));

    const gone = () => HttpResponse.json({ title: 'Not found', status: 404 }, { status: 404 });
    server.use(
      http.get('*/v1/projects/:projectId/assets', gone),
      http.get('*/v1/projects/:projectId/equipment/summary', gone),
      http.get('*/v1/projects/:projectId/energy/summary', gone),
      http.get('*/v1/projects/:projectId', gone),
    );
    await tick(LIVE_REFRESH_MS);
    expect(await screen.findByRole('heading', { name: 'Project not found' })).toBeVisible();
    expect(screen.queryByTestId('adapter')).toBeNull();
  });
});

describe('portfolio map: 60 s refresh (S4-06)', () => {
  const target = SAMPLE_PROJECTS[0]!;
  const renderPortfolio = (query = '') => renderAt(`/${query}`, <PortfolioPage />, '/');

  it('refreshes the project pins and the summary every 60 s, and stops while hidden', async () => {
    const requests = countRequests();
    renderPortfolio();
    await screen.findByText('Sample project 01');
    await waitFor(() => expect(pins()).toHaveLength(10));
    expect(requests.count('/v1/projects')).toBe(1);
    expect(requests.count('/v1/projects/summary')).toBe(1);

    await tick(LIVE_REFRESH_MS);
    await waitFor(() => expect(requests.count('/v1/projects')).toBe(2));
    // One timer for the summary although the tiles and the filters both read it.
    await waitFor(() => expect(requests.count('/v1/projects/summary')).toBe(2));

    act(() => setHidden(true));
    await tick(3 * LIVE_REFRESH_MS);
    expect(requests.count('/v1/projects')).toBe(2);
    expect(requests.count('/v1/projects/summary')).toBe(2);
  });

  it('a changed project state recolours its pin without re-creating the map or losing the pick', async () => {
    // The handler reads this array on every request, so changing it is a change "in the database".
    const items = [...SAMPLE_PROJECTS];
    server.use(projectsHandler(items));
    renderPortfolio(`?project=${target.id}`);
    await screen.findByRole('region', { name: 'Selected project' });
    await waitFor(() => expect(pin(target.id)?.colorKey).toBe(target.state));
    expect(pin(target.id)?.selected).toBe(true);
    const focus = adapter.props?.focus;

    const state = target.state === 'finished' ? 'active' : 'finished';
    items[0] = { ...target, state };
    await tick(LIVE_REFRESH_MS);
    await waitFor(() => expect(pin(target.id)?.colorKey).toBe(state));

    expect(pin(target.id)?.selected).toBe(true);
    expect(screen.getByRole('region', { name: 'Selected project' })).toBeInTheDocument();
    expect(adapter.mounts).toBe(1);
    expect(adapter.unmounts).toBe(0);
    expect(adapter.props?.focus).toBe(focus);
  });
});
