import type { DeviceCard, EnergySummary, PermissionKey } from '@nexus/shared';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { useEffect } from 'react';
import { Route, Routes, useNavigate } from 'react-router';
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
import { EXPLORER_DG, explorerHandlers } from '../src/test/explorer';
import { mockAssets, mockEnergySummary } from '../src/test/projectLive';
import { SAMPLE_PROJECTS } from '../src/test/sampleProjects';
import { server } from '../src/test/server';
import { renderWithDialog, setWidth, signedIn, VIEWER } from './data-issue-helpers';

vi.mock('../src/components/map/arcgis/ArcgisMap', () => ({ default: () => <div /> }));
vi.mock('../src/features/explorer/chart/EchartsCanvas', () => ({
  default: ({ label }: { label: string }) => <div role="img" aria-label={label} />,
}));
vi.mock('../src/features/energy/charts/echarts', () => ({
  default: { init: () => ({ setOption: () => {}, resize: () => {}, dispose: () => {} }) },
}));

/**
 * QA DI-05: a report says what the page showed when the button was pressed, also when the page behind the dialog
 * changes before it is sent: a refresh with new values, a changed address (day, tab, range), an asset that moves to
 * another project. The mock data follows the frozen clock, so moving the clock makes the next answer a new one.
 */
const NOW = new Date('2026-12-15T08:30:00.000Z');
const LATER = new Date('2026-12-15T08:37:00.000Z');
const A = SAMPLE_PROJECTS[0]!;
const B = SAMPLE_PROJECTS[1]!;
const DG_NAME = 'Diesel generator DG-01';
const dg = () => mockAssets(A.id).find((a) => a.name === DG_NAME)!;
const DG_ID = dg().id;
const EXPLORER: PermissionKey[] = [...VIEWER, 'explorer.use'];
const TEXT = 'Looks wrong';

let fake: DataIssuesFake;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: NOW });
  setWidth(1440);
  fake = createDataIssuesFake();
  server.use(...dataIssueHandlers(fake));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** Changes the address as the browser's Back button would: the dialog is modal, the history is not. */
const nav = { go: (_to: string) => {} };
function NavProbe() {
  const navigate = useNavigate();
  useEffect(() => {
    nav.go = (to) => void navigate(to);
  }, [navigate]);
  return null;
}
const go = (to: string) => act(() => nav.go(to));

const open = (path: string) =>
  renderWithDialog(
    <>
      <NavProbe />
      <Routes>
        <Route path="projects/:projectId" element={<ProjectPage />} />
        <Route path="projects/:projectId/equipment" element={<EquipmentPage />} />
        <Route path="projects/:projectId/energy" element={<EnergyPage />} />
        <Route path="assets/:assetId" element={<DeviceCardPage />} />
        <Route path="explorer" element={<ExplorerPage />} />
      </Routes>
    </>,
    { path, access: signedIn(EXPLORER) },
  );

const opener = (about: string) =>
  screen.findByRole('button', { name: `Report a data issue: ${about}` });
const dialog = () => screen.getByRole('dialog', { name: 'Report a data issue' });
const box = () => within(dialog()).getByRole('textbox');
const press = async (about: string) => userEvent.click(await opener(about));
async function send() {
  fireEvent.change(box(), { target: { value: TEXT } });
  await userEvent.click(within(dialog()).getByRole('button', { name: 'Send' }));
  await within(dialog()).findByText(/^Sent/);
  return fake.posted.at(-1);
}
const close = () => userEvent.click(within(dialog()).getByRole('button', { name: 'Close' }));
/** The fields a person reads in the dialog before sending. */
const fields = () =>
  Object.fromEntries(
    within(dialog())
      .getAllByRole('term')
      .map((term) => [term.textContent, term.nextElementSibling!.textContent]),
  );

