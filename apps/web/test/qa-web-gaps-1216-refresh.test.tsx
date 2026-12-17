import type { EquipmentItem } from '@nexus/shared';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { Link, Route, Routes } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LIVE_REFRESH_MS } from '../src/api/queries';
import { DeviceCardPage } from '../src/features/equipment/DeviceCardPage';
import { EquipmentPage } from '../src/features/equipment/EquipmentPage';
import { equipmentHandler, mockDeviceCard, mockEquipment } from '../src/test/equipment';
import { mockAssets } from '../src/test/projectLive';
import { SAMPLE_PROJECTS } from '../src/test/sampleProjects';
import { server } from '../src/test/server';
import { renderWithDialog, signedIn, VIEWER } from './data-issue-helpers';

/** QA of S4-06b (WEB-GAPS-1216): the 60 s refresh of the device card and the equipment table. */
const project = SAMPLE_PROJECTS[0]!;
const DG = mockAssets(project.id).find((a) => a.name === 'Diesel generator DG-01')!;
const tablePath = `/projects/${project.id}/equipment`;

const problem = (status: number) =>
  HttpResponse.json({ type: 'about:blank', title: 'x', status, correlationId: 'c' }, { status });
const tick = (ms = LIVE_REFRESH_MS) => act(() => vi.advanceTimersByTimeAsync(ms));
const setHidden = (hidden: boolean) =>
  act(() => {
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => (hidden ? 'hidden' : 'visible'),
    });
    document.dispatchEvent(new Event('visibilitychange'));
  });
beforeEach(() => void vi.useFakeTimers({ shouldAdvanceTime: true }));
afterEach(() => {
  vi.useRealTimers();
  delete (document as { visibilityState?: unknown }).visibilityState;
});

const render = (path: string) =>
  renderWithDialog(
    <>
      <nav>
        <Link to="/away">Away</Link>
        <Link to={tablePath}>Table</Link>
        <Link to={`/assets/${DG.id}`}>Card</Link>
      </nav>
      <Routes>
        <Route path="projects/:projectId/equipment" element={<EquipmentPage />} />
        <Route path="assets/:assetId" element={<DeviceCardPage />} />
        <Route path="away" element={<p>Somewhere else</p>} />
      </Routes>
    </>,
    { path, access: signedIn([...VIEWER, 'telemetry.history']) },
  );
const go = (name: string) =>
  fireEvent.click(within(screen.getByRole('navigation')).getByRole('link', { name }));

/** Everything the API is asked, as paths. */
let asked: string[] = [];
beforeEach(() => {
  asked = [];
  const log = ({ request }: { request: Request }) => {
    const url = new URL(request.url);
    asked.push(`${url.pathname}${url.search}`);
  };
  server.events.on('request:start', log);
  return () => server.events.removeListener('request:start', log);
});
const count = (part: string) => asked.filter((p) => p.includes(part)).length;

