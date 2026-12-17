import type { DeviceCard, DeviceValue } from '@nexus/shared';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { delay, http, HttpResponse } from 'msw';
import { Route, Routes } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LIVE_REFRESH_MS } from '../src/api/queries';
import { ProjectPage } from '../src/features/project/ProjectPage';
import { mockDeviceCard } from '../src/test/equipment';
import { mockAssets } from '../src/test/projectLive';
import { SAMPLE_PROJECTS } from '../src/test/sampleProjects';
import { server } from '../src/test/server';
import { renderWithDialog, SIGNED_OUT, signedIn, VIEWER, without } from './data-issue-helpers';

/** QA of S4-07b (WEB-GAPS-1216): the asset side panel under switching, late answers, failures and lost access. */
vi.mock('../src/components/map/arcgis/ArcgisMap', () => ({ default: () => null }));

const project = SAMPLE_PROJECTS[0]!;
const ASSETS = mockAssets(project.id);
const named = (name: string) => ASSETS.find((a) => a.name === name)!;
const DG = named('Diesel generator DG-01');
const CRANE = named('Tower crane TC-01');
const LIFT = named('Forklift F-01');
const T0 = '2026-01-05T08:00:00.000Z';

type Answer = DeviceCard | number;
function cards(answer: (card: DeviceCard, call: number) => Answer | Promise<Answer>) {
  const asked: string[] = [];
  server.use(
    http.get('*/v1/assets/:assetId', async ({ params }) => {
      const id = String(params['assetId']);
      asked.push(id);
      const result = await answer(
        mockDeviceCard(
          project.id,
          ASSETS.find((a) => a.id === id)!,
        ),
        asked.length,
      );
      return typeof result === 'number'
        ? HttpResponse.json(
            { type: 'about:blank', title: 'x', status: result, correlationId: 'c' },
            { status: result },
          )
        : HttpResponse.json(result);
    }),
  );
  return asked;
}
const value = (over: Partial<DeviceValue>): DeviceValue => ({
  key: 'k',
  displayName: null,
  unit: null,
  category: null,
  dataType: null,
  value: 1,
  ts: T0,
  ...over,
});
const withValues = (card: DeviceCard, values: DeviceValue[]): DeviceCard => ({
  ...card,
  latest: { ...card.latest, ts: T0, valuesTs: T0, values },
});
/** A card whose one value names the asset it belongs to. */
const own = (card: DeviceCard, n = 1) =>
  withValues(card, [value({ key: 'owner', value: `owner=${card.name}#${n}` })]);

const routes = (
  <Routes>
    <Route path="projects/:projectId" element={<ProjectPage />} />
  </Routes>
);
const open = (id?: string, access = signedIn(VIEWER)) =>
  renderWithDialog(routes, { path: `/projects/${project.id}${id ? `?asset=${id}` : ''}`, access });
const pick = async (name: string) =>
  fireEvent.click(
    within(await screen.findByRole('list', { name: 'Assets' })).getByRole('button', {
      name: new RegExp(name),
    }),
  );
const panel = () => screen.queryByRole('region', { name: 'Selected asset' });
const tick = (ms = LIVE_REFRESH_MS) => act(() => vi.advanceTimersByTimeAsync(ms));
const fake = () => vi.useFakeTimers({ shouldAdvanceTime: true });
afterEach(() => void vi.useRealTimers());

