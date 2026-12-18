import type { EquipmentItem } from '@nexus/shared';
import axe from 'axe-core';
import { QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createQueryClient } from '../src/app/queryClient';
import { EquipmentPage } from '../src/features/equipment/EquipmentPage';
import { equipmentHandler, mockEquipment } from '../src/test/equipment';
import { SAMPLE_PROJECTS } from '../src/test/sampleProjects';
import { server } from '../src/test/server';

/**
 * S6-06: the equipment table at /projects/:id/equipment against the MSW fake of
 * GET /v1/projects/{id}/equipment (src/test/equipment.ts), which filters, sorts and pages like the API.
 */
const project = SAMPLE_PROJECTS[0]!;
const path = `/projects/${project.id}/equipment`;

function setWidth(width: number) {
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
afterEach(() => vi.unstubAllGlobals());

let currentSearch = '';
function Where() {
  const location = useLocation();
  currentSearch = location.search;
  return null;
}

function renderPage(url = path) {
  const client = createQueryClient({ retry: false });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[url]}>
        <Where />
        <Routes>
          <Route path="projects/:projectId/equipment" element={<EquipmentPage />} />
          <Route path="assets/:assetId" element={<p>Device card route</p>} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

/** Records the query string of every equipment request. */
function recordRequests() {
  const seen: URLSearchParams[] = [];
  server.events.on('request:start', ({ request }) => {
    const url = new URL(request.url);
    if (/\/v1\/projects\/[^/]+\/equipment$/.test(url.pathname)) seen.push(url.searchParams);
  });
  return seen;
}
afterEach(() => server.events.removeAllListeners());

const table = () => screen.findByRole('table');
const rowOf = async (name: string) => {
  const link = await screen.findByRole('link', { name });
  return link.closest('tr') ?? link.closest('li')!;
};
const names = () =>
  screen
    .getAllByRole('link')
    .map((a) => a.textContent)
    .filter((text) => text !== 'Back to project');

describe('equipment table: columns and values as reported', () => {
  it('shows the sheet columns with the nameplate, DATOMS category, status and freshness', async () => {
    renderPage();
    await table();
    const headers = screen
      .getAllByRole('columnheader')
      .map((th) => th.textContent?.replace(/[▲▼]/g, '').trim());
    expect(headers).toEqual([
      'Name',
      'Type',
      'DATOMS category',
      'Make and model',
      'Serial',
      'kVA',
      'DATOMS status',
      'Status since',
      'Last data',
      'Details',
    ]);
    const dg = await rowOf('Diesel generator DG-01');
    expect(within(dg).getByText('Diesel generator')).toBeInTheDocument();
    expect(within(dg).getByText('DG Set')).toBeInTheDocument();
    expect(within(dg).getByText('Cummins C500 D5')).toBeInTheDocument();
    expect(within(dg).getByText('DG-500-0042')).toBeInTheDocument();
    expect(within(dg).getByText('500')).toBeInTheDocument();
    expect(within(dg).getByText('running')).toBeInTheDocument();
    expect(within(dg).getByText('Updated')).toBeInTheDocument();
    // No column for data DATOMS does not send (ADR 0014).
    expect(screen.queryByText(/owned|hired|idle|alert/i)).toBeNull();
  });

  it('shows "—" for every value the API sent as null, and the freshness labels from the API', async () => {
    renderPage();
    const truck = await rowOf('Truck T-01');
    // Category, make and model, serial, kVA and status since are all null.
    expect(within(truck).getAllByText('No data yet').length).toBeGreaterThanOrEqual(5);
    expect(within(truck).getByText('No status yet')).toBeInTheDocument();
    expect(within(truck).getByText('No data for 24 h')).toBeInTheDocument();
    expect(within(truck).getByText('last data')).toBeInTheDocument();
    const neverReported = await rowOf('Tower crane TC-02');
    expect(within(neverReported).getAllByText('No data yet').length).toBeGreaterThan(0);
    expect(within(neverReported).queryByText('Updated')).toBeNull();
    const forklift = await rowOf('Forklift F-01');
    expect(within(forklift).getByText('Stale')).toBeInTheDocument();
  });

  it('adds the DATOMS site column only when a row has a site name', async () => {
    renderPage();
    await table();
    expect(screen.queryByRole('columnheader', { name: 'DATOMS site' })).toBeNull();
    server.use(
      equipmentHandler((id) =>
        mockEquipment(id).map((item, i) => (i === 0 ? { ...item, siteName: 'Site A' } : item)),
      ),
    );
    renderPage();
    expect(await screen.findByRole('columnheader', { name: 'DATOMS site' })).toBeInTheDocument();
    expect(screen.getByText('Site A')).toBeInTheDocument();
  });

  it('expands a row to every asset_info key as DATOMS sent it, nulls as "—"', async () => {
    const user = userEvent.setup();
    renderPage();
    await table();
    await user.click(
      screen.getByRole('button', { name: 'Show nameplate of Diesel generator DG-01' }),
    );
    const plate = screen.getByLabelText('Diesel generator DG-01 nameplate');
    const text = plate.textContent ?? '';
    for (const key of ['kva', 'make', 'phase', 'emission_norm', 'sl_no'])
      expect(text).toContain(key);
    expect(within(plate).getByText('CPCB II')).toBeInTheDocument();
    expect(within(plate).getByText('No data yet')).toBeInTheDocument(); // sl_no: null
    const fields = screen.getByLabelText('Diesel generator DG-01 DATOMS fields');
    expect(within(fields).getByText('DATOMS ID')).toBeInTheDocument();
    expect(within(fields).getByText('Lifecycle status')).toBeInTheDocument();
    expect(within(fields).getByText('In DATOMS since')).toBeInTheDocument();
    await user.click(
      screen.getByRole('button', { name: 'Hide nameplate of Diesel generator DG-01' }),
    );
    expect(screen.queryByLabelText('Diesel generator DG-01 nameplate')).toBeNull();
  });

  it('Q85: shows the API unit after a nameplate value and its label, never a guessed unit', async () => {
    const user = userEvent.setup();
    const HOSTILE = '<b>L</b>';
    server.use(
      equipmentHandler((id) =>
        mockEquipment(id).map((item) =>
          item.name === 'Diesel generator DG-01'
            ? {
                ...item,
                nameplate: {
                  ...item.nameplate,
                  ratedKva: 500,
                  capacity: '1000',
                  info: { kva: 500, capacity: 1000, battery_voltage: 24, phase: '3', sl_no: null },
                  units: { kva: 'kVA', capacity: HOSTILE, battery_voltage: 'V', sl_no: 'X' },
                  labels: { capacity: 'Fuel tank capacity' },
                },
              }
            : item,
        ),
      ),
    );
    const { container } = renderPage();
    const row = await rowOf('Diesel generator DG-01');
    expect(within(row).getByText('500 kVA')).toBeInTheDocument(); // the kVA column
    await user.click(
      screen.getByRole('button', { name: 'Show nameplate of Diesel generator DG-01' }),
    );
    // The typed capacity: the API's label (the key stays under it) and unit, as plain text.
    const fields = screen.getByLabelText('Diesel generator DG-01 DATOMS fields');
    expect(within(fields).getByText('Fuel tank capacity')).toBeInTheDocument();
    expect(within(fields).getByText(`1000 ${HOSTILE}`)).toBeInTheDocument();
    const plate = screen.getByLabelText('Diesel generator DG-01 nameplate');
    expect(within(plate).getByText('24 V')).toBeInTheDocument();
    expect(within(plate).getByText('Fuel tank capacity')).toBeInTheDocument();
    expect(within(plate).getByText('battery_voltage')).toBeInTheDocument(); // no label: the key
    expect(within(plate).getByText('3')).toBeInTheDocument(); // no unit: none added
    expect(within(plate).queryByText(/X/)).toBeNull(); // a "—" never gets a unit
    expect(container.querySelector('b')).toBeNull();
  });

  it('D21-07 (Q80): a deactivated asset stays in the table with its lifecycle status as reported', async () => {
    const user = userEvent.setup();
    server.use(
      equipmentHandler((id) =>
        mockEquipment(id).map((item) =>
          item.name === 'Diesel generator DG-01' ? { ...item, lifecycleStatus: 'inactive' } : item,
        ),
      ),
    );
    renderPage();
    await table();
    await user.click(
      screen.getByRole('button', { name: 'Show nameplate of Diesel generator DG-01' }),
    );
    const fields = screen.getByLabelText('Diesel generator DG-01 DATOMS fields');
    expect(within(fields).getByText('Lifecycle status')).toBeInTheDocument();
    expect(within(fields).getByText('inactive')).toBeInTheDocument();
  });

  it('says so when the nameplate was too large to send', async () => {
    const user = userEvent.setup();
    server.use(
      equipmentHandler((id) =>
        mockEquipment(id).map((item) => ({
          ...item,
          nameplate: { ...item.nameplate, info: {}, infoTruncated: true },
        })),
      ),
    );
    renderPage();
    await table();
    await user.click(screen.getByRole('button', { name: 'Show nameplate of Truck T-01' }));
    expect(screen.getByText(/Too large to show here/)).toBeInTheDocument();
  });

  it('links each row to the device card', async () => {
    const user = userEvent.setup();
    renderPage();
    const id = mockEquipment(project.id).find((i) => i.name === 'Forklift F-01')!.id;
    const link = await screen.findByRole('link', { name: 'Forklift F-01' });
    expect(link).toHaveAttribute('href', `/assets/${id}`);
    await user.click(link);
    expect(await screen.findByText('Device card route')).toBeInTheDocument();
  });
});

describe('equipment table: filters, sort and paging in the URL', () => {
  it('offers only the types, categories and status labels present in the data', async () => {
    renderPage();
    await table();
    const options = (label: string) =>
      within(screen.getByRole('combobox', { name: label }))
        .getAllByRole('option')
        .map((o) => o.textContent);
    await waitFor(() => expect(options('DATOMS status')).toContain('connected'));
    expect(options('DATOMS status')).toEqual([
      'All statuses',
      'connected',
      'offline',
      'running',
      'stopped',
    ]);
    expect(options('Type')).toEqual([
      'All types',
      'Diesel generator',
      'Forklift',
      'Solar',
      'Tower crane',
      'Truck',
    ]);
    expect(options('Category')).toEqual(['All categories', 'energy', 'equipment', 'vehicle']);
  });

  it('filters by status and type through the API and keeps them in the URL', async () => {
    const user = userEvent.setup();
    const seen = recordRequests();
    renderPage();
    await table();
    await waitFor(() =>
      expect(
        within(screen.getByRole('combobox', { name: 'DATOMS status' })).getAllByRole('option'),
      ).toHaveLength(5),
    );
    await user.selectOptions(screen.getByRole('combobox', { name: 'DATOMS status' }), 'stopped');
    await waitFor(() => expect(names()).toEqual(['Forklift F-01']));
    expect(seen.at(-1)?.get('status')).toBe('stopped');
    expect(currentSearch).toBe('?status=stopped');

    await user.selectOptions(screen.getByRole('combobox', { name: 'DATOMS status' }), '');
    await user.selectOptions(screen.getByRole('combobox', { name: 'Type' }), 'diesel_generator');
    await waitFor(() =>
      expect(names()).toEqual(['Diesel generator DG-01', 'Diesel generator DG-02']),
    );
    expect(seen.at(-1)?.get('type')).toBe('diesel_generator');
    expect(currentSearch).toBe('?type=diesel_generator');
  });

  it('reads the filters and the sort from a link', async () => {
    const seen = recordRequests();
    renderPage(`${path}?category=energy&sort=-name`);
    await waitFor(() =>
      expect(names()).toEqual([
        'Solar inverter SI-01',
        'Diesel generator DG-02',
        'Diesel generator DG-01',
      ]),
    );
    expect(seen[0]?.get('category')).toBe('energy');
    expect(seen[0]?.get('sort')).toBe('-name');
    expect(screen.getByRole('combobox', { name: 'Category' })).toHaveValue('energy');
  });

  it('ignores a malformed sort in the URL', async () => {
    const seen = recordRequests();
    renderPage(`${path}?sort=drop-table`);
    await table();
    expect(seen[0]?.get('sort')).toBe('name');
  });

  it('debounces the search: one request after typing stops, with q in the URL', async () => {
    const user = userEvent.setup();
    const seen = recordRequests();
    renderPage();
    await table();
    const before = seen.length;
    await user.type(screen.getByRole('searchbox', { name: 'Search by name' }), 'diesel');
    await waitFor(() =>
      expect(names()).toEqual(['Diesel generator DG-01', 'Diesel generator DG-02']),
    );
    const searches = seen.slice(before).filter((p) => p.has('q'));
    expect(searches.map((p) => p.get('q'))).toEqual(['diesel']);
    expect(currentSearch).toBe('?q=diesel');
  });

  it('sorts by a column header and marks the direction with aria-sort', async () => {
    const user = userEvent.setup();
    const seen = recordRequests();
    renderPage();
    await table();
    const nameHeader = screen.getByRole('columnheader', { name: /Name/ });
    expect(nameHeader).toHaveAttribute('aria-sort', 'ascending');
    await user.click(within(nameHeader).getByRole('button'));
    await waitFor(() => expect(currentSearch).toBe('?sort=-name'));
    expect(seen.at(-1)?.get('sort')).toBe('-name');
    expect(screen.getByRole('columnheader', { name: /Name/ })).toHaveAttribute(
      'aria-sort',
      'descending',
    );
    // A time column starts with the newest first.
    await user.click(
      within(screen.getByRole('columnheader', { name: /Last data/ })).getByRole('button'),
    );
    await waitFor(() => expect(currentSearch).toBe('?sort=-lastPacket'));
    await waitFor(() => expect(names()[0]).toBe('Diesel generator DG-01'));
    // Assets without a packet come last.
    expect(names().at(-1)).toBe('Tower crane TC-02');
    expect(screen.getByRole('combobox', { name: 'Sort' })).toHaveValue('-lastPacket');
  });

  it('pages with "Load more" by the API cursor and stops when there is no next page', async () => {
    const user = userEvent.setup();
    const template = mockEquipment(project.id)[0]!;
    const many: EquipmentItem[] = Array.from({ length: 60 }, (_, i) => ({
      ...template,
      id: `b0000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
      name: `Asset ${String(i).padStart(2, '0')}`,
    }));
    server.use(equipmentHandler(() => many));
    const seen = recordRequests();
    renderPage();
    await table();
    expect(screen.getAllByRole('row')).toHaveLength(51); // header + 50
    expect(screen.getByText('50 assets shown, more available')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Load more' }));
    await waitFor(() => expect(screen.getAllByRole('row')).toHaveLength(61));
    expect(seen.at(-1)?.get('cursor')).toBe('50');
    expect(screen.getByText('60 assets shown')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull();
  });
});

describe('equipment table: states', () => {
  it('shows a loading state, then the rows', async () => {
    renderPage();
    expect(screen.getByRole('status')).toHaveTextContent('Loading equipment');
    await table();
  });

  it('says when nothing matches and clears the filters', async () => {
    const user = userEvent.setup();
    renderPage(`${path}?q=nothing-like-this`);
    expect(await screen.findByText('No equipment matches')).toBeInTheDocument();
    await user.click(screen.getAllByRole('button', { name: 'Clear filters' }).at(-1)!);
    await table();
    expect(currentSearch).toBe('');
  });

  it('says when the project has no equipment at all', async () => {
    server.use(equipmentHandler(() => []));
    renderPage();
    expect(await screen.findByText('No equipment yet')).toBeInTheDocument();
  });

  it('shows the error with a retry, and recovers', async () => {
    const user = userEvent.setup();
    let fail = true;
    server.use(
      http.get('*/v1/projects/:projectId/equipment', ({ params }) =>
        fail
          ? HttpResponse.json(
              { title: 'Server error', status: 500, correlationId: 'abc-123' },
              { status: 500 },
            )
          : HttpResponse.json({
              items: mockEquipment(String(params['projectId'])),
              nextCursor: null,
            }),
      ),
    );
    renderPage();
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Service problem');
    expect(alert).toHaveTextContent('abc-123');
    fail = false;
    await user.click(within(alert).getByRole('button', { name: 'Try again' }));
    await table();
  });

  it('shows not-found for a project that is unknown or out of scope (404)', async () => {
    renderPage('/projects/00000000-0000-4000-8000-0000000000ff/equipment');
    expect(await screen.findByRole('heading', { name: 'Project not found' })).toBeInTheDocument();
    expect(screen.queryByRole('table')).toBeNull();
  });

  it.each(['abc', 'not-a-uuid', '..%2Fadmin'])(
    'shows not-found for the project id %s without asking the API',
    async (id) => {
      const seen: string[] = [];
      server.events.on('request:start', ({ request }) => {
        if (new URL(request.url).pathname.startsWith('/v1/projects')) seen.push(request.url);
      });
      renderPage(`/projects/${id}/equipment`);
      expect(await screen.findByRole('heading', { name: 'Project not found' })).toBeInTheDocument();
      expect(seen).toEqual([]);
    },
  );

  it('renders hostile nameplate keys and values literally', async () => {
    const user = userEvent.setup();
    const HOSTILE = '<img src=x onerror=alert(1)>';
    const LONG_KEY = 'k'.repeat(500);
    // JSON.parse makes `__proto__` an own key, as a parsed API body would; JSON.stringify sends it.
    const info = JSON.parse(
      `{"__proto__":{"polluted":"yes"},${JSON.stringify({ [HOSTILE]: HOSTILE, '0': 'zero', [LONG_KEY]: 'long' }).slice(1)}`,
    ) as Record<string, unknown>;
    server.use(
      equipmentHandler((id) =>
        mockEquipment(id).map((item) => ({
          ...item,
          name: item.name === 'Truck T-01' ? HOSTILE : item.name,
          nameplate: { ...item.nameplate, info },
        })),
      ),
    );
    const { container } = renderPage();
    await table();
    expect(screen.getByRole('link', { name: HOSTILE })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: `Show nameplate of ${HOSTILE}` }));
    const plate = screen.getByLabelText(`${HOSTILE} nameplate`);
    expect(within(plate).getAllByText(HOSTILE)).toHaveLength(2);
    expect(within(plate).getByText('zero')).toBeInTheDocument();
    expect(within(plate).getByText(LONG_KEY)).toBeInTheDocument();
    expect(within(plate).queryByText('__proto__')).toBeNull(); // dropped by the zod record schema
    expect(container.querySelector('img')).toBeNull();
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
  });

  it('uses cards instead of a table on a phone', async () => {
    setWidth(390);
    renderPage();
    const cards = await screen.findByRole('list', { name: 'Equipment' });
    expect(screen.queryByRole('table')).toBeNull();
    const dg = within(cards)
      .getAllByRole('listitem')
      .find((li) => within(li).queryByText('Diesel generator DG-01'))!;
    expect(within(dg).getByText('Cummins C500 D5')).toBeInTheDocument();
    expect(within(dg).getByText('running')).toBeInTheDocument();
    expect(within(dg).getByText('Nameplate')).toBeInTheDocument();
  });
});

describe('equipment table: accessibility', () => {
  const run = (container: HTMLElement) =>
    axe.run(container, { rules: { 'color-contrast': { enabled: false } } });

  it('has no axe violations with a row expanded', async () => {
    const user = userEvent.setup();
    const { container } = renderPage();
    await table();
    await user.click(
      screen.getByRole('button', { name: 'Show nameplate of Diesel generator DG-01' }),
    );
    expect((await run(container)).violations.map((v) => v.id)).toEqual([]);
  });

  it('has no axe violations as phone cards', async () => {
    setWidth(390);
    const { container } = renderPage();
    await screen.findByRole('list', { name: 'Equipment' });
    expect((await run(container)).violations.map((v) => v.id)).toEqual([]);
  });
});
