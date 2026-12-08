import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AccessProvider, type Access } from '../src/auth';
import type { MapAdapterProps } from '../src/components/map/adapter';
import { ProjectPage } from '../src/features/project/ProjectPage';
import { configHandler } from '../src/test/handlers';
import { mockAssets, mockEnergySummary } from '../src/test/projectLive';
import { SAMPLE_PROJECTS } from '../src/test/sampleProjects';
import { server } from '../src/test/server';

const last = vi.hoisted(() => ({ props: undefined as MapAdapterProps | undefined }));
vi.mock('../src/components/map/arcgis/ArcgisMap', () => ({
  default: (props: MapAdapterProps) => {
    last.props = props;
    return <div data-testid="adapter" data-mode={props.mode} />;
  },
}));

const project = SAMPLE_PROJECTS[0]!;
const assets = () => mockAssets(project.id);
const byName = (name: string) => assets().find((a) => a.name === name)!;

/** Fake window width for matchMedia `(min-width: Npx)` queries. */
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
afterEach(() => vi.unstubAllGlobals());

function renderPage(path = `/projects/${project.id}`, access?: Access) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const page = (
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="projects/:projectId" element={<ProjectPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>
  );
  return render(access ? <AccessProvider access={access}>{page}</AccessProvider> : page);
}

const withKey = () => server.use(configHandler(() => 'test-key'));
const list = () => screen.findByRole('list', { name: 'Assets' });

