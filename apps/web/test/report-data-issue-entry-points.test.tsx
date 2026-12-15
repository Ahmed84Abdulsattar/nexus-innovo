import type { EnergySummary, EnergyValues, PermissionKey } from '@nexus/shared';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import axe from 'axe-core';
import { http, HttpResponse } from 'msw';
import type { ReactNode } from 'react';
import { Route, Routes } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EnergyPage } from '../src/features/energy/EnergyPage';
import { DeviceCardPage } from '../src/features/equipment/DeviceCardPage';
import { EquipmentPage } from '../src/features/equipment/EquipmentPage';
import { ExplorerPage } from '../src/features/explorer/ExplorerPage';
import { ProjectPage } from '../src/features/project/ProjectPage';
import {
  createDataIssuesFake,
  dataIssueHandlers,
  type DataIssuesFake,
} from '../src/test/dataIssues';
import { mockDeviceCard } from '../src/test/equipment';
import { EXPLORER_DG, EXPLORER_SOLAR, explorerHandlers } from '../src/test/explorer';
import { mockAssets, mockEnergySummary } from '../src/test/projectLive';
import { SAMPLE_PROJECTS } from '../src/test/sampleProjects';
import { server } from '../src/test/server';
import { renderWithDialog, setWidth, signedIn, VIEWER, without } from './data-issue-helpers';

vi.mock('../src/components/map/arcgis/ArcgisMap', () => ({ default: () => <div /> }));
vi.mock('../src/features/explorer/chart/EchartsCanvas', () => ({
  default: ({ label }: { label: string }) => <div role="img" aria-label={label} />,
}));
vi.mock('../src/features/energy/charts/echarts', () => ({
  default: { init: () => ({ setOption: () => {}, resize: () => {}, dispose: () => {} }) },
}));

/**
 * DI-05: where a report can start and exactly what each place sends (plan section 1, "Entry points"), for the seeded
 * viewer role, at 1440 and 390 px; and that none of them exists without `data_issue.report`.
 */
const NOW = new Date('2026-12-15T08:30:00.000Z');
const PROJECT = SAMPLE_PROJECTS[0]!;
const DG = mockAssets(PROJECT.id).find((a) => a.name === 'Diesel generator DG-01')!;
/** Read inside a test, so its times are on the frozen clock. */
const dg = () => mockAssets(PROJECT.id).find((a) => a.id === DG.id)!;
const EXPLORER: PermissionKey[] = [...VIEWER, 'explorer.use'];

let fake: DataIssuesFake;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: NOW });
  fake = createDataIssuesFake();
  server.use(...dataIssueHandlers(fake));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const pages: ReactNode = (
  <Routes>
    <Route path="projects/:projectId" element={<ProjectPage />} />
    <Route path="projects/:projectId/equipment" element={<EquipmentPage />} />
    <Route path="projects/:projectId/energy" element={<EnergyPage />} />
    <Route path="assets/:assetId" element={<DeviceCardPage />} />
    <Route path="explorer" element={<ExplorerPage />} />
  </Routes>
);
const open = (path: string, permissions: PermissionKey[] = VIEWER) =>
  renderWithDialog(pages, { path, access: signedIn(permissions) });

const buttons = () => screen.queryAllByRole('button', { name: /^Report a data issue/ });
const button = (about: string) =>
  screen.findByRole('button', { name: `Report a data issue: ${about}` });

/** Presses the button, writes a line, sends it, and returns the body the API got. */
async function reportFrom(opener: HTMLElement) {
  const user = userEvent.setup();
  await user.click(opener);
  const dialog = await screen.findByRole('dialog', { name: 'Report a data issue' });
  const text = dialog.textContent;
  fireEvent.change(within(dialog).getByRole('textbox'), { target: { value: 'Looks wrong' } });
  await user.click(within(dialog).getByRole('button', { name: 'Send' }));
  await within(dialog).findByText(/^Sent\./);
  await user.click(within(dialog).getByRole('button', { name: 'Close' }));
  await waitFor(() => expect(opener).toHaveFocus());
  return { body: fake.posted.at(-1), text };
}

