import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { QueryClientProvider, type QueryClient } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { RouterProvider } from 'react-router';
import { PERMISSION_KEYS, ROLE_CODES, type PermissionKey, type RoleCode } from '@nexus/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { server } from '../src/test/server';

/**
 * S1-08: navigation and route guards by permission key. The permission sets are read from the
 * role_permission seed in db/schema.sql (the same rows the real API returns on GET /v1/me), so a
 * change to the seed fails here instead of drifting.
 */
function seededPermissions(): Record<RoleCode, PermissionKey[]> {
  const sql = readFileSync(join(process.cwd(), '../../db/schema.sql'), 'utf8');
  const out = Object.fromEntries(ROLE_CODES.map((r) => [r, [] as PermissionKey[]])) as Record<
    RoleCode,
    PermissionKey[]
  >;
  out.admin = [...PERMISSION_KEYS]; // INSERT ... SELECT 'admin', key FROM access.permission
  for (const [, role, key] of sql.matchAll(
    /\('(leadership|project_manager|site_user|viewer)','([a-z_.]+)'\)/g,
  )) {
    out[role as RoleCode].push(key as PermissionKey);
  }
  return out;
}

const SEEDED = seededPermissions();

// Migration 0021 (DI-02, ADR 0016) added data_issue.report (every role), data_issue.read and data_issue.resolve
// (admin, leadership, project_manager): 15/7/7/5/3 became 18/10/10/6/4.
it('uses the seed counts from the task: admin 18, leadership 10, project_manager 10, site_user 6, viewer 4', () => {
  expect(Object.fromEntries(ROLE_CODES.map((r) => [r, SEEDED[r].length]))).toEqual({
    admin: 18,
    leadership: 10,
    project_manager: 10,
    site_user: 6,
    viewer: 4,
  });
});

const NAMES: Record<RoleCode, string> = {
  admin: 'Demo Admin',
  leadership: 'Demo Leadership',
  project_manager: 'Demo Project manager',
  site_user: 'Demo Site user',
  viewer: 'Demo Viewer',
};

function mockApi(
  options: {
    meDelayMs?: number;
    meStatus?: number;
    allProjects?: boolean;
    /** Other keys than the role's seed. */
    permissions?: PermissionKey[];
  } = {},
) {
  server.use(
    http.post('*/v1/dev/token', async ({ request }) => {
      const { user } = (await request.json()) as { user: RoleCode };
      return HttpResponse.json({
        tokenType: 'Bearer',
        accessToken: `token-for-${user}`,
        expiresIn: 3600,
        user: { key: user, name: NAMES[user] },
      });
    }),
    http.get('*/v1/me', async ({ request }) => {
      if (options.meDelayMs) await new Promise((r) => setTimeout(r, options.meDelayMs));
      if (options.meStatus)
        return HttpResponse.json({ title: 'Error' }, { status: options.meStatus });
      const role = request.headers
        .get('authorization')
        ?.replace('Bearer token-for-', '') as RoleCode;
      return HttpResponse.json({
        id: '00000000-0000-4000-8000-000000000001',
        name: NAMES[role],
        email: null,
        roles: [role],
        permissions: options.permissions ?? SEEDED[role],
        projectScope: { all: options.allProjects ?? true, projectIds: [] },
      });
    }),
  );
}

/** Fresh modules so `useCurrentUser` binds to the dev session (a per-build constant). */
let lastClient: QueryClient | undefined;

async function renderApp(path: string, role: RoleCode | null) {
  vi.stubEnv('VITE_AUTH_MODE', 'dev');
  vi.resetModules();
  const [{ createTestRouter }, { createQueryClient }, devAuth] = await Promise.all([
    import('../src/app/router'),
    import('../src/app/queryClient'),
    import('../src/auth/devAuth'),
  ]);
  if (role) await devAuth.signInAs(role);
  lastClient = createQueryClient();
  render(
    <QueryClientProvider client={lastClient}>
      <RouterProvider router={createTestRouter(path)} />
    </QueryClientProvider>,
  );
  return devAuth;
}

const mainNav = () => screen.queryByRole('navigation', { name: 'Main' });
const navLinks = (nav: HTMLElement) =>
  within(nav)
    .queryAllByRole('link')
    .map((a) => a.textContent);

