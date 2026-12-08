import type { DeviceCard, EnergyValues, PermissionKey } from '@nexus/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AccessProvider } from '../src/auth';
import { DeviceCardPage } from '../src/features/equipment/DeviceCardPage';
import { ExplorerPage } from '../src/features/explorer/ExplorerPage';
import { EnergyBox } from '../src/features/project/components/EnergyBox';
import { mockDeviceCard } from '../src/test/equipment';
import {
  EXPLORER_DG,
  explorerHandlers,
  mockDeviceCard as explorerCard,
} from '../src/test/explorer';
import { mockAssets } from '../src/test/projectLive';
import { SAMPLE_PROJECTS } from '../src/test/sampleProjects';
import { server } from '../src/test/server';
import { energyAsset, renderEnergy, serveEnergyData, setWidth, watt } from './energy-helpers';

/**
 * QA of Q93 (Ahmed 2026-12-07) in the browser: when newer readings carried no values, the values shown are the last
 * real ones and must carry THEIR time (`valuesTs`); "last seen" (`ts`) drives the Stale / Offline labels.
 * `it.fails` marks a known gap: it passes while the gap is there and turns red when it is closed.
 */
vi.mock('../src/features/energy/charts/echarts', () => ({
  createChart: () => ({ setOption: () => {}, resize: () => {}, dispose: () => {} }),
}));
vi.mock('../src/features/explorer/chart/EchartsCanvas', () => ({
  default: ({ label }: { label: string }) => <div role="img" aria-label={label} />,
}));

afterEach(() => {
  vi.unstubAllGlobals();
});

const project = SAMPLE_PROJECTS[0]!;
const ALL: PermissionKey[] = [
  'portfolio.read',
  'project.read',
  'asset.read',
  'telemetry.history',
  'explorer.use',
  'explorer.export',
];
const iso = (msAgo: number) => new Date(Date.now() - msAgo).toISOString();
const DAY = 86_400_000;

function providers(children: React.ReactNode, path: string, route: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <AccessProvider access={{ status: 'signed-in', permissions: ALL, allProjects: true }}>
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={[path]}>
          <Routes>
            <Route path={route} element={children} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>
    </AccessProvider>,
  );
}

describe('device card (Q93)', () => {
  const dg = () => mockAssets(project.id).find((a) => a.name === 'Diesel generator DG-01')!;
  function serveCard(latest: (c: DeviceCard) => DeviceCard['latest']) {
    server.use(
      http.get('*/v1/assets/:assetId', () => {
        const card = mockDeviceCard(project.id, dg());
        return HttpResponse.json({ ...card, latest: latest(card) });
      }),
    );
    return providers(<DeviceCardPage />, `/assets/${dg().id}`, 'assets/:assetId');
  }
  const values = async () => {
    await screen.findByRole('heading', { name: 'Diesel generator DG-01', level: 1 });
    return screen.getByRole('region', { name: 'Latest values' });
  };

  it('fresh last seen, 3-day-old values: values time shown, no Stale or Offline label', async () => {
    const ts = iso(30_000);
    const valuesTs = iso(3 * DAY);
    serveCard((c) => ({
      ...c.latest,
      ts,
      receivedAt: ts,
      valuesTs,
      stale: false,
      offline: false,
      values: c.latest.values.map((v) => ({ ...v, ts: valuesTs })),
    }));
    const region = await values();
    expect(within(region).getByText(/^Values as of/)).toBeInTheDocument();
    expect(region.querySelector(`time[datetime="${valuesTs}"]`)).not.toBeNull();
    expect(within(region).queryByText('Stale')).toBeNull();
    expect(within(region).queryByText('Offline')).toBeNull();
    expect(region.closest('[data-stale]') ?? region.querySelector('[data-stale]')).toBeNull();
  });

  it('old last seen: Stale and Offline come from the API flags (ts), with the values time too', async () => {
    const ts = iso(2 * DAY);
    const valuesTs = iso(3 * DAY);
    serveCard((c) => ({
      ...c.latest,
      ts,
      receivedAt: ts,
      valuesTs,
      stale: true,
      offline: true,
      values: c.latest.values.map((v) => ({ ...v, ts: valuesTs })),
    }));
    const region = await values();
    expect(within(region).getByText('Offline')).toBeInTheDocument();
    expect(within(region).getByText(/^Values as of/)).toBeInTheDocument();
  });

  it('only readings with no values: "—" and the last seen time, never a zero', async () => {
    const ts = iso(30_000);
    serveCard((c) => ({ ...c.latest, ts, receivedAt: ts, valuesTs: null, values: [] }));
    const region = await values();
    expect(within(region).getByText(/No reading so far carried a value/)).toBeInTheDocument();
    expect(within(region).queryByText(/^Values as of/)).toBeNull();
    expect(within(region).queryByText(/^0(\.0+)?\b/)).toBeNull();
  });

  it('an older API without valuesTs shows no separate values time (additive field)', async () => {
    serveCard((c) => {
      const rest = { ...c.latest };
      delete rest.valuesTs;
      return rest;
    });
    const region = await values();
    expect(within(region).queryByText(/^Values as of/)).toBeNull();
  });
});

