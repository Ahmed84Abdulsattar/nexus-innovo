import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, within } from '@testing-library/react';
import axe from 'axe-core';
import { http, HttpResponse } from 'msw';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ProjectDetail } from '@nexus/shared';
import { ProjectPage } from '../src/features/project/ProjectPage';
import { SAMPLE_PROJECTS } from '../src/test/sampleProjects';
import { server } from '../src/test/server';

vi.mock('../src/components/map/arcgis/ArcgisMap', () => ({ default: () => null }));

/** D21-06h: the "DATOMS site" line under the project title. */
const project = SAMPLE_PROJECTS[0]!;
type Sites = ProjectDetail['sourceSites'];

async function show(sourceSites: Sites, width = 1440) {
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: width >= Number(/min-width:\s*(\d+)px/.exec(query)?.[1] ?? 0),
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
  const detail: ProjectDetail = {
    ...project,
    address: null,
    timezone: 'Asia/Dubai',
    boundary: null,
    clientName: null,
    consultantName: null,
    managerName: null,
    updatedAt: '2026-12-15T08:00:00.000Z',
    ...(sourceSites ? { sourceSites } : {}),
  };
  server.use(http.get(`*/v1/projects/${project.id}`, () => HttpResponse.json(detail)));
  const utils = render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <MemoryRouter initialEntries={[`/projects/${project.id}`]}>
        <Routes>
          <Route path="projects/:projectId" element={<ProjectPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  await screen.findByRole('heading', { name: project.name, level: 1 });
  return utils;
}
afterEach(() => vi.unstubAllGlobals());

describe.each([390, 1440])('at %i px', (width) => {
  it('shows the name and type as reported', async () => {
    await show([{ name: 'Alpha Plant', siteTypeName: 'Water Treatment Plant' }], width);
    const line = screen.getByText(/^DATOMS site:/);
    expect(within(line).getByText('Alpha Plant')).toBeInTheDocument();
    expect(within(line).getByText('Water Treatment Plant')).toBeInTheDocument();
  });

  it('"—" for a missing type or name, and axe clean', async () => {
    const { container } = await show(
      [
        { name: 'Alpha Plant', siteTypeName: null },
        { name: null, siteTypeName: 'Depot' },
      ],
      width,
    );
    const items = within(screen.getByRole('list', { name: 'DATOMS sites' })).getAllByRole(
      'listitem',
    );
    expect(within(items[0]!).getByText('DATOMS gave no site type')).toBeInTheDocument();
    expect(within(items[0]!).getByText('—')).toBeInTheDocument();
    expect(within(items[1]!).getByText('DATOMS gave no site name')).toBeInTheDocument();
    const result = await axe.run(container, { rules: { 'color-contrast': { enabled: false } } });
    expect(result.violations.map((v) => v.id)).toEqual([]);
  });
});

it.each([
  { name: 'empty', value: [] as Sites },
  { name: 'not sent (an older API)', value: undefined as Sites },
])('no line at all when the list is $name', async ({ value }) => {
  await show(value);
  expect(screen.queryByText(/DATOMS site/)).toBeNull();
});

it('long and right-to-left names are isolated and may wrap', async () => {
  const long = 'SITE_'.repeat(60);
  const rtl = 'مشروع واحة الخليج';
  await show([
    { name: long, siteTypeName: null },
    { name: rtl, siteTypeName: rtl },
  ]);
  expect(screen.getByText(long).closest('.\\[overflow-wrap\\:anywhere\\]')).not.toBeNull();
  expect(screen.getAllByText(rtl).every((el) => el.tagName === 'BDI')).toBe(true);
});

it('many sites are folded behind their count', async () => {
  await show(Array.from({ length: 5 }, (_, i) => ({ name: `Site ${i}`, siteTypeName: null })));
  const fold = screen.getByText('DATOMS sites (5)').closest('details') as HTMLElement;
  expect(fold).not.toHaveAttribute('open');
  expect(fold.querySelectorAll('li')).toHaveLength(5);
});
