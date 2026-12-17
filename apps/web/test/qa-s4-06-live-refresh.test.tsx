import { focusManager, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { useEffect, type ReactNode } from 'react';
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createQueryClient } from '../src/app/queryClient';
import { LIVE_REFRESH_MS } from '../src/api/queries';
import { AccessProvider, type Access } from '../src/auth';
import type { MapAdapterProps } from '../src/components/map/adapter';
import type { MapMarker } from '../src/components/map/types';
import { EnergyPage } from '../src/features/energy/EnergyPage';
import { PortfolioPage } from '../src/features/portfolio/PortfolioPage';
import { ProjectPage } from '../src/features/project/ProjectPage';
import { configHandler, projectsHandler } from '../src/test/handlers';
import { mockAssets } from '../src/test/projectLive';
import { SAMPLE_PROJECTS } from '../src/test/sampleProjects';
import { server } from '../src/test/server';

/**
 * QA for S4-06 (ADR 0017): try to break the 60 s refresh of the project page and the portfolio map.
 * Timers (bursts, duplicates, leaks after unmount or a route change), interaction (focus, URL state,
 * mode), access removed mid-session, failed refreshes, screen-reader live regions, the phone layout,
 * and the pages that refreshed before (energy). `it.fails` marks a confirmed problem: the test states
 * the expected behaviour and fails today.
 */
const adapter = vi.hoisted(() => ({
  props: undefined as MapAdapterProps | undefined,
  mounts: 0,
  unmounts: 0,
}));
vi.mock('../src/components/map/arcgis/ArcgisMap', async () => {
  const { useEffect: useMountEffect } = await import('react');
  return {
    default: function FakeAdapter(props: MapAdapterProps) {
      adapter.props = props;
      useMountEffect(() => {
        adapter.mounts += 1;
        return () => {
          adapter.unmounts += 1;
        };
      }, []);
      return <div data-testid="adapter" data-mode={props.mode} />;
    },
  };
});

const projectA = SAMPLE_PROJECTS[0]!;
const projectB = SAMPLE_PROJECTS[1]!;
const crane = mockAssets(projectA.id).find((a) => a.name === 'Tower crane TC-01')!;
const pins = () => adapter.props?.layers[0]?.markers ?? [];
const pin = (id: string): MapMarker | undefined => pins().find((m) => m.id === id);

