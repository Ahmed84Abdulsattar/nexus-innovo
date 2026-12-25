import type { ProjectDetail } from '@nexus/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { MemoryRouter, Route, Routes } from 'react-router';
import { expect, it, vi } from 'vitest';
import { ProjectPage } from '../src/features/project/ProjectPage';
import { SAMPLE_PROJECTS } from '../src/test/sampleProjects';
import { server } from '../src/test/server';

vi.mock('../src/components/map/arcgis/ArcgisMap', () => ({ default: () => null }));

/** S2-04b (R-13, Q62): the client, consultant and project manager an admin entered, on the project page. */
const project = SAMPLE_PROJECTS[0]!;

async function show(people: Pick<ProjectDetail, 'clientName' | 'consultantName' | 'managerName'>) {
  const detail: ProjectDetail = {
    ...project,
    address: null,
    timezone: 'Asia/Dubai',
    boundary: null,
    ...people,
    updatedAt: '2026-12-15T08:00:00.000Z',
    sourceSites: [{ name: 'Alpha Plant', siteTypeName: null, sourceName: 'DATOMS' }],
  };
  server.use(http.get(`*/v1/projects/${project.id}`, () => HttpResponse.json(detail)));
  render(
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
  const list = screen.getByLabelText('Project people');
  return { list, row: (label: string) => within(list).getByText(`${label}:`).closest('div')! };
}

it('shows the three names as entered, as text, and does not call them DATOMS data', async () => {
  const { list, row } = await show({
    clientName: '<b>Client A</b> & Sons',
    consultantName: 'استشاري',
    managerName: 'Person One',
  });
  expect(row('Client')).toHaveTextContent('Client: <b>Client A</b> & Sons');
  expect(within(row('Consultant')).getByText('استشاري').tagName).toBe('BDI');
  expect(row('Project manager')).toHaveTextContent('Project manager: Person One');
  expect(list).not.toHaveTextContent('DATOMS');
});

it('shows "—" for each one that is not entered or blank, never hides it', async () => {
  const { row } = await show({ clientName: null, consultantName: '  ', managerName: null });
  for (const label of ['Client', 'Consultant', 'Project manager']) {
    expect(row(label)).toHaveTextContent(/—\s*Not entered$/);
  }
});
