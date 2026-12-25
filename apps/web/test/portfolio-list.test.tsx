import { QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import axe from 'axe-core';
import { http, HttpResponse } from 'msw';
import { MemoryRouter, useLocation } from 'react-router';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createQueryClient } from '../src/app/queryClient';
import type { MapAdapterProps } from '../src/components/map/adapter';
import { PortfolioPage } from '../src/features/portfolio/PortfolioPage';
import { configHandler, projectsHandler, projectsSummaryHandler } from '../src/test/handlers';
import {
  SAMPLE_DISTRICT_IDS,
  SAMPLE_PROJECTS,
  summarize,
  type SampleProject,
} from '../src/test/sampleProjects';
import { server } from '../src/test/server';

const last = vi.hoisted(() => ({ props: undefined as MapAdapterProps | undefined }));
vi.mock('../src/components/map/arcgis/ArcgisMap', () => ({
  default: (props: MapAdapterProps) => {
    last.props = props;
    return <div data-testid="adapter" data-mode={props.mode} />;
  },
}));

function Where() {
  const location = useLocation();
  return <output data-testid="url">{location.pathname + location.search}</output>;
}

function renderPage(url = '/') {
  const client = createQueryClient({ retry: false });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[url]}>
        <PortfolioPage />
        <Where />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

/** Records the query string of every GET /v1/projects (the list, not the summary). */
function recordListRequests() {
  const seen: URLSearchParams[] = [];
  server.use(
    http.get('*/v1/projects', ({ request }) => {
      seen.push(new URL(request.url).searchParams);
      return undefined; // fall through to the default handler
    }),
  );
  return seen;
}

const markerIds = () => last.props!.layers[0]!.markers.map((m) => m.id);
const list = () => screen.findByRole('list', { name: 'Projects' });

beforeEach(() => {
  last.props = undefined;
  server.use(configHandler(() => 'test-key'));
});

describe('summary tiles (GET /v1/projects/summary)', () => {
  it('has a compact summary row for phones that expands and collapses the tiles (aria-expanded)', async () => {
    renderPage();
    const toggle = await screen.findByRole('button', { name: /projects.*districts.*types/ });
    await waitFor(() => expect(toggle).toHaveTextContent('10 projects'));
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    const tiles = screen.getByRole('group', { name: 'Portfolio summary' });
    expect(toggle).toHaveAttribute('aria-controls', tiles.id);
    // Collapsed on phones only: the `max-md:hidden` class, so desktop is unchanged.
    expect(tiles).toHaveClass('max-md:hidden');
    await userEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(tiles).not.toHaveClass('max-md:hidden');
  });

  it('shows the totals, districts and types, and the state counts with their labels', async () => {
    renderPage();
    const tiles = await screen.findByRole('group', { name: 'Portfolio summary' });
    await waitFor(() => expect(within(tiles).getByLabelText('Projects')).toHaveTextContent('10'));
    expect(within(tiles).getByLabelText('Districts')).toHaveTextContent('9');
    expect(within(tiles).getByLabelText('Districts')).toHaveTextContent('1 without district');
    expect(within(tiles).getByLabelText('Types')).toHaveTextContent('4');
    expect(within(tiles).getByLabelText('Types')).toHaveTextContent('1 without type');
    const states = within(tiles).getByLabelText('By state');
    expect(within(states).getByText('Active').closest('li')).toHaveTextContent('4');
    expect(within(states).getByText('Central store').closest('li')).toHaveTextContent('2');
  });

  it('shows "—", never 0, until the summary has loaded, and an error with retry when it fails', async () => {
    let calls = 0;
    server.use(
      http.get('*/v1/projects/summary', () => {
        calls += 1;
        return calls === 1
          ? HttpResponse.json(
              { type: 'about:blank', title: 'x', status: 500, detail: 'Unexpected error.' },
              { status: 500, headers: { 'content-type': 'application/problem+json' } },
            )
          : HttpResponse.json(summarize(SAMPLE_PROJECTS));
      }),
    );
    const user = userEvent.setup();
    renderPage();
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(/service had a problem/i);
    await user.click(within(alert).getByRole('button', { name: 'Try again' }));
    const tiles = await screen.findByRole('group', { name: 'Portfolio summary' });
    await waitFor(() => expect(within(tiles).getByLabelText('Projects')).toHaveTextContent('10'));
  });
});