describe('device card', () => {
  const state = { value: 1, fail: 0 };
  beforeEach(() => {
    Object.assign(state, { value: 1, fail: 0 });
    server.use(
      http.get('*/v1/assets/:assetId', () => {
        if (state.fail) return problem(state.fail);
        const card = mockDeviceCard(project.id, DG);
        card.latest.values[0]!.value = state.value;
        return HttpResponse.json(card);
      }),
    );
  });

  it('10 visits leave one timer: one read a minute while open, none after leaving', async () => {
    render('/away');
    for (let i = 0; i < 10; i += 1) {
      go('Card');
      await screen.findByRole('heading', { name: DG.name });
      go('Away');
      await screen.findByText('Somewhere else');
    }
    const closed = count('/v1/assets/');
    await tick(4 * LIVE_REFRESH_MS);
    expect(count('/v1/assets/')).toBe(closed);
    go('Card');
    await screen.findByRole('heading', { name: DG.name });
    await tick(500);
    const before = count('/v1/assets/');
    await tick(3 * LIVE_REFRESH_MS);
    expect(count('/v1/assets/')).toBe(before + 3);
  });

  it('a tab hidden for an hour asks nothing, then one read a minute again, no burst', async () => {
    render(`/assets/${DG.id}`);
    await screen.findByText('1 kW');
    setHidden(true);
    const before = count('/v1/assets/');
    await tick(60 * LIVE_REFRESH_MS);
    expect(count('/v1/assets/')).toBe(before);
    state.value = 2;
    setHidden(false);
    await tick();
    expect(await screen.findByText('2 kW')).toBeInTheDocument();
    expect(count('/v1/assets/')).toBe(before + 1);
  });

  it('a refresh that drops a value takes the row away, never a zero in its place', async () => {
    render(`/assets/${DG.id}`);
    await screen.findByText('1 kW');
    server.use(
      http.get('*/v1/assets/:assetId', () => {
        const card = mockDeviceCard(project.id, DG);
        card.latest.values = card.latest.values.filter((v) => v.key === 'fault_low_oil');
        return HttpResponse.json(card);
      }),
    );
    await tick();
    await waitFor(() => expect(screen.queryByText('1 kW')).toBeNull());
    expect(screen.queryByText('raw_key_7')).toBeNull();
    expect(screen.getByText('Low oil pressure')).toBeInTheDocument();
  });

  it('an open report keeps the value it was opened on, although the card moved on', async () => {
    const sent: unknown[] = [];
    server.use(
      http.post('*/v1/data-issues', async ({ request }) => {
        sent.push(await request.json());
        return problem(500);
      }),
    );
    render(`/assets/${DG.id}`);
    await screen.findByText('1 kW');
    fireEvent.click(screen.getByRole('button', { name: /^Report a data issue: Active power/ }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('1 kW');
    state.value = 777;
    await tick();
    await screen.findByText('777 kW');
    expect(screen.getByRole('dialog')).toBe(dialog);
    expect(dialog).toHaveTextContent('1 kW');
    expect(dialog).not.toHaveTextContent('777');
  });

  // Finding F1: see qa-web-gaps-1216-panel.test.tsx. Remove `.fails` with the fix.
  it.fails.each([403, 404])('%i, then a 500: the card does not come back', async (code) => {
    render(`/assets/${DG.id}`);
    await screen.findByText('1 kW');
    state.fail = code;
    await tick();
    await waitFor(() => expect(screen.queryByText('1 kW')).toBeNull());
    state.fail = 500;
    await tick();
    await tick(200);
    expect(screen.queryByText('1 kW')).toBeNull();
  });

  it('access given back: the next refresh shows the card again', async () => {
    render(`/assets/${DG.id}`);
    await screen.findByText('1 kW');
    state.fail = 403;
    await tick();
    await waitFor(() => expect(screen.queryByText('1 kW')).toBeNull());
    Object.assign(state, { fail: 0, value: 5 });
    await tick();
    expect(await screen.findByText('5 kW')).toBeInTheDocument();
  });
});

describe('equipment table', () => {
  const state = {
    status: 'running',
    fail: 0,
    failCursor: false,
    gate: null as Promise<void> | null,
  };
  beforeEach(() => {
    Object.assign(state, { status: 'running', fail: 0, failCursor: false, gate: null });
    const seed = mockEquipment(project.id)[0]!;
    server.use(
      http.get('*/v1/projects/:projectId/equipment', async ({ request }) => {
        const url = new URL(request.url);
        if (state.gate) await state.gate;
        if (state.fail) return problem(state.fail);
        if (state.failCursor && url.searchParams.has('cursor')) return problem(500);
        return undefined;
      }),
      equipmentHandler(() =>
        Array.from({ length: 160 }, (_, i): EquipmentItem => ({
          ...seed,
          id: `b0000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
          name: `Unit ${String(i).padStart(3, '0')}`,
          statusSourceValue: state.status,
        })),
      ),
    );
  });
  const rows = () => screen.getAllByRole('link', { name: /^Unit/ }).map((a) => a.textContent);
  const reads = () => count('/equipment?');

  it('10 visits leave one timer per read; hidden or left, nothing is asked', async () => {
    render('/away');
    for (let i = 0; i < 10; i += 1) {
      go('Table');
      await screen.findByText(/50 assets shown/);
      go('Away');
      await screen.findByText('Somewhere else');
    }
    await tick(500);
    let before = asked.length;
    await tick(4 * LIVE_REFRESH_MS);
    expect(asked.length).toBe(before);
    go('Table');
    await screen.findByText(/50 assets shown/);
    await tick(500);
    before = asked.length;
    await tick();
    // The page, and the two summaries of the filter options (Q251).
    const minute = asked
      .slice(before)
      .map((p) => p.replace(/\?.*/, '').replace(/.*projects\/[^/]+/, ''));
    expect(minute.sort()).toEqual(['/energy/summary', '/equipment', '/equipment/summary']);
    setHidden(true);
    before = asked.length;
    await tick(5 * LIVE_REFRESH_MS);
    expect(asked.length).toBe(before);
  });

  it('changing filters many times: only the last view refreshes', async () => {
    render(tablePath);
    await screen.findByText(/50 assets shown/);
    const box = screen.getByRole('searchbox');
    for (const q of ['unit 0', 'unit 1', 'unit 01', 'unit 02', 'unit 03']) {
      fireEvent.change(box, { target: { value: q } });
      await tick(600);
    }
    await waitFor(() => expect(rows()[0]).toBe('Unit 030'));
    const before = asked.length;
    await tick();
    const lists = asked.slice(before).filter((p) => p.includes('/equipment?'));
    expect(lists).toHaveLength(1);
    expect(new URLSearchParams(lists[0]!.split('?')[1]).get('q')).toBe('unit 03');
    expect(box).toHaveValue('unit 03');
  });

  it('"Load more" pressed while a refresh runs: all rows once, in order', async () => {
    render(tablePath);
    await screen.findByText(/50 assets shown/);
    let release = () => {};
    state.gate = new Promise<void>((resolve) => (release = resolve));
    await tick();
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
    await tick(50);
    state.gate = null;
    release();
    expect(await screen.findByText(/100 assets shown/)).toBeInTheDocument();
    expect(rows()).toEqual(
      Array.from({ length: 100 }, (_, i) => `Unit ${String(i).padStart(3, '0')}`),
    );
    const before = reads();
    await tick();
    await waitFor(() => expect(reads()).toBe(before + 2));
    expect(rows()).toHaveLength(100);
  });

  it('one page of several failing on a refresh keeps every row, with one note', async () => {
    render(tablePath);
    await screen.findByText(/50 assets shown/);
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
    await screen.findByText(/100 assets shown/);
    state.failCursor = true;
    state.status = 'stopped';
    await tick();
    expect(await screen.findAllByText(/Could not refresh; showing data as of/)).toHaveLength(1);
    expect(rows()).toHaveLength(100);
    // Never half of the new answer beside half of the old one.
    const table = screen.getByRole('table');
    expect(within(table).queryAllByText('stopped')).toHaveLength(0);
  });

  it('a failed "Load more" says so, and the next good refresh clears it without losing rows', async () => {
    render(tablePath);
    await screen.findByText(/50 assets shown/);
    state.failCursor = true;
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(screen.queryByText(/Could not refresh/)).toBeNull();
    state.failCursor = false;
    await tick();
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    expect(rows()).toHaveLength(50);
    expect(screen.getByRole('button', { name: 'Load more' })).toBeEnabled();
  });

  it('a failed refresh, then "Load more": the rows stay and the page count is right', async () => {
    render(tablePath);
    await screen.findByText(/50 assets shown/);
    state.fail = 500;
    await tick();
    await screen.findByText(/Could not refresh/);
    state.fail = 0;
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
    expect(await screen.findByText(/100 assets shown/)).toBeInTheDocument();
    expect(rows()).toHaveLength(100);
  });

  it('a new status in the rows can be chosen after the same refresh, and a chosen filter stays', async () => {
    render(`${tablePath}?status=running`);
    await screen.findByText(/50 assets shown/);
    const select = screen.getByRole('combobox', { name: /status/i });
    expect(select).toHaveValue('running');
    server.use(
      http.get('*/v1/projects/:projectId/equipment/summary', () => problem(500)),
      http.get('*/v1/projects/:projectId/energy/summary', () => problem(500)),
    );
    await tick();
    await tick(200);
    expect(select).toHaveValue('running');
    expect(rows()).toHaveLength(50);
  });

  // Finding F1: see qa-web-gaps-1216-panel.test.tsx. Remove `.fails` with the fix.
  it.fails('403, then a 500: the rows do not come back', async () => {
    render(tablePath);
    await screen.findByText(/50 assets shown/);
    state.fail = 403;
    await tick();
    await waitFor(() => expect(screen.queryAllByRole('link', { name: /^Unit/ })).toEqual([]));
    state.fail = 500;
    await tick();
    await tick(200);
    expect(screen.queryAllByRole('link', { name: /^Unit/ })).toEqual([]);
  });
});
