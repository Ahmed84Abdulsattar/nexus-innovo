import type { PermissionKey } from '@nexus/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { delay } from 'msw';
import { createMemoryRouter, Outlet, RouterProvider } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Header } from '../src/app/layout';
import { ADMIN_DESTINATIONS } from '../src/app/navigation';
import { routes as appRoutes } from '../src/app/router';
import { AccessProvider, type Access } from '../src/auth';
import { AdminPage } from '../src/features/admin/AdminPage';
import { PortfolioPage } from '../src/features/portfolio/PortfolioPage';
import { ProjectPeople } from '../src/features/project/components/ProjectPeople';
import { server } from '../src/test/server';

/** QA of S1-05b (header search), S3-07b (/admin) and S2-04b (people line), branch WEB-GAPS-1216. */
vi.mock('../src/components/map/arcgis/ArcgisMap', () => ({ default: () => null }));

const person = (permissions: PermissionKey[], allProjects = true): Access => ({
  status: 'signed-in',
  permissions,
  allProjects,
});
function renderAt(path: string, access: Access = person(['portfolio.read'])) {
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
          { path: '/admin', element: <AdminPage /> },
          { path: '*', element: <main>Another page</main> },
        ],
      },
    ],
    { initialEntries: [path] },
  );
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = render(
    <AccessProvider access={access}>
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
const search = (text: string) => {
  fireEvent.change(box(), { target: { value: text } });
  fireEvent.submit(box().closest('form')!);
};

/** The `q` of every list request, null when there was none. */
let asked: (string | null)[] = [];
beforeEach(() => {
  asked = [];
  const log = ({ request }: { request: Request }) => {
    const url = new URL(request.url);
    if (url.pathname === '/v1/projects') asked.push(url.searchParams.get('q'));
  };
  server.events.on('request:start', log);
  return () => server.events.removeListener('request:start', log);
});

describe('header search', () => {
  it.each([
    ['URL marks', 'a&state=active#x?y=1+2 /\\ %20 100%'],
    ['SQL wildcards and quotes', `%_' OR "1"="1"; --`],
    ['HTML', '<img src=x onerror=alert(1)>'],
    ['Arabic', 'برج الخور ١٢'],
    ['Hebrew and English', 'מגדל Tower 3'],
    ['emoji', 'site 🏗️ ok'],
    ['inner spaces', 'a   b'],
  ])('%s: the API gets exactly the text, and no other filter is set', async (_what, text) => {
    const { router } = renderAt('/explorer');
    search(text);
    await waitFor(() => expect(asked).toEqual([text]));
    expect(router.state.location.pathname).toBe('/');
    expect([...new URLSearchParams(router.state.location.search).entries()]).toEqual([['q', text]]);
    expect(box()).toHaveValue(text);
    expect(own()).toHaveValue(text);
    expect(document.querySelector('main img')).toBeNull();
  });

  it('a link with 500 characters: the box, the portfolio and the API agree on 100', async () => {
    renderAt(`/?q=${'x'.repeat(500)}`);
    await waitFor(() => expect(asked).toEqual(['x'.repeat(100)]));
    expect(box()).toHaveValue('x'.repeat(100));
    expect(own()).toHaveValue('x'.repeat(100));
  });

  it('more than 100 characters never reach the API', async () => {
    renderAt('/explorer');
    search('y'.repeat(500));
    await waitFor(() => expect(asked).toEqual(['y'.repeat(100)]));
  });

  it('back returns to the page the search started on, forward to the result', async () => {
    const { router } = renderAt('/explorer?keep=1');
    search('tower');
    await waitFor(() => expect(router.state.location.search).toBe('?q=tower'));
    search('villa'); // on the portfolio a new search replaces the last one
    await waitFor(() => expect(router.state.location.search).toBe('?q=villa'));
    await act(() => router.navigate(-1));
    expect(`${router.state.location.pathname}${router.state.location.search}`).toBe(
      '/explorer?keep=1',
    );
    expect(box()).toHaveValue('');
    await act(() => router.navigate(1));
    expect(router.state.location.search).toBe('?q=villa');
    expect(box()).toHaveValue('villa');
    expect(own()).toHaveValue('villa');
    await waitFor(() => expect(asked.filter((q) => q === 'villa')).toHaveLength(2));
  });

  it.each([[''], ['    ']])('an empty search (%j) opens the whole portfolio', async (text) => {
    const { router } = renderAt('/explorer');
    search(text);
    await waitFor(() => expect(asked).toEqual([null]));
    expect(router.state.location.search).toBe('');
  });

  it('keeps sort, type, district and state, each time, and "Clear filters" empties the box', async () => {
    const district = '00000000-0000-4000-8000-0000000000d1';
    const { router } = renderAt(`/?state=active&type=Tower&district=${district}&sort=-name`);
    search('zzz nothing');
    const params = () => Object.fromEntries(new URLSearchParams(router.state.location.search));
    const rest = { state: 'active', type: 'Tower', district, sort: '-name' };
    await waitFor(() => expect(params()).toEqual({ ...rest, q: 'zzz nothing' }));
    search('');
    await waitFor(() => expect(params()).toEqual(rest));
    search('zzz');
    fireEvent.click((await screen.findAllByRole('button', { name: 'Clear filters' }))[0]!);
    await waitFor(() => expect(box()).toHaveValue(''));
    expect(params()).toEqual({ sort: '-name' });
  });

  it('text typed in the portfolio’s own box a moment before does not undo the header search', async () => {
    const { router } = renderAt('/');
    await waitFor(() => expect(asked.length).toBe(1));
    fireEvent.change(own(), { target: { value: 'own text' } });
    search('header text');
    await act(() => delay(800));
    expect(new URLSearchParams(router.state.location.search).get('q')).toBe('header text');
    expect(own()).toHaveValue('header text');
  });

  it.each([
    ['without portfolio.read', person(['project.read', 'asset.read', 'admin.users.manage'])],
    [
      'while the person is not known yet',
      { status: 'loading', permissions: [], allProjects: false },
    ],
    ['signed out', { status: 'signed-out', permissions: [], allProjects: false }],
  ] as [string, Access][])('%s there is no box, no button, no form', (_what, access) => {
    renderAt('/explorer', access);
    expect(header().queryByRole('search')).toBeNull();
    expect(header().queryByRole('searchbox')).toBeNull();
    expect(header().queryByRole('button', { name: /search/i })).toBeNull();
  });
});

describe('/admin', () => {
  const links = () =>
    within(screen.getByRole('list', { name: 'Admin screens' }))
      .getAllByRole('link')
      .map((a) => a.getAttribute('href'));

  it('every combination of admin keys lists exactly the screens whose guard lets the person in', () => {
    const keys: PermissionKey[] = [
      'admin.users.manage',
      'admin.projects.manage',
      'admin.integrations',
    ];
    const guards = (appRoutes[0]!.children![0]!.children ?? []).flatMap((route) => {
      const path = route.children?.[0]?.path;
      const props = (route.element as { props?: Record<string, unknown> } | undefined)?.props;
      return path?.startsWith('admin/') ? [{ path: `/${path.replace('/*', '')}`, props }] : [];
    });
    expect(guards.map((g) => g.path).sort()).toEqual(ADMIN_DESTINATIONS.map((d) => d.to).sort());
    for (let mask = 1; mask < 8; mask += 1) {
      for (const all of [true, false]) {
        const held = keys.filter((_, i) => mask & (1 << i));
        const { unmount } = renderAt('/admin', person(held, all));
        const open = guards
          .filter(
            ({ props }) =>
              (props!['anyOf'] as PermissionKey[]).some((k) => held.includes(k)) &&
              (!props!['allProjects'] || all),
          )
          .map((g) => g.path);
        expect(links().sort(), `${held.join()} all=${all}`).toEqual(open.sort());
        unmount();
      }
    }
  });

  it.each([
    ['/admin/', 'Admin'],
    ['/admin/nothing', 'Page not found'],
    ['/admin/users2', 'Page not found'],
    ['/admin/projects/a/b', 'Page not found'],
    ['/administrator', 'Page not found'],
    ['/admin?x=1#y', 'Admin'],
  ])('the address %s shows "%s"', async (path, heading) => {
    // The real route table inside a signed-in admin (the shell reads nobody signed in here).
    const children = appRoutes[0]!.children!;
    const router = createMemoryRouter([{ element: <Outlet />, children }], {
      initialEntries: [path],
    });
    render(
      <AccessProvider
        access={person(['admin.users.manage', 'admin.projects.manage', 'admin.integrations'])}
      >
        <QueryClientProvider client={new QueryClient()}>
          <RouterProvider router={router} />
        </QueryClientProvider>
      </AccessProvider>,
    );
    expect(await screen.findByRole('heading', { level: 1 })).toHaveTextContent(heading);
  });
});

describe('people line', () => {
  const show = (
    clientName: string | null,
    consultantName: string | null,
    managerName: string | null,
  ) => {
    render(<ProjectPeople project={{ clientName, consultantName, managerName }} />);
    const list = screen.getByLabelText('Project people');
    return within(list)
      .getAllByRole('definition')
      .map((d) => d.textContent);
  };
  afterEach(() => vi.restoreAllMocks());

  it('partly empty: each name under its own label, "—" for the others', () => {
    expect(show(null, 'Consultant X', '\t\n ')).toEqual([
      expect.stringMatching(/^—.*Not entered$/),
      'Consultant X',
      expect.stringMatching(/^—.*Not entered$/),
    ]);
  });

  it('HTML-like, entity-like and script text is shown as typed', () => {
    const typed = [
      '<script>alert(1)</script>',
      '&lt;b&gt; &amp; Sons',
      '<a href="javascript:1">x</a>',
    ];
    expect(show(typed[0]!, typed[1]!, typed[2]!)).toEqual(typed);
    expect(document.querySelector('dl script, dl a, dl b')).toBeNull();
  });

  it('right-to-left names, and a name that tries to turn the rest of the line round', () => {
    const names = ['شركة الإنشاءات ١٢ (LLC)', '‮gnitlusnoc', 'Person One'];
    expect(show(names[0]!, names[1]!, names[2]!)).toEqual(names);
    // Each name is isolated, so it cannot reorder its label or the next name.
    for (const dd of screen.getAllByRole('definition')) {
      expect(dd.firstElementChild!.tagName).toBe('BDI');
    }
  });

  it('500 characters without a space stay in full and may wrap', () => {
    const long = 'W'.repeat(500);
    expect(show(long, null, null)[0]).toBe(long);
    expect(screen.getByText(long).closest('div')!.className).toContain('overflow-wrap:anywhere');
  });
});
