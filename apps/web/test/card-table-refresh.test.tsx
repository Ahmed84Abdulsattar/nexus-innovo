import type { EquipmentItem } from '@nexus/shared';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { Route, Routes } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EQUIPMENT_PAGE_SIZE, LIVE_REFRESH_MS } from '../src/api/queries';
import { DeviceCardPage } from '../src/features/equipment/DeviceCardPage';
import { EquipmentPage } from '../src/features/equipment/EquipmentPage';
import { equipmentHandler, mockDeviceCard, mockEquipment } from '../src/test/equipment';
import { mockAssets } from '../src/test/projectLive';
import { SAMPLE_PROJECTS } from '../src/test/sampleProjects';
import { server } from '../src/test/server';
import { renderWithDialog, signedIn, VIEWER } from './data-issue-helpers';

/** S4-06b (ADR 0017): the device card and the equipment table refresh every 60 s like the other pages. */
const project = SAMPLE_PROJECTS[0]!;
const DG = mockAssets(project.id).find((a) => a.name === 'Diesel generator DG-01')!;

const problem = (status: number) =>
  HttpResponse.json({ type: 'about:blank', title: 'x', status, correlationId: 'c-1' }, { status });
const tick = (ms = LIVE_REFRESH_MS) => act(() => vi.advanceTimersByTimeAsync(ms));
const setHidden = (hidden: boolean) => {
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    get: () => (hidden ? 'hidden' : 'visible'),
  });
  document.dispatchEvent(new Event('visibilitychange'));
};
beforeEach(() => void vi.useFakeTimers({ shouldAdvanceTime: true }));
afterEach(() => {
  vi.useRealTimers();
  delete (document as { visibilityState?: unknown }).visibilityState;
});

const render = (path: string) =>
  renderWithDialog(
    <Routes>
      <Route path="projects/:projectId/equipment" element={<EquipmentPage />} />
      <Route path="assets/:assetId" element={<DeviceCardPage />} />
    </Routes>,
    { path, access: signedIn([...VIEWER, 'telemetry.history']) },
  );

describe('device card', () => {
  /** Each read answers with its own number as the value of the first parameter, or a problem. */
  function cards(failAt: Record<number, number> = {}) {
    const dates: (string | null)[] = [];
    server.use(
      http.get('*/v1/assets/:assetId', ({ request }) => {
        const date = new URL(request.url).searchParams.get('date');
        dates.push(date);
        const fail = failAt[dates.length];
        if (fail) return problem(fail);
        const card = mockDeviceCard(project.id, DG, date ?? undefined);
        card.latest.values[0]!.value = dates.length;
        return HttpResponse.json(card);
      }),
    );
    return dates;
  }

  it('refreshes every 60 s with the focus kept, and stops while the tab is hidden', async () => {
    const dates = cards();
    render(`/assets/${DG.id}`);
    expect(await screen.findByText('1 kW')).toBeInTheDocument();
    const day = screen.getByLabelText('Day');
    day.focus();
    await tick();
    expect(await screen.findByText('2 kW')).toBeInTheDocument();
    expect(day).toHaveFocus();
    expect(screen.queryByText('Loading the device card')).toBeNull();
    act(() => setHidden(true));
    await tick(3 * LIVE_REFRESH_MS);
    expect(dates).toHaveLength(2);
  });

  it('keeps the chosen day on screen and reads that day once', async () => {
    const dates = cards();
    render(`/assets/${DG.id}?date=2026-01-05`);
    expect(await screen.findByRole('toolbar', { name: /05 Jan 2026/ })).toBeInTheDocument();
    await tick();
    await waitFor(() => expect(dates).toHaveLength(3));
    expect(dates.filter((d) => d === '2026-01-05')).toHaveLength(1);
    expect(screen.getByRole('toolbar', { name: /05 Jan 2026/ })).toBeInTheDocument();
  });

  it('a failed refresh keeps the card with a note; the next good one clears it', async () => {
    cards({ 2: 500 });
    render(`/assets/${DG.id}`);
    expect(await screen.findByText('1 kW')).toBeInTheDocument();
    await tick();
    expect(await screen.findByText(/Could not refresh; showing data as of/)).toBeInTheDocument();
    expect(screen.getByText('1 kW')).toBeInTheDocument();
    await tick();
    expect(await screen.findByText('3 kW')).toBeInTheDocument();
    expect(screen.queryByText(/Could not refresh/)).toBeNull();
  });

  it('a 404 on a refresh is the not-found page, a 403 the error: no cached value stays', async () => {
    cards({ 2: 404 });
    const first = render(`/assets/${DG.id}`);
    expect(await screen.findByText('1 kW')).toBeInTheDocument();
    await tick();
    expect(await screen.findByText('Asset not found')).toBeInTheDocument();
    first.unmount();

    cards({ 2: 403 });
    render(`/assets/${DG.id}`);
    expect(await screen.findByText('1 kW')).toBeInTheDocument();
    await tick();
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(screen.queryByText('1 kW')).toBeNull();
  });

  it('an open report dialog keeps its text and focus through a refresh', async () => {
    cards();
    render(`/assets/${DG.id}`);
    expect(await screen.findByText('1 kW')).toBeInTheDocument();
    fireEvent.click(screen.getAllByRole('button', { name: /^Report a data issue/ })[0]!);
    const dialog = await screen.findByRole('dialog');
    const text = within(dialog).getByRole('textbox');
    fireEvent.change(text, { target: { value: 'The load looks wrong' } });
    text.focus();
    await tick();
    expect(await screen.findByText('2 kW')).toBeInTheDocument();
    expect(screen.getByRole('dialog')).toBe(dialog);
    expect(text).toHaveValue('The load looks wrong');
    expect(text).toHaveFocus();
  });
});