/** Every GET path asked for, in order. */
function countRequests() {
  const seen: string[] = [];
  server.events.on('request:start', ({ request }) => {
    if (request.method === 'GET') seen.push(new URL(request.url).pathname);
  });
  return {
    count: (path: string) => seen.filter((p) => p === path).length,
    matching: (re: RegExp) => seen.filter((p) => re.test(p)).length,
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

/** Fake window width for matchMedia `(min-width: Npx)` queries (the layout mode). */
function setWidth(width: number) {
  vi.stubGlobal('matchMedia', (query: string) => {
    const min = Number(/min-width:\s*(\d+)px/.exec(query)?.[1] ?? 0);
    return {
      matches: width >= min,
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
    };
  });
}

const tick = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

/** Lets a test navigate like a user clicking a link, and read the current URL. */
const nav = { go: (_to: string) => {}, location: '' };
function NavProbe() {
  const navigate = useNavigate();
  const location = useLocation();
  useEffect(() => {
    nav.go = (to: string) => void navigate(to);
  }, [navigate]);
  nav.location = `${location.pathname}${location.search}`;
  return null;
}
const go = (to: string) => act(() => nav.go(to));

const SIGNED_IN: Access = {
  status: 'signed-in',
  permissions: ['project.read', 'asset.read', 'events.read'],
  allProjects: false,
};

function renderApp(path: string, access?: Access) {
  const client = createQueryClient({ retry: false });
  const tree: ReactNode = (
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>
        <NavProbe />
        <Routes>
          <Route path="/" element={<PortfolioPage />} />
          <Route path="projects/:projectId" element={<ProjectPage />} />
          <Route path="projects/:projectId/energy" element={<EnergyPage />} />
          <Route path="elsewhere" element={<p>Somewhere else</p>} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>
  );
  return render(access ? <AccessProvider access={access}>{tree}</AccessProvider> : tree);
}

const problem = (status: number) => () =>
  HttpResponse.json({ title: `HTTP ${status}`, status }, { status });

beforeEach(() => {
  adapter.props = undefined;
  adapter.mounts = 0;
  adapter.unmounts = 0;
  nav.location = '';
  vi.useFakeTimers({ shouldAdvanceTime: true });
  server.use(configHandler(() => 'test-key'));
});

afterEach(() => {
  server.events.removeAllListeners();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  delete (document as { visibilityState?: unknown }).visibilityState;
  focusManager.setFocused(undefined);
});

const base = (id: string) => `/v1/projects/${id}`;
const liveCounts = (requests: ReturnType<typeof countRequests>, id: string) => ({
  assets: requests.count(`${base(id)}/assets`),
  equipment: requests.count(`${base(id)}/equipment/summary`),
  energy: requests.count(`${base(id)}/energy/summary`),
});

async function openProject(id = projectA.id, query = '', access?: Access) {
  renderApp(`/projects/${id}${query}`, access);
  await screen.findByRole('list', { name: 'Assets' });
  await screen.findByRole('list', { name: 'Energy assets' });
  await waitFor(() => expect(pins().length).toBeGreaterThan(0));
}

describe('QA S4-06 timers', () => {
  it('request volume: one request per refreshed query per minute, with the panel and events open', async () => {
    const requests = countRequests();
    await openProject(projectA.id, `?asset=${crane.id}`, SIGNED_IN);
    await screen.findByRole('region', { name: 'Selected asset' });
    await screen.findByRole('heading', { name: 'Recent events' });
    // Let the first load settle completely (events, the panel's own reads).
    await tick(1_000);
    const start = requests.all.length;
    const before = liveCounts(requests, projectA.id);

    await tick(5 * LIVE_REFRESH_MS);
    const after = liveCounts(requests, projectA.id);
    // Exactly 5 each: several readers (map, list, panel, ProjectView's access watch) share one timer.
    expect(after.assets - before.assets).toBe(5);
    expect(after.equipment - before.equipment).toBe(5);
    expect(after.energy - before.energy).toBe(5);
    // Every request of those 5 minutes, per minute (the evidence for the report).
    const perMinute = (requests.all.length - start) / 5;
    // project + assets + equipment + energy + project events + the panel's own read (S4-07b)
    // (+ at most the panel's asset events).
    expect(perMinute).toBeLessThanOrEqual(7);
    expect(requests.all.slice(start).filter((p) => p === `/v1/assets/${crane.id}`)).toHaveLength(5);
    // The project itself (the header) refreshes once a minute too (QA finding 5); the config never.
    expect(requests.all.slice(start).filter((p) => p === base(projectA.id))).toHaveLength(5);
    expect(requests.all.slice(start).filter((p) => p === '/v1/config')).toHaveLength(0);
    // Nothing reaches DATOMS or anything outside /v1 of Nexus's API.
    expect(requests.all.every((p) => p.startsWith('/v1/'))).toBe(true);
  });

  it('no burst when a tab is shown again after a long time hidden', async () => {
    const requests = countRequests();
    await openProject();
    await tick(1_000);
    act(() => setHidden(true));
    const hiddenAt = requests.all.length;
    await tick(10 * LIVE_REFRESH_MS);
    expect(requests.all.length).toBe(hiddenAt);

    act(() => setHidden(false));
    // Just after showing the tab: at most one request per refreshed query, never the 10 missed ticks.
    await tick(LIVE_REFRESH_MS + 500);
    const shown = requests.all.slice(hiddenAt);
    expect(shown.filter((p) => p === `${base(projectA.id)}/assets`).length).toBeLessThanOrEqual(2);
    expect(
      shown.filter((p) => p === `${base(projectA.id)}/equipment/summary`).length,
    ).toBeLessThanOrEqual(2);
    expect(
      shown.filter((p) => p === `${base(projectA.id)}/energy/summary`).length,
    ).toBeLessThanOrEqual(2);
    expect(shown.length).toBeGreaterThan(0);
  });

  it('stops after leaving the project page for another route (no leak)', async () => {
    const requests = countRequests();
    await openProject();
    await tick(1_000);
    await go('/elsewhere');
    await screen.findByText('Somewhere else');
    const left = requests.all.length;
    await tick(3 * LIVE_REFRESH_MS);
    expect(requests.all.slice(left)).toEqual([]);
  });

  it('rapid switches between projects leave only the last project refreshing, once a minute', async () => {
    const requests = countRequests();
    await openProject(projectA.id);
    await go(`/projects/${projectB.id}`);
    await go(`/projects/${projectA.id}`);
    await go(`/projects/${projectB.id}`);
    await screen.findByRole('heading', { name: projectB.name, level: 1 });
    await waitFor(() => expect(requests.count(`${base(projectB.id)}/assets`)).toBeGreaterThan(0));
    await tick(1_000);
    const a0 = liveCounts(requests, projectA.id);
    const b0 = liveCounts(requests, projectB.id);

    await tick(3 * LIVE_REFRESH_MS);
    expect(liveCounts(requests, projectA.id)).toEqual(a0);
    const b1 = liveCounts(requests, projectB.id);
    expect(b1.assets - b0.assets).toBe(3);
    expect(b1.equipment - b0.equipment).toBe(3);
    expect(b1.energy - b0.energy).toBe(3);
    // The map for B is one mount, and the pins are B's.
    expect(pins().every((m) => mockAssets(projectB.id).some((a) => a.id === m.id))).toBe(true);
  });

  it('the portfolio stops refreshing when a project is opened from it', async () => {
    const requests = countRequests();
    renderApp('/');
    await screen.findByText('Sample project 01');
    await go(`/projects/${projectA.id}`);
    await screen.findByRole('list', { name: 'Assets' });
    const opened = requests.all.length;
    await tick(2 * LIVE_REFRESH_MS);
    const later = requests.all.slice(opened);
    expect(later.filter((p) => p === '/v1/projects')).toHaveLength(0);
    expect(later.filter((p) => p === '/v1/projects/summary')).toHaveLength(0);
  });
});

describe('QA S4-06 interaction', () => {
  it('a refresh does not move focus from the open asset panel (desktop)', async () => {
    await openProject(projectA.id, `?asset=${crane.id}`);
    const close = await screen.findByRole('button', { name: 'Close asset panel' });
    close.focus();
    expect(document.activeElement).toBe(close);
    await tick(2 * LIVE_REFRESH_MS);
    await waitFor(() => expect(pin(crane.id)).toBeDefined());
    expect(document.activeElement).toBe(close);
  });

  it('phone (390 px): the side panel dialog stays open and keeps focus through a refresh', async () => {
    setWidth(390);
    const requests = countRequests();
    renderApp(`/projects/${projectA.id}?asset=${crane.id}`);
    const dialog = await screen.findByRole('dialog');
    await waitFor(() => expect(within(dialog).getByText('Tower crane TC-01')).toBeInTheDocument());
    const focused = document.activeElement;
    expect(dialog.contains(focused)).toBe(true);
    const before = requests.count(`${base(projectA.id)}/assets`);
    await tick(2 * LIVE_REFRESH_MS);
    await waitFor(() =>
      expect(requests.count(`${base(projectA.id)}/assets`)).toBeGreaterThanOrEqual(before + 2),
    );
    expect(screen.getByRole('dialog')).toBe(dialog);
    expect(document.activeElement).toBe(focused);
    expect(nav.location).toContain(`asset=${crane.id}`);
  });

  it('3D mode survives a refresh (no re-created map, no camera move)', async () => {
    await openProject();
    fireEvent.click(screen.getByRole('radio', { name: '3D' }));
    expect(screen.getByTestId('adapter')).toHaveAttribute('data-mode', '3d');
    const mounts = adapter.mounts;
    const focus = adapter.props?.focus;
    await tick(2 * LIVE_REFRESH_MS);
    expect(screen.getByTestId('adapter')).toHaveAttribute('data-mode', '3d');
    expect(adapter.mounts).toBe(mounts);
    expect(adapter.props?.focus).toBe(focus);
  });

  it('portfolio: search, filter and selected project in the URL survive refreshes', async () => {
    const query = `?q=sample&state=${projectA.state}&project=${projectA.id}`;
    renderApp(`/${query}`);
    await screen.findByRole('region', { name: 'Selected project' });
    const url = nav.location;
    await tick(3 * LIVE_REFRESH_MS);
    expect(nav.location).toBe(url);
    expect(screen.getByRole('region', { name: 'Selected project' })).toBeInTheDocument();
    expect(pin(projectA.id)?.selected).toBe(true);
  });

  it('the asset list search text survives a successful refresh', async () => {
    await openProject();
    const search = screen.getByRole('searchbox');
    fireEvent.change(search, { target: { value: 'crane' } });
    await waitFor(() => expect(screen.getByText(/^\d+ of \d+ assets/)).toBeInTheDocument());
    await tick(2 * LIVE_REFRESH_MS);
    expect(screen.getByRole('searchbox')).toHaveValue('crane');
    expect(screen.getByText(/^\d+ of \d+ assets/)).toBeInTheDocument();
  });
});

describe('QA S4-06 access removed mid-session', () => {
  it('project page: a 403 on the asset refresh removes pins, rows and the open panel', async () => {
    await openProject(projectA.id, `?asset=${crane.id}`);
    await screen.findByRole('region', { name: 'Selected asset' });
    server.use(http.get('*/v1/projects/:projectId/assets', problem(403)));
    await tick(LIVE_REFRESH_MS);
    await waitFor(() => expect(pins()).toHaveLength(0));
    expect(screen.queryByRole('region', { name: 'Selected asset' })).toBeNull();
    expect(screen.queryByRole('list', { name: 'Assets' })).toBeNull();
  });

  it('project page: a 404 only on the equipment refresh shows not-found (no cached pins)', async () => {
    await openProject();
    server.use(http.get('*/v1/projects/:projectId/equipment/summary', problem(404)));
    await tick(LIVE_REFRESH_MS);
    expect(await screen.findByRole('heading', { name: 'Project not found' })).toBeVisible();
    expect(screen.queryByTestId('adapter')).toBeNull();
  });

  it('portfolio: a project the user lost drops out of the pins, the rows and the open card', async () => {
    const items = [...SAMPLE_PROJECTS];
    server.use(projectsHandler(items));
    renderApp(`/?project=${projectA.id}`);
    await screen.findByRole('region', { name: 'Selected project' });
    await waitFor(() => expect(pin(projectA.id)).toBeDefined());
    items.splice(0, 1);
    await tick(LIVE_REFRESH_MS);
    await waitFor(() => expect(pin(projectA.id)).toBeUndefined());
    expect(screen.queryByRole('region', { name: 'Selected project' })).toBeNull();
    const rows = screen.getByRole('list', { name: 'Projects' });
    expect(within(rows).queryByText(projectA.name)).toBeNull();
  });

  // FINDING 1 (medium), fixed: on a 403/404 of the list or summary refresh the portfolio stops
  // drawing the cached pins and closes the card, as the project page does.
  it('portfolio: a 403 on the list refresh stops drawing the cached pins', async () => {
    renderApp(`/?project=${projectA.id}`);
    await screen.findByRole('region', { name: 'Selected project' });
    await waitFor(() => expect(pins()).toHaveLength(10));
    server.use(http.get('*/v1/projects', problem(403)));
    await tick(LIVE_REFRESH_MS);
    await screen.findByRole('alert');
    expect(pins()).toHaveLength(0);
    expect(screen.queryByRole('region', { name: 'Selected project' })).toBeNull();
  });
});

describe('QA S4-06 failed background refresh (transient 500 / network)', () => {
  // After the fix a failed refresh keeps the data and adds a polite note (`RefreshFailedNote`,
  // role="status"), never an alert, so the tests wait for the note instead of an alert.
  const notes = () => screen.queryAllByText(/^Could not refresh/);

  // FINDING 2 (medium, rule 1 / docs/11 "stale"), fixed: one failed background refresh keeps the
  // last data in Box 2 and its "as of" time, with a small "could not refresh" note.
  it('Box 2 keeps its last data and "as of" time when one refresh fails with 500', async () => {
    await openProject();
    const box = () => screen.getByRole('region', { name: 'Equipment' });
    await waitFor(() => expect(within(box()).getByText(/^Newest data /)).toBeInTheDocument());
    server.use(http.get('*/v1/projects/:projectId/equipment/summary', problem(500)));
    await tick(LIVE_REFRESH_MS);
    await waitFor(() =>
      expect(
        within(box()).getByText(/^Could not refresh; showing data as of .+ \(Dubai\)\.$/),
      ).toBeInTheDocument(),
    );
    expect(within(box()).getByText(/^Last try /)).toBeInTheDocument();
    expect(within(box()).getByText(/^Newest data /)).toBeInTheDocument();
    expect(within(box()).getByRole('button', { name: 'Try again: Equipment' })).toBeInTheDocument();
    expect(screen.queryAllByRole('alert')).toHaveLength(0);
  });

  it('a 500 on every refresh keeps all three views with a polite note each, and no alert', async () => {
    await openProject();
    expect(screen.queryAllByRole('alert')).toHaveLength(0);
    server.use(
      http.get('*/v1/projects/:projectId/assets', problem(500)),
      http.get('*/v1/projects/:projectId/equipment/summary', problem(500)),
      http.get('*/v1/projects/:projectId/energy/summary', problem(500)),
    );
    await tick(LIVE_REFRESH_MS);
    await waitFor(() => expect(notes()).toHaveLength(3));
    expect(screen.queryAllByRole('alert')).toHaveLength(0);
    for (const note of notes()) expect(note).toHaveAttribute('role', 'status');
    expect(screen.getByRole('region', { name: 'Equipment' })).toBeInTheDocument();
    expect(screen.getByRole('list', { name: 'Assets' })).toBeInTheDocument();
  });

  // FINDING 3 (medium), fixed by 2: after a failed asset refresh the list and the pins both keep
  // the last data, so they agree.
  it('asset list and pins agree after a failed refresh (both keep the last data)', async () => {
    await openProject();
    const count = pins().length;
    server.use(http.get('*/v1/projects/:projectId/assets', problem(500)));
    await tick(LIVE_REFRESH_MS);
    await waitFor(() => expect(notes().length).toBeGreaterThan(0));
    expect(pins()).toHaveLength(count);
    expect(screen.getByRole('list', { name: 'Assets' })).toBeInTheDocument();
  });

  // FINDING 4 (low), fixed by 2: the list stays mounted, so its search text survives a blip.
  it('the asset list search text survives a failed refresh followed by a good one', async () => {
    await openProject();
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'crane' } });
    server.use(http.get('*/v1/projects/:projectId/assets', problem(500)));
    await tick(LIVE_REFRESH_MS);
    await waitFor(() => expect(notes().length).toBeGreaterThan(0));
    server.resetHandlers();
    server.use(configHandler(() => 'test-key'));
    await tick(LIVE_REFRESH_MS);
    await screen.findByRole('list', { name: 'Assets' });
    expect(screen.getByRole('searchbox')).toHaveValue('crane');
  });

  it('recovers by itself at the next good refresh (no user action)', async () => {
    await openProject();
    server.use(http.get('*/v1/projects/:projectId/equipment/summary', problem(500)));
    await tick(LIVE_REFRESH_MS);
    await waitFor(() => expect(notes().length).toBeGreaterThan(0));
    server.resetHandlers();
    server.use(configHandler(() => 'test-key'));
    await tick(LIVE_REFRESH_MS);
    await waitFor(() => expect(notes()).toHaveLength(0));
    expect(screen.queryAllByRole('alert')).toHaveLength(0);
    expect(screen.getByRole('region', { name: 'Equipment' })).toBeInTheDocument();
  });

  it('a failed first load still shows the error with a retry (not the note)', async () => {
    server.use(http.get('*/v1/projects/:projectId/equipment/summary', problem(500)));
    renderApp(`/projects/${projectA.id}`);
    expect(await screen.findByRole('alert')).toHaveTextContent(/Try again/);
    expect(notes()).toHaveLength(0);
  });

  it('portfolio: a failed list refresh keeps the pins and rows with a note', async () => {
    renderApp('/');
    await waitFor(() => expect(pins()).toHaveLength(10));
    server.use(http.get('*/v1/projects', problem(500)));
    await tick(LIVE_REFRESH_MS);
    await waitFor(() => expect(notes().length).toBeGreaterThan(0));
    expect(pins()).toHaveLength(10);
    expect(
      within(screen.getByRole('list', { name: 'Projects' })).getAllByRole('listitem'),
    ).toHaveLength(10);
    expect(screen.queryAllByRole('alert')).toHaveLength(0);
  });
});