beforeEach(() => {
  window.innerWidth = 1440;
});
afterEach(async () => {
  const devAuth = await import('../src/auth/devAuth');
  devAuth.resetDevAuthForTests();
  sessionStorage.clear();
  vi.unstubAllEnvs();
});

const EXPECTED_LINKS: Record<RoleCode, string[]> = {
  admin: ['Portfolio', 'Notifications', 'Data explorer'],
  leadership: ['Portfolio', 'Notifications', 'Data explorer'],
  project_manager: ['Portfolio', 'Notifications', 'Data explorer'],
  site_user: ['Portfolio', 'Notifications'],
  viewer: ['Portfolio'],
};
/** The header bell follows `events.read` (ADR 0015, D21-04c). */
const EXPECTED_BELL: Record<RoleCode, boolean> = {
  admin: true,
  leadership: true,
  project_manager: true,
  site_user: true,
  viewer: false,
};
const EXPECTED_ADMIN: Record<RoleCode, string[]> = {
  admin: ['Users', 'Projects', 'Linking', 'Integration health'],
  leadership: [],
  project_manager: [],
  site_user: [],
  viewer: [],
};

describe('what each role sees in the main nav', () => {
  it.each(ROLE_CODES)(
    '%s',
    async (role) => {
      mockApi();
      const user = userEvent.setup();
      await renderApp('/', role);
      const nav = await screen.findByRole('navigation', { name: 'Main' });
      await waitFor(() => expect(navLinks(nav)).toEqual(EXPECTED_LINKS[role]));
      const bell = within(screen.getByRole('banner')).queryByRole('link', {
        name: /^Notifications/,
      });
      expect(bell !== null).toBe(EXPECTED_BELL[role]);

      const adminButton = within(nav).queryByRole('button', { name: 'Admin' });
      if (EXPECTED_ADMIN[role].length === 0) {
        expect(adminButton).toBeNull();
        return;
      }
      await user.click(adminButton!);
      const items = await screen.findAllByRole('menuitem');
      expect(items.map((i) => i.textContent)).toEqual(EXPECTED_ADMIN[role]);
      // The first test also pays for the lazy route chunks; under a loaded machine 20 s was not enough.
    },
    60_000,
  );
});

/** DI-06: one screen, a tab per key; the nav item and the routes read the same table (`NOTIFICATIONS`). */
describe('the Notifications tabs', () => {
  const tabs = async () =>
    within(await screen.findByRole('navigation', { name: 'Notification lists' }))
      .getAllByRole('link')
      .map((a) => a.getAttribute('href'));

  it.each([
    ['admin', ['/notifications', '/notifications/data-issues']],
    ['leadership', ['/notifications', '/notifications/data-issues']],
    ['project_manager', ['/notifications', '/notifications/data-issues']],
    ['site_user', ['/notifications']],
  ] as [RoleCode, string[]][])('%s has %j', async (role, expected) => {
    mockApi();
    await renderApp('/notifications', role);
    expect(await tabs()).toEqual(expected);
  });

  it.each([
    [['events.read'], '/notifications'],
    [['data_issue.read'], '/notifications/data-issues'],
    [['events.read', 'data_issue.read'], '/notifications'],
  ] as [PermissionKey[], string][])(
    'with only %j the nav item opens %s, the first tab held',
    async (keys, href) => {
      mockApi({ permissions: ['portfolio.read', ...keys] });
      const user = userEvent.setup();
      await renderApp('/', 'viewer');
      const nav = await screen.findByRole('navigation', { name: 'Main' });
      const item = await within(nav).findByRole('link', { name: 'Notifications' });
      expect(item).toHaveAttribute('href', href);
      await user.click(item);
      expect(await tabs()).toHaveLength(keys.length);
      expect(item).toHaveAttribute('aria-current', 'page');
    },
  );

  it('the nav item is the current one on either tab', async () => {
    mockApi();
    await renderApp('/notifications/data-issues', 'project_manager');
    const nav = await screen.findByRole('navigation', { name: 'Main' });
    await waitFor(() =>
      expect(within(nav).getByRole('link', { name: 'Notifications' })).toHaveAttribute(
        'aria-current',
        'page',
      ),
    );
  });
});

describe('project pages', () => {
  it('a viewer sees Project, Equipment and Energy on an open project', async () => {
    mockApi();
    await renderApp('/projects/abc', 'viewer');
    const nav = await screen.findByRole('navigation', { name: 'Main' });
    await waitFor(() =>
      expect(navLinks(nav)).toEqual(['Portfolio', 'Project', 'Equipment', 'Energy']),
    );
  });
});