describe('equipment table', () => {
  const path = `/projects/${project.id}/equipment`;

  /** 120 rows; `status` is what every row reports now; `reverse` turns the order round. */
  const now = { status: 'running', reverse: false, fail: 0 };
  let asked: URLSearchParams[] = [];
  beforeEach(() => {
    Object.assign(now, { status: 'running', reverse: false, fail: 0 });
    asked = [];
    const seed = mockEquipment(project.id)[0]!;
    const items = () =>
      Array.from({ length: 120 }, (_, i): EquipmentItem => ({
        ...seed,
        id: `b0000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
        name: `Unit ${String(i).padStart(3, '0')}`,
        statusSourceValue: now.status,
        lastPacketAt: new Date(Date.UTC(2026, 0, 1, 0, now.reverse ? i : 200 - i)).toISOString(),
      }));
    // The first handler counts and may fail; when it returns nothing, the second one answers.
    server.use(
      http.get('*/v1/projects/:projectId/equipment', ({ request }) => {
        asked.push(new URL(request.url).searchParams);
        return now.fail ? problem(now.fail) : undefined;
      }),
      equipmentHandler(items),
    );
  });

  it('refreshes the loaded pages and keeps sort, search, open rows, focus and the page count', async () => {
    render(`${path}?sort=-lastPacket&q=unit`);
    expect(await screen.findByText(/50 assets shown/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
    expect(await screen.findByText(/100 assets shown/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Show nameplate of Unit 003' }));
    const open = screen.getByRole('button', { name: 'Hide nameplate of Unit 003' });
    open.focus();
    const before = asked.length;

    now.status = 'stopped';
    await tick();
    await waitFor(() => expect(asked).toHaveLength(before + 2));
    const row = () => screen.getByRole('link', { name: 'Unit 003' }).closest('tr')!;
    await waitFor(() => expect(within(row()).getByText('stopped')).toBeInTheDocument());
    expect(screen.getByText(/100 assets shown/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Hide nameplate of Unit 003' })).toBe(open);
    expect(open).toHaveFocus();
    for (const params of asked.slice(before)) {
      expect(params.get('sort')).toBe('-lastPacket');
      expect(params.get('q')).toBe('unit');
      expect(params.get('limit')).toBe(String(EQUIPMENT_PAGE_SIZE));
    }
    expect(screen.getByTestId('where')).toHaveTextContent('?sort=-lastPacket&q=unit');
  });

  it('keeps the focus on its row when the refresh moves the row', async () => {
    render(`${path}?sort=-lastPacket&q=unit 00`);
    const link = await screen.findByRole('link', { name: 'Unit 002' });
    link.focus();
    now.reverse = true;
    await tick();
    await waitFor(() =>
      expect(screen.getAllByRole('link', { name: /^Unit/ })[0]).toHaveTextContent('Unit 009'),
    );
    expect(link).toHaveFocus();
  });

  it('a failed refresh keeps the rows with a note; hidden tabs ask nothing', async () => {
    render(path);
    await screen.findByText(/50 assets shown/);
    now.fail = 500;
    await tick();
    expect(await screen.findByText(/Could not refresh; showing data as of/)).toBeInTheDocument();
    expect(screen.getByText(/50 assets shown/)).toBeInTheDocument();
    now.fail = 0;
    fireEvent.click(screen.getByRole('button', { name: 'Try again: Equipment' }));
    await waitFor(() => expect(screen.queryByText(/Could not refresh/)).toBeNull());
    const before = asked.length;
    act(() => setHidden(true));
    await tick(3 * LIVE_REFRESH_MS);
    expect(asked).toHaveLength(before);
  });

  it.each([
    [403, /./],
    [404, /Project not found/],
  ])('a %i on a refresh takes the rows away', async (code, text) => {
    render(path);
    await screen.findByText(/50 assets shown/);
    now.fail = code;
    await tick();
    await waitFor(() => expect(screen.queryByText('Unit 003')).toBeNull());
    expect(screen.getAllByText(text).length).toBeGreaterThan(0);
  });

  it('a 403 on "Load more" also takes the rows away', async () => {
    render(path);
    await screen.findByText(/50 assets shown/);
    now.fail = 403;
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
    await waitFor(() => expect(screen.queryByText('Unit 003')).toBeNull());
    expect(screen.getByRole('alert')).toBeInTheDocument();
  });
});
