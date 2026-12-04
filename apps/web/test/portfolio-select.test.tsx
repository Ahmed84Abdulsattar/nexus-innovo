import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import axe from 'axe-core';
import { MemoryRouter, Route, Routes, useLocation, useParams } from 'react-router';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { MapAdapterProps } from '../src/components/map/adapter';
import type { MapMarker } from '../src/components/map/types';
import { PortfolioPage } from '../src/features/portfolio/PortfolioPage';
import { configHandler, projectsHandler } from '../src/test/handlers';
import { SAMPLE_PROJECTS } from '../src/test/sampleProjects';
import { server } from '../src/test/server';

// The adapter is mocked: these tests drive the page through the props it hands the map
// (`onMarkerClick`, the markers' `selected` flag, `focus`), as the real adapter would.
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

function ProjectStub() {
  const { projectId } = useParams();
  return <h1>Project page {projectId}</h1>;
}

function renderPage(url = '/') {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[url]}>
        <Routes>
          <Route index element={<PortfolioPage />} />
          <Route path="/projects/:projectId" element={<ProjectStub />} />
        </Routes>
        <Where />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

const P04 = SAMPLE_PROJECTS[3]!; // Ajman, central store, SMP-04
const P07 = SAMPLE_PROJECTS[6]!; // Al Ain, Abu Dhabi, active
const P10 = SAMPLE_PROJECTS[9]!; // unknown state, no code, no district

const markers = () => last.props!.layers[0]!.markers;
const marker = (id: string) => markers().find((m) => m.id === id)!;
const selectedMarkers = () => markers().filter((m) => m.selected);
const url = () => screen.getByTestId('url').textContent;
const card = () => screen.getByRole('region', { name: 'Selected project' });
const queryCard = () => screen.queryByRole('region', { name: 'Selected project' });
const rowOf = async (name: string) =>
  (await within(await screen.findByRole('list', { name: 'Projects' })).findByText(name)).closest(
    'button',
  )!;
/** Clicks a marker the way the adapter reports a hit (focus is wherever the click left it). */
const clickMarker = async (m: MapMarker) => {
  await act(async () => last.props!.onMarkerClick?.(m));
};

beforeEach(() => {
  last.props = undefined;
  server.use(configHandler(() => 'test-key'));
});

describe('project markers', () => {
  it('passes every project as a project marker with the site icon and its state, none selected', async () => {
    renderPage();
    await rowOf('Sample project 10');
    expect(markers()).toHaveLength(10);
    expect(markers().every((m) => m.kind === 'project' && m.icon === 'site')).toBe(true);
    expect(marker(P10.id).colorKey).toBe('unknown');
    expect(selectedMarkers()).toEqual([]);
    expect(last.props!.layers[0]!.cluster).toBe(true);
  });
});

