import { QueryClientProvider, type QueryClient } from '@tanstack/react-query';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { RouterProvider } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AdminSourceSite, PermissionKey, ProjectDetail } from '@nexus/shared';
import { SAMPLE_PROJECTS } from '../src/test/sampleProjects';
import { server } from '../src/test/server';

vi.mock('../src/components/map/arcgis/ArcgisMap', () => ({ default: () => null }));

/**
 * QA of D21-06h: who sees DATOMS sites. The whole app with its router, guards and dev sign-in, so a missing guard, a
 * request made too early and data left in the cache after a change of user are all seen.
 */
const PROJECT = SAMPLE_PROJECTS[0]!;
const SECRET = 'Secret Yard 4711';

interface User {
  permissions: PermissionKey[];
  all: boolean;
}
const USERS: Record<string, User> = {
  admin: { permissions: ['portfolio.read', 'project.read', 'admin.integrations'], all: true },
  // No seeded role is like this (Q115); the web must hold on its own.
  leadership: {
    permissions: ['portfolio.read', 'project.read', 'admin.integrations'],
    all: false,
  },
  viewer: { permissions: ['portfolio.read', 'project.read'], all: false },
};

const SITE: AdminSourceSite = {
  id: '00000000-0000-4000-8000-000000000901',
  sourceSystem: 'datoms',
  externalId: 'secret-1',
  name: SECRET,
  siteTypeId: null,
  siteTypeName: 'Depot',
  latitude: 25.2,
  longitude: 55.2,
  firstSeenAt: '2026-12-01T08:00:00.000Z',
  lastSeenAt: '2026-12-15T08:00:00.000Z',
  retiredAt: null,
  link: null,
  assetCount: 1,
};

const detail = (sourceSites: ProjectDetail['sourceSites']): ProjectDetail => ({
  ...PROJECT,
  address: null,
  timezone: 'Asia/Dubai',
  boundary: null,
  clientName: null,
  consultantName: null,
  managerName: null,
  updatedAt: '2026-12-15T08:00:00.000Z',
  ...(sourceSites ? { sourceSites } : {}),
});

const problem = (status: number) =>
  HttpResponse.json(
    { type: 'about:blank', title: 'Problem', status },
    { status, headers: { 'Content-Type': 'application/problem+json' } },
  );

/** The API as it is: the two admin lists for an all-projects admin only; each user gets their own project detail. */
function mockApi(detailOf: (user: string) => Response | Promise<Response>) {
  const admin: string[] = [];
  const userOf = (request: Request) =>
    request.headers.get('authorization')?.replace('Bearer token-for-', '') ?? 'nobody';
  const guarded = (request: Request, body: () => object) => {
    const user = userOf(request);
    admin.push(`${user} ${new URL(request.url).pathname}`);
    const u = USERS[user];
    return u?.all && u.permissions.includes('admin.integrations')
      ? HttpResponse.json(body() as Record<string, unknown>)
      : problem(403);
  };
  server.use(
    http.post('*/v1/dev/token', async ({ request }) => {
      const { user } = (await request.json()) as { user: string };
      return HttpResponse.json({
        tokenType: 'Bearer',
        accessToken: `token-for-${user}`,
        expiresIn: 3600,
        user: { key: user, name: `Demo ${user}` },
      });
    }),
    http.get('*/v1/me', ({ request }) => {
      const u = USERS[userOf(request)]!;
      return HttpResponse.json({
        id: '00000000-0000-4000-8000-000000000001',
        name: `Demo ${userOf(request)}`,
        email: null,
        roles: [],
        permissions: u.permissions,
        projectScope: { all: u.all, projectIds: u.all ? [] : [PROJECT.id] },
      });
    }),
    http.get('*/v1/admin/source-sites', ({ request }) =>
      guarded(request, () => ({ items: [SITE], nextCursor: null })),
    ),
    http.get('*/v1/admin/link-todo', ({ request }) =>
      guarded(request, () => ({ items: [], nextCursor: null })),
    ),
    http.get(`*/v1/projects/${PROJECT.id}`, ({ request }) => detailOf(userOf(request))),
  );
  return admin;
}

let client: QueryClient;
async function renderApp(path: string, user: string | null) {
  vi.stubEnv('VITE_AUTH_MODE', 'dev');
  vi.resetModules();
  const [{ createTestRouter }, { createQueryClient }, devAuth] = await Promise.all([
    import('../src/app/router'),
    import('../src/app/queryClient'),
    import('../src/auth/devAuth'),
  ]);
  if (user) await devAuth.signInAs(user);
  client = createQueryClient({ retry: false });
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={createTestRouter(path)} />
    </QueryClientProvider>,
  );
}
/** The header's user menu, as a person does it: it also clears the cache. */
async function switchTo(label: string) {
  const { default: userEvent } = await import('@testing-library/user-event');
  const user = userEvent.setup();
  await user.click(screen.getByRole('button', { name: 'User menu' }));
  await user.click(await screen.findByRole('menuitem', { name: `Sign in as ${label}` }));
}
const cached = () =>
  JSON.stringify(
    client
      .getQueryCache()
      .getAll()
      .map((q) => q.state.data ?? ''),
  );

