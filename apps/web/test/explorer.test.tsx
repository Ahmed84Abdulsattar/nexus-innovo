import { type QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import axe from 'axe-core';
import { http, HttpResponse } from 'msw';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PermissionKey } from '@nexus/shared';
import { createQueryClient } from '../src/app/queryClient';
import { AccessProvider, type Access } from '../src/auth';
import { ExplorerPage } from '../src/features/explorer/ExplorerPage';
import {
  EXPLORER_DG,
  EXPLORER_DG_OLD,
  EXPLORER_SOLAR,
  EXPLORER_TRUCK,
  explorerHandlers,
  mockDeviceCard,
} from '../src/test/explorer';
import { SAMPLE_PROJECTS } from '../src/test/sampleProjects';
import { server } from '../src/test/server';

/** The ECharts chunk is replaced by a probe that keeps the options it was given (jsdom has no canvas). */
const charts = vi.hoisted(() => ({ options: [] as Record<string, unknown>[] }));
vi.mock('../src/features/explorer/chart/EchartsCanvas', () => ({
  default: ({ option, label }: { option: Record<string, unknown>; label: string }) => {
    charts.options.push(option);
    return <div role="img" aria-label={label} data-testid="echart" />;
  },
}));

const PROJECT = SAMPLE_PROJECTS[0]!;
const ALL: PermissionKey[] = [
  'portfolio.read',
  'project.read',
  'asset.read',
  'explorer.use',
  'explorer.export',
];
const access = (permissions: PermissionKey[] = ALL): Access => ({
  status: 'signed-in',
  permissions,
  allProjects: true,
});

function Url() {
  const location = useLocation();
  return <output data-testid="url">{location.search}</output>;
}
const url = () => new URLSearchParams(screen.getByTestId('url').textContent ?? '');

function tree(client: QueryClient, search: string, permissions?: PermissionKey[]) {
  return (
    <AccessProvider access={access(permissions)}>
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={[`/explorer${search}`]}>
          <Routes>
            <Route
              path="explorer"
              element={
                <>
                  <ExplorerPage />
                  <Url />
                </>
              }
            />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>
    </AccessProvider>
  );
}

/** Renders the page; `withPermissions` re-renders it with other keys and the same query cache. */
function renderPage(search = '', permissions?: PermissionKey[]) {
  const client = createQueryClient({ retry: false });
  const view = render(tree(client, search, permissions));
  return {
    ...view,
    withPermissions: (next: PermissionKey[]) => view.rerender(tree(client, search, next)),
  };
}

const deepLink = (series: string[] = [], extra = '') =>
  `?project=${PROJECT.id}&asset=${EXPLORER_DG().id}${series.map((s) => `&s=${encodeURIComponent(s)}`).join('')}${extra}`;

/** Requests to POST /v1/explorer/query, recorded. */
function recordQueries() {
  const bodies: {
    series: unknown[];
    from: string;
    to: string;
    compare?: string;
    resolution?: string;
  }[] = [];
  server.events.on('request:start', ({ request }) => {
    if (request.method === 'POST' && request.url.endsWith('/v1/explorer/query')) {
      void request
        .clone()
        .json()
        .then((b) => bodies.push(b as (typeof bodies)[number]));
    }
  });
  return bodies;
}

const lastOption = () => charts.options.at(-1) as { series: { id: string; data: unknown[] }[] };

beforeEach(() => {
  charts.options.length = 0;
  // The shared handler list answers GET /v1/assets/{id} with the equipment fake first; these tests
  // read the explorer fake's latest values.
  server.use(...explorerHandlers());
});
afterEach(() => {
  server.events.removeAllListeners();
  vi.restoreAllMocks();
});