/** What the page reads, seven minutes on: new packet times and another value for "Active power". */
function serveNewData() {
  vi.setSystemTime(LATER);
  const energy = (): EnergySummary => {
    const summary = mockEnergySummary(A.id);
    const change = (v: EnergySummary['assets'][number]['values'][number]) =>
      v.key === 'watt' ? { ...v, value: 999 } : v;
    return {
      ...summary,
      assets: summary.assets.map((a) => ({ ...a, values: a.values.map(change) })),
    };
  };
  server.use(
    http.get('*/v1/projects/:id/energy/summary', () => HttpResponse.json(energy())),
    http.get('*/v1/projects/:id/energy/assets', () =>
      HttpResponse.json({ items: energy().assets, nextCursor: null }),
    ),
    http.get('*/v1/assets/:id', () => HttpResponse.json(mockDeviceCard(A.id, dg()))),
  );
}

describe('a refresh behind the open dialog', () => {
  const AT = '2026-12-15T08:29:30.000Z'; // the packet, 30 s before NOW
  const AT_TEXT = '15 Dec 2026, 12:29';
  const NEW_AT = '2026-12-15T08:36:30.000Z';
  const base = { projectId: A.id, description: TEXT };

  it.each<[string, string, string, Record<string, unknown>, string | null]>([
    [
      'the asset panel',
      `/projects/${A.id}?asset=${DG_ID}`,
      DG_NAME,
      { assetId: DG_ID, dataFrom: AT, context: 'asset_panel' },
      null,
    ],
    [
      'a Box 3 value',
      `/projects/${A.id}`,
      `Active power, ${DG_NAME}`,
      { assetId: DG_ID, parameterKey: 'watt', dataFrom: AT, context: 'energy' },
      '312.5 kW',
    ],
    [
      'an energy row',
      `/projects/${A.id}/energy`,
      DG_NAME,
      { assetId: DG_ID, dataFrom: AT, context: 'energy' },
      null,
    ],
    [
      'the device card header',
      `/assets/${DG_ID}`,
      DG_NAME,
      { assetId: DG_ID, dataFrom: AT, context: 'device_card' },
      null,
    ],
    [
      'a device card value',
      `/assets/${DG_ID}`,
      'Active power',
      { assetId: DG_ID, parameterKey: 'watt', dataFrom: AT, context: 'device_card' },
      '312.5 kW',
    ],
  ])('%s: the report keeps the value and the time it was opened on', async (...row) => {
    const [, path, about, sent, value] = row;
    const { client } = open(path);
    await press(about);
    // The project name comes with its own request; the snapshot may have been taken before it.
    const before = fields();
    expect(before['Time (Dubai)']).toBe(AT_TEXT);

    serveNewData();
    await act(() => client.refetchQueries({ type: 'active' }));
    // The page really is newer now: its own times moved on.
    await waitFor(() =>
      expect(document.querySelector(`main time[datetime="${NEW_AT}"]`)).not.toBeNull(),
    );
    expect(fields()).toEqual(before);
    const shown = dialog().querySelector('[data-shown-value]');
    if (value === null) expect(shown).toBeNull();
    else expect(shown).toHaveTextContent(`Value on the page: ${value}, ${AT_TEXT}`);

    expect(await send()).toEqual({ ...base, ...sent });
    await close();

    // The next report is about what the page shows now.
    await press(about);
    expect(await send()).toEqual({ ...base, ...sent, dataFrom: NEW_AT });
  });
});