describe('QA S4-06 RefreshFailedNote accessibility (re-check of 7319cfe)', () => {
  const failEquipment = () =>
    server.use(http.get('*/v1/projects/:projectId/equipment/summary', problem(500)));
  const box = () => screen.getByRole('region', { name: 'Equipment' });

  // FINDING R1 (low-medium), fixed: the status text is "Could not refresh; showing data as of
  // 14:00 (Dubai)." and stays the same through an outage; the time of the last try ("Last try
  // 14:02") is outside the live region.
  it('the status text does not change while the same outage goes on', async () => {
    await openProject();
    failEquipment();
    await tick(LIVE_REFRESH_MS);
    const status = await within(box()).findByRole('status');
    const first = status.textContent;
    await tick(LIVE_REFRESH_MS);
    await waitFor(() => expect(within(box()).getByRole('status')).toBeInTheDocument());
    expect(within(box()).getByRole('status').textContent).toBe(first);
    expect(first).not.toMatch(/Last try/);
  });

  // FINDING R2 (medium, WCAG 2.4.3), fixed: before retrying, focus moves to the box (the section,
  // tabIndex -1), so it stays there when the note and its button go away.
  it('focus stays in the box after a successful "Try again"', async () => {
    await openProject();
    failEquipment();
    await tick(LIVE_REFRESH_MS);
    const retry = await within(box()).findByRole('button', { name: 'Try again: Equipment' });
    server.resetHandlers();
    server.use(configHandler(() => 'test-key'));
    retry.focus();
    fireEvent.click(retry);
    await waitFor(() => expect(within(box()).queryByRole('status')).toBeNull());
    expect(box().contains(document.activeElement)).toBe(true);
  });

  it('focus goes back to "Try again" when the retry fails again', async () => {
    await openProject();
    failEquipment();
    await tick(LIVE_REFRESH_MS);
    const retry = await within(box()).findByRole('button', { name: 'Try again: Equipment' });
    retry.focus();
    fireEvent.click(retry);
    await waitFor(() =>
      expect(document.activeElement).toBe(
        within(box()).getByRole('button', { name: 'Try again: Equipment' }),
      ),
    );
  });

  // R3 (WCAG 2.4.3), fixed: the button is never disabled (that drops focus); while a request runs it
  // is aria-disabled and a click does nothing. The e2e spec checks focus in Chromium.
  it('the button is aria-disabled, never disabled, while a refresh runs, and ignores clicks', async () => {
    await openProject();
    failEquipment();
    await tick(LIVE_REFRESH_MS);
    const retry = await within(box()).findByRole('button', { name: 'Try again: Equipment' });
    let calls = 0;
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    server.use(
      http.get('*/v1/projects/:projectId/equipment/summary', async () => {
        calls += 1;
        await gate;
        return problem(500)();
      }),
    );
    fireEvent.click(retry);
    await waitFor(() => expect(retry).toHaveAttribute('aria-disabled', 'true'));
    expect(retry).not.toBeDisabled();
    fireEvent.click(retry);
    fireEvent.click(retry);
    release();
    await waitFor(() => expect(retry).not.toHaveAttribute('aria-disabled'));
    expect(calls).toBe(1);
  });

  // Low, fixed: every note's button says which data it retries.
  it('each retry button has its own name ("Try again: Equipment", "Try again: Energy")', async () => {
    await openProject();
    server.use(
      http.get('*/v1/projects/:projectId/equipment/summary', problem(500)),
      http.get('*/v1/projects/:projectId/energy/summary', problem(500)),
    );
    await tick(LIVE_REFRESH_MS);
    await waitFor(() =>
      expect(screen.getAllByRole('button', { name: /^Try again: / })).toHaveLength(2),
    );
    const names = screen
      .getAllByRole('button', { name: /^Try again: / })
      .map((b) => b.getAttribute('aria-label'));
    expect(names.sort()).toEqual(['Try again: Energy', 'Try again: Equipment']);
  });
});