describe('explorer: pickers and the URL', () => {
  it('picks a site, then a device, and keeps both in the URL', async () => {
    const user = userEvent.setup();
    renderPage();
    expect(screen.getByRole('heading', { name: 'Data explorer', level: 1 })).toBeInTheDocument();
    const device = screen.getByLabelText('Device');
    expect(device).toBeDisabled();
    const site = await screen.findByLabelText('Site (project)');
    await screen.findByRole('option', { name: 'Sample project 01 (SMP-01)' });
    await user.selectOptions(site, PROJECT.id);
    expect(url().get('project')).toBe(PROJECT.id);
    await waitFor(() => expect(screen.getByLabelText('Device')).toBeEnabled());
    await user.selectOptions(screen.getByLabelText('Device'), EXPLORER_DG().id);
    expect(url().get('asset')).toBe(EXPLORER_DG().id);
    expect(await screen.findByRole('button', { name: /^Active power/ })).toBeInTheDocument();
  });

  it('a link reproduces the view; an unknown device in the link is said so', async () => {
    renderPage(`?project=${PROJECT.id}&asset=a0000000-0000-4000-8000-ffffffffffff`);
    expect(
      await screen.findByText('The device in this link is not found in this project.'),
    ).toBeInTheDocument();
    expect(screen.getByLabelText('Site (project)')).toHaveValue(PROJECT.id);
  });

  it('renders no duplicate React keys with no project and no custom range', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    renderPage();
    await screen.findByRole('option', { name: 'Sample project 01 (SMP-01)' });
    const duplicate = errors.mock.calls.filter((args) =>
      args.some((a) => typeof a === 'string' && a.includes('same key')),
    );
    expect(duplicate).toEqual([]);
  });

  it('shows "No projects assigned to you" when the scope is empty', async () => {
    server.use(http.get('*/v1/projects', () => HttpResponse.json({ items: [], nextCursor: null })));
    renderPage();
    expect(await screen.findByText(/No projects assigned to you/)).toBeInTheDocument();
  });
});

describe('explorer: parameter tiles', () => {
  it('shows every parameter grouped by category, "—" for a missing value, and a reported 0 as 0', async () => {
    renderPage(deepLink());
    const energy = await screen.findByRole('list', { name: 'energy parameters' });
    expect(within(energy).getByRole('button', { name: /^Active power/ })).toHaveTextContent(
      '312.5',
    );
    expect(within(energy).getByRole('button', { name: /^Active power/ })).toHaveTextContent('kW');
    expect(within(energy).getByRole('button', { name: /^Energy/ })).toHaveTextContent('18,432.25');

    // Listed by the API but absent from the latest packet: "—" and when it was last seen, never 0.
    const electrical = screen.getByRole('list', { name: 'electrical parameters' });
    const hz = within(electrical).getByRole('button', { name: /^Frequency/ });
    expect(hz).toHaveTextContent('—');
    expect(hz).toHaveTextContent('No value in the latest packet');
    expect(hz).toHaveTextContent('last seen');

    // A raw key with no name, no unit and no category; its reported 0 stays 0.
    const other = screen.getByRole('list', { name: 'No group parameters' });
    const raw = within(other).getByRole('button', { name: /^fuel_raw/ });
    expect(raw).toHaveTextContent('raw key, no name yet');
    expect(within(raw).getByText('0')).toBeInTheDocument();

    // A text value is shown but not charted.
    const engine = screen.getByRole('list', { name: 'engine parameters' });
    expect(within(engine).getByText('AUTO')).toBeInTheDocument();
    expect(within(engine).getByText('Not a number, so not charted')).toBeInTheDocument();
    expect(within(engine).queryByRole('button')).toBeNull();
    // Times are shown with every value.
    expect(within(energy).getAllByText(/updated/).length).toBeGreaterThan(0);
  });

  it('never shows a small stored value as 0, and gives a huge one its full value in a title', async () => {
    server.use(
      http.get('*/v1/assets/:assetId', () => {
        const card = mockDeviceCard(EXPLORER_DG().id)!;
        card.latest.values = card.latest.values.map((v) =>
          v.key === 'watt'
            ? { ...v, value: 0.004 }
            : v.key === 'enrg'
              ? { ...v, value: 1.2345e16 }
              : v,
        );
        return HttpResponse.json(card);
      }),
    );
    renderPage(deepLink());
    const energy = await screen.findByRole('list', { name: 'energy parameters' });
    const power = within(energy).getByRole('button', { name: /^Active power/ });
    await waitFor(() => expect(within(power).getByText('0.004')).toBeInTheDocument());
    // The shared ReportedValue: scientific text, the full value in a title and for screen readers.
    const huge = within(within(energy).getByRole('button', { name: /^Energy/ })).getByText(
      /^1\.23E16/,
    );
    expect(huge).toHaveAttribute('title', '12,345,000,000,000,000');
    expect(huge).toHaveTextContent('exact value 12,345,000,000,000,000');
  });

  it('shows nothing for a withheld position key: the API leaves it out of the list', async () => {
    renderPage(`?project=${PROJECT.id}&asset=${EXPLORER_TRUCK().id}`);
    expect(await screen.findByRole('button', { name: /^Speed/ })).toBeInTheDocument();
    expect(screen.queryByText('lat')).toBeNull();
    expect(screen.queryByText(/Latitude/)).toBeNull();
  });
});