describe('the address changes behind the open dialog', () => {
  it('another day of the timeline is never the time of the report', async () => {
    open(`/assets/${DG_ID}?date=2026-12-10`);
    await press(DG_NAME);
    expect(fields()['Time (Dubai)']).toBe('15 Dec 2026, 12:29');
    go(`/assets/${DG_ID}?date=2026-12-09`);
    expect(await send()).toMatchObject({ dataFrom: '2026-12-15T08:29:30.000Z' });
  });

  it('the panel moves to another asset (Back): the report stays about the first', async () => {
    const other = mockAssets(A.id).find((a) => a.name === 'Solar inverter SI-01')!;
    open(`/projects/${A.id}?asset=${DG_ID}`);
    await press(DG_NAME);
    go(`/projects/${A.id}?asset=${other.id}`);
    await waitFor(() =>
      expect(screen.getAllByText('Solar inverter SI-01').length).toBeGreaterThan(0),
    );
    expect(fields()['Asset']).toBe(DG_NAME);
    expect(await send()).toMatchObject({ assetId: DG_ID });
  });

  it('another asset page closes the dialog, and the text is not offered for that asset', async () => {
    const other = mockAssets(A.id).find((a) => a.name === 'Diesel generator DG-02')!;
    open(`/assets/${DG_ID}`);
    await press(DG_NAME);
    fireEvent.change(box(), { target: { value: 'About DG-01 only' } });
    go(`/assets/${other.id}`);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await press('Diesel generator DG-02');
    expect(box()).toHaveValue('');
    expect(fields()['Asset']).toBe('Diesel generator DG-02');
  });

  it('explorer: another range behind the dialog does not change it; the next report has the new one', async () => {
    server.use(...explorerHandlers());
    const dgx = EXPLORER_DG();
    const link = `/explorer?project=${A.id}&asset=${dgx.id}&s=${dgx.id}:watt`;
    open(`${link}&range=custom&from=2026-12-01T00:00&to=2026-12-02T06:30`);
    await press(`${DG_NAME} · Active power`);
    expect(fields()['Time (Dubai)']).toBe('01 Dec 2026, 00:00 to 02 Dec 2026, 06:30');
    go(`${link}&range=24h`);
    await waitFor(() =>
      expect(screen.getByRole('button', { name: '24 h', hidden: true })).toHaveAttribute(
        'aria-pressed',
        'true',
      ),
    );
    expect(await send()).toMatchObject({
      dataFrom: '2026-11-30T20:00:00.000Z',
      dataTo: '2026-12-02T02:30:00.000Z',
    });
    await close();
    await press(`${DG_NAME} · Active power`);
    expect(await send()).toMatchObject({
      dataFrom: '2026-12-14T08:30:00.000Z',
      dataTo: '2026-12-15T08:30:00.000Z',
    });
  });
});

describe('an asset that moves to another project', () => {
  it('device card: the open report stays with the project on screen when it was opened; the next one names the new project, with an empty box', async () => {
    const { client } = open(`/assets/${DG_ID}`);
    await waitFor(() => expect(screen.getAllByText(A.name).length).toBeGreaterThan(0));
    await press(DG_NAME);
    fireEvent.change(box(), { target: { value: 'Typed for the people of A' } });
    const moved: DeviceCard = { ...mockDeviceCard(B.id, dg()), projectId: B.id };
    server.use(http.get('*/v1/assets/:id', () => HttpResponse.json(moved)));
    await act(() => client.refetchQueries({ type: 'active' }));
    await waitFor(() => expect(screen.getAllByText(B.name).length).toBeGreaterThan(0));
    expect(fields()['Project']).toBe(A.name);

    // The API no longer takes it for A (Q110). Nothing goes to B by itself.
    fake.failNext({ status: 404 });
    await userEvent.click(within(dialog()).getByRole('button', { name: 'Send' }));
    await within(dialog()).findByRole('alert');
    expect(fake.posted).toHaveLength(1);
    expect(fake.posted[0]).toMatchObject({ projectId: A.id });
    await userEvent.keyboard('{Escape}');

    await press(DG_NAME);
    expect(fields()['Project']).toBe(B.name);
    expect(box()).toHaveValue('');
    expect(await send()).toMatchObject({ projectId: B.id, assetId: DG_ID });
  });

  it('the asset leaves every project: the open dialog stays, its button goes', async () => {
    const { client } = open(`/assets/${DG_ID}`);
    await press(DG_NAME);
    const loose: DeviceCard = { ...mockDeviceCard(A.id, dg()), projectId: null };
    server.use(http.get('*/v1/assets/:id', () => HttpResponse.json(loose)));
    await act(() => client.refetchQueries({ type: 'active' }));
    await screen.findByText('Not assigned to a project');
    expect(dialog()).toBeInTheDocument();
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('button', { name: /^Report a data issue/ })).toBeNull();
    await waitFor(() => expect(screen.getByRole('main')).toHaveFocus());
  });
});

