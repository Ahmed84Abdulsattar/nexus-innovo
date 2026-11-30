import { render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { RouterProvider } from 'react-router';
import { expect, it } from 'vitest';
import { createTestRouter } from '../src/app/router';
import { SAMPLE_PROJECTS } from '../src/test/sampleProjects';

function visit(path: string) {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <RouterProvider router={createTestRouter(path)} />
    </QueryClientProvider>,
  );
}

it('renders the portfolio placeholder at /', async () => {
  visit('/');
  expect(await screen.findByRole('heading', { name: 'Portfolio' })).toBeInTheDocument();
});

it('renders the project page for a project the API returns', async () => {
  visit(`/projects/${SAMPLE_PROJECTS[0]!.id}`);
  expect(await screen.findByRole('heading', { name: 'Sample project 01' })).toBeInTheDocument();
});

it('shows the not-found page for a project the API answers 404 for', async () => {
  visit('/projects/abc');
  expect(await screen.findByRole('heading', { name: 'Project not found' })).toBeInTheDocument();
});

// Signed in, the admin pages open (test/nav-by-role.test.tsx); with nobody signed in they do not.
it.each(['/admin', '/admin/users'])(
  'shows not-found at %s when nobody is signed in',
  async (path) => {
    visit(path);
    expect(await screen.findByRole('heading', { name: 'Page not found' })).toBeInTheDocument();
  },
);

it.each(['/nope', '/projects', '/projects/abc/extra'])('shows not-found at %s', async (path) => {
  visit(path);
  expect(await screen.findByRole('heading', { name: 'Page not found' })).toBeInTheDocument();
});