describe('picking a project (S2-03 follow-up: clickable markers)', () => {
  it('a marker click selects the project: ring, row, centre, URL and a card with the API values', async () => {
    renderPage();
    const row = await rowOf('Sample project 04');
    await clickMarker(marker(P04.id));

    expect(selectedMarkers().map((m) => m.id)).toEqual([P04.id]);
    expect(row).toHaveAttribute('aria-pressed', 'true');
    expect(last.props!.focus).toEqual({ lat: P04.latitude, lng: P04.longitude, zoom: 12 });
    expect(url()).toBe(`/?project=${P04.id}`);

    const c = card();
    expect(within(c).getByRole('heading', { name: 'Sample project 04' })).toBeInTheDocument();
    expect(within(c).getByText('SMP-04')).toBeInTheDocument();
    expect(within(c).getByText('Central store')).toBeInTheDocument(); // the state as text
    expect(within(c).getByText('Ajman, Ajman')).toBeInTheDocument(); // as the list shows it
    expect(within(c).getByRole('link', { name: 'Open project' })).toHaveAttribute(
      'href',
      `/projects/${P04.id}`,
    );
    // The card takes focus, so a keyboard or screen reader user lands on it.
    expect(c).toHaveFocus();
  });

  it('a row click does the same on the map, and a second pick moves the ring', async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(await rowOf('Sample project 07'));
    expect(selectedMarkers().map((m) => m.id)).toEqual([P07.id]);
    expect(last.props!.focus).toMatchObject({ lat: P07.latitude, lng: P07.longitude });
    expect(within(card()).getByText('Al Ain, Abu Dhabi')).toBeInTheDocument();

    await clickMarker(marker(P04.id));
    expect(selectedMarkers().map((m) => m.id)).toEqual([P04.id]);
    expect(within(card()).getByRole('heading', { name: 'Sample project 04' })).toBeInTheDocument();
    expect(await rowOf('Sample project 07')).toHaveAttribute('aria-pressed', 'false');
  });

  it('shows "—" for a missing code and place, and the unknown state as text', async () => {
    renderPage();
    await rowOf('Sample project 10');
    await clickMarker(marker(P10.id));
    const c = card();
    expect(within(c).getByText('Unknown')).toBeInTheDocument();
    expect(within(c).getAllByText('—')).toHaveLength(2);
  });

  it('Esc closes the card, clears the ring and the URL, and returns focus to the row', async () => {
    const user = userEvent.setup();
    renderPage();
    const row = await rowOf('Sample project 04');
    await user.click(row);
    expect(card()).toHaveFocus();
    await user.keyboard('{Escape}');
    expect(queryCard()).toBeNull();
    expect(selectedMarkers()).toEqual([]);
    expect(url()).toBe('/');
    expect(row).toHaveAttribute('aria-pressed', 'false');
    await waitFor(() => expect(row).toHaveFocus());
  });

  it('the close button closes the card; from a marker click focus goes to the project row', async () => {
    const user = userEvent.setup();
    renderPage();
    const row = await rowOf('Sample project 07');
    await clickMarker(marker(P07.id));
    await user.click(within(card()).getByRole('button', { name: 'Close project card' }));
    expect(queryCard()).toBeNull();
    await waitFor(() => expect(row).toHaveFocus());
  });

  it('"Open project" goes to the project page', async () => {
    const user = userEvent.setup();
    renderPage();
    await rowOf('Sample project 04');
    await clickMarker(marker(P04.id));
    await user.click(within(card()).getByRole('link', { name: 'Open project' }));
    expect(
      await screen.findByRole('heading', { name: `Project page ${P04.id}` }),
    ).toBeInTheDocument();
  });

  it('a link with ?project= opens the card and centres on the project without taking focus', async () => {
    renderPage(`/?state=central_store&project=${P04.id}`);
    expect(
      await within(await screen.findByRole('region', { name: 'Selected project' })).findByRole(
        'heading',
        { name: 'Sample project 04' },
      ),
    ).toBeInTheDocument();
    await waitFor(() =>
      expect(last.props!.focus).toEqual({ lat: P04.latitude, lng: P04.longitude, zoom: 12 }),
    );
    expect(card()).not.toHaveFocus();
    expect(selectedMarkers().map((m) => m.id)).toEqual([P04.id]);
  });

  it('ignores a malformed ?project= and one that is not in the list', async () => {
    renderPage('/?project=not-an-id');
    await rowOf('Sample project 01');
    expect(queryCard()).toBeNull();
    expect(selectedMarkers()).toEqual([]);
  });

  it('a filter change keeps the selection in the URL; a project filtered out has no card', async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(await rowOf('Sample project 04'));
    await user.click(screen.getByRole('button', { name: /^Active/ }));
    await waitFor(() => expect(url()).toBe(`/?state=active&project=${P04.id}`));
    await waitFor(() => expect(queryCard()).toBeNull());
    expect(selectedMarkers()).toEqual([]);
  });

  it('renders a project name from the database as text, never as HTML', async () => {
    const name = '<img src=x onerror="alert(1)"> Site & <b>bold</b>';
    server.use(projectsHandler([{ ...P04, name }]));
    const { container } = renderPage();
    await clickMarker(
      await waitFor(() => {
        const m = markers()[0];
        if (!m) throw new Error('no marker yet');
        return m;
      }),
    );
    expect(within(card()).getByRole('heading', { name })).toBeInTheDocument();
    expect(container.querySelector('img')).toBeNull();
    expect(container.querySelector('b')).toBeNull();
  });

  it('the card has no axe violations and 44 px targets (class check)', async () => {
    const { container } = renderPage();
    await rowOf('Sample project 04');
    await clickMarker(marker(P04.id));
    const c = card();
    for (const target of [
      within(c).getByRole('button', { name: 'Close project card' }),
      within(c).getByRole('link', { name: 'Open project' }),
    ]) {
      expect(target.className).toMatch(/\bmin-h-11\b/);
      expect(target.className).toMatch(/\bmin-w-11\b/);
    }
    const results = await axe.run(container, {
      rules: { 'color-contrast': { enabled: false }, region: { enabled: false } },
    });
    expect(results.violations.map((v) => v.id)).toEqual([]);
  });
});

describe('phone: the List tab', () => {
  it('a row on the List tab shows the Map tab with the card; closing goes back to the list row', async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(screen.getByRole('tab', { name: 'List' }));
    expect(screen.getByRole('tab', { name: 'List' })).toHaveAttribute('aria-selected', 'true');
    const row = await rowOf('Sample project 04');
    await user.click(row);
    expect(screen.getByRole('tab', { name: 'Map' })).toHaveAttribute('aria-selected', 'true');
    expect(within(card()).getByRole('link', { name: 'Open project' })).toBeInTheDocument();
    await user.keyboard('{Escape}');
    expect(screen.getByRole('tab', { name: 'List' })).toHaveAttribute('aria-selected', 'true');
    await waitFor(() => expect(row).toHaveFocus());
  });
});
