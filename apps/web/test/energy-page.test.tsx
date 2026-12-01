import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { MemoryRouter, Route, Routes } from 'react-router';
import { describe, expect, it } from 'vitest';
import type { PermissionKey } from '@nexus/shared';
import { AccessProvider } from '../src/auth';
import { EnergyPage } from '../src/features/energy/EnergyPage';
import { mockEnergySummary } from '../src/test/projectLive';
import { SAMPLE_PROJECTS } from '../src/test/sampleProjects';
import { server } from '../src/test/server';

const project = SAMPLE_PROJECTS[0]!;
const ADMIN: PermissionKey[] = [
  'portfolio.read',
  'project.read',
  'asset.read',
  'telemetry.history',
];

function renderPage(path = `/projects/${project.id}/energy`, permissions = ADMIN) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <AccessProvider access={{ status: 'signed-in', permissions, allProjects: false }}>
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={[path]}>
          <Routes>
            <Route path="projects/:projectId/energy" element={<EnergyPage />} />
            <Route path="assets/:assetId" element={<p>Asset page</p>} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>
    </AccessProvider>,
  );
}

describe('energy page: ribbon (S5-06)', () => {
  it('shows the counts by type and by DATOMS status exactly as returned, and the freshness labels', async () => {
    renderPage();
    expect(await screen.findByRole('heading', { name: project.name, level: 1 })).toBeVisible();
    const assets = await screen.findByRole('region', { name: 'Energy assets' });
    expect(within(assets).getByText('3')).toBeInTheDocument();
    expect(within(assets).getByText(/Newest data/)).toBeInTheDocument();

    const byType = screen.getByRole('list', { name: 'Energy assets by type' });
    const typeRows = [...byType.querySelectorAll(':scope > li')];
    expect(typeRows.map((li) => li.querySelector('p')?.textContent)).toEqual([
      'Diesel generator2',
      'Solar1',
    ]);
    // The labels are DATOMS's own, each with its count.
    const byStatus = screen.getByRole('list', { name: 'Energy assets by DATOMS status' });
    expect(within(byStatus).getByText('running')).toBeInTheDocument();
    expect(within(byStatus).getByText('offline')).toBeInTheDocument();
    expect(within(byStatus).getByText('connected')).toBeInTheDocument();

    // DG-02 has had no packet for 5 days: offline (a label, not a status); nothing else is stale.
    const freshness = screen.getByRole('region', { name: 'Data freshness' });
    expect(within(freshness).getByText('offline')).toBeInTheDocument();
    expect(within(freshness).queryByText('stale')).toBeNull();
    expect(within(freshness).queryByText('no data yet')).toBeNull();
  });

  it('sums nothing: no total load, no ratio, no CO2', async () => {
    renderPage();
    await screen.findByRole('region', { name: 'Energy assets' });
    expect(screen.queryByText(/total|ratio|co2|share/i)).toBeNull();
  });

  it('shows site-level records with their values only when DATOMS sent some', async () => {
    renderPage();
    await screen.findByRole('region', { name: 'Energy assets' });
    expect(screen.queryByRole('region', { name: 'Site-level records' })).toBeNull();

    server.use(
      http.get('*/v1/projects/:projectId/energy/summary', ({ params }) => {
        const summary = mockEnergySummary(String(params['projectId']));
        return HttpResponse.json({
          ...summary,
          siteMetrics: [
            {
              ...summary.assets[0]!,
              assetId: 'b0000000-0000-4000-8000-000000000001',
              name: 'Site meter',
              values: [{ key: 'site_kw', displayName: null, unit: null, value: 0 }],
            },
          ],
        });
      }),
    );
    renderPage();
    const site = await screen.findByRole('region', { name: 'Site-level records' });
    // No display name: the raw key; no unit: none; a reported 0 stays 0.
    expect(within(site).getByText('site_kw')).toBeInTheDocument();
    expect(within(site).getByText('0')).toBeInTheDocument();
  });

  it('says "No data yet" when no energy asset has reported, never a zero time', async () => {
    server.use(
      http.get('*/v1/projects/:projectId/energy/summary', ({ params }) =>
        HttpResponse.json({
          ...mockEnergySummary(String(params['projectId'])),
          equipment: {
            total: 0,
            byType: [],
            byStatus: [],
            freshness: { newestPacketAt: null, noData: 0, stale: 0, offline: 0 },
          },
          assets: [],
        }),
      ),
    );
    renderPage();
    const assets = await screen.findByRole('region', { name: 'Energy assets' });
    expect(within(assets).getByText('No data yet')).toBeInTheDocument();
    expect(screen.getAllByText('No energy assets yet.').length).toBeGreaterThan(0);
  });
});

describe('energy page: states', () => {
  it('shows the not-found page for a project outside the scope (404)', async () => {
    renderPage('/projects/00000000-0000-4000-8000-0000000000ff/energy');
    expect(await screen.findByRole('heading', { name: 'Project not found' })).toBeVisible();
    expect(screen.queryByRole('region', { name: 'Energy assets' })).toBeNull();
  });

  it('shows an error with a retry when the summary fails', async () => {
    server.use(
      http.get('*/v1/projects/:projectId/energy/summary', () =>
        HttpResponse.json({ title: 'Service problem', status: 500 }, { status: 500 }),
      ),
    );
    renderPage();
    const alert = (await screen.findAllByRole('alert'))[0]!;
    expect(alert).toHaveTextContent('Service problem');
    expect(within(alert).getByRole('button', { name: 'Try again' })).toBeInTheDocument();
  });
});