describe.each([1440, 390])('at %i px', (width) => {
  beforeEach(() => setWidth(width));

  it('device card: the header sends the time of the values, a row sends its value’s key and time', async () => {
    const card = mockDeviceCard(PROJECT.id, dg());
    open(`/assets/${DG.id}`);
    const base = {
      projectId: PROJECT.id,
      assetId: DG.id,
      context: 'device_card',
      description: 'Looks wrong',
    };
    const header = await reportFrom(await button(DG.name));
    expect(header.body).toEqual({ ...base, dataFrom: card.latest.ts });
    await waitFor(() => expect(header.text).toContain(PROJECT.name));

    const value = card.latest.values[0]!;
    const row = await reportFrom(await button(value.displayName ?? value.key));
    expect(row.body).toEqual({ ...base, parameterKey: value.key, dataFrom: value.ts });
    // One button per value, plus the header's.
    expect(buttons()).toHaveLength(card.latest.values.length + 1);
  });

  it('asset side panel: sends the asset and its last packet time', async () => {
    open(`/projects/${PROJECT.id}?asset=${DG.id}`);
    const { body, text } = await reportFrom(await button(DG.name));
    expect(body).toEqual({
      projectId: PROJECT.id,
      assetId: DG.id,
      dataFrom: expect.any(String) as string,
      context: 'asset_panel',
      description: 'Looks wrong',
    });
    expect(text).toContain(PROJECT.name);
  });

  it('Box 2 and Box 3 headers: send the project only, and name their box (Q152)', async () => {
    open(`/projects/${PROJECT.id}`);
    for (const [about, context, label] of [
      ['Equipment', 'equipment_box', 'Equipment box on the project page'],
      ['Energy', 'energy_box', 'Energy box on the project page'],
    ] as const) {
      const { body, text } = await reportFrom(await button(about));
      expect(text).toContain(`Sent from${label}`);
      expect(body).toEqual({
        projectId: PROJECT.id,
        context,
        description: 'Looks wrong',
      });
    }
  });

  const READ_AT = '2026-12-15T08:27:00.000Z';
  const VALUES_AT = '2026-12-12T05:15:00.000Z';
  /** Box 3 and the energy page with these fields on every asset (the page reads both endpoints). */
  const serveEnergy = (fields: Partial<EnergyValues>) => {
    const summary = mockEnergySummary(PROJECT.id);
    const assets = summary.assets.map((asset) => ({ ...asset, ...fields }));
    const site = { ...assets[0]!, assetId: PROJECT.id, name: 'Site meter' };
    const body: EnergySummary = { ...summary, assets, siteMetrics: [site] };
    server.use(
      http.get('*/v1/projects/:id/energy/summary', () => HttpResponse.json(body)),
      http.get('*/v1/projects/:id/energy/assets', () =>
        HttpResponse.json({ items: assets, nextCursor: null }),
      ),
    );
  };

  it.each([
    ['the newest reading', { ts: READ_AT, valuesTs: READ_AT }, READ_AT, '15 Dec 2026, 12:27'],
    ['an older API with no valuesTs', { ts: READ_AT }, READ_AT, '15 Dec 2026, 12:27'],
    [
      'the last real values (Q93)',
      { ts: READ_AT, valuesTs: VALUES_AT },
      VALUES_AT,
      '12 Dec 2026, 09:15',
    ],
  ])(
    'a Box 3 value and an energy row send the time of %s, not of the page (Q142)',
    async (_name, times, dataFrom, shown) => {
      serveEnergy(times);
      const base = {
        projectId: PROJECT.id,
        assetId: DG.id,
        dataFrom,
        context: 'energy',
        description: 'Looks wrong',
      };
      const box = open(`/projects/${PROJECT.id}`);
      const opener = await button(`Active power, ${DG.name}`);
      // The report is sent later than the page was loaded: neither moment is the reading's time.
      vi.setSystemTime(NOW.getTime() + 25_000);
      const value = await reportFrom(opener);
      expect(value.body).toEqual({ ...base, parameterKey: 'watt' });
      expect(value.text).toContain(`Value on the page: 312.5 kW, ${shown}`);
      expect(value.text).toContain(`Time (Dubai)${shown}`);
      expect(await button('Active power, Site meter')).toBeInTheDocument();
      box.unmount();

      open(`/projects/${PROJECT.id}/energy`);
      const row = await reportFrom(await button(DG.name));
      expect(row.body).toEqual(base);
      expect(row.text).toContain(`Time (Dubai)${shown}`);
    },
  );

  it.each([
    ['no reading at all', { ts: null, valuesTs: null, receivedAt: null, values: [] }],
    ['a reading that carried no value', { ts: READ_AT, valuesTs: null, values: [] }],
  ])('an energy row with %s shows "—" and sends no time', async (_name, fields) => {
    serveEnergy(fields);
    open(`/projects/${PROJECT.id}/energy`);
    const { body, text } = await reportFrom(await button(DG.name));
    expect(body).toEqual({
      projectId: PROJECT.id,
      assetId: DG.id,
      context: 'energy',
      description: 'Looks wrong',
    });
    expect(text).toContain('Time (Dubai)—');
  });

  it('an equipment row sends the project and the asset', async () => {
    open(`/projects/${PROJECT.id}/equipment`);
    const { body, text } = await reportFrom(await button(DG.name));
    expect(body).toEqual({
      projectId: PROJECT.id,
      assetId: DG.id,
      context: 'equipment',
      description: 'Looks wrong',
    });
    expect(text).toContain(PROJECT.name);
  });

  it('is axe clean on the device card and the equipment page', async () => {
    for (const path of [`/assets/${DG.id}`, `/projects/${PROJECT.id}/equipment`]) {
      const { unmount } = open(path);
      await button(DG.name);
      const result = await axe.run(document.body, {
        rules: { 'color-contrast': { enabled: false }, region: { enabled: false } },
      });
      expect(result.violations.map((v) => `${v.id}: ${v.nodes[0]?.html}`)).toEqual([]);
      unmount();
    }
  });
});

