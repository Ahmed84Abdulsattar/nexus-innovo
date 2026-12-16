import type { PermissionKey } from '@nexus/shared';
import { QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { RouterProvider } from 'react-router';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as QueryClientModule from '../src/app/queryClient';
import type * as Router from '../src/app/router';
import type * as DevAuth from '../src/auth/devAuth';
import { receivedDataIssuesKey } from '../src/api/queries';
import { createReceivedFake, makeReceived, receivedHandlers } from '../src/test/dataIssues';
import { createEventsFake, eventsHandlers } from '../src/test/events';
import { server } from '../src/test/server';
import { OTHER_USER, setWidth, signedIn, without } from './data-issue-helpers';
import { MANAGER, noteBox, openTab, press, row, rows, said } from './qa-di-06-helpers';

const EVENTS = 'events.read';
const REPORT = 'data_issue.report';
const READ = 'data_issue.read';
const RESOLVE = 'data_issue.resolve';

/** QA DI-06 and DI-07: who sees what, over every combination of the four keys, in the app's own router and shell. */
describe('every combination of the four keys', () => {
  type Modules = [typeof Router, typeof QueryClientModule, typeof DevAuth];
  let modules: Modules;
  let keys: PermissionKey[] = [];
  let seen: string[] = [];

  beforeAll(async () => {
    vi.stubEnv('VITE_AUTH_MODE', 'dev');
    vi.resetModules();
    modules = await Promise.all([
      import('../src/app/router'),
      import('../src/app/queryClient'),
      import('../src/auth/devAuth'),
    ]);
  }, 120_000);
  beforeEach(() => {
    window.innerWidth = 1440;
    seen = [];
    server.events.on('request:start', ({ request }) => {
      const { pathname } = new URL(request.url);
      if (/^\/v1\/(events|data-issues)/.test(pathname))
        seen.push(`${request.method} ${pathname.replace('/v1/', '')}`);
    });
    server.use(
      http.post('*/v1/dev/token', () =>
        HttpResponse.json({
          tokenType: 'Bearer',
          accessToken: 'token',
          expiresIn: 3600,
          user: { key: 'viewer', name: 'Sample' },
        }),
      ),
      http.get('*/v1/me', () =>
        HttpResponse.json({
          id: 'f1000000-0000-4000-8000-000000000001',
          name: 'Sample',
          email: null,
          roles: ['viewer'],
          permissions: ['portfolio.read', ...keys],
          projectScope: { all: true, projectIds: [] },
        }),
      ),
      ...receivedHandlers(createReceivedFake({ reports: [makeReceived(5)] })),
      ...eventsHandlers(createEventsFake()),
    );
  });
  afterEach(() => {
    server.events.removeAllListeners();
    modules[2].resetDevAuthForTests();
    sessionStorage.clear();
  });
  afterAll(() => vi.unstubAllEnvs());

  async function visit(path: string) {
    await modules[2].signInAs('viewer');
    render(
      <QueryClientProvider client={modules[1].createQueryClient({ retry: false })}>
        <RouterProvider router={modules[0].createTestRouter(path)} />
      </QueryClientProvider>,
    );
    await screen.findByRole('navigation', { name: 'Main' });
  }
  const hrefs = (scope: HTMLElement, name: RegExp) =>
    within(scope)
      .queryAllByRole('link', { name })
      .map((a) => a.getAttribute('href'));

  const ALL = [EVENTS, REPORT, READ, RESOLVE] as PermissionKey[];
  const combinations = Array.from({ length: 16 }, (_, bits) =>
    ALL.filter((_key, at) => bits & (1 << at)),
  );

  it.each(combinations.map((set) => [set.join(' + ') || 'none of them', set] as const))(
    '%s',
    async (_name, set) => {
      keys = set;
      const has = (key: string) => (set as string[]).includes(key);
      const tabHrefs = [
        ...(has(EVENTS) ? ['/notifications'] : []),
        ...(has(READ) ? ['/notifications/data-issues'] : []),
      ];

      await visit('/notifications/data-issues');
      const heading = await screen.findByRole('heading', { level: 1 });
      await waitFor(() =>
        expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(
          has(READ) ? 'Notifications' : 'Page not found',
        ),
      );
      expect(heading).toBeDefined();
      if (has(READ)) {
        await screen.findByRole('article');
        const strip = screen.getByRole('navigation', { name: 'Notification lists' });
        expect(hrefs(strip, /./)).toEqual(tabHrefs);
        expect(screen.queryAllByRole('button', { name: 'Mark resolved' })).toHaveLength(
          has(RESOLVE) ? 1 : 0,
        );
      } else {
        expect(screen.queryByRole('article')).toBeNull();
      }
      // The nav item goes to the first tab held, and there is none without a tab.
      const nav = screen.getByRole('navigation', { name: 'Main' });
      expect(hrefs(nav, /^Notifications$/)).toEqual(tabHrefs.slice(0, 1));
      const bell = hrefs(screen.getByRole('banner'), /^Notifications/);
      expect(bell).toHaveLength(tabHrefs.length > 0 ? 1 : 0);

      cleanup();
      await visit('/notifications');
      await waitFor(() =>
        expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(
          has(EVENTS) ? 'Notifications' : 'Page not found',
        ),
      );

      // Everything that was asked over both visits is behind a key this person holds.
      const groups = new Set(seen.map((path) => path.replace(/^GET /, '').split(/[/?]/)[0]));
      expect(groups).toEqual(
        new Set([...(has(EVENTS) ? ['events'] : []), ...(has(READ) ? ['data-issues'] : [])]),
      );
      expect(seen.filter((path) => !path.startsWith('GET '))).toEqual([]);

      cleanup();
      await visit('/data-issues/mine');
      await waitFor(() =>
        expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(
          has(REPORT) ? 'My reports' : 'Page not found',
        ),
      );
    },
    60_000,
  );
});

/** Access that changes under an open page, as `/v1/me` says it. */
describe('access changes while something is open', () => {
  beforeEach(() => setWidth(1440));
  afterEach(() => vi.unstubAllGlobals());

  const typeNote = async (text: string) => {
    await rows();
    await press('Mark resolved');
    await userEvent.type(noteBox(), text);
  };

  it('the right to resolve goes: the dialog closes, the rows stay, and the keyboard is not lost', async () => {
    const { fake, update } = openTab({ reports: [makeReceived(5, { description: 'Kept' })] });
    await typeNote('Half');
    update({ access: signedIn(without(MANAGER, RESOLVE)) });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(row('Kept')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Mark resolved' })).toBeNull();
    await waitFor(() => expect(document.body).not.toHaveFocus());
    expect(fake.patched).toEqual([]);
  });

  it('the right to read goes and comes back: no page, no rows, and the note is still this person’s', async () => {
    const { client, update } = openTab({ reports: [makeReceived(5, { description: 'Kept' })] });
    await typeNote('Half');
    update({ access: signedIn(without(MANAGER, READ)) });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByText('Kept')).toBeNull();
    expect(await screen.findByRole('heading', { name: 'Page not found' })).toBeInTheDocument();
    await waitFor(() =>
      expect(client.getQueryCache().findAll({ queryKey: receivedDataIssuesKey })).toEqual([]),
    );
    update({ access: signedIn(MANAGER) });
    await rows();
    expect(screen.queryByRole('dialog')).toBeNull();
    await press('Mark resolved');
    expect(noteBox()).toHaveValue('Half');
  });

  it('the project goes from the scope: its rows, its dialog and the cached pages go at once', async () => {
    const { client, fake, update } = openTab(
      { reports: [makeReceived(5, { description: 'Taken away' })] },
      { access: signedIn(MANAGER, 'p1,p2') },
    );
    await typeNote('Half');
    fake.reports.length = 0;
    update({ access: signedIn(MANAGER, 'p2') });
    expect(screen.queryByText('Taken away')).toBeNull();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(await screen.findByText('No open data issue reports')).toBeInTheDocument();
    await waitFor(() =>
      expect(
        JSON.stringify(
          client
            .getQueryCache()
            .getAll()
            .map((q) => q.state.data),
        ),
      ).not.toContain('Taken away'),
    );
    expect(document.body).not.toHaveTextContent('Half');
  });

  it('BUG B5: a project taken away at the API: the next refresh takes its reports off, read or not', async () => {
    const { client, fake } = openTab(
      {
        reports: [
          makeReceived(5, { description: 'Read here' }),
          makeReceived(6, { description: 'Not touched' }),
        ],
      },
      { path: '/notifications/data-issues?status=all' },
    );
    await rows();
    await press('Mark read', row('Read here'));
    await waitFor(() => expect(said()).toBe('Report marked read.'));
    // `/v1/me` is read once, so the page learns it from the list, which is then without this project.
    fake.reports.length = 0;
    await act(() => client.refetchQueries({ queryKey: [...receivedDataIssuesKey] }));
    await waitFor(() => expect(screen.queryByText('Not touched')).toBeNull());
    // Nothing else can explain it: with "Open and resolved" and all reports, every visible report matches.
    expect(screen.queryByText('Read here')).toBeNull();
  });

  it.each(['resolve', 'mark all'] as const)(
    'another person signs in while "%s" is on its way: its answer says and shows nothing to them',
    async (what) => {
      const { fake, update } = openTab({ reports: [makeReceived(5, { description: 'Before' })] });
      let release = () => {};
      const held = new Promise<void>((resolve) => (release = resolve));
      server.use(
        http.patch('*/v1/data-issues/:id', async ({ request, params }) => {
          const answer = await fake.patch(request, String(params['id']));
          await held;
          return answer;
        }),
        http.post('*/v1/data-issues/read', async ({ request }) => {
          const answer = await fake.markRead(request);
          await held;
          return answer;
        }),
      );
      if (what === 'resolve') {
        await typeNote('Private note');
        await press('Mark resolved', screen.getByRole('dialog'));
      } else {
        await rows();
        await press('Mark all read');
        await press('Mark all read', screen.getByRole('alertdialog'));
      }
      await waitFor(() => expect(fake.patched.length + fake.marked.length).toBe(1));
      fake.reports.length = 0;
      update({ access: signedIn(MANAGER, 'all', OTHER_USER) });
      expect(screen.queryByRole('dialog') ?? screen.queryByRole('alertdialog')).toBeNull();
      release();
      expect(await screen.findByText('No open data issue reports')).toBeInTheDocument();
      await new Promise((done) => setTimeout(done, 50));
      expect(said()).toBe('');
      expect(document.body).not.toHaveTextContent(/Private note|Before/);
    },
  );
});