describe('explorer: chart', () => {
  it('a tile charts its parameter with gaps kept as gaps, and the summary is labelled', async () => {
    const user = userEvent.setup();
    const queries = recordQueries();
    renderPage(deepLink());
    await user.click(await screen.findByRole('button', { name: /^Active power/ }));
    expect(url().getAll('s')).toEqual([`${EXPLORER_DG().id}:watt`]);
    await screen.findByTestId('echart');
    expect(queries.at(-1)?.series).toEqual([{ assetId: EXPLORER_DG().id, parameter: 'watt' }]);
    const span = Date.parse(queries.at(-1)!.to) - Date.parse(queries.at(-1)!.from);
    expect(span).toBe(24 * 3_600_000);

    // The avg line and both band parts break at the missing buckets (a null, never a 0).
    const option = lastOption();
    for (const id of ['avg:0', 'band-lo:0', 'band-hi:0']) {
      const s = option.series.find((x) => x.id === id)!;
      const values = s.data.map((d) =>
        Array.isArray(d) ? d[1] : (d as { value: [number, number | null] }).value[1],
      );
      expect(values, id).toContain(null);
      expect(
        values.filter((v) => v === 0),
        id,
      ).toHaveLength(0);
    }
    expect(screen.getByText(/5 minutes buckets/)).toBeInTheDocument();
    expect(
      screen.getByRole('heading', { name: 'Lowest and highest of the shown buckets' }),
    ).toBeInTheDocument();

    // The bucket table says where data is missing.
    await user.click(screen.getByText(/DG-01 · Active power \(kW\) \(\d+ buckets\)/));
    const table = await screen.findByRole('region', { name: /Active power.*table/ });
    expect(
      within(table).getAllByText(/No data from .* \(a gap, not a zero\)/).length,
    ).toBeGreaterThan(0);
  });

  it('switches the range and adds the previous period', async () => {
    const user = userEvent.setup();
    const queries = recordQueries();
    renderPage(deepLink([`${EXPLORER_DG().id}:watt`]));
    await screen.findByTestId('echart');
    await user.click(screen.getByRole('button', { name: '7 days' }));
    expect(url().get('range')).toBe('7d');
    await waitFor(() =>
      expect(Date.parse(queries.at(-1)!.to) - Date.parse(queries.at(-1)!.from)).toBe(
        7 * 86_400_000,
      ),
    );
    await user.click(screen.getByRole('checkbox', { name: 'Show the previous period' }));
    expect(url().get('compare')).toBe('previous');
    await waitFor(() => expect(queries.at(-1)?.compare).toBe('previous_period'));
    await waitFor(() => expect(lastOption().series.some((s) => s.id === 'cmp:0')).toBe(true));
  });

  it('a custom range is typed in Dubai time and sent in UTC', async () => {
    const user = userEvent.setup();
    const queries = recordQueries();
    renderPage(deepLink([`${EXPLORER_DG().id}:watt`]));
    await user.click(await screen.findByRole('button', { name: 'Custom' }));
    // The fields start with the window that was on screen (the last 24 h).
    const from = screen.getByLabelText('From (Dubai time)');
    const to = screen.getByLabelText('To (Dubai time)');
    expect(from).toHaveValue(url().get('from'));
    expect(screen.queryByRole('alert')).toBeNull();
    await user.clear(from);
    await user.type(from, '2026-11-01T08:00');
    await user.clear(to);
    await user.type(to, '2026-11-03T08:00');
    await user.click(screen.getByRole('button', { name: 'Apply' }));
    await waitFor(() => expect(queries.at(-1)?.from).toBe('2026-11-01T04:00:00.000Z'));
    expect(queries.at(-1)?.to).toBe('2026-11-03T04:00:00.000Z');
    expect(url().get('from')).toBe('2026-11-01T08:00');
  });

  it('puts units on separate axes, at most 2 per chart, and never sums series', async () => {
    renderPage(
      deepLink([
        `${EXPLORER_DG().id}:watt`,
        `${EXPLORER_DG().id}:hz`,
        `${EXPLORER_DG().id}:enrg`,
        `${EXPLORER_SOLAR().id}:inv_power`,
      ]),
    );
    expect(await screen.findByText(/Chart 1 of 2: kW and Hz/)).toBeInTheDocument();
    expect(screen.getByText(/Chart 2 of 2: kWh/)).toBeInTheDocument();
    const first = charts.options.at(-2) as { yAxis: unknown[]; series: { id: string }[] };
    expect(first.yAxis).toHaveLength(2);
    // One avg line per series, nothing combined.
    expect(first.series.filter((s) => s.id.startsWith('avg:')).map((s) => s.id)).toEqual([
      'avg:0',
      'avg:1',
      'avg:3',
    ]);
  });

  it('shows a withheld series as not shown, with no points', async () => {
    renderPage(`?project=${PROJECT.id}&asset=${EXPLORER_TRUCK().id}&s=${EXPLORER_TRUCK().id}:lat`);
    const list = await screen.findByRole('list', { name: 'Withheld series' });
    expect(list).toHaveTextContent('The position of this device is withheld');
    expect(screen.queryByTestId('echart')).toBeNull();
  });

  it('explains a 422 limit with the problem code, and a 404 as not found', async () => {
    server.use(
      http.post('*/v1/explorer/query', () =>
        HttpResponse.json(
          {
            type: 'about:blank',
            title: 'Unprocessable Entity',
            status: 422,
            detail: 'Unprocessable Entity.',
            correlationId: 'c-422',
            code: 'too_many_points',
          },
          { status: 422 },
        ),
      ),
    );
    const { unmount } = renderPage(deepLink([`${EXPLORER_DG().id}:watt`]));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Over an explorer limit');
    expect(alert).toHaveTextContent('Code: too_many_points');
    expect(alert).toHaveTextContent('c-422');
    expect(alert).not.toHaveTextContent('Unprocessable Entity.');
    unmount();

    server.use(
      http.post('*/v1/explorer/query', () =>
        HttpResponse.json(
          { type: 'about:blank', title: 'Not Found', status: 404, detail: 'Not found.' },
          { status: 404 },
        ),
      ),
    );
    renderPage(deepLink([`${EXPLORER_DG().id}:watt`]));
    expect(await screen.findByRole('alert')).toHaveTextContent('Series not found');
  });
});

