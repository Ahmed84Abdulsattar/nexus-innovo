import type { PermissionKey } from '@nexus/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import axe from 'axe-core';
import { createMemoryRouter, Outlet, RouterProvider } from 'react-router';
import { describe, expect, it } from 'vitest';
import { Header } from '../src/app/layout';
import { AccessProvider } from '../src/auth';
import { PortfolioPage } from '../src/features/portfolio/PortfolioPage';
import { server } from '../src/test/server';

/** S1-05b: the header searches projects through the portfolio's own `q` filter. */
function renderAt(path: string, permissions: PermissionKey[] = ['portfolio.read']) {
  const router = createMemoryRouter(
    [
      {
        element: (
          <>
            <Header session={{ user: { name: 'Sample User' }, signOut: null }} />
            <Outlet />
          </>
        ),
        children: [
          { path: '/', element: <PortfolioPage /> },
          { path: '*', element: <main>Another page</main> },
        ],
      },
    ],
    { initialEntries: [path] },
  );
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = render(
    <AccessProvider access={{ status: 'signed-in', permissions, allProjects: true }}>
      <QueryClientProvider client={client}>
        <RouterProvider router={router} />
      </QueryClientProvider>
    </AccessProvider>,
  );
  return { ...view, router };
}
const header = () => within(screen.getByRole('banner'));
const box = () => header().getByRole('searchbox', { name: 'Search projects' });
const own = () => screen.getByRole('searchbox', { name: 'Search projects by name or code' });
const query = (router: ReturnType<typeof renderAt>['router']) =>
  `${router.state.location.pathname}${router.state.location.search}`;

describe('header search (S1-05b)', () => {
  it('Enter on any page opens the portfolio filtered by the text, and asks the API with it', async () => {
    const asked: string[] = [];
    server.events.on('request:start', ({ request }) => {
      const url = new URL(request.url);
      if (url.pathname === '/v1/projects') asked.push(url.searchParams.get('q') ?? '');
    });
    const { router } = renderAt('/explorer');
    await userEvent.setup().type(box(), '  Sample project 02 {Enter}');
    expect(query(router)).toBe('/?q=Sample+project+02');
    await waitFor(() => expect(asked).toEqual(['Sample project 02']));
    expect(own()).toHaveValue('Sample project 02');
    expect(box()).toHaveValue('Sample project 02');
    expect(box()).toHaveFocus();
    server.events.removeAllListeners();
  });

  it('shows the q of the portfolio, follows it, and is empty on other pages', async () => {
    const { router } = renderAt('/?q=tower');
    expect(box()).toHaveValue('tower');
    await act(() => router.navigate('/?q=villa'));
    expect(box()).toHaveValue('villa');
    await act(() => router.navigate('/explorer?q=not-a-project-search'));
    expect(box()).toHaveValue('');
    await act(() => router.navigate(-1));
    expect(box()).toHaveValue('villa');
  });

  it('on the portfolio keeps the other filters and the selection; an empty text clears only q', async () => {
    const user = userEvent.setup();
    const id = '00000000-0000-4000-8000-00000000e001';
    const { router } = renderAt(`/?q=a&state=active&project=${id}`);
    await user.clear(box());
    await user.type(box(), 'b&c=d{Enter}');
    let params = new URLSearchParams(router.state.location.search);
    expect(Object.fromEntries(params)).toEqual({ q: 'b&c=d', state: 'active', project: id });
    await user.clear(box());
    await user.type(box(), '{Enter}');
    params = new URLSearchParams(router.state.location.search);
    expect(params.has('q')).toBe(false);
    expect(params.get('state')).toBe('active');
  });

  it('a typed text is not sent before Enter, and is at most 100 characters', async () => {
    const { router } = renderAt('/explorer');
    expect(box()).toHaveAttribute('maxlength', '100');
    await userEvent.setup().type(box(), 'abc');
    expect(query(router)).toBe('/explorer');
  });

  it('on a phone the icon button opens the box; Search submits it; Escape closes it', async () => {
    const user = userEvent.setup();
    const { router } = renderAt('/explorer');
    const toggle = header().getByRole('button', { name: 'Search projects' });
    await user.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(box()).toHaveFocus();
    await user.keyboard('{Escape}');
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(toggle).toHaveFocus();
    await user.click(toggle);
    await user.type(box(), 'villa');
    await user.click(header().getByRole('button', { name: 'Search' }));
    expect(query(router)).toBe('/?q=villa');
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(toggle).toHaveFocus();
  });

  it('is not there without portfolio.read, and never promises an asset search', () => {
    const { unmount } = renderAt('/explorer', ['explorer.use']);
    expect(header().queryByRole('search')).toBeNull();
    unmount();
    renderAt('/explorer');
    expect(screen.getByRole('banner')).not.toHaveTextContent(/asset|coming later/i);
    expect(box()).toHaveAttribute('placeholder', 'Search projects');
  });

  it('has no axe violations beside the portfolio’s own search', async () => {
    const { container } = renderAt('/?q=a');
    const result = await axe.run(container, {
      rules: { 'color-contrast': { enabled: false } },
    });
    expect(result.violations.map((v) => v.id)).toEqual([]);
  });
});
