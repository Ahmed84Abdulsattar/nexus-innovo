import type { DeviceCard } from '@nexus/shared';
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import axe from 'axe-core';
import { delay, http, HttpResponse } from 'msw';
import { Route, Routes } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LIVE_REFRESH_MS } from '../src/api/queries';
import { ProjectPage } from '../src/features/project/ProjectPage';
import { mockDeviceCard } from '../src/test/equipment';
import { mockAssets } from '../src/test/projectLive';
import { SAMPLE_PROJECTS } from '../src/test/sampleProjects';
import { server } from '../src/test/server';
import { renderWithDialog, setWidth, signedIn, VIEWER, without } from './data-issue-helpers';

/**
 * S4-07b (R-23): the asset side panel shows the values of every kind of asset and today's timeline from
 * `GET /v1/assets/{id}`, through the device card's components, refreshed every 60 s.
 */
const project = SAMPLE_PROJECTS[0]!;
const asset = (name: string) => mockAssets(project.id).find((a) => a.name === name)!;
const DG = asset('Diesel generator DG-01');
const CRANE = asset('Tower crane TC-01');

const renderPanel = (id: string, access = signedIn(VIEWER)) =>
  renderWithDialog(
    <Routes>
      <Route path="projects/:projectId" element={<ProjectPage />} />
    </Routes>,
    { path: `/projects/${project.id}?asset=${id}`, access },
  );
const panel = () => screen.findByRole('region', { name: 'Selected asset' });
const values = (name: string) => screen.findByRole('region', { name: `${name} latest values` });
const row = (root: HTMLElement, label: string) =>
  within(root).getByText(label, { selector: 'dt' }).closest('div')!;

/** The device card API with a change to each answer, and the ids it was asked for. */
function cards(
  change: (card: DeviceCard, call: number) => DeviceCard | number | Promise<DeviceCard>,
) {
  const asked: string[] = [];
  server.use(
    http.get('*/v1/assets/:assetId', async ({ params }) => {
      const id = String(params['assetId']);
      asked.push(id);
      const found = mockAssets(project.id).find((a) => a.id === id)!;
      const answer = await change(mockDeviceCard(project.id, found), asked.length);
      return typeof answer === 'number'
        ? HttpResponse.json(
            { type: 'about:blank', title: 'x', status: answer, correlationId: 'c-1' },
            { status: answer },
          )
        : HttpResponse.json(answer);
    }),
  );
  return asked;
}
const withValue = (card: DeviceCard, value: number): DeviceCard => ({
  ...card,
  latest: {
    ...card.latest,
    values: [{ ...card.latest.values[0]!, key: 'probe', displayName: 'Probe', unit: 'kW', value }],
  },
});

const tick = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const setHidden = (hidden: boolean) => {
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    get: () => (hidden ? 'hidden' : 'visible'),
  });
  document.dispatchEvent(new Event('visibilitychange'));
};
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  delete (document as { visibilityState?: unknown }).visibilityState;
});

describe('asset side panel: values and timeline for every asset (S4-07b)', () => {
  it.each([
    ['generator', DG, ['Active power', '312.5 kW', '18,432.25 kWh']],
    ['crane', CRANE, []],
  ])(
    'a %s: every value the API returns, the raw key when it has no name',
    async (_k, item, own) => {
      renderPanel(item.id);
      const box = await values(item.name);
      for (const text of own) expect(await within(box).findByText(text)).toBeInTheDocument();
      expect(await within(box).findByText('Low oil pressure')).toBeInTheDocument();
      expect(within(box).getByText('false')).toBeInTheDocument();
      // No name in the dictionary: the raw key, no unit, and a reported 0 stays 0.
      const raw = within(box).getByText('raw_key_7').closest('dt')!.parentElement!;
      expect(within(raw).getByText('0')).toBeInTheDocument();
      expect(within(raw).getByText(/^\d\d:\d\d$/)).toBeInTheDocument(); // the value's own time
      expect(screen.queryByText(/not available here yet/)).toBeNull();
    },
  );

  it("shows today's timeline, labelled as observed by Nexus", async () => {
    renderPanel(CRANE.id);
    const timeline = await within(await panel()).findByRole('region', { name: 'Status timeline' });
    expect(within(timeline).getByText(/DATOMS status changes observed by Nexus/)).toBeVisible();
    expect(within(timeline).getByRole('toolbar', { name: /^Status timeline, / })).toBeVisible();
    expect(within(timeline).getByRole('list', { name: 'Legend' })).toHaveTextContent('running');
  });

  it('an asset with no packet: "—", no value, no zero', async () => {
    const asked = cards((card) => card);
    renderPanel(asset('Tower crane TC-02').id);
    const box = await values('Tower crane TC-02');
    await waitFor(() => expect(asked).toHaveLength(1));
    expect(box).toHaveTextContent('—');
    expect(box).toHaveTextContent('No data yet');
    expect(box).not.toHaveTextContent('0');
  });

  it('keeps the last real values with their own time when newer readings carried none (Q93)', async () => {
    const old = '2026-01-05T08:00:00.000Z';
    cards((card) => ({
      ...withValue(card, 7),
      latest: { ...withValue(card, 7).latest, valuesTs: old },
    }));
    renderPanel(DG.id);
    const box = await values(DG.name);
    expect(within(box).getByText(/^Values as of/)).toHaveTextContent(/05 Jan,? 12:00/);
  });

  it('says the freshness once, from the same read as the values', async () => {
    const ts = '2026-01-05T08:00:00.000Z';
    cards((card) => ({ ...card, latest: { ...card.latest, ts, stale: true, offline: true } }));
    renderPanel(DG.id);
    const root = await panel();
    await values(DG.name);
    expect(row(root, 'Last packet')).toHaveTextContent(/No data for 24 h.*05 Jan/);
    expect(within(root).getAllByText('No data for 24 h')).toHaveLength(1);
  });

  it('has no axe violations', async () => {
    renderPanel(DG.id);
    const root = await panel();
    await values(DG.name);
    const result = await axe.run(root, { rules: { 'color-contrast': { enabled: false } } });
    expect(result.violations.map((v) => v.id)).toEqual([]);
  });
});