describe('explorer packet line (Q93)', () => {
  it('shows "Values as of" next to the latest packet when the times differ', async () => {
    const valuesTs = '2026-11-28T06:00:00.000Z';
    server.use(...explorerHandlers());
    // Added after, so it is matched first (msw prepends).
    server.use(
      http.get('*/v1/assets/:assetId', ({ params }) => {
        const card = explorerCard(String(params['assetId']))!;
        return HttpResponse.json({ ...card, latest: { ...card.latest, valuesTs } });
      }),
    );
    providers(
      <ExplorerPage />,
      `/explorer?project=${project.id}&asset=${EXPLORER_DG().id}`,
      'explorer',
    );
    const line = await screen.findByText(/^Values as of/);
    expect(line.querySelector(`time[datetime="${valuesTs}"]`)).not.toBeNull();
    expect(screen.getByText(/^Latest packet/)).toBeInTheDocument();
  });
});

describe('energy screens (Q93): the values must show their own time', () => {
  const VALUES_TS = iso(3 * DAY);
  /** The DG Set group: a region with a table on desktop, a section with cards on mobile. */
  const dgGroup = async () =>
    (await screen.findByRole('heading', { name: /DG Set/ })).closest('section') as HTMLElement;
  const carried = (): EnergyValues => ({
    ...energyAsset(1, 'DG-3020', 'diesel_generator', 'running', [watt(312.5)], 30),
    valuesTs: VALUES_TS,
  });

  // Known gap (Medium): EnergyBox passes valuesTs to ReportedValues, which uses the time only when there are NO
  // values; with values the row shows "Updated <ts>" only, so 3-day-old values read as fresh. docs/11 says the energy
  // box shows valuesTs as the time of its values.
  it.fails(
    'project page energy box shows the values time of an asset whose values are older than last seen',
    async () => {
      serveEnergyData([carried()]);
      providers(
        <EnergyBox projectId={project.id} />,
        `/projects/${project.id}`,
        'projects/:projectId',
      );
      const list = await screen.findByRole('list', { name: 'Energy assets' });
      expect(within(list).getByText('312.5 kW')).toBeInTheDocument();
      expect(list.querySelector(`time[datetime="${VALUES_TS}"]`)).not.toBeNull();
    },
  );

  it('(current behaviour of the gap above) the energy box shows only the last seen time', async () => {
    serveEnergyData([carried()]);
    providers(
      <EnergyBox projectId={project.id} />,
      `/projects/${project.id}`,
      'projects/:projectId',
    );
    const list = await screen.findByRole('list', { name: 'Energy assets' });
    expect(within(list).getByText('312.5 kW')).toBeInTheDocument();
    expect(within(list).getByText('Updated')).toBeInTheDocument();
    expect(list.querySelector(`time[datetime="${VALUES_TS}"]`)).toBeNull();
  });

  // Known gap (Medium): the energy page (S5-07 table on desktop, cards on mobile) shows each asset's values with
  // "Last data" = ts only; nothing on the page reads valuesTs. docs/10 says the UI shows "values as of valuesTs".
  it.fails('energy page table (desktop) shows the values time', async () => {
    setWidth(1280);
    serveEnergyData([carried()]);
    renderEnergy();
    const region = await dgGroup();
    expect(within(region).getByText('312.5 kW')).toBeInTheDocument();
    expect(region.querySelector(`time[datetime="${VALUES_TS}"]`)).not.toBeNull();
  });

  it.fails('energy page cards (mobile, 375 px) show the values time', async () => {
    setWidth(375);
    serveEnergyData([carried()]);
    renderEnergy();
    const region = await dgGroup();
    expect(within(region).getByText('312.5 kW')).toBeInTheDocument();
    expect(region.querySelector(`time[datetime="${VALUES_TS}"]`)).not.toBeNull();
  });

  it('(current behaviour) the energy page shows the values with the last seen time only, desktop and mobile', async () => {
    for (const width of [1280, 375]) {
      setWidth(width);
      serveEnergyData([carried()]);
      const view = renderEnergy();
      const region = await dgGroup();
      expect(within(region).getByText('312.5 kW')).toBeInTheDocument();
      expect(region.querySelector(`time[datetime="${VALUES_TS}"]`)).toBeNull();
      view.unmount();
    }
  });
});