describe('explorer: compare limits', () => {
  const eight = [
    `${EXPLORER_DG().id}:watt`,
    `${EXPLORER_DG().id}:enrg`,
    `${EXPLORER_DG().id}:hz`,
    `${EXPLORER_DG().id}:fuel_raw`,
    `${EXPLORER_SOLAR().id}:inv_power`,
    `${EXPLORER_TRUCK().id}:speed`,
    `${EXPLORER_SOLAR().id}:x1`,
    `${EXPLORER_SOLAR().id}:x2`,
  ];

  it('adds a second parameter from a tile, up to 8 series', async () => {
    const user = userEvent.setup();
    renderPage(deepLink([`${EXPLORER_DG().id}:watt`]));
    await user.click(await screen.findByRole('button', { name: 'Add Frequency to the chart' }));
    expect(url().getAll('s')).toEqual([`${EXPLORER_DG().id}:watt`, `${EXPLORER_DG().id}:hz`]);
    expect(await screen.findByText('2 of 8 series')).toBeInTheDocument();
  });

  it('at 8 series nothing more can be added, and a link with more keeps the first 8', async () => {
    renderPage(deepLink([...eight, `${EXPLORER_SOLAR().id}:x3`]));
    expect(await screen.findByText('8 of 8 series (the most one chart holds)')).toBeInTheDocument();
    expect(
      within(screen.getByRole('list', { name: 'Chart series' })).getAllByRole('listitem'),
    ).toHaveLength(8);
    expect(screen.getByRole('button', { name: 'Add a series from another device' })).toBeDisabled();
    expect(screen.getByText(/The chart holds at most 8 series/)).toBeInTheDocument();
    // Every tile is on the chart already or cannot be added.
    for (const button of screen.queryAllByRole('button', { name: /to the chart/ })) {
      expect(button).toBeDisabled();
    }
  });

  it('adds a series from another project and device through the add panel', async () => {
    const user = userEvent.setup();
    renderPage(deepLink([`${EXPLORER_DG().id}:watt`]));
    await user.click(
      await screen.findByRole('button', { name: 'Add a series from another device' }),
    );
    const panel = screen.getByRole('region', { name: 'Add a series' });
    const device = within(panel).getByLabelText('Device');
    await waitFor(() => expect(device).toBeEnabled());
    await user.selectOptions(device, EXPLORER_SOLAR().id);
    const parameter = within(panel).getByLabelText('Parameter');
    await waitFor(() => expect(parameter).toBeEnabled());
    await user.selectOptions(parameter, 'inv_power');
    await user.click(within(panel).getByRole('button', { name: 'Add to chart' }));
    expect(url().getAll('s')).toContain(`${EXPLORER_SOLAR().id}:inv_power`);
  });
});