/** Every change of the page is checked: a value on screen belongs to the asset in the panel's heading. */
function watchOwners() {
  const wrong: string[] = [];
  const seen = new Set<string>();
  const check = () => {
    const root = document.querySelector('[aria-label="Selected asset"]');
    const heading = root?.querySelector('h2')?.textContent ?? '(no panel)';
    for (const [, owner] of (document.body.textContent ?? '').matchAll(/owner=(.*?)#\d/g)) {
      seen.add(owner!);
      if (owner !== heading) wrong.push(`${owner} under ${heading}`);
    }
  };
  const observer = new MutationObserver(check);
  observer.observe(document.body, { childList: true, subtree: true, characterData: true });
  return { wrong, seen, stop: () => observer.disconnect() };
}

describe('every value the API returns, for any asset', () => {
  const ODD: DeviceValue[] = [
    ...Array.from({ length: 60 }, (_, i) => value({ key: `p_${i}`, category: `cat_${i % 4}` })),
    value({ key: 'zero', value: 0, unit: 'V' }),
    value({ key: 'negative', value: -12.5, unit: 'kW' }),
    value({ key: 'tiny', value: 0.004 }),
    value({ key: 'no', value: false }),
    value({ key: 'text', value: '<img src=x onerror=alert(1)>' }),
    value({ key: 'arabic', displayName: 'الوقود', value: 'ممتلئ' }),
    value({ key: 'x'.repeat(200), value: 3 }),
    value({ key: 'when', value: 0, unit: 'Sec', displayFormat: 'unix_seconds' }),
  ];

  it.each([
    ['generator', DG],
    ['crane', CRANE],
    ['forklift', LIFT],
  ])('%s: all of them once, each with its own time, nothing added', async (_kind, asset) => {
    cards((card) => withValues(card, ODD));
    open(asset.id);
    const box = await screen.findByRole('region', { name: `${asset.name} latest values` });
    const terms = within(box).getAllByRole('term');
    expect(terms.map((t) => t.textContent).sort()).toEqual(
      ODD.map((v) => v.displayName ?? v.key).sort(),
    );
    const shown = (label: string) =>
      within(box).getByText(label, { selector: 'dt, dt *' }).closest('dt')!.nextElementSibling!;
    expect(shown('zero')).toHaveTextContent(/^0 V/);
    expect(shown('negative')).toHaveTextContent(/^-12.5 kW/);
    expect(shown('tiny')).toHaveTextContent(/^0.004/);
    expect(shown('no')).toHaveTextContent(/^false/);
    expect(shown('when')).toHaveTextContent(/^0 Sec/);
    expect(shown('text')).toHaveTextContent('<img src=x onerror=alert(1)>');
    expect(box.querySelector('img')).toBeNull();
    expect(box).not.toHaveTextContent('1970');
    for (const term of terms) expect(term.nextElementSibling!.querySelector('time')).not.toBeNull();
  });

  it('packets but no values: "—" with the time of the last packet, never a zero', async () => {
    cards((card) => withValues(card, []));
    open(CRANE.id);
    const box = await screen.findByRole('region', { name: `${CRANE.name} latest values` });
    expect(box).toHaveTextContent('— No values to show for this project yet.');
    expect(box).not.toHaveTextContent('0');
    const packet = within(panel()!).getByText('Last packet').closest('div')!;
    expect(packet.querySelector('time')).toHaveAttribute('datetime', T0);
  });

  it('a timeline with no status says so and draws none', async () => {
    cards((card) => ({ ...card, timeline: { ...card.timeline, segments: [] } }));
    open(CRANE.id);
    const line = await screen.findByRole('region', { name: 'Status timeline' });
    expect(line).not.toHaveTextContent(/running|stopped/);
    expect(line.textContent!.length).toBeGreaterThan(60);
  });
});

describe('values never appear under another asset', () => {
  it('40 quick switches with slow, failing and refused answers in between', async () => {
    const names = [DG.name, CRANE.name, LIFT.name, 'Diesel generator DG-02', 'Truck T-01'];
    // Answers come back out of order; every 4th is a 500, every 5th a 403, every 7th a 404.
    cards(async (card, call) => {
      await delay([40, 5, 25, 1, 60][call % 5]);
      if (call % 4 === 0) return 500;
      if (call % 5 === 0) return 403;
      if (call % 7 === 0) return 404;
      return own(card, call % 10);
    });
    open(DG.id);
    await screen.findByRole('list', { name: 'Assets' });
    const watch = watchOwners();
    for (let i = 0; i < 40; i += 1) {
      await pick(names[(i * 3) % names.length]!);
      await act(() => delay([0, 10, 30, 3][i % 4]));
    }
    await act(() => delay(150));
    watch.stop();
    expect(watch.seen.size).toBeGreaterThan(2); // the watch did see values of several assets
    expect(watch.wrong).toEqual([]);
  });

  it('a refresh of the first asset that answers after the switch changes nothing', async () => {
    fake();
    let release = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    cards(async (card, call) => {
      if (call === 2) await gate; // the minute refresh of the generator
      return own(card, call);
    });
    open(DG.id);
    await screen.findByText(`owner=${DG.name}#1`);
    await tick();
    const watch = watchOwners();
    await pick(CRANE.name);
    await screen.findByText(`owner=${CRANE.name}#3`);
    release();
    await tick(100);
    watch.stop();
    expect(watch.wrong).toEqual([]);
    expect(screen.getByText(`owner=${CRANE.name}#3`)).toBeInTheDocument();
  });

  it('a 403 for one asset does not stain the next, and its old values do not come back', async () => {
    fake();
    let refused = false;
    cards((card, call) => (refused && card.id === DG.id ? 403 : own(card, call % 10)));
    open(DG.id);
    await screen.findByText(/owner=Diesel generator DG-01/);
    refused = true;
    await tick();
    await waitFor(() => expect(screen.queryByText(/owner=/)).toBeNull());
    await pick(CRANE.name);
    expect(await screen.findByText(/owner=Tower crane TC-01/)).toBeInTheDocument();
    expect(within(panel()!).queryByRole('alert')).toBeNull();
    const watch = watchOwners();
    await pick(DG.name);
    expect(await within(panel()!).findByRole('alert')).toBeInTheDocument();
    watch.stop();
    expect([...watch.seen]).not.toContain(DG.name);
  });
});

describe('access that ended stays ended', () => {
  // Finding F1 (2026-12-17): fails today, because the shared rule (`isRefreshFailure`) looks at the last error
  // only. Remove `.fails` with the fix.
  it.fails.each([403, 404])('%i, then a 500: the cached values do not come back', async (code) => {
    fake();
    cards((card, call) => (call === 1 ? own(card) : call === 2 ? code : 500));
    open(DG.id);
    await screen.findByText(/owner=/);
    await tick();
    await waitFor(() => expect(screen.queryByText(/owner=/)).toBeNull());
    await tick();
    await tick(200);
    expect(screen.queryByText(/owner=/)).toBeNull();
    expect(screen.queryByRole('region', { name: 'Status timeline' })).toBeNull();
  });

  it('sign-out takes the values away at once, and a late answer brings nothing back', async () => {
    let release = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    cards(async (card) => {
      if (card.id === CRANE.id) await gate;
      return own(card);
    });
    const view = open(DG.id);
    await screen.findByText(/owner=/);
    await pick(CRANE.name);
    await screen.findByText('Loading latest values');
    // As the app does it: the session ends and the cache is cleared (useCurrentUser).
    act(() => view.client.clear());
    server.use(
      http.get('*/v1/projects/:id/assets', () =>
        HttpResponse.json({ status: 401 }, { status: 401 }),
      ),
      http.get('*/v1/projects/:id', () => HttpResponse.json({ status: 401 }, { status: 401 })),
    );
    view.update({ access: SIGNED_OUT, children: <p>Signed out</p> });
    release();
    await act(() => delay(50));
    expect(screen.queryByText(/owner=/)).toBeNull();
    view.update({ access: SIGNED_OUT });
    await act(() => delay(50));
    expect(screen.queryByText(/owner=/)).toBeNull();
  });

  it('asset.read removed while the panel is open: no panel, and no more requests', async () => {
    fake();
    const asked = cards((card, call) => own(card, call));
    const view = open(DG.id);
    await screen.findByText(/owner=/);
    view.update({ access: signedIn(without(VIEWER, 'asset.read')) });
    await waitFor(() => expect(panel()).toBeNull());
    const before = asked.length;
    await tick(3 * LIVE_REFRESH_MS);
    expect(asked).toHaveLength(before);
    expect(screen.queryByText(/owner=/)).toBeNull();
  });
});

describe('request volume', () => {
  it('after opening and closing 12 times: one request a minute while open, none when closed', async () => {
    fake();
    const asked = cards((card) => own(card));
    open();
    await screen.findByRole('list', { name: 'Assets' });
    for (let i = 0; i < 12; i += 1) {
      await pick([DG.name, CRANE.name, LIFT.name][i % 3]!);
      await waitFor(() => expect(panel()).not.toBeNull());
      fireEvent.click(screen.getByRole('button', { name: 'Close asset panel' }));
      await waitFor(() => expect(panel()).toBeNull());
    }
    await pick(DG.name);
    await screen.findByText(/owner=/);
    await tick(500);
    let before = asked.length;
    await tick();
    expect(asked.slice(before)).toEqual([DG.id]);
    await tick(2 * LIVE_REFRESH_MS);
    expect(asked.slice(before)).toEqual([DG.id, DG.id, DG.id]);
    fireEvent.click(screen.getByRole('button', { name: 'Close asset panel' }));
    await waitFor(() => expect(panel()).toBeNull());
    before = asked.length;
    await tick(5 * LIVE_REFRESH_MS);
    expect(asked).toHaveLength(before);
  });

  it('an answer the app cannot read keeps the values and says the refresh failed', async () => {
    fake();
    cards((card, call) =>
      call === 1 ? own(card) : ({ ...card, latest: { nonsense: true } } as unknown as DeviceCard),
    );
    open(DG.id);
    await screen.findByText(/owner=/);
    await tick();
    expect(await screen.findByText(/Could not refresh; showing data as of/)).toBeInTheDocument();
    expect(screen.getByText(/owner=/)).toBeInTheDocument();
  });
});