describe('data explorer series', () => {
  beforeEach(() => {
    setWidth(1440);
    server.use(...explorerHandlers());
  });
  const series = (assetId: string, key: string) => `s=${assetId}:${key}`;

  it('sends the project the device was picked from, the key and the chart range', async () => {
    const solar = EXPLORER_SOLAR();
    open(
      `/explorer?project=${PROJECT.id}&asset=${DG.id}&${series(solar.id, 'inv_power')}&p=${solar.id}:${PROJECT.id}&range=7d`,
      EXPLORER,
    );
    const { body, text } = await reportFrom(await button(`${solar.name} · AC power`));
    expect(body).toEqual({
      projectId: PROJECT.id,
      assetId: solar.id,
      parameterKey: 'inv_power',
      dataFrom: '2026-12-08T08:30:00.000Z',
      dataTo: '2026-12-15T08:30:00.000Z',
      context: 'explorer',
      description: 'Looks wrong',
    });
    expect(text).toContain('08 Dec 2026, 12:30 to 15 Dec 2026, 12:30');
  });

  it('charting a tile keeps the project in the link, so a report stays possible after another pick', async () => {
    const user = userEvent.setup();
    open(`/explorer?project=${PROJECT.id}&asset=${EXPLORER_DG().id}`, EXPLORER);
    await user.click(await screen.findByRole('button', { name: /^Active power/ }));
    expect(screen.getByTestId('where')).toHaveTextContent(
      encodeURIComponent(`${EXPLORER_DG().id}:${PROJECT.id}`),
    );
    await button(`${EXPLORER_DG().name} · Active power`);
    await user.selectOptions(screen.getByLabelText('Device'), EXPLORER_SOLAR().id);
    expect(await button(`${EXPLORER_DG().name} · Active power`)).toBeInTheDocument();
  });

  it('offers nothing for a series whose project is not known, or without a valid range', async () => {
    const solar = EXPLORER_SOLAR();
    const { unmount } = open(`/explorer?${series(solar.id, 'inv_power')}`, EXPLORER);
    await screen.findByRole('button', { name: `Remove ${solar.name} · AC power` });
    expect(buttons()).toHaveLength(0);
    unmount();
    open(
      `/explorer?project=${PROJECT.id}&asset=${solar.id}&${series(solar.id, 'inv_power')}&range=custom&from=2026-12-02T00:00&to=2026-12-01T00:00`,
      EXPLORER,
    );
    await screen.findByRole('button', { name: 'Remove inv_power' });
    expect(buttons()).toHaveLength(0);
  });
});

it.each([
  ['project page', `/projects/${PROJECT.id}?asset=${DG.id}`],
  ['equipment', `/projects/${PROJECT.id}/equipment`],
  ['energy', `/projects/${PROJECT.id}/energy`],
  ['device card', `/assets/${DG.id}`],
  ['explorer', `/explorer?project=${PROJECT.id}&asset=${DG.id}&s=${DG.id}:watt`],
])('%s: no button and no request without data_issue.report', async (_name, path) => {
  setWidth(1440);
  const { unmount } = open(path, EXPLORER);
  await waitFor(() => expect(buttons().length).toBeGreaterThan(0));
  unmount();
  open(path, without(EXPLORER, 'data_issue.report'));
  await screen.findAllByText(new RegExp(DG.name));
  expect(buttons()).toHaveLength(0);
  expect(fake.posted).toEqual([]);
  expect(fake.listed).toEqual([]);
});

it('device card of an asset with no project: no button, a report is always about a project', async () => {
  setWidth(1440);
  const card = { ...mockDeviceCard(PROJECT.id, dg()), projectId: null };
  server.use(http.get('*/v1/assets/:id', () => HttpResponse.json(card)));
  open(`/assets/${DG.id}`);
  expect(await screen.findByText('Not assigned to a project')).toBeInTheDocument();
  expect(buttons()).toHaveLength(0);
});
