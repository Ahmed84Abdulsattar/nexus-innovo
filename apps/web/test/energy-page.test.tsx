import { screen, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { describe, expect, it, vi } from 'vitest';
import { mockEnergySummary } from '../src/test/projectLive';
import { server } from '../src/test/server';
import { energyPath, project, renderEnergy } from './energy-helpers';

// jsdom has no canvas: the chart module is a no-op here (the charts are tested in energy-charts).
vi.mock('../src/features/energy/charts/echarts', () => ({
  createChart: () => ({ setOption: () => {}, resize: () => {}, dispose: () => {} }),
}));

const renderPage = (path = energyPath) => renderEnergy(path);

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

    // DG-02 has had no packet for 5 days: "no data for 24 h" (a label, not a status, Q78 (b));
    // nothing else is stale. The DATOMS status `offline` above keeps its own label.
    const freshness = screen.getByRole('region', { name: 'Data freshness' });
    expect(within(freshness).getByText('no data for 24 h')).toBeInTheDocument();
    expect(within(freshness).queryByText('stale')).toBeNull();
    expect(within(freshness).queryByText('no data yet')).toBeNull();
  });

  it('sums nothing: no total load, no ratio, no CO2', async () => {
    renderPage();
    await screen.findByRole('region', { name: 'Energy assets' });
    expect(screen.queryByText(/\b(total|ratio|co2|shares?)\b/i)).toBeNull();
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