describe('asset side panel: switching assets', () => {
  it('never shows the values of another asset, also when the first answer comes last', async () => {
    let release = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    cards(async (card) => {
      if (card.id === DG.id) await gate;
      return withValue(card, card.id === DG.id ? 111 : 222);
    });
    const user = userEvent.setup();
    renderPanel(DG.id);
    const list = await screen.findByRole('list', { name: 'Assets' });
    expect(await screen.findByText('Loading latest values')).toBeInTheDocument();
    await user.click(within(list).getByRole('button', { name: /Tower crane TC-01/ }));
    const box = await values(CRANE.name);
    expect(within(box).getByText('222 kW')).toBeInTheDocument();
    release();
    await act(() => delay(50));
    expect(screen.getByText('222 kW')).toBeInTheDocument();
    expect(screen.queryByText('111 kW')).toBeNull();
  });

  it('shows loading, not the old values, while the next asset is read', async () => {
    cards(async (card) => {
      if (card.id === CRANE.id) await delay('infinite');
      return withValue(card, 111);
    });
    const user = userEvent.setup();
    renderPanel(DG.id);
    expect(await screen.findByText('111 kW')).toBeInTheDocument();
    const list = await screen.findByRole('list', { name: 'Assets' });
    await user.click(within(list).getByRole('button', { name: /Tower crane TC-01/ }));
    expect(await screen.findByText('Loading latest values')).toBeInTheDocument();
    expect(screen.queryByText('111 kW')).toBeNull();
  });
});

describe('asset side panel: refresh, errors and access', () => {
  it('refreshes every 60 s while visible, keeps focus, and pauses while the tab is hidden', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const asked = cards((card, call) => withValue(card, call));
    renderPanel(DG.id);
    expect(await screen.findByText('1 kW')).toBeInTheDocument();
    const box = await values(DG.name);
    box.focus();
    await tick(LIVE_REFRESH_MS);
    expect(await screen.findByText('2 kW')).toBeInTheDocument();
    expect(box).toHaveFocus();
    act(() => setHidden(true));
    await tick(3 * LIVE_REFRESH_MS);
    expect(asked).toHaveLength(2);
  });

  it('a failed refresh keeps the values and says so; "Try again" clears it', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    cards((card, call) => (call === 2 ? 500 : withValue(card, call)));
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    renderPanel(DG.id);
    expect(await screen.findByText('1 kW')).toBeInTheDocument();
    await tick(LIVE_REFRESH_MS);
    expect(await screen.findByText(/Could not refresh; showing data as of/)).toBeInTheDocument();
    expect(screen.getByText('1 kW')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: `Try again: ${DG.name} values` }));
    expect(await screen.findByText('3 kW')).toBeInTheDocument();
    expect(screen.queryByText(/Could not refresh/)).toBeNull();
  });

  it.each([403, 404])(
    'a %i on a refresh takes the cached values and timeline away',
    async (code) => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      cards((card, call) => (call === 1 ? withValue(card, 1) : code));
      renderPanel(DG.id);
      expect(await screen.findByText('1 kW')).toBeInTheDocument();
      await tick(LIVE_REFRESH_MS);
      await waitFor(() => expect(screen.queryByText('1 kW')).toBeNull());
      const root = await panel();
      expect(within(root).getByRole('alert')).toBeInTheDocument();
      expect(within(root).queryByRole('region', { name: 'Status timeline' })).toBeNull();
    },
  );

  it('a failed first read shows the error with a retry, and the rest of the panel stays', async () => {
    cards((card, call) => (call === 1 ? 500 : withValue(card, 9)));
    const user = userEvent.setup();
    renderPanel(DG.id);
    const root = await panel();
    await user.click(await within(root).findByRole('button', { name: 'Try again' }));
    expect(await within(root).findByText('9 kW')).toBeInTheDocument();
    expect(within(root).getByRole('link', { name: 'Open device card' })).toBeInTheDocument();
  });

  it('without asset.read there is no panel and no request', async () => {
    const asked = cards((card) => card);
    renderPanel(DG.id, signedIn(without(VIEWER, 'asset.read')));
    expect(await screen.findByText('The asset list is not available to your role.')).toBeVisible();
    expect(screen.queryByRole('region', { name: 'Selected asset' })).toBeNull();
    expect(asked).toEqual([]);
  });

  it('on a phone the sheet shows the same values and timeline', async () => {
    setWidth(390);
    renderPanel(CRANE.id);
    const sheet = await screen.findByRole('dialog', { name: CRANE.name });
    expect(await within(sheet).findByText('raw_key_7')).toBeInTheDocument();
    expect(within(sheet).getByRole('region', { name: 'Status timeline' })).toBeInTheDocument();
  });
});