describe('explorer: CSV export', () => {
  it('has no export button without explorer.export', async () => {
    renderPage(deepLink([`${EXPLORER_DG().id}:watt`]), [
      'portfolio.read',
      'project.read',
      'asset.read',
      'explorer.use',
    ]);
    await screen.findByTestId('echart');
    expect(screen.queryByRole('button', { name: 'Download CSV' })).toBeNull();
  });

  it('downloads the CSV as text/csv', async () => {
    const user = userEvent.setup();
    const created: Blob[] = [];
    vi.stubGlobal(
      'URL',
      Object.assign(URL, {
        createObjectURL: (blob: Blob) => {
          created.push(blob);
          return 'blob:mock';
        },
        revokeObjectURL: () => {},
      }),
    );
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    renderPage(deepLink([`${EXPLORER_DG().id}:watt`]));
    await screen.findByTestId('echart');
    await user.click(screen.getByRole('button', { name: 'Download CSV' }));
    expect(await screen.findByText('The CSV was downloaded.')).toBeInTheDocument();
    expect(click).toHaveBeenCalled();
    expect(created[0]?.type).toMatch(/^text\/csv/);
    // The API's bytes are saved as they came, the UTF-8 byte order mark included (Excel needs it).
    const bytes = new Uint8Array(await created[0]!.arrayBuffer());
    expect([...bytes.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    expect(new TextDecoder().decode(bytes).split('\r\n')[0]).toMatch(
      /^asset_id,asset_name,parameter/,
    );
  });

  it('a double click starts exactly one export, and the button is ready again after it', async () => {
    vi.stubGlobal(
      'URL',
      Object.assign(URL, { createObjectURL: () => 'blob:mock', revokeObjectURL: () => {} }),
    );
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    let calls = 0;
    let release = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    server.use(
      http.post('*/v1/explorer/export', async () => {
        calls += 1;
        await gate;
        return new HttpResponse('asset_id,asset_name,parameter\r\n', {
          headers: { 'Content-Type': 'text/csv; charset=utf-8' },
        });
      }),
    );
    renderPage(deepLink([`${EXPLORER_DG().id}:watt`]));
    await screen.findByTestId('echart');
    const button = screen.getByRole('button', { name: 'Download CSV' });
    // Two clicks in the same task, before React renders the button busy.
    fireEvent.click(button);
    fireEvent.click(button);
    await waitFor(() => expect(button).toHaveAttribute('aria-busy', 'true'));
    fireEvent.click(button);
    release();
    expect(await screen.findByText('The CSV was downloaded.')).toBeInTheDocument();
    expect(calls).toBe(1);
    expect(button).not.toHaveAttribute('aria-disabled');
  });

  it.each([
    [403, {}, 'CSV export is turned off'],
    [429, { 'Retry-After': '30' }, 'Try again in 30 s'],
    [503, {}, 'The export took too long'],
  ])('explains a %i', async (status, headers, text) => {
    const user = userEvent.setup();
    server.use(
      http.post('*/v1/explorer/export', () =>
        HttpResponse.json(
          { type: 'about:blank', title: 'Error', status, detail: 'Refused.', correlationId: 'c-x' },
          { status, headers },
        ),
      ),
    );
    renderPage(deepLink([`${EXPLORER_DG().id}:watt`]));
    await screen.findByTestId('echart');
    await user.click(screen.getByRole('button', { name: 'Download CSV' }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(text);
  });
});

describe('explorer: access and accessibility', () => {
  it('without explorer.use the page is not found', () => {
    renderPage('', ['portfolio.read', 'project.read', 'asset.read']);
    expect(screen.getByRole('heading', { name: 'Page not found' })).toBeInTheDocument();
  });

  it('drops the cached latest values, packet line and stale labels when asset.read goes', async () => {
    const { withPermissions } = renderPage(`?project=${PROJECT.id}&asset=${EXPLORER_DG_OLD().id}`);
    const energy = await screen.findByRole('list', { name: 'energy parameters' });
    await waitFor(() => expect(energy).toHaveTextContent('41.75'));
    // A key only the latest packet holds has a tile of its own.
    expect(screen.getByRole('button', { name: /^oil_temp/ })).toHaveTextContent('88');
    expect(screen.getByText(/^Latest packet/)).toBeInTheDocument();
    // The shared freshness line: an offline asset (also stale) shows the offline label, not both.
    expect(screen.getByText('No data for 24 h')).toBeInTheDocument();
    expect(screen.getByText('last data')).toBeInTheDocument();
    expect(document.querySelector('[data-stale]')).not.toBeNull();

    withPermissions(['portfolio.read', 'project.read', 'explorer.use', 'explorer.export']);
    expect(
      await screen.findByText('Latest values are not available to your role.'),
    ).toBeInTheDocument();
    const tiles = screen.getByRole('list', { name: 'energy parameters' });
    expect(tiles).not.toHaveTextContent('41.75');
    expect(within(tiles).getByRole('button', { name: /^Active power/ })).toHaveTextContent(
      'Not loaded',
    );
    expect(screen.queryByRole('button', { name: /^oil_temp/ })).toBeNull();
    expect(screen.queryByText(/^Latest packet/)).toBeNull();
    expect(screen.queryByText('Stale')).toBeNull();
    expect(screen.queryByText('No data for 24 h')).toBeNull();
    expect(document.querySelector('[data-stale]')).toBeNull();
    expect(screen.queryByText(/updated/)).toBeNull();
  });

  it('asks for no project list without portfolio.read and drops a cached one', async () => {
    const requests: string[] = [];
    server.events.on('request:start', ({ request }) => {
      if (new URL(request.url).pathname === '/v1/projects') requests.push(request.url);
    });
    const { withPermissions } = renderPage('', ALL);
    await screen.findByRole('option', { name: 'Sample project 01 (SMP-01)' });
    expect(requests.length).toBeGreaterThan(0);

    withPermissions(['project.read', 'asset.read', 'explorer.use']);
    expect(
      await screen.findByText('The project list is not available to your role.'),
    ).toBeInTheDocument();
    expect(screen.queryByRole('option', { name: /Sample project/ })).toBeNull();
    expect(screen.queryByLabelText('Site (project)')).toBeNull();

    // A fresh page without the permission makes no request at all.
    requests.length = 0;
    renderPage('', ['project.read', 'asset.read', 'explorer.use']);
    expect(
      (await screen.findAllByText('The project list is not available to your role.')).length,
    ).toBeGreaterThan(0);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(requests).toEqual([]);
  });

  it('has no axe violations with tiles and a chart', async () => {
    const { container } = renderPage(deepLink([`${EXPLORER_DG().id}:watt`]));
    await screen.findByTestId('echart');
    await screen.findByRole('button', { name: /^Frequency/ });
    const result = await axe.run(container, { rules: { 'color-contrast': { enabled: false } } });
    expect(
      result.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target).join(' ')}`),
    ).toEqual([]);
  });
});
