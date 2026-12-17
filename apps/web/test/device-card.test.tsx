import type { PermissionKey } from '@nexus/shared';
import { QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import axe from 'axe-core';
import { http, HttpResponse } from 'msw';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createQueryClient } from '../src/app/queryClient';
import { AccessProvider, type Access } from '../src/auth';
import { DeviceCardPage } from '../src/features/equipment/DeviceCardPage';
import { timelinePieces } from '../src/features/equipment/timeline';
import { deviceCardHandler, dubaiDay, mockDeviceCard } from '../src/test/equipment';
import { mockAssets } from '../src/test/projectLive';
import { SAMPLE_PROJECTS } from '../src/test/sampleProjects';
import { server } from '../src/test/server';

/**
 * S6-07: the device card at /assets/:assetId against the MSW fake of GET /v1/assets/{id}
 * (src/test/equipment.ts). The clock is fixed at 30 Nov 2026 14:00 in Dubai, so "today" and the
 * timeline are the same on every run; timers stay real.
 */
const NOW = new Date('2026-11-30T10:00:00Z');
const TODAY = '2026-11-30';
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
});
afterEach(() => {
  vi.useRealTimers();
  server.events.removeAllListeners();
});

const project = SAMPLE_PROJECTS[0]!;
const asset = (name: string) => mockAssets(project.id).find((a) => a.name === name)!;

const VIEWER: PermissionKey[] = ['portfolio.read', 'project.read', 'asset.read'];
const withHistory: Access = {
  status: 'signed-in',
  permissions: [...VIEWER, 'telemetry.history'],
  allProjects: false,
};
const viewer: Access = { status: 'signed-in', permissions: VIEWER, allProjects: false };

let currentSearch = '';
function Where() {
  currentSearch = useLocation().search;
  return null;
}