beforeEach(() => {
  window.innerWidth = 1440;
});
afterEach(async () => {
  const devAuth = await import('../src/auth/devAuth');
  devAuth.resetDevAuthForTests();
  sessionStorage.clear();
  vi.unstubAllEnvs();
});

describe('DATOMS sites tab', () => {
  it('the admin gets it', async () => {
    mockApi(() => HttpResponse.json(detail([])));
    await renderApp('/admin/linking?tab=sites', 'admin');
    expect(await screen.findByText(SECRET)).toBeInTheDocument();
  });

  it.each(['viewer', 'leadership', null])(
    '%s: not-found for both tabs, and no admin request is ever made',
    async (who) => {
      const admin = mockApi(() => HttpResponse.json(detail([])));
      for (const path of ['/admin/linking?tab=sites', '/admin/linking']) {
        await renderApp(path, who);
        expect(await screen.findByRole('heading', { name: 'Page not found' })).toBeInTheDocument();
        expect(screen.queryByText('DATOMS sites')).toBeNull();
        expect(screen.queryByRole('link', { name: 'Linking' })).toBeNull();
        cleanup();
      }
      expect(admin).toEqual([]);
    },
  );

  it('after a change of user nothing of the admin stays: not on the page, not in the cache', async () => {
    const admin = mockApi(() => HttpResponse.json(detail([])));
    await renderApp('/admin/linking?tab=sites', 'admin');
    await screen.findByText(SECRET);
    expect(cached()).toContain(SECRET);
    await switchTo('Viewer');
    expect(await screen.findByRole('heading', { name: 'Page not found' })).toBeInTheDocument();
    expect(document.body).not.toHaveTextContent(SECRET);
    expect(cached()).not.toContain(SECRET);
    // Not even a refused request once the viewer is known.
    expect(admin.filter((a) => a.startsWith('viewer'))).toEqual([]);
  });
});

describe('the "DATOMS site" line of the project page', () => {
  const line = () => screen.queryByText(/^DATOMS sites?/);
  const heading = () => screen.findByRole('heading', { name: PROJECT.name, level: 1 });

  it('shows what this answer holds: the next user gets their own, never the last one', async () => {
    mockApi((user) =>
      HttpResponse.json(
        detail(
          user === 'admin' ? [{ name: SECRET, siteTypeName: 'Depot', sourceName: 'DATOMS' }] : [],
        ),
      ),
    );
    await renderApp(`/projects/${PROJECT.id}`, 'admin');
    expect(await screen.findByText(SECRET)).toBeInTheDocument();
    await switchTo('Viewer');
    await waitFor(() => expect(screen.queryByText(SECRET)).toBeNull());
    await heading();
    expect(line()).toBeNull();
    expect(cached()).not.toContain(SECRET);
  });

  it('a project out of scope (404): no line, no name', async () => {
    mockApi(() => problem(404));
    await renderApp(`/projects/${PROJECT.id}`, 'viewer');
    expect(await screen.findByRole('heading', { name: /not found/i })).toBeInTheDocument();
    expect(line()).toBeNull();
  });

  it('the line follows a refresh: a new site appears, and goes when the API stops sending it', async () => {
    let sites: ProjectDetail['sourceSites'] = [];
    mockApi(() => HttpResponse.json(detail(sites)));
    await renderApp(`/projects/${PROJECT.id}`, 'viewer');
    await heading();
    expect(line()).toBeNull();
    sites = [{ name: 'Alpha Plant', siteTypeName: null, sourceName: 'DATOMS' }];
    await act(() => client.invalidateQueries());
    expect(await screen.findByText('Alpha Plant')).toBeInTheDocument();
    sites = [];
    await act(() => client.invalidateQueries());
    await waitFor(() => expect(line()).toBeNull());
  });

  it.each([
    [3, false],
    [4, true],
  ])('%i sites: folded %s; every one is there once, equal names included', async (n, folded) => {
    const name = '<img src=x onerror=alert(1)>';
    mockApi(() =>
      HttpResponse.json(
        detail(
          Array.from({ length: n }, () => ({ name, siteTypeName: null, sourceName: 'DATOMS' })),
        ),
      ),
    );
    await renderApp(`/projects/${PROJECT.id}`, 'viewer');
    await heading();
    // `hidden`: the items of a closed fold.
    const list = screen.getByRole('list', { name: 'DATOMS sites', hidden: true });
    expect(within(list).getAllByText(name)).toHaveLength(n);
    expect(list.querySelector('img')).toBeNull();
    expect(list.closest('details') !== null).toBe(folded);
    expect(list.textContent!.match(/DATOMS gave no site type/g)).toHaveLength(n);
  });
});
