import { render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { http, HttpResponse } from 'msw';
import { RouterProvider } from 'react-router';
import { afterEach, expect, it, vi } from 'vitest';
import { createTestRouter } from '../src/app/router';
import { server } from '../src/test/server';

afterEach(() => {
  vi.resetModules();
  vi.doUnmock('../src/features/project/ProjectPage');
  vi.restoreAllMocks();
});

it('shows the route error page when a lazy chunk fails to load', async () => {
  vi.doMock('../src/features/project/ProjectPage', () => {
    throw new Error('Failed to fetch dynamically imported module');
  });
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const { createTestRouter: fresh } = await import('../src/app/router');
  render(
    <QueryClientProvider client={new QueryClient()}>
      <RouterProvider router={fresh('/projects/abc')} />
    </QueryClientProvider>,
  );
  const alert = await screen.findByRole('alert');
  expect(alert).toHaveTextContent('Something went wrong');
  expect(screen.queryByRole('heading', { name: 'Project' })).not.toBeInTheDocument();
});

it('shows the route error page when a page throws while rendering', async () => {
  vi.doMock('../src/features/project/ProjectPage', () => ({
    ProjectPage: () => {
      throw new Error('boom');
    },
  }));
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const { createTestRouter: fresh } = await import('../src/app/router');
  render(
    <QueryClientProvider client={new QueryClient()}>
      <RouterProvider router={fresh('/projects/abc')} />
    </QueryClientProvider>,
  );
  expect(await screen.findByRole('alert')).toHaveTextContent('boom');
});

it('decodes the project id from the URL', async () => {
  let asked: string | undefined;
  server.use(
    http.get('*/v1/projects/:projectId', ({ params }) => {
      asked = String(params['projectId']);
      return HttpResponse.json({ title: 'Not found', status: 404 }, { status: 404 });
    }),
  );
  render(
    <QueryClientProvider client={new QueryClient()}>
      <RouterProvider router={createTestRouter('/projects/a%20b')} />
    </QueryClientProvider>,
  );
  expect(await screen.findByRole('heading', { name: 'Project not found' })).toBeInTheDocument();
  expect(asked).toBe('a b');
});

it('the jsdom Request patch keeps method, headers and body, and only drops the signal', async () => {
  const req = new Request('http://x.test/a', {
    method: 'POST',
    headers: { 'x-a': '1' },
    body: 'hi',
    signal: new AbortController().signal,
  });
  expect(req.method).toBe('POST');
  expect(req.headers.get('x-a')).toBe('1');
  expect(await req.text()).toBe('hi');
});