function renderCard(
  name: string,
  {
    access = withHistory,
    query = '',
    routerState,
  }: { access?: Access; query?: string; routerState?: unknown } = {},
) {
  const client = createQueryClient({ retry: false });
  const pathname = `/assets/${name.startsWith('/') ? name.slice(1) : asset(name).id}`;
  const tree = (current: Access, state?: unknown) => (
    <AccessProvider access={current}>
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={[{ pathname, search: query, state }]}>
          <Where />
          <Routes>
            <Route path="assets/:assetId" element={<DeviceCardPage />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>
    </AccessProvider>
  );
  const result = render(tree(access, routerState));
  /** The same page, router and cache with another `/v1/me` answer (a permission removed). */
  const setAccess = (next: Access) => result.rerender(tree(next, routerState));
  return { ...result, setAccess };
}

function recordDates() {
  const seen: (string | null)[] = [];
  server.events.on('request:start', ({ request }) => {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/v1/assets/')) seen.push(url.searchParams.get('date'));
  });
  return seen;
}

/** ICU versions differ on "29 Nov 23:00" and "29 Nov, 23:00" for en-GB; the test reads both. */
const withoutIcuComma = (text: string | null) => text?.replace(/(\d{2} [A-Z][a-z]{2}), /g, '$1 ');

const heading = (name: string) => screen.findByRole('heading', { name, level: 1 });
const region = (name: string) => screen.getByRole('region', { name });
const band = () => screen.getByRole('toolbar', { name: /^Status timeline/ });

describe('device card: identity, status and values as reported', () => {
  it('shows identity and the whole nameplate, with every asset_info key and nulls as "—"', async () => {
    renderCard('Diesel generator DG-01');
    await heading('Diesel generator DG-01');
    const identity = region('Identity and nameplate');
    expect(within(identity).getByText('DG Set')).toBeInTheDocument(); // DATOMS category
    expect(within(identity).getAllByText('Cummins')).toHaveLength(2); // the make column and asset_info
    expect(within(identity).getByText('C500 D5')).toBeInTheDocument();
    expect(within(identity).getByText('DG-500-0042')).toBeInTheDocument();
    expect(within(identity).getByText('01 Mar 2025, 10:00')).toBeInTheDocument(); // In DATOMS since
    const plate = within(identity).getByLabelText('Nameplate fields');
    for (const key of ['kva', 'make', 'phase', 'emission_norm', 'sl_no']) {
      expect(within(plate).getByText(key)).toBeInTheDocument();
    }
    expect(within(plate).getByText('CPCB II')).toBeInTheDocument();
    expect(within(plate).getByText('No data yet')).toBeInTheDocument(); // sl_no: null
    // The DATOMS site row appears only when the API sends a name (null today, Q67).
    expect(within(identity).queryByText('DATOMS site')).toBeNull();
  });

  it('shows the DATOMS status, its display group, details and the freshness labels', async () => {
    renderCard('Diesel generator DG-01');
    await heading('Diesel generator DG-01');
    const status = region('Status');
    // The DATOMS label, and the display group (config has no label for it here, so its key).
    expect(within(status).getAllByText('running')).toHaveLength(2);
    expect(within(status).getByText('Nexus display group')).toBeInTheDocument();
    expect(within(status).getByText('observed by Nexus')).toBeInTheDocument();
    expect(within(status).getByText('Updated')).toBeInTheDocument();
    expect(
      within(status).getByText(
        '"Stale" after 5 min without a packet, "No data for 24 h" after 24 h',
      ),
    );
    const details = within(status).getByLabelText('Status details');
    expect(within(details).getByText('mode')).toBeInTheDocument();
    expect(within(details).getByText('auto')).toBeInTheDocument();
  });

  it('groups every latest value by the category the API gives, with name, unit and time', async () => {
    renderCard('Diesel generator DG-01');
    await heading('Diesel generator DG-01');
    const values = region('Latest values');
    const energy = within(values).getByLabelText('Diesel generator DG-01 Energy');
    expect(within(energy).getByText('Active power')).toBeInTheDocument();
    expect(within(energy).getByText('312.5 kW')).toBeInTheDocument();
    expect(within(energy).getByText('18,432.25 kWh')).toBeInTheDocument();
    // A DG fault flag is an ordinary reading in its own data-driven group; false stays false.
    const flags = within(values).getByLabelText('Diesel generator DG-01 Fault flags');
    expect(within(flags).getByText('Low oil pressure')).toBeInTheDocument();
    expect(within(flags).getByText('false')).toBeInTheDocument();
    // No dictionary row: the raw key, no unit, and a reported 0 stays 0.
    const other = within(values).getByLabelText('Diesel generator DG-01 Other values');
    expect(within(other).getByText('raw_key_7')).toBeInTheDocument();
    expect(within(other).getByText('0')).toBeInTheDocument();
    // Every value carries the time of its packet.
    expect(values.querySelectorAll('dd time').length).toBe(4);
    // No alerts section: DATOMS sends none (ADR 0014).
    expect(screen.queryByText(/alert/i)).toBeNull();
  });

  it('Q93: keeps the last real values with their own time when newer readings carried none', async () => {
    const VALUES_TS = '2026-11-30T09:40:00.000Z'; // 13:40 Dubai; the newest reading is later
    server.use(
      http.get('*/v1/assets/:assetId', () => {
        const card = mockDeviceCard(project.id, asset('Diesel generator DG-01'));
        const body = {
          ...card,
          latest: {
            ...card.latest,
            valuesTs: VALUES_TS,
            values: card.latest.values.map((v) => ({ ...v, ts: VALUES_TS })),
          },
        };
        return HttpResponse.json(body);
      }),
    );
    renderCard('Diesel generator DG-01');
    await heading('Diesel generator DG-01');
    const values = region('Latest values');
    expect(within(values).getByText(/^Values as of/)).toBeInTheDocument();
    expect(within(values).getByText(/newer readings carried no values/)).toBeInTheDocument();
    expect(within(values).getByText('312.5 kW')).toBeInTheDocument();
    const times = [...values.querySelectorAll('dd time')].map((t) => t.getAttribute('datetime'));
    expect(times.length).toBe(4);
    expect(times.every((t) => t === VALUES_TS)).toBe(true);
  });

  it('shows no separate values time when the values are from the newest reading', async () => {
    renderCard('Diesel generator DG-01');
    await heading('Diesel generator DG-01');
    expect(within(region('Latest values')).queryByText(/^Values as of/)).toBeNull();
  });

  it('shows "—" and "No data yet" when there is no packet and no status', async () => {
    renderCard('Tower crane TC-02');
    await heading('Tower crane TC-02');
    expect(within(region('Status')).getByText('No status yet')).toBeInTheDocument();
    expect(within(region('Latest values')).getByText('No data yet')).toBeInTheDocument();
    expect(within(region('Identity and nameplate')).getAllByText('No data yet').length).toBe(7);
    expect(
      within(region('Status timeline')).getByText(/Nexus observed no DATOMS status/),
    ).toBeInTheDocument();
  });

  it('marks stale and offline data with the label and the last data time', async () => {
    renderCard('Diesel generator DG-02');
    await heading('Diesel generator DG-02');
    const values = region('Latest values');
    expect(within(values).getByText('No data for 24 h')).toBeInTheDocument();
    expect(within(values).getByText('last data')).toBeInTheDocument();
    expect(values.querySelector('[data-stale]')).not.toBeNull();
    expect(within(values).getByText('0 kW')).toBeInTheDocument();
  });

  it('shows the location only when the API returns one', async () => {
    renderCard('Diesel generator DG-01');
    await heading('Diesel generator DG-01');
    const location = region('Location');
    expect(
      within(location).getByText(String(asset('Diesel generator DG-01').latitude)),
    ).toBeInTheDocument();
    expect(within(location).getByText('Read at')).toBeInTheDocument();

    renderCard('Truck T-01');
    await heading('Truck T-01');
    expect(screen.queryAllByRole('region', { name: 'Location' })).toHaveLength(1);
  });

  it('D21-07 (Q80): a deactivated asset shows its lifecycle status exactly as DATOMS reports it', async () => {
    server.use(
      http.get('*/v1/assets/:assetId', () =>
        HttpResponse.json({
          ...mockDeviceCard(project.id, asset('Diesel generator DG-01')),
          lifecycleStatus: 'inactive',
        }),
      ),
    );
    renderCard('Diesel generator DG-01');
    await heading('Diesel generator DG-01');
    const identity = region('Identity and nameplate');
    expect(within(identity).getByText('Lifecycle status')).toBeInTheDocument();
    expect(within(identity).getByText('inactive')).toBeInTheDocument();
  });

  it('says so when the nameplate or the status details were too large to send', async () => {
    server.use(
      http.get('*/v1/assets/:assetId', () => {
        const card = mockDeviceCard(project.id, asset('Diesel generator DG-01'));
        return HttpResponse.json({
          ...card,
          nameplate: { ...card.nameplate, info: {}, infoTruncated: true },
          status: { ...card.status, details: null, detailsTruncated: true },
        });
      }),
    );
    renderCard('Diesel generator DG-01');
    await heading('Diesel generator DG-01');
    expect(within(region('Identity and nameplate')).getByText(/Too large to show here/));
    expect(within(region('Status')).getByText(/Too large to show here/));
  });

  it('links back to the project equipment table and the project page', async () => {
    renderCard('Diesel generator DG-01');
    await heading('Diesel generator DG-01');
    expect(screen.getByRole('link', { name: 'Back to equipment' })).toHaveAttribute(
      'href',
      `/projects/${project.id}/equipment`,
    );
    expect(screen.getByRole('link', { name: 'Show on project page' })).toHaveAttribute(
      'href',
      `/projects/${project.id}?asset=${asset('Diesel generator DG-01').id}`,
    );
  });

  it('shows not-found for an unknown or out-of-scope asset (404)', async () => {
    renderCard('/a0000000-0000-4000-8000-0000000000ff');
    expect(await heading('Asset not found')).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Status' })).toBeNull();
  });

  it.each(['not-a-uuid', '..%2F..%2Fv1%2Fadmin%2Fusers', "1' OR '1'='1"])(
    'shows not-found for the id %s without asking the API',
    async (id) => {
      const seen = recordDates();
      renderCard(`/${id}`);
      expect(await heading('Asset not found')).toBeInTheDocument();
      expect(seen).toEqual([]);
    },
  );

  it('keeps the router state (filters, project) when the day changes', async () => {
    renderCard('Diesel generator DG-01', {
      routerState: { from: 'status=running', projectId: project.id },
    });
    await heading('Diesel generator DG-01');
    fireEvent.change(screen.getByLabelText('Day'), { target: { value: '2026-11-20' } });
    await waitFor(() => expect(currentSearch).toBe('?date=2026-11-20'));
    expect(screen.getByRole('link', { name: 'Back to equipment' })).toHaveAttribute(
      'href',
      `/projects/${project.id}/equipment?status=running`,
    );
  });

  it('rebuilds "Back to equipment" from the known filter keys only', async () => {
    renderCard('Diesel generator DG-01', {
      routerState: { from: 'status=running&sort=-name&evil=1&q=%3Cscript%3E' },
    });
    await heading('Diesel generator DG-01');
    const href = screen.getByRole('link', { name: 'Back to equipment' }).getAttribute('href')!;
    const url = new URL(href, 'http://localhost');
    expect(url.pathname).toBe(`/projects/${project.id}/equipment`);
    expect([...url.searchParams.keys()].sort()).toEqual(['q', 'sort', 'status']);
    expect(url.searchParams.get('q')).toBe('<script>');
    expect(url.searchParams.get('evil')).toBeNull();

    // State that is not a string, or a malformed sort, adds nothing.
    renderCard('Diesel generator DG-01', { routerState: { from: { q: 'x' } } });
    renderCard('Diesel generator DG-01', { routerState: { from: 'sort=drop' } });
    await waitFor(() =>
      expect(screen.getAllByRole('link', { name: 'Back to equipment' })).toHaveLength(3),
    );
    const [, objectState, badSort] = screen.getAllByRole('link', { name: 'Back to equipment' });
    expect(objectState).toHaveAttribute('href', `/projects/${project.id}/equipment`);
    expect(badSort).toHaveAttribute('href', `/projects/${project.id}/equipment`);
  });

  it('renders hostile vendor text literally: nameplate keys and values, parameter names and units', async () => {
    const HOSTILE = '<img src=x onerror=alert(1)>';
    const LONG_KEY = 'k'.repeat(500);
    // JSON.parse makes `__proto__` an own key, as a parsed API body would.
    const info = JSON.parse(
      JSON.stringify({ [HOSTILE]: HOSTILE, '0': 'zero', [LONG_KEY]: 'long' }).replace(
        /^\{/,
        '{"__proto__":{"polluted":"yes"},',
      ),
    ) as Record<string, unknown>;
    server.use(
      http.get('*/v1/assets/:assetId', () => {
        const card = mockDeviceCard(project.id, asset('Diesel generator DG-01'));
        const body = {
          ...card,
          nameplate: { ...card.nameplate, info },
          latest: {
            ...card.latest,
            values: [{ ...card.latest.values[0]!, key: 'x1', displayName: HOSTILE, unit: HOSTILE }],
          },
        };
        // `__proto__` is an own key of `info`, so JSON.stringify sends it as data.
        return HttpResponse.json(body);
      }),
    );
    const { container } = renderCard('Diesel generator DG-01');
    await heading('Diesel generator DG-01');
    const plate = within(region('Identity and nameplate')).getByLabelText('Nameplate fields');
    expect(within(plate).getAllByText(HOSTILE)).toHaveLength(2); // the key and the value
    expect(within(plate).getByText('0')).toBeInTheDocument();
    expect(within(plate).getByText('zero')).toBeInTheDocument();
    expect(within(plate).getByText(LONG_KEY)).toBeInTheDocument();
    // The shared zod record schema drops a `__proto__` key (it never becomes the prototype either).
    expect(within(plate).queryByText('__proto__')).toBeNull();
    const values = region('Latest values');
    expect(within(values).getByText(HOSTILE)).toBeInTheDocument(); // display name
    expect(within(values).getByText(`312.5 ${HOSTILE}`)).toBeInTheDocument(); // value and unit
    // Nothing became markup, and nothing leaked onto Object.prototype.
    expect(container.querySelector('img')).toBeNull();
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
  });

  it('Q84: shows a Unix time as a Dubai date-time and a duration as hours and minutes; 0 stays 0', async () => {
    server.use(
      http.get('*/v1/assets/:assetId', () => {
        const card = mockDeviceCard(project.id, asset('Diesel generator DG-01'));
        const base = { ...card.latest.values[0]!, category: 'fuel', dataType: 'number' };
        return HttpResponse.json({
          ...card,
          latest: {
            ...card.latest,
            values: [
              {
                ...base,
                key: 't1',
                displayName: 'Fill start',
                unit: null,
                value: 1_760_000_000,
                displayFormat: 'unix_seconds',
              },
              {
                ...base,
                key: 't2',
                displayName: 'Drain start',
                unit: null,
                value: 0,
                displayFormat: 'unix_seconds',
              },
              {
                ...base,
                key: 'd1',
                displayName: 'Idle Run Hour',
                unit: 'Sec',
                value: 12_300,
                displayFormat: 'duration_seconds',
              },
              {
                ...base,
                key: 'd2',
                displayName: 'Idle today',
                unit: 'Sec',
                value: 0,
                displayFormat: 'duration_seconds',
              },
            ],
          },
        });
      }),
    );
    renderCard('Diesel generator DG-01');
    await heading('Diesel generator DG-01');
    const fuel = within(region('Latest values')).getByLabelText('Diesel generator DG-01 Fuel');
    const time = within(fuel).getByText(/^09 Oct 2025,? 12:53:20$/);
    expect(time).toHaveAttribute('title', 'Reported value: 1760000000');
    expect(within(fuel).getByText('3 h 25 min')).toHaveAttribute(
      'title',
      'Reported value: 12300 Sec',
    );
    expect(fuel.textContent).not.toMatch(/min Sec/); // the unit is not doubled
    expect(within(fuel).getByText('0 Sec')).toBeInTheDocument();
    expect(within(fuel).getByText('0')).toBeInTheDocument(); // never 01 Jan 1970
    expect(within(fuel).queryByText(/1970/)).toBeNull();
  });

  it('Q85: shows the nameplate units and labels the API sends, and no unit where it sends none', async () => {
    server.use(
      http.get('*/v1/assets/:assetId', () => {
        const card = mockDeviceCard(project.id, asset('Diesel generator DG-01'));
        return HttpResponse.json({
          ...card,
          nameplate: {
            ...card.nameplate,
            ratedKva: 500,
            capacity: '1000',
            info: { kva: 500, capacity: 1000, battery_voltage: 24, phase: '3' },
            units: { capacity: 'L', battery_voltage: 'V' },
            labels: { capacity: 'Fuel tank capacity' },
          },
        });
      }),
    );
    renderCard('Diesel generator DG-01');
    await heading('Diesel generator DG-01');
    const identity = region('Identity and nameplate');
    // Typed fields: the API's label for `capacity` (key under it) and its unit; `kva` has none.
    expect(within(identity).getAllByText('Fuel tank capacity')).toHaveLength(2);
    expect(within(identity).getByText('1000 L')).toBeInTheDocument();
    expect(within(identity).getByText('Rated kVA')).toBeInTheDocument();
    const plate = within(identity).getByLabelText('Nameplate fields');
    expect(within(plate).getByText('1,000 L')).toBeInTheDocument(); // a number, by rule 5
    expect(within(plate).getByText('24 V')).toBeInTheDocument();
    expect(within(plate).getAllByText('500')).toHaveLength(1); // kva: no unit added
    expect(within(plate).getByText('3')).toBeInTheDocument();
  });

  it('shows the error with a retry for a server problem', async () => {
    server.use(
      http.get('*/v1/assets/:assetId', () =>
        HttpResponse.json({ title: 'Server error', status: 500 }, { status: 500 }),
      ),
    );
    renderCard('Diesel generator DG-01');
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Service problem');
    expect(within(alert).getByRole('button', { name: 'Try again' })).toBeInTheDocument();
  });
});

describe('device card: status timeline (observed by Nexus)', () => {
  it('draws the segments in their colours and the uncovered time as a gap, never filled', async () => {
    renderCard('Diesel generator DG-01');
    await heading('Diesel generator DG-01');
    expect(within(region('Status timeline')).getByText(/observed by Nexus/)).toBeInTheDocument();
    const pieces = within(band()).getAllByRole('button');
    expect(pieces.map((p) => withoutIcuComma(p.getAttribute('aria-label')))).toEqual([
      'stopped, 29 Nov 23:00 to 02:00',
      'No observed status, 02:00 to 03:00',
      'running, 03:00 to still in force',
    ]);
    expect(pieces.map((p) => p.dataset['kind'])).toEqual(['segment', 'gap', 'segment']);
    // Colours only from the display bucket; the gap has a hatch and no status colour. The drawing
    // is separate from the 44 px hit areas, and the rest of today is drawn empty ("later").
    const drawn = [...band().querySelectorAll<HTMLElement>('[data-piece]')];
    expect(drawn.map((d) => d.dataset['piece'])).toEqual(['segment', 'gap', 'segment', 'later']);
    expect(drawn[0]!.style.background).toBe('var(--status-off)');
    expect(drawn[2]!.style.background).toBe('var(--status-running)');
    expect(drawn[1]!.style.background).toBe('');
    expect(drawn[1]!.style.backgroundImage).toContain('repeating-linear-gradient');
    // Every hit area is at least 44 px wide and stays inside the band.
    for (const piece of pieces) {
      expect(piece.style.width).toMatch(/^max\(.+%, 44px\)$/);
      // jsdom drops the inner `calc(` when it normalises the value; a browser keeps it.
      expect(piece.style.left).toMatch(/^min\(.+%, (calc\()?100% - 44px\)?\)$/);
    }
    // The legend names every status and the gap in words.
    const legend = within(region('Status timeline')).getByRole('list', { name: 'Legend' });
    expect(legend).toHaveTextContent('stopped');
    expect(legend).toHaveTextContent('running');
    expect(legend).toHaveTextContent('No observed status');
  });

  it('shows the times of a piece on hover, focus or tap', async () => {
    const user = userEvent.setup();
    renderCard('Diesel generator DG-01');
    await heading('Diesel generator DG-01');
    const [, gap, running] = within(band()).getAllByRole('button');
    await user.hover(gap!);
    expect(screen.getByText(/02:00 to 03:00/, { selector: 'p' })).toBeInTheDocument();
    await user.click(running!);
    expect(running).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByText(/03:00 to still in force/, { selector: 'p' })).toBeInTheDocument();
  });

  it('is one tab stop; the arrow keys, Home and End move between pieces', async () => {
    const user = userEvent.setup();
    renderCard('Diesel generator DG-01');
    await heading('Diesel generator DG-01');
    const pieces = within(band()).getAllByRole('button');
    expect(pieces.map((p) => p.tabIndex)).toEqual([0, -1, -1]);
    pieces[0]!.focus();
    await user.keyboard('{ArrowRight}');
    expect(pieces[1]).toHaveFocus();
    expect(pieces.map((p) => p.tabIndex)).toEqual([-1, 0, -1]);
    expect(screen.getByText(/02:00 to 03:00/, { selector: 'p' })).toBeInTheDocument();
    await user.keyboard('{End}');
    expect(pieces[2]).toHaveFocus();
    await user.keyboard('{ArrowRight}'); // stays on the last piece
    expect(pieces[2]).toHaveFocus();
    await user.keyboard('{Home}');
    expect(pieces[0]).toHaveFocus();
    await user.keyboard('{ArrowLeft}');
    expect(pieces[0]).toHaveFocus();
  });

  it('gives an edge outside the shown day its date, also when it falls on today', async () => {
    // Yesterday's view: a status from 22:00 yesterday to 02:00 today, then one from 23:00 the day before.
    const yesterday = '2026-11-29';
    const day = dubaiDay(yesterday);
    const from = Date.parse(day.from);
    const at = (hours: number) => new Date(from + hours * 3_600_000).toISOString();
    server.use(
      http.get('*/v1/assets/:assetId', ({ request }) => {
        const card = mockDeviceCard(project.id, asset('Diesel generator DG-01'));
        if (new URL(request.url).searchParams.get('date') !== yesterday) {
          return HttpResponse.json(card);
        }
        return HttpResponse.json({
          ...card,
          timeline: {
            ...card.timeline,
            ...day,
            segments: [
              { sourceValue: 'running', display: 'running', startedAt: at(-1), endedAt: at(3) },
              { sourceValue: 'stopped', display: 'off', startedAt: at(22), endedAt: at(26) },
            ],
          },
        });
      }),
    );
    renderCard('Diesel generator DG-01', { query: `?date=${yesterday}` });
    await heading('Diesel generator DG-01');
    const band = await screen.findByRole('toolbar', { name: 'Status timeline, Sun, 29 Nov 2026' });
    const labels = within(band)
      .getAllByRole('button')
      .map((p) => withoutIcuComma(p.getAttribute('aria-label')));
    expect(labels).toEqual([
      'running, 28 Nov 23:00 to 03:00',
      'No observed status, 03:00 to 22:00',
      'stopped, 22:00 to 30 Nov 02:00', // 02:00 is today: the date is still shown
    ]);
  });

  it('lists the periods of the day in text', async () => {
    renderCard('Diesel generator DG-01');
    await heading('Diesel generator DG-01');
    const list = screen.getByRole('list', { name: 'Status periods' });
    expect(
      within(list)
        .getAllByRole('listitem')
        .map((li) => withoutIcuComma(li.textContent)),
    ).toEqual([
      'stopped29 Nov 23:00 to 02:00',
      'No observed status02:00 to 03:00',
      'running03:00 to still in force',
    ]);
  });

  it('offers a date picker with telemetry.history and loads that day', async () => {
    const seen = recordDates();
    renderCard('Diesel generator DG-01');
    await heading('Diesel generator DG-01');
    const picker = screen.getByLabelText('Day');
    expect(picker).toHaveAttribute('max', TODAY);
    expect(picker).toHaveAttribute('min', '2000-01-01');
    fireEvent.change(picker, { target: { value: '2026-11-20' } });
    await waitFor(() => expect(currentSearch).toBe('?date=2026-11-20'));
    await waitFor(() =>
      expect(
        screen.getByRole('toolbar', { name: 'Status timeline, Fri, 20 Nov 2026' }),
      ).toBeVisible(),
    );
    expect(seen).toContain('2026-11-20');
    // A past day has no "later today": the segment still in force runs to the end of the day.
    expect(within(band()).getAllByRole('button').at(-1)).toHaveAttribute(
      'aria-label',
      'running, 03:00 to still in force',
    );
    // "Today" goes back and drops the date from the URL.
    fireEvent.click(screen.getByRole('button', { name: 'Today' }));
    await waitFor(() => expect(currentSearch).toBe(''));
  });

  it('has no date picker without telemetry.history: today only', async () => {
    const seen = recordDates();
    renderCard('Diesel generator DG-01', { access: viewer });
    await heading('Diesel generator DG-01');
    expect(screen.queryByLabelText('Day')).toBeNull();
    expect(band()).toBeInTheDocument();
    expect(seen).toEqual([null]);
  });

  it('without telemetry.history, says another day is not available and asks for none', async () => {
    const seen = recordDates();
    renderCard('Diesel generator DG-01', { access: viewer, query: '?date=2026-11-20' });
    await heading('Diesel generator DG-01');
    const timeline = region('Status timeline');
    expect(
      await within(timeline).findByText('Earlier days are not available to your role'),
    ).toBeInTheDocument();
    expect(within(timeline).queryByRole('toolbar', { name: /^Status timeline/ })).toBeNull();
    expect(within(region('Latest values')).getByText('312.5 kW')).toBeInTheDocument();
    // Only today's card was requested: the dated request is never sent without the key.
    expect(seen).toEqual([null]);
    fireEvent.click(within(timeline).getByRole('button', { name: 'Show today' }));
    await waitFor(() => expect(currentSearch).toBe(''));
    expect(band()).toBeInTheDocument();
    expect(seen).toEqual([null]);
  });

  it('shows the same notice when the API answers 403 for another day', async () => {
    // The key was in /v1/me, but the API refuses (for example it was revoked since).
    server.use(deviceCardHandler(() => false));
    renderCard('Diesel generator DG-01', { query: '?date=2026-11-20' });
    await heading('Diesel generator DG-01');
    expect(
      await within(region('Status timeline')).findByText(
        'Earlier days are not available to your role',
      ),
    ).toBeInTheDocument();
  });

  it('stops drawing a cached past day when telemetry.history is gone', async () => {
    const seen = recordDates();
    const { setAccess } = renderCard('Diesel generator DG-01', { query: '?date=2026-11-20' });
    await heading('Diesel generator DG-01');
    const pastBand = await screen.findByRole('toolbar', {
      name: 'Status timeline, Fri, 20 Nov 2026',
    });
    expect(pastBand).toBeInTheDocument();
    const before = seen.length;
    setAccess(viewer);
    expect(screen.queryByRole('toolbar', { name: 'Status timeline, Fri, 20 Nov 2026' })).toBeNull();
    expect(
      within(region('Status timeline')).getByText('Earlier days are not available to your role'),
    ).toBeInTheDocument();
    expect(screen.queryByLabelText('Day')).toBeNull();
    expect(seen.slice(before)).not.toContain('2026-11-20');
  });

  it('has no axe violations', async () => {
    const { container } = renderCard('Diesel generator DG-01');
    await heading('Diesel generator DG-01');
    const results = await axe.run(container, { rules: { 'color-contrast': { enabled: false } } });
    expect(results.violations.map((v) => v.id)).toEqual([]);
  });
});

describe('timelinePieces', () => {
  const day = {
    origin: 'observed' as const,
    timezone: 'Asia/Dubai' as const,
    date: TODAY,
    from: '2026-11-29T20:00:00.000Z',
    to: '2026-11-30T20:00:00.000Z',
  };
  const at = (h: number) => new Date(Date.parse(day.from) + h * 3_600_000).toISOString();

  it('is one gap up to now and "later" after it when nothing was observed', () => {
    const pieces = timelinePieces({ ...day, segments: [] }, Date.parse(at(14)));
    expect(pieces.map((p) => [p.kind, p.start, p.end])).toEqual([
      ['gap', Date.parse(at(0)), Date.parse(at(14))],
      ['later', Date.parse(at(14)), Date.parse(at(24))],
    ]);
  });

  it('cuts segments to the day and leaves the space between them as gaps', () => {
    const segments = [
      { sourceValue: 'b', display: 'off' as const, startedAt: at(6), endedAt: at(8) },
      { sourceValue: 'a', display: 'running' as const, startedAt: at(-5), endedAt: at(2) },
      { sourceValue: 'c', display: 'idle' as const, startedAt: at(20), endedAt: at(30) },
    ];
    const pieces = timelinePieces({ ...day, segments }, Date.parse(at(40)));
    expect(pieces.map((p) => [p.kind, (p.end - p.start) / 3_600_000])).toEqual([
      ['segment', 2],
      ['gap', 4],
      ['segment', 2],
      ['gap', 12],
      ['segment', 4],
    ]);
  });
});
