import { QueryClientProvider } from '@tanstack/react-query';
import { render } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router';
import { vi } from 'vitest';
import type { EnergyValues, LiveValue, PermissionKey, ProjectAssetItem } from '@nexus/shared';
import { createQueryClient } from '../src/app/queryClient';
import { AccessProvider } from '../src/auth';
import { EnergyPage } from '../src/features/energy/EnergyPage';
import { mockEnergySummary } from '../src/test/projectLive';
import { SAMPLE_PROJECTS } from '../src/test/sampleProjects';
import { server } from '../src/test/server';

/** Shared set-up of the energy page tests (S5-06 to S5-08). */

export const project = SAMPLE_PROJECTS[0]!;
export const energyPath = `/projects/${project.id}/energy`;

export const ADMIN: PermissionKey[] = [
  'portfolio.read',
  'project.read',
  'asset.read',
  'telemetry.history',
];
/** The seeded viewer role: no `telemetry.history`. */
export const VIEWER: PermissionKey[] = ['portfolio.read', 'project.read', 'asset.read'];

function LocationProbe() {
  const location = useLocation();
  return <output data-testid="location">{location.search}</output>;
}

/**
 * Renders the energy page at `path` for a user holding `permissions`. Returns the query client (to
 * trigger a poll or inspect the cache) and `setPermissions`, which re-renders with other keys as if
 * the user's access changed while the page is open.
 */
export function renderEnergy(path = energyPath, permissions = ADMIN) {
  const client = createQueryClient({ retry: false });
  const tree = (keys: PermissionKey[]) => (
    <AccessProvider access={{ status: 'signed-in', permissions: keys, allProjects: false }}>
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={[path]}>
          <Routes>
            <Route
              path="projects/:projectId/energy"
              element={
                <>
                  <EnergyPage />
                  <LocationProbe />
                </>
              }
            />
            <Route path="assets/:assetId" element={<h1>Asset page</h1>} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>
    </AccessProvider>
  );
  const result = render(tree(permissions));
  return {
    ...result,
    client,
    setPermissions: (keys: PermissionKey[]) => result.rerender(tree(keys)),
  };
}

/** Fake window width for matchMedia `(min-width: Npx)` queries. */
export function setWidth(width: number) {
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

const ago = (seconds: number) => new Date(Date.now() - seconds * 1000).toISOString();
const id = (n: number) => `e0000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

export function energyAsset(
  n: number,
  name: string,
  assetType: string | null,
  status: string | null,
  values: LiveValue[],
  ageSeconds: number | null = 60,
): EnergyValues {
  return {
    assetId: id(n),
    externalId: String(40000 + n),
    name,
    assetType,
    statusSourceValue: status,
    statusDisplay: status === 'running' ? 'running' : status ? 'off' : 'unknown',
    ts: ageSeconds === null ? null : ago(ageSeconds),
    receivedAt: ageSeconds === null ? null : ago(ageSeconds),
    stale: ageSeconds !== null && ageSeconds > 300,
    offline: ageSeconds !== null && ageSeconds > 86_400,
    values,
  };
}

export const watt = (value: number): LiveValue => ({
  key: 'watt',
  displayName: 'Generator Total Active Power',
  unit: 'kW',
  energyRole: 'load',
  value,
});
export const enrg = (value: number): LiveValue => ({
  key: 'enrg',
  displayName: 'Generator Active Energy',
  unit: 'kWh',
  energyRole: null,
  value,
});
export const mtPower = (value: number): LiveValue => ({
  key: 'mt_power',
  displayName: 'Total Active Power',
  unit: 'kW',
  energyRole: 'load',
  value,
});
export const invPower = (value: number): LiveValue => ({
  key: 'inv_power',
  displayName: 'Inverter Total Power',
  unit: 'kW',
  energyRole: 'generation',
  value,
});
export const solEnrg = (value: number): LiveValue => ({
  key: 'sol_enrg',
  displayName: 'Solar Generation',
  unit: 'kWh',
  energyRole: 'generation',
  value,
});
export const fuelLitre = (value: number): LiveValue => ({
  key: 'fuel_litre',
  displayName: 'Fuel (Litre)',
  unit: 'L',
  energyRole: null,
  value,
});

/** A small mixed project: two DGs, a mains meter, a solar inverter and a fuel tank. */
export const MIXED: EnergyValues[] = [
  energyAsset(1, 'DG-3020', 'diesel_generator', 'running', [enrg(18432.25), watt(312.5)]),
  energyAsset(2, 'DG-2709', 'diesel_generator', 'stopped', [watt(0)], 5 * 86_400),
  energyAsset(3, 'Main incomer', 'mains', 'connected', [mtPower(120.75)]),
  energyAsset(4, 'Solar inverter 1', 'solar', 'connected', [invPower(84.2), solEnrg(1520)]),
  energyAsset(5, 'Diesel tank', 'fuel_tank', null, [], null),
];

const TYPE_NAMES: Record<string, string> = {
  diesel_generator: 'DG Set',
  mains: 'AC Sub-Meter',
  solar: 'Solar Inverter',
  fuel_tank: 'Fuel Tank',
};

/** Answers energy/assets (paged by offset), the summary's type names and /assets for these assets. */
export function serveEnergyData(items: readonly EnergyValues[]) {
  server.use(
    http.get('*/v1/projects/:projectId/energy/assets', ({ request }) => {
      const url = new URL(request.url);
      const limit = Number(url.searchParams.get('limit') ?? 50);
      const offset = Number(url.searchParams.get('cursor') ?? 0);
      const next = offset + limit < items.length ? String(offset + limit) : null;
      return HttpResponse.json({ items: items.slice(offset, offset + limit), nextCursor: next });
    }),
    http.get('*/v1/projects/:projectId/energy/summary', ({ params }) => {
      const base = mockEnergySummary(String(params['projectId']));
      const types = [...new Set(items.map((a) => a.assetType))];
      return HttpResponse.json({
        ...base,
        equipment: {
          ...base.equipment,
          total: items.length,
          byType: types.map((type) => ({
            assetType: type,
            displayName: type ? (TYPE_NAMES[type] ?? null) : null,
            category: 'energy',
            count: items.filter((a) => a.assetType === type).length,
            byStatus: [],
            freshness: { newestPacketAt: null, noData: 0, stale: 0, offline: 0 },
          })),
        },
        assets: items.slice(0, 200),
        assetsTruncated: items.length > 200,
      });
    }),
    http.get('*/v1/projects/:projectId/assets', () =>
      HttpResponse.json({
        items: items.map((a): ProjectAssetItem => ({
          id: a.assetId,
          externalId: a.externalId,
          name: a.name,
          assetType: a.assetType,
          assetTypeName: a.assetType ? (TYPE_NAMES[a.assetType] ?? null) : null,
          category: 'energy',
          make: null,
          model: null,
          statusSourceValue: a.statusSourceValue,
          statusDisplay: a.statusDisplay,
          statusSince: a.statusSourceValue === null ? null : '2026-11-30T06:15:00.000Z',
          lastPacketAt: a.ts,
          stale: a.stale,
          offline: a.offline,
          latitude: null,
          longitude: null,
          locationAt: null,
        })),
        nextCursor: null,
      }),
    ),
  );
}