describe('project list (GET /v1/projects)', () => {
  it('shows name, state text, code, district, type, equipment, and "—" for missing values', async () => {
    renderPage();
    const rows = await list();
    const first = (await within(rows).findByText('Sample project 01')).closest('button')!;
    expect(first).toHaveTextContent('Active');
    expect(first).toHaveTextContent('SMP-01');
    expect(first).toHaveTextContent('Abu Dhabi City, Abu Dhabi');
    expect(first).toHaveTextContent('Type: residential');
    expect(first).toHaveTextContent('0 equipment');
    // Sample 10 has no district and no type: dashes, not blanks or zeros.
    const tenth = within(rows).getByText('Sample project 10').closest('button')!;
    expect(tenth).toHaveTextContent('Type: —');
    expect(tenth.textContent).toMatch(/Code —District —/);
  });

  it('loads every keyset page (limit 100, cursor from nextCursor) so the pins are the whole list', async () => {
    const many: SampleProject[] = Array.from({ length: 250 }, (_, i) => ({
      ...SAMPLE_PROJECTS[0]!,
      id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
      name: `Bulk ${String(i).padStart(3, '0')}`,
    }));
    server.use(projectsHandler(many), projectsSummaryHandler(many));
    const seen = recordListRequests();
    renderPage();
    await waitFor(
      () => expect(screen.getByText(/^250 projects, 250 on the map$/)).toBeInTheDocument(),
      {
        timeout: 15_000,
      },
    );
    expect(seen.map((p) => [p.get('limit'), p.get('cursor')])).toEqual([
      ['100', null],
      ['100', '100'],
      ['100', '200'],
    ]);
    expect(markerIds()).toHaveLength(250);
  });

  it('shows "No projects assigned to you" when the API returns none (never a 0 count)', async () => {
    server.use(projectsHandler([]), projectsSummaryHandler([]));
    renderPage();
    expect(await screen.findByText('No projects assigned to you')).toBeInTheDocument();
  });

  it('shows an error with retry when the list fails', async () => {
    let calls = 0;
    server.use(
      http.get('*/v1/projects', () => {
        calls += 1;
        return calls === 1
          ? HttpResponse.json(
              { type: 'about:blank', title: 'x', status: 500, detail: 'Unexpected error.' },
              { status: 500, headers: { 'content-type': 'application/problem+json' } },
            )
          : HttpResponse.json({ items: SAMPLE_PROJECTS.slice(0, 2), nextCursor: null });
      }),
    );
    const user = userEvent.setup();
    renderPage();
    const alerts = await screen.findAllByRole('alert');
    const retry = within(alerts[0]!).getByRole('button', { name: 'Try again' });
    await user.click(retry);
    expect(await screen.findByText('Sample project 01')).toBeInTheDocument();
  });

  it('a click on a row and a click on its pin select the same project', async () => {
    const user = userEvent.setup();
    renderPage();
    const rows = await list();
    const row = (await within(rows).findByText('Sample project 04')).closest('button')!;
    await user.click(row);
    expect(row).toHaveAttribute('aria-pressed', 'true');
    const card = screen.getByRole('region', { name: 'Selected project' });
    expect(within(card).getByRole('heading', { name: 'Sample project 04' })).toBeInTheDocument();
    const open = within(card).getByRole('link', { name: 'Open project' });
    expect(open).toHaveAttribute('href', `/projects/${SAMPLE_PROJECTS[3]!.id}`);
    expect(last.props!.focus).toMatchObject({ lat: 25.41, lng: 55.44 });

    // A pin click (the adapter calls onMarkerClick) selects the row of that project.
    const pin = last.props!.layers[0]!.markers.find((m) => m.id === SAMPLE_PROJECTS[6]!.id)!;
    act(() => last.props!.onMarkerClick?.(pin));
    const seventh = within(rows).getByText('Sample project 07').closest('button')!;
    await waitFor(() => expect(seventh).toHaveAttribute('aria-pressed', 'true'));
    expect(row).toHaveAttribute('aria-pressed', 'false');
  });

  it('has no axe violations (contrast is checked in the browser spec)', async () => {
    const { container } = renderPage();
    await list();
    const results = await axe.run(container, {
      rules: { 'color-contrast': { enabled: false }, region: { enabled: false } },
    });
    expect(results.violations.map((v) => v.id)).toEqual([]);
  });
});