it('a site-level value names its own record, not an asset of the list', async () => {
  const summary = mockEnergySummary(A.id);
  const site = {
    ...summary.assets.find((a) => a.name === DG_NAME)!,
    assetId: 'b0000000-0000-4000-8000-000000000001',
    name: 'Site meter',
  };
  server.use(
    http.get('*/v1/projects/:id/energy/summary', () =>
      HttpResponse.json({ ...summary, siteMetrics: [site] }),
    ),
  );
  open(`/projects/${A.id}`);
  await press('Energy, Site meter');
  expect(fields()).toMatchObject({ Asset: 'Site meter', Parameter: 'Energy' });
  expect(await send()).toEqual({
    projectId: A.id,
    assetId: site.assetId,
    parameterKey: 'enrg',
    dataFrom: site.ts,
    context: 'energy',
    description: TEXT,
  });
});

it('device card with newer empty readings: the header sends the time of the values shown, like a value (Q151)', async () => {
  // Q93: the last real values are older than the newest packet. Q151 (orchestrator, 2026-12-15): the header names the
  // time of the values on the card, as the energy screens do, not the newest packet's.
  const card = mockDeviceCard(A.id, dg());
  const valuesTs = '2026-12-12T05:15:00.000Z';
  const latest = {
    ...card.latest,
    valuesTs,
    values: card.latest.values.map((v) => ({ ...v, ts: valuesTs })),
  };
  server.use(http.get('*/v1/assets/:id', () => HttpResponse.json({ ...card, latest })));
  open(`/assets/${DG_ID}`);
  await press(DG_NAME);
  expect(card.latest.ts).not.toBe(valuesTs);
  expect(await send()).toMatchObject({ dataFrom: valuesTs });
  await close();
  await press('Active power');
  expect(await send()).toMatchObject({ dataFrom: valuesTs });
});

describe('what the dialog says must be what goes out', () => {
  const dgx = EXPLORER_DG();
  const link = `/explorer?project=${A.id}&asset=${dgx.id}&s=${dgx.id}:watt`;
  beforeEach(() => server.use(...explorerHandlers()));

  it('BUG B3: an asset that is sent but whose name is not known is not called "None named"', async () => {
    // The chart could not be read, so the explorer knows the device's id and not its name.
    server.use(
      http.post('*/v1/explorer/query', () => HttpResponse.json({ status: 500 }, { status: 500 })),
    );
    open(link);
    await screen.findByRole('alert');
    await press('watt');
    const asset = fields()['Asset'];
    expect(await send()).toMatchObject({ assetId: dgx.id });
    expect(asset).not.toContain('None named');
  });

  it('BUG B4: a time the dialog said is not sent stays unsent, however long the dialog was open', async () => {
    // A custom range that ends in 15 minutes: refused by the API now, accepted in 5 minutes (10 minutes of slack).
    open(`${link}&range=custom&from=2026-12-15T00:00&to=2026-12-15T12:45`);
    await press(`${DG_NAME} · Active power`);
    fireEvent.change(box(), { target: { value: TEXT } });
    expect(fields()['Time (Dubai)']).toMatch(/The time on the page is not sent/);
    vi.setSystemTime(LATER);
    expect(fields()['Time (Dubai)']).toMatch(/The time on the page is not sent/);
    await userEvent.click(within(dialog()).getByRole('button', { name: 'Send' }));
    await within(dialog()).findByText(/^Sent/);
    expect(fake.posted[0]).not.toHaveProperty('dataFrom');
  });
});