describe('route guards', () => {
  it.each([
    ['viewer', '/admin'],
    ['viewer', '/admin/users'],
    // No such admin screen: not the landing page.
    ['admin', '/admin/no-such-screen'],
    ['viewer', '/notifications'],
    ['viewer', '/notifications/data-issues'],
    ['site_user', '/notifications/data-issues'],
    ['viewer', '/explorer'],
    ['site_user', '/explorer'],
    ['leadership', '/admin/integrations'],
    ['leadership', '/admin/linking'],
    ['viewer', '/admin/linking'],
    ['leadership', '/admin/projects'],
    ['project_manager', '/admin/projects/new'],
    ['viewer', '/admin/projects/00000000-0000-4000-8000-00000000e001'],
    ['project_manager', '/admin'],
  ] as [RoleCode, string][])('%s opening %s sees the not-found page', async (role, path) => {
    mockApi();
    await renderApp(path, role);
    expect(await screen.findByRole('heading', { name: 'Page not found' })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Admin' })).toBeNull();
  });

  it.each([
    ['admin', '/admin/users', 'Users and roles'],
    ['admin', '/admin', 'Admin'],
    ['admin', '/admin/integrations', 'Integration health'],
    ['admin', '/admin/users/42/edit', 'Users and roles'],
    ['admin', '/admin/projects/new', 'New project'],
    ['leadership', '/explorer', 'Data explorer'],
    ['site_user', '/notifications', 'Notifications'],
    ['project_manager', '/notifications/data-issues', 'Notifications'],
    // A sample project of the MSW mock: an unknown id is the API's 404, so the not-found page.
    ['viewer', '/projects/00000000-0000-4000-8000-00000000e001/equipment', 'Equipment'],
    ['viewer', '/assets/a0000000-0000-4000-8000-00e001000001', 'Tower crane TC-01'],
  ] as [RoleCode, string, string][])('%s can open %s', async (role, path, heading) => {
    mockApi();
    await renderApp(path, role);
    expect(await screen.findByRole('heading', { name: heading, level: 1 })).toBeInTheDocument();
  });

  it('shows the loading state, no admin link and no 404 flash while /v1/me loads', async () => {
    mockApi({ meDelayMs: 300 });
    await renderApp('/admin/users', 'admin');
    expect(screen.queryByRole('heading', { name: 'Page not found' })).toBeNull();
    expect(mainNav()).toBeNull();
    expect(screen.queryByRole('button', { name: 'Admin' })).toBeNull();
    expect(await screen.findByRole('heading', { name: 'Users and roles' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Admin' })).toBeInTheDocument();
  });

  it('a reload with a remembered demo user also waits instead of showing not-found', async () => {
    mockApi({ meDelayMs: 100 });
    sessionStorage.setItem('nexus.devAuth.user', 'admin');
    await renderApp('/admin/users', null);
    expect(screen.queryByRole('heading', { name: 'Page not found' })).toBeNull();
    expect(await screen.findByRole('heading', { name: 'Users and roles' })).toBeInTheDocument();
  });
});

describe('signed out', () => {
  it('shows a minimal nav (Portfolio only) and no admin link', async () => {
    mockApi();
    await renderApp('/', null);
    const nav = await screen.findByRole('navigation', { name: 'Main' });
    expect(navLinks(nav)).toEqual(['Portfolio']);
    expect(within(nav).queryByRole('button', { name: 'Admin' })).toBeNull();
  });

  it('gated pages are the not-found page', async () => {
    mockApi();
    await renderApp('/admin', null);
    expect(await screen.findByRole('heading', { name: 'Page not found' })).toBeInTheDocument();
  });

  it('a /v1/me failure leaves the minimal nav and hides gated pages', async () => {
    mockApi({ meStatus: 500 });
    await renderApp('/notifications', 'viewer');
    expect(await screen.findByRole('heading', { name: 'Page not found' })).toBeInTheDocument();
  });
});

describe('the /admin landing page (S3-07b)', () => {
  const entries = async () => {
    const list = await screen.findByRole('list', { name: 'Admin screens' });
    return within(list)
      .getAllByRole('link')
      .map((a) => a.getAttribute('href'));
  };

  it('lists every admin screen with one line about it, and opens one', async () => {
    mockApi();
    await renderApp('/admin', 'admin');
    expect(await entries()).toEqual([
      '/admin/users',
      '/admin/projects',
      '/admin/linking',
      '/admin/integrations',
    ]);
    const main = screen.getByRole('main');
    expect(main).not.toHaveTextContent(/placeholder|coming later|S8/i);
    const users = within(main).getByRole('link', { name: /^Users\s*Who can sign in/ });
    await userEvent.setup().click(users);
    expect(await screen.findByRole('heading', { name: 'Users and roles' })).toBeInTheDocument();
  });

  it.each([
    [{ permissions: ['admin.projects.manage'] as PermissionKey[] }, ['/admin/projects']],
    [
      { permissions: ['admin.integrations'] as PermissionKey[] },
      ['/admin/linking', '/admin/integrations'],
    ],
    // Linking needs a role with all projects.
    [{ allProjects: false }, ['/admin/users', '/admin/projects', '/admin/integrations']],
  ])('lists only what %j may open', async (me, expected) => {
    mockApi(me);
    await renderApp('/admin', 'admin');
    expect(await entries()).toEqual(expected);
  });
});

describe('linking needs a role with all projects (S3-05 review L1)', () => {
  it('an admin with a scoped project list has no Linking item and /admin/linking is not-found', async () => {
    mockApi({ allProjects: false });
    const user = userEvent.setup();
    await renderApp('/admin/users', 'admin');
    const nav = await screen.findByRole('navigation', { name: 'Main' });
    await user.click(await within(nav).findByRole('button', { name: 'Admin' }));
    const items = await screen.findAllByRole('menuitem');
    expect(items.map((i) => i.textContent)).toEqual(['Users', 'Projects', 'Integration health']);
  });

  it('opening /admin/linking is the not-found page for that admin', async () => {
    mockApi({ allProjects: false });
    await renderApp('/admin/linking', 'admin');
    expect(await screen.findByRole('heading', { name: 'Page not found' })).toBeInTheDocument();
  });
});

describe('cached admin project data goes with the access that read it (S3-09)', () => {
  it.each([
    ['a smaller project scope', { allProjects: false }],
    ['the permission gone', { permissions: ['portfolio.read'] as PermissionKey[] }],
  ])('%s, on any page', async (_what, next) => {
    mockApi();
    await renderApp('/', 'admin');
    await screen.findByRole('button', { name: 'Admin' });
    const keys = ['projects', 'source-sites', 'link-todo'].map((area) => ['admin', area, 'probe']);
    for (const key of keys) lastClient!.setQueryData(key, ['a name outside the new scope']);
    mockApi(next);
    await lastClient!.invalidateQueries({ queryKey: ['me'] });
    for (const key of keys) {
      await waitFor(() => expect(lastClient!.getQueryData(key)).toBeUndefined());
    }
  });

  it('the linking lists also go when only their own permission goes (L2)', async () => {
    mockApi();
    await renderApp('/', 'admin');
    await screen.findByRole('button', { name: 'Admin' });
    const [projects, sites, todos] = ['projects', 'source-sites', 'link-todo'].map((area) => [
      'admin',
      area,
      'probe',
    ]);
    for (const key of [projects!, sites!, todos!]) lastClient!.setQueryData(key, ['a name']);
    mockApi({ permissions: ['portfolio.read', 'admin.projects.manage'] });
    await lastClient!.invalidateQueries({ queryKey: ['me'] });
    await waitFor(() => expect(lastClient!.getQueryData(sites!)).toBeUndefined());
    expect(lastClient!.getQueryData(todos!)).toBeUndefined();
    expect(lastClient!.getQueryData(projects!)).toEqual(['a name']);
  });
});

describe('switching the dev user (S3-05 review)', () => {
  it('clears everything the previous user had cached', async () => {
    mockApi();
    const user = userEvent.setup();
    await renderApp('/', 'admin');
    await screen.findByRole('navigation', { name: 'Main' });
    lastClient!.setQueryData(['probe', 'previous-user-data'], { secret: true });
    await user.click(screen.getByRole('button', { name: 'User menu' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Sign in as Viewer' }));
    await waitFor(() =>
      expect(lastClient!.getQueryData(['probe', 'previous-user-data'])).toBeUndefined(),
    );
    expect(await screen.findByText('Demo Viewer')).toBeInTheDocument();
  });
});