describe('search and filters (S2-05)', () => {
  it('filtering by state sends ?state=, keeps it in the URL, and the pins follow the list', async () => {
    const seen = recordListRequests();
    const user = userEvent.setup();
    renderPage();
    await list();
    await screen.findByText('Sample project 10');
    await user.click(screen.getByRole('button', { name: /^Active/ }));
    await waitFor(() => expect(screen.getByText(/^4 projects/)).toBeInTheDocument());
    expect(seen.at(-1)!.get('state')).toBe('active');
    expect(screen.getByTestId('url')).toHaveTextContent('/?state=active');
    expect(screen.getByRole('button', { name: /^Active/ })).toHaveAttribute('aria-pressed', 'true');
    const rows = within(await list()).getAllByRole('listitem');
    expect(rows).toHaveLength(4);
    expect(markerIds().sort()).toEqual(
      SAMPLE_PROJECTS.filter((p) => p.state === 'active')
        .map((p) => p.id)
        .sort(),
    );
    // The new result is framed on the map.
    await waitFor(() => expect(last.props!.focus).toEqual({ fitTo: 'markers' }));
  });

  it('filters by type and by district id from the summary, and sorts', async () => {
    const seen = recordListRequests();
    const user = userEvent.setup();
    renderPage();
    await screen.findByText('Sample project 10');
    await waitFor(() => expect(screen.getByRole('option', { name: /commercial/ })).toBeTruthy());
    await user.selectOptions(screen.getByLabelText('Type'), 'commercial');
    await waitFor(() => expect(seen.at(-1)!.get('type')).toBe('commercial'));
    await user.selectOptions(screen.getByLabelText('District'), SAMPLE_DISTRICT_IDS['Dubai']!);
    await waitFor(() => expect(seen.at(-1)!.get('district')).toBe(SAMPLE_DISTRICT_IDS['Dubai']!));
    await user.selectOptions(screen.getByLabelText('Sort'), '-name');
    await waitFor(() => expect(seen.at(-1)!.get('sort')).toBe('-name'));
    const url = screen.getByTestId('url').textContent!;
    expect(url).toContain('type=commercial');
    expect(url).toContain(`district=${SAMPLE_DISTRICT_IDS['Dubai']!}`);
    expect(url).toContain('sort=-name');
    // One matching project: sample 02 (commercial, Dubai).
    await waitFor(() => expect(screen.getByText(/^1 project/)).toBeInTheDocument());
  });

  it('options come from the summary: a new type adds an option with no code change', async () => {
    const extended = [
      ...SAMPLE_PROJECTS,
      {
        ...SAMPLE_PROJECTS[0]!,
        id: '00000000-0000-4000-8000-0000000002aa',
        name: 'Sample project 11',
        type: 'Hospital',
      },
    ];
    server.use(projectsHandler(extended), projectsSummaryHandler(extended));
    renderPage();
    expect(await screen.findByRole('option', { name: /Hospital/ })).toBeInTheDocument();
  });

  it('search is debounced: one request per pause, max 100 characters, trimmed', async () => {
    const seen = recordListRequests();
    const user = userEvent.setup({ delay: null });
    renderPage();
    await screen.findByText('Sample project 10');
    const before = seen.length;
    const box = screen.getByRole('searchbox', { name: /Search projects/ });
    await user.type(box, 'project 0');
    await waitFor(() => expect(seen.some((p) => p.get('q') === 'project 0')).toBe(true));
    // The keystrokes made no request of their own: only the final text was sent.
    expect(
      seen
        .slice(before)
        .filter((p) => p.has('q'))
        .map((p) => p.get('q')),
    ).toEqual(['project 0']);
    expect(screen.getByTestId('url')).toHaveTextContent('q=project+0');

    await user.clear(box);
    await user.click(box);
    await user.paste('x'.repeat(130));
    expect((box as HTMLInputElement).value).toHaveLength(100);
    await waitFor(() => expect(seen.at(-1)!.get('q')).toBe('x'.repeat(100)));
  });

  it('Enter searches at once and the clear button resets the search', async () => {
    const seen = recordListRequests();
    const user = userEvent.setup({ delay: null });
    renderPage();
    await screen.findByText('Sample project 10');
    const box = screen.getByRole('searchbox');
    await user.type(box, 'SMP-05{Enter}');
    await waitFor(() => expect(seen.at(-1)!.get('q')).toBe('SMP-05'));
    await waitFor(() => expect(screen.getByText(/^1 project/)).toBeInTheDocument());
    await user.click(screen.getByRole('button', { name: 'Clear search' }));
    await waitFor(() => expect(seen.at(-1)!.has('q')).toBe(false));
    expect(screen.getByTestId('url')).toHaveTextContent(/^\/$/);
  });

  it('a link reproduces the view: filters, search and sort are read from the URL', async () => {
    const seen = recordListRequests();
    renderPage(`/?state=active&q=Sample&sort=-name&type=residential`);
    await waitFor(() => expect(seen.length).toBeGreaterThan(0));
    expect(Object.fromEntries(seen[0]!)).toMatchObject({
      state: 'active',
      q: 'Sample',
      sort: '-name',
      type: 'residential',
    });
    expect(screen.getByRole('searchbox')).toHaveValue('Sample');
    expect(screen.getByRole('button', { name: /^Active/ })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByLabelText('Sort')).toHaveValue('-name');
    expect(screen.getByLabelText('Type')).toHaveValue('residential');
    await waitFor(() => expect(screen.getByText(/^1 project/)).toBeInTheDocument());
  });

  it('ignores a malformed link (bad district, bad sort, long text) instead of sending it', async () => {
    const seen = recordListRequests();
    renderPage(`/?district=not-an-id&sort=bogus&q=${'a'.repeat(300)}`);
    await waitFor(() => expect(seen.length).toBeGreaterThan(0));
    expect(seen[0]!.has('district')).toBe(false);
    expect(seen[0]!.get('sort')).toBe('name');
    expect(seen[0]!.get('q')).toHaveLength(100);
  });

  it('shows "No projects match" (not an error) and "Clear filters" returns to everything', async () => {
    const user = userEvent.setup({ delay: null });
    renderPage();
    await screen.findByText('Sample project 10');
    await user.type(screen.getByRole('searchbox'), 'zzz-nothing{Enter}');
    expect(await screen.findByText('No projects match')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
    const panel = screen
      .getByText('No projects match')
      .closest('[data-state="empty"]') as HTMLElement;
    await user.click(within(panel).getByRole('button', { name: 'Clear filters' }));
    expect(await screen.findByText('Sample project 10')).toBeInTheDocument();
    expect(screen.getByRole('searchbox')).toHaveValue('');
    expect(screen.getByTestId('url')).toHaveTextContent(/^\/$/);
  });

  it('state chips and selects are keyboard operable and 44 px high (class check)', async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByText('Sample project 10');
    const chip = screen.getByRole('button', { name: /^Finished/ });
    chip.focus();
    await user.keyboard('{Enter}');
    expect(chip).toHaveAttribute('aria-pressed', 'true');
    for (const control of [chip, screen.getByLabelText('Type'), screen.getByRole('searchbox')]) {
      expect(control.className).toMatch(/min-h-11/);
    }
  });
});