describe('project page: header, boxes and list', () => {
  it('shows the project, its state as text, and a way back to the portfolio', async () => {
    renderPage();
    expect(
      await screen.findByRole('heading', { name: 'Sample project 01', level: 1 }),
    ).toBeVisible();
    expect(screen.getByText('Active')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Back to portfolio' })).toHaveAttribute('href', '/');
  });

  it('Box 2 shows the count per type and per DATOMS status exactly as returned', async () => {
    renderPage();
    const byType = (await screen.findAllByRole('list', { name: 'By asset type' }))[0]!;
    const box = byType.closest('section')!;
    expect(within(box).getByText('4')).toBeInTheDocument(); // total of the 4 non-energy assets
    expect(byType.querySelectorAll(':scope > li')).toHaveLength(3); // tower crane, forklift, truck
    // The label is DATOMS's, and an asset with no status is said so (no 0, no guess).
    expect(within(box).getAllByText('running').length).toBeGreaterThan(0);
    expect(within(box).getAllByText('No status yet').length).toBeGreaterThan(0);
    // Freshness: counts above zero only, never an idle or hoist row.
    expect(within(box).getByText(/1 stale/)).toBeInTheDocument();
    expect(within(box).getByText(/1 no data for 24 h/)).toBeInTheDocument();
    expect(within(box).getByText(/1 no data yet/)).toBeInTheDocument();
    expect(within(box).queryByText(/idle|hoist/i)).toBeNull();
  });

  it('Box 3 shows each energy asset with display names, units and times, and sums nothing', async () => {
    renderPage();
    const rows = await screen.findByRole('list', { name: 'Energy assets' });
    const box = rows.closest('section')!;
    const dg1 = within(rows)
      .getAllByRole('listitem')
      .find((li) => within(li).queryByText('Diesel generator DG-01'))!;
    expect(within(dg1).getByText('Active power')).toBeInTheDocument();
    expect(within(dg1).getByText('312.5 kW')).toBeInTheDocument();
    expect(within(dg1).getByText('18,432.25 kWh')).toBeInTheDocument();
    expect(within(dg1).getByText(/Updated/)).toBeInTheDocument();
    // A reported 0 stays 0; an asset with no packet for 24 h says so with its last data time (Q78 (b)).
    const dg2 = within(rows)
      .getAllByRole('listitem')
      .find((li) => within(li).queryByText('Diesel generator DG-02'))!;
    expect(within(dg2).getByText('0 kW')).toBeInTheDocument();
    expect(within(dg2).getByText('No data for 24 h')).toBeInTheDocument();
    expect(within(dg2).queryByText('Offline')).toBeNull();
    // No total, no ratio: only the per-asset rows.
    expect(within(box).queryByText(/total|ratio|co2/i)).toBeNull();
  });

  it('links to the paged list only when the API says the energy list is truncated', async () => {
    renderPage();
    const rows = await screen.findByRole('list', { name: 'Energy assets' });
    expect(
      within(rows.closest('section')!).queryByRole('link', { name: /See all energy assets/ }),
    ).toBeNull();

    server.use(
      http.get('*/v1/projects/:projectId/energy/summary', ({ params }) =>
        HttpResponse.json({
          ...mockEnergySummary(String(params['projectId'])),
          assetsTruncated: true,
        }),
      ),
    );
    renderPage();
    const link = await screen.findByRole('link', { name: 'See all energy assets' });
    expect(link).toHaveAttribute('href', `/projects/${project.id}/energy`);
  });

  it('lists every asset with its status text and freshness, and says "No position" where there is none', async () => {
    renderPage();
    const rows = await list();
    expect(within(rows).getAllByRole('listitem')).toHaveLength(7);
    const truck = within(rows)
      .getAllByRole('listitem')
      .find((li) => within(li).queryByText('Truck T-01'))!;
    expect(within(truck).getByText('No position')).toBeInTheDocument();
    expect(within(truck).getByText('No status yet')).toBeInTheDocument();
    expect(within(truck).getByText('No data for 24 h')).toBeInTheDocument();
    const forklift = within(rows)
      .getAllByRole('listitem')
      .find((li) => within(li).queryByText('Forklift F-01'))!;
    expect(within(forklift).getByText('Stale')).toBeInTheDocument();
    expect(within(forklift).getByText('stopped')).toBeInTheDocument();
    // An asset that never reported a packet is "No data yet", not a time.
    const crane2 = within(rows)
      .getAllByRole('listitem')
      .find((li) => within(li).queryByText('Tower crane TC-02'))!;
    expect(within(crane2).getByText('No data yet')).toBeInTheDocument();
    expect(screen.getByText('7 assets, 6 on the map')).toBeInTheDocument();
  });

  it('filters by name and by a status present in the data', async () => {
    const user = userEvent.setup();
    renderPage();
    const rows = await list();
    await user.type(screen.getByLabelText('Search assets by name'), 'crane');
    expect(within(rows).getAllByRole('listitem')).toHaveLength(2);
    await user.clear(screen.getByLabelText('Search assets by name'));
    const select = screen.getByLabelText('Filter by DATOMS status');
    // Options come from the data: the labels DATOMS reported plus "No status yet".
    const options = within(select)
      .getAllByRole('option')
      .map((o) => o.textContent);
    expect(options).toEqual([
      'All statuses',
      'No status yet',
      'connected',
      'offline',
      'running',
      'stopped',
    ]);
    await user.selectOptions(select, 'running');
    expect(within(rows).getAllByRole('listitem')).toHaveLength(2);
  });
});

describe('project page: states', () => {
  it('shows the not-found page for a project outside the scope (404)', async () => {
    renderPage('/projects/00000000-0000-4000-8000-0000000000ff');
    expect(await screen.findByRole('heading', { name: 'Project not found' })).toBeVisible();
    expect(screen.queryByRole('region', { name: 'Equipment' })).toBeNull();
  });

  it('shows an error with a retry when the asset list fails, and the boxes still work', async () => {
    server.use(
      http.get('*/v1/projects/:projectId/assets', () =>
        HttpResponse.json({ title: 'Service problem', status: 500 }, { status: 500 }),
      ),
    );
    renderPage();
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Service problem');
    expect(within(alert).getByRole('button', { name: /retry|try again/i })).toBeInTheDocument();
    expect(await screen.findByRole('region', { name: 'Equipment' })).toBeVisible();
  });

  it('shows empty states, never zeros for missing data, when the project has no assets', async () => {
    server.use(
      http.get('*/v1/projects/:projectId/assets', () =>
        HttpResponse.json({ items: [], nextCursor: null }),
      ),
      http.get('*/v1/projects/:projectId/equipment/summary', ({ params }) =>
        HttpResponse.json({
          projectId: params['projectId'],
          total: 0,
          byType: [],
          byStatus: [],
          freshness: { newestPacketAt: null, noData: 0, stale: 0, offline: 0 },
          thresholds: { staleAfterSeconds: 300, offlineAfterSeconds: 86400 },
        }),
      ),
    );
    renderPage();
    expect(await screen.findByText('No assets yet')).toBeInTheDocument();
    const box = await screen.findByRole('region', { name: 'Equipment' });
    await within(box).findByText('No equipment is assigned to this project yet.');
    expect(within(box).getByText('No data yet')).toBeInTheDocument();
  });

  it('draws no pins, list or panel from cached assets once asset.read is lost', async () => {
    withKey();
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const crane = byName('Tower crane TC-01');
    const tree = (access: Access) => (
      <AccessProvider access={access}>
        <QueryClientProvider client={client}>
          <MemoryRouter initialEntries={[`/projects/${project.id}?asset=${crane.id}`]}>
            <Routes>
              <Route path="projects/:projectId" element={<ProjectPage />} />
            </Routes>
          </MemoryRouter>
        </QueryClientProvider>
      </AccessProvider>
    );
    const granted: Access = {
      status: 'signed-in',
      permissions: ['project.read', 'asset.read'],
      allProjects: false,
    };
    const view = render(tree(granted));
    await screen.findByRole('region', { name: 'Selected asset' });
    await waitFor(() => expect(last.props!.layers[0]!.markers).toHaveLength(6));
    view.rerender(tree({ status: 'signed-in', permissions: ['project.read'], allProjects: false }));
    await waitFor(() => expect(last.props!.layers[0]!.markers).toHaveLength(0));
    expect(screen.queryByRole('region', { name: 'Selected asset' })).toBeNull();
    expect(screen.queryByRole('list', { name: 'Assets' })).toBeNull();
    expect(screen.getByText('The asset list is not available to your role.')).toBeInTheDocument();
  });

  it('does not ask for the asset list when a signed-in user lacks asset.read', async () => {
    const asked = vi.fn();
    server.use(
      http.get('*/v1/projects/:projectId/assets', () => {
        asked();
        return HttpResponse.json({ items: [], nextCursor: null });
      }),
    );
    renderPage(`/projects/${project.id}`, {
      status: 'signed-in',
      permissions: ['project.read'],
      allProjects: false,
    });
    expect(await screen.findByText('The asset list is not available to your role.')).toBeVisible();
    expect((await screen.findAllByRole('list', { name: 'By asset type' }))[0]).toBeVisible();
    expect(asked).not.toHaveBeenCalled();
  });

  it('pages through every asset page so the pins are the whole project', async () => {
    const all = assets();
    server.use(
      http.get('*/v1/projects/:projectId/assets', ({ request }) => {
        const cursor = new URL(request.url).searchParams.get('cursor');
        return cursor
          ? HttpResponse.json({ items: all.slice(4), nextCursor: null })
          : HttpResponse.json({ items: all.slice(0, 4), nextCursor: 'next' });
      }),
    );
    renderPage();
    const rows = await list();
    await waitFor(() => expect(within(rows).getAllByRole('listitem')).toHaveLength(7));
  });
});

describe('project page: map pins (S4-05)', () => {
  it('gives <MapView> one pin per asset with a position: type icon, status colour key, name', async () => {
    withKey();
    renderPage();
    await screen.findByTestId('adapter');
    await list();
    await waitFor(() => expect(last.props!.layers[0]!.markers).toHaveLength(6));
    const markers = last.props!.layers[0]!.markers;
    expect(markers.every((m) => m.kind === 'asset')).toBe(true);
    expect(last.props!.layers[0]!.cluster).toBe(true);
    const crane = byName('Tower crane TC-01');
    expect(markers.find((m) => m.id === crane.id)).toMatchObject({
      icon: 'tower-crane',
      colorKey: 'running',
      label: 'Tower crane TC-01',
      lat: crane.latitude,
      lng: crane.longitude,
    });
    // Icon by type code; an unmapped DATOMS label stays "unknown", never a borrowed colour.
    const iconOf = (name: string) => markers.find((m) => m.id === byName(name).id)!;
    expect(iconOf('Diesel generator DG-01').icon).toBe('generator');
    expect(iconOf('Forklift F-01').icon).toBe('forklift');
    expect(iconOf('Solar inverter SI-01')).toMatchObject({ icon: 'solar', colorKey: 'unknown' });
    expect(iconOf('Tower crane TC-02')).toMatchObject({ colorKey: 'unknown' });
    // The asset with no position is not a pin.
    expect(markers.some((m) => m.id === byName('Truck T-01').id)).toBe(false);
  });

  it('selecting a row marks that pin as selected and centres the camera on it without a fixed zoom', async () => {
    withKey();
    const user = userEvent.setup();
    renderPage();
    await screen.findByTestId('adapter');
    const rows = await list();
    const crane = byName('Tower crane TC-01');
    await user.click(within(rows).getByRole('button', { name: /Tower crane TC-01/ }));
    await waitFor(() =>
      expect(last.props!.layers[0]!.markers.find((m) => m.id === crane.id)?.selected).toBe(true),
    );
    expect(last.props!.focus).toEqual({ centerOn: { lat: crane.latitude, lng: crane.longitude } });
  });

  it('clicking a pin selects the asset and opens its panel', async () => {
    withKey();
    renderPage();
    await screen.findByTestId('adapter');
    await list();
    const dg = byName('Diesel generator DG-01');
    await waitFor(() => expect(last.props!.onMarkerClick).toBeDefined());
    act(() =>
      last.props!.onMarkerClick!(last.props!.layers[0]!.markers.find((m) => m.id === dg.id)!),
    );
    const panel = await screen.findByRole('region', { name: 'Selected asset' });
    expect(within(panel).getByRole('heading', { name: 'Diesel generator DG-01' })).toBeVisible();
  });

  it('a selected asset with no position has a panel but no pin', async () => {
    const user = userEvent.setup();
    renderPage(`/projects/${project.id}?asset=${byName('Truck T-01').id}`);
    const panel = await screen.findByRole('region', { name: 'Selected asset' });
    expect(within(panel).getByText('Not shown on the map')).toBeInTheDocument();
    await user.click(within(panel).getByRole('button', { name: 'Close asset panel' }));
    expect(screen.queryByRole('region', { name: 'Selected asset' })).toBeNull();
  });
});

describe('asset side panel (S4-07)', () => {
  it('shows type, DATOMS status and since, last packet, freshness label, location time and values', async () => {
    const user = userEvent.setup();
    renderPage();
    const rows = await list();
    await user.click(within(rows).getByRole('button', { name: /Diesel generator DG-01/ }));
    const panel = await screen.findByRole('region', { name: 'Selected asset' });
    expect(within(panel).getByText('Diesel generator')).toBeInTheDocument(); // type
    expect(within(panel).getByText('running')).toBeInTheDocument(); // DATOMS status as text
    expect(within(panel).getByText('Status since')).toBeInTheDocument();
    expect(within(panel).getByText('observed by Nexus')).toBeInTheDocument();
    expect(within(panel).getByText(/Updated/)).toBeInTheDocument(); // last packet
    expect(within(panel).getByText(/Location time/)).toBeInTheDocument();
    // Latest values: the approved energy values from the energy summary, as reported.
    const values = await within(panel).findByLabelText('Diesel generator DG-01 latest values');
    expect(within(values).getByText('312.5 kW')).toBeInTheDocument();
    expect(within(panel).getByRole('link', { name: 'Open the equipment page' })).toHaveAttribute(
      'href',
      `/projects/${project.id}/equipment`,
    );
    // S6-07: the panel opens the asset's device card.
    expect(within(panel).getByRole('link', { name: 'Open device card' })).toHaveAttribute(
      'href',
      `/assets/${byName('Diesel generator DG-01').id}`,
    );
  });

  it('says plainly that values for other assets arrive with the device card (S6-02), and invents none', async () => {
    const user = userEvent.setup();
    renderPage();
    const rows = await list();
    await user.click(within(rows).getByRole('button', { name: /Forklift F-01/ }));
    const panel = await screen.findByRole('region', { name: 'Selected asset' });
    expect(within(panel).getByText('Stale')).toBeInTheDocument();
    expect(
      await within(panel).findByText(/Latest values for this asset are not available here yet/),
    ).toBeInTheDocument();
  });

  it('shows "—" for every missing value: no status, no packet, no make', async () => {
    const user = userEvent.setup();
    renderPage();
    const rows = await list();
    await user.click(within(rows).getByRole('button', { name: /Tower crane TC-02/ }));
    const panel = await screen.findByRole('region', { name: 'Selected asset' });
    expect(within(panel).getByText('No status yet')).toBeInTheDocument();
    expect(within(panel).getAllByText('No data yet').length).toBeGreaterThan(0);
    expect(within(panel).getAllByText('—').length).toBeGreaterThanOrEqual(2); // make/model, status since
  });

  it('keeps the selection in the URL (?asset=), so a link reproduces the open panel', async () => {
    renderPage(`/projects/${project.id}?asset=${byName('Forklift F-01').id}`);
    const panel = await screen.findByRole('region', { name: 'Selected asset' });
    expect(within(panel).getByRole('heading', { name: 'Forklift F-01' })).toBeVisible();
    // An id that is not in the project opens nothing.
  });

  it('opens as a bottom sheet on a phone and closes back to the list', async () => {
    setWidth(390);
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole('tab', { name: 'List' }));
    const rows = await list();
    await user.click(within(rows).getByRole('button', { name: /Forklift F-01/ }));
    const dialog = await screen.findByRole('dialog', { name: 'Forklift F-01' });
    expect(within(dialog).getByText('DATOMS status')).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });
});

describe('project page on a phone', () => {
  it('has Map, List and Boxes tabs, and the boxes fold behind a Details button', async () => {
    setWidth(390);
    const user = userEvent.setup();
    renderPage();
    const tabs = await screen.findByRole('tablist', { name: 'Project view' });
    expect(
      within(tabs)
        .getAllByRole('tab')
        .map((t) => t.textContent),
    ).toEqual(['Map', 'List', 'Boxes']);
    expect(screen.getByRole('tab', { name: 'Map' })).toHaveAttribute('aria-selected', 'true');
    await user.click(screen.getByRole('tab', { name: 'Boxes' }));
    expect(screen.getByRole('tab', { name: 'Boxes' })).toHaveAttribute('aria-selected', 'true');
    const box = await screen.findByRole('region', { name: 'Equipment' });
    const toggle = await within(box).findByRole('button', { name: 'Details' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await user.click(toggle);
    expect(within(box).getByRole('button', { name: 'Hide details' })).toHaveAttribute(
      'aria-expanded',
      'true',
    );
  });
});