describe('QA S4-06 screen readers', () => {
  it('a refresh with unchanged data changes no live-region text and adds no alert or status', async () => {
    await openProject();
    await tick(1_000);
    const live = () =>
      [...document.querySelectorAll('[aria-live], [role="status"], [role="alert"]')].map(
        (el) => el.textContent,
      );
    const before = live();
    // The refresh is in flight between these two checks too: nothing says "Loading" meanwhile.
    await tick(LIVE_REFRESH_MS);
    expect(live()).toEqual(before);
    await tick(LIVE_REFRESH_MS);
    expect(live()).toEqual(before);
    expect(screen.queryByText(/loading/i)).toBeNull();
  });

  it('no "live" or "push" wording on the project page or the portfolio', async () => {
    await openProject();
    expect(document.body.textContent).not.toMatch(/\blive\b|\bpush\b|real[- ]time/i);
  });
});

describe('QA S4-06 pages that refreshed before still do', () => {
  it('energy page: summary and energy assets every 60 s, nothing while hidden, nothing after leaving', async () => {
    const requests = countRequests();
    renderApp(`/projects/${projectA.id}/energy`);
    await waitFor(() =>
      expect(requests.count(`${base(projectA.id)}/energy/assets`)).toBeGreaterThan(0),
    );
    await tick(1_000);
    const e0 = requests.count(`${base(projectA.id)}/energy/summary`);
    const a0 = requests.count(`${base(projectA.id)}/energy/assets`);
    await tick(2 * LIVE_REFRESH_MS);
    expect(requests.count(`${base(projectA.id)}/energy/summary`) - e0).toBe(2);
    expect(requests.count(`${base(projectA.id)}/energy/assets`) - a0).toBe(2);

    act(() => setHidden(true));
    const hidden = requests.all.length;
    await tick(3 * LIVE_REFRESH_MS);
    expect(requests.all.length).toBe(hidden);
    act(() => setHidden(false));

    await go('/elsewhere');
    await screen.findByText('Somewhere else');
    const left = requests.all.length;
    await tick(2 * LIVE_REFRESH_MS);
    expect(requests.all.slice(left)).toEqual([]);
  });
});
