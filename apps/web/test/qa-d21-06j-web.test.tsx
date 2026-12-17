import { QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { useState } from 'react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AdminSourceSite } from '@nexus/shared';
import { sourceSitesKey } from '../src/api/queries';
import { createQueryClient } from '../src/app/queryClient';
import { AccessProvider, type Access } from '../src/auth';
import { LinkingPage } from '../src/features/admin/linking/LinkingPage';
import { server } from '../src/test/server';
import { sourceSitesFake } from '../src/test/sourceSites';

/**
 * QA of the web part of D21-06j. What the sentences claim is checked against the real API and worker in
 * apps/api/test/qa-d21-06j-sentences-db.test.ts. `it.fails` marks an open finding: the test says what should hold, and
 * turns red when the finding is fixed (then make it a plain `it`).
 */
const ID = (n: number) => `00000000-0000-4000-8000-0000000003${String(n).padStart(2, '0')}`;
const HTML = '<img src=x onerror="window.hacked=1"><b>Yard</b> &amp; Co';

const link = (over: Partial<NonNullable<AdminSourceSite['link']>> = {}) => ({
  projectId: ID(90),
  projectName: 'Marina Tower',
  linkMethod: 'created' as const,
  feedsFields: true,
  retiredAt: null,
  ...over,
});
const site = (n: number, over: Partial<AdminSourceSite> = {}): AdminSourceSite => ({
  id: ID(n),
  sourceSystem: 'datoms',
  externalId: `S-${n}`,
  name: `Yard ${String(n).padStart(2, '0')}`,
  siteTypeId: null,
  siteTypeName: null,
  latitude: null,
  longitude: null,
  firstSeenAt: '2026-12-01T08:00:00.000Z',
  lastSeenAt: '2026-12-14T20:30:00.000Z',
  retiredAt: null,
  link: null,
  assetCount: 0,
  retirable: true,
  ...over,
});

const ADMIN: Access = {
  status: 'signed-in',
  permissions: ['admin.integrations', 'admin.projects.manage'],
  allProjects: true,
  userId: 'user-1',
  scopeKey: 'all',
};

function setup(sites: AdminSourceSite[], query = '') {
  const fake = sourceSitesFake(sites);
  server.use(
    ...fake.handlers,
    http.get('*/v1/admin/link-todo', () => HttpResponse.json({ items: [], nextCursor: null })),
  );
  const client = createQueryClient({ retry: false });
  let change!: (next: Access) => void;
  function App() {
    const [value, set] = useState(ADMIN);
    change = set;
    return (
      <AccessProvider access={value}>
        <LinkingPage />
      </AccessProvider>
    );
  }
  const utils = render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[`/admin/linking?tab=sites${query}`]}>
        <App />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return {
    ...fake,
    ...utils,
    client,
    user: userEvent.setup(),
    changeAccess: (next: Access) => act(() => change(next)),
    refresh: () => act(() => client.invalidateQueries({ queryKey: sourceSitesKey })),
  };
}

const textOf = (node: HTMLElement) => node.textContent.replace(/\s+/g, ' ');
const retireButton = (name: string) =>
  screen.findByRole('button', { name: `Retire this site: ${name}` });
const confirm = (dialog: HTMLElement) =>
  within(dialog).getByRole('button', { name: 'Retire site' });
async function open(view: ReturnType<typeof setup>, name: string) {
  await view.user.click(await retireButton(name));
  return screen.findByRole('alertdialog');
}
const deferred = () => {
  let answer!: (response: Response) => void;
  const promise = new Promise<Response>((resolve) => (answer = resolve));
  return { promise, answer };
};

beforeEach(() => {
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: 1440 >= Number(/min-width:\s*(\d+)px/.exec(query)?.[1] ?? 0),
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
});
afterEach(() => vi.unstubAllGlobals());

describe('never the wrong site', () => {
  it('rows move under an open confirm: the site it names is the one that retires', async () => {
    const view = setup([site(5), site(6), site(7)]);
    const dialog = await open(view, 'Yard 06');
    // Another site comes first, the opened one moves down, and one is gone.
    view.sites.splice(0, 1);
    view.sites.unshift(site(1), site(2));
    await view.refresh();
    expect(await screen.findByText('S-1')).toBeInTheDocument();
    expect(textOf(dialog)).toContain('Retire DATOMS site Yard 06, id S-6.');
    await view.user.click(confirm(dialog));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(view.retires.map((r) => r.id)).toEqual([ID(6)]);
    expect(screen.getByRole('status')).toHaveTextContent('Retired DATOMS site Yard 06.');
  });

  it('the opened site leaves the list under the confirm: still that site, never its neighbour', async () => {
    const view = setup([site(5), site(6), site(7)]);
    const dialog = await open(view, 'Yard 06');
    view.sites.splice(1, 1);
    await view.refresh();
    await waitFor(() => expect(screen.queryByText('S-6', { selector: 'td code' })).toBeNull());
    await view.user.click(confirm(dialog));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('No longer there');
    expect(view.retires.map((r) => r.id)).toEqual([ID(6)]);
    expect(view.sites.every((s) => s.retiredAt === null)).toBe(true);
    await view.user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.getByRole('main')).toHaveFocus());
  });

  it('one site after the other: each confirm is about its own site, the old message is gone', async () => {
    const view = setup([site(1, { link: link() }), site(2)]);
    const first = await open(view, 'Yard 01');
    await view.user.type(within(first).getByLabelText(/^Reason/), 'first reason');
    await view.user.click(confirm(first));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    const second = await open(view, 'Yard 02');
    expect(textOf(second)).not.toContain('Marina Tower');
    expect(screen.queryByText(/Retired DATOMS site/)).toBeNull();
    await view.user.click(confirm(second));
    await waitFor(() => expect(view.retires).toHaveLength(2));
    expect(view.retires).toEqual([
      { id: ID(1), body: { reason: 'first reason' } },
      { id: ID(2), body: {} },
    ]);
  });

  it('a site on the second page: it leaves the list, no row is shown twice', async () => {
    const view = setup(Array.from({ length: 30 }, (_, n) => site(n + 1)));
    await view.user.click(await screen.findByRole('button', { name: 'Load more sites' }));
    const dialog = await open(view, 'Yard 28');
    await view.user.click(confirm(dialog));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(screen.queryByText('S-28')).toBeNull();
    const rows = within(screen.getByRole('table')).getAllByRole('button');
    expect(new Set(rows.map((b) => b.textContent)).size).toBe(29);
    expect(rows).toHaveLength(29);
  });

  it('Enter in the reason sends nothing', async () => {
    const view = setup([site(1)]);
    const dialog = await open(view, 'Yard 01');
    await view.user.type(within(dialog).getByLabelText(/^Reason/), 'typed{Enter}');
    expect(dialog).toBeInTheDocument();
    expect(view.retires).toEqual([]);
  });

  it('the user signs out and the same person comes back while it waits: nothing of the old request is shown', async () => {
    const view = setup([site(1)]);
    const dialog = await open(view, 'Yard 01');
    const late = deferred();
    view.answer.retire = () => late.promise;
    await view.user.click(confirm(dialog));
    await waitFor(() => expect(view.retires).toHaveLength(1));
    view.changeAccess({ ...ADMIN, userId: 'user-2' });
    view.changeAccess(ADMIN);
    expect(screen.queryByRole('alertdialog')).toBeNull();
    late.answer(view.problem(409, 'source_site_not_missing'));
    await waitFor(() => expect(view.client.isMutating()).toBe(0));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(screen.getByRole('status', { hidden: true })).toBeEmptyDOMElement();
  });

  it('the scope changes with the confirm open, nothing sent: it closes and does not come back', async () => {
    const view = setup([site(1)]);
    await open(view, 'Yard 01');
    view.changeAccess({ ...ADMIN, allProjects: false, scopeKey: 'project-9' });
    expect(screen.queryByRole('alertdialog')).toBeNull();
    view.changeAccess(ADMIN);
    expect(await screen.findByText('S-1')).toBeInTheDocument();
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(view.retires).toEqual([]);
  });
});

describe('who gets it, once the rows are there', () => {
  // The filter has an option with the words of the tag, so wait for the row itself and not for "Missing from the list".
  it.each([
    ['a role without all projects', { ...ADMIN, allProjects: false }],
    ['a role without admin.integrations', { ...ADMIN, permissions: ['admin.projects.manage'] }],
  ] as [string, Access][])('%s: the tag, no button', async (_, access) => {
    const view = setup([site(1)]);
    expect(await retireButton('Yard 01')).toBeInTheDocument();
    view.changeAccess(access);
    const row = (await screen.findByText('S-1')).closest('tr')!;
    expect(within(row).getByText('Missing from the list')).toBeInTheDocument();
    expect(within(row).queryByRole('button')).toBeNull();
  });
});

describe('two tabs', () => {
  it('the other tab retired it already: the answer is the retired site, and the list is read again', async () => {
    const view = setup([site(1, { link: link() })]);
    const dialog = await open(view, 'Yard 01');
    view.sites[0]!.retiredAt = '2026-12-15T07:00:00.000Z';
    await view.user.click(confirm(dialog));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(screen.queryByText('S-1')).toBeNull();
    expect(screen.getByRole('status')).toHaveTextContent('Retired DATOMS site Yard 01.');
  });

  it('the answer was lost although the change worked: trying again ends well', async () => {
    const view = setup([site(1)]);
    const dialog = await open(view, 'Yard 01');
    view.answer.retire = () => {
      view.sites[0]!.retiredAt = '2026-12-15T07:00:00.000Z';
      return HttpResponse.error();
    };
    await view.user.click(confirm(dialog));
    const alert = await within(dialog).findByRole('alert');
    expect(alert).toHaveTextContent('may or may not have been retired');
    expect(alert).not.toHaveTextContent('Nothing was retired');
    await waitFor(() => expect(screen.queryByText('S-1', { selector: 'td code' })).toBeNull());
    view.answer.retire = null;
    await view.user.click(confirm(dialog));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(screen.getByRole('status')).toHaveFocus();
  });
});

describe('answers', () => {
  it.each([
    [401, 'Sign-in needed'],
    [429, 'Too many requests'],
    [502, 'may or may not have been retired'],
    [504, 'may or may not have been retired'],
  ])('%i is explained in the dialog', async (status, text) => {
    const view = setup([site(1)]);
    const dialog = await open(view, 'Yard 01');
    view.answer.retire = () => view.problem(status);
    await view.user.click(confirm(dialog));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(text);
  });

  it('an unknown 409 code, also one named like an object key, keeps plain words', async () => {
    const view = setup([site(1)]);
    const dialog = await open(view, 'Yard 01');
    view.answer.retire = () => view.problem(409, 'constructor');
    await view.user.click(confirm(dialog));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('Not accepted');
  });

  it('the role is gone: the whole page is the not-found page, and no dialog is left over it', async () => {
    const view = setup([site(1)]);
    const dialog = await open(view, 'Yard 01');
    view.answer.retire = () => view.problem(403);
    server.use(http.get('*/v1/admin/source-sites', () => view.problem(403)));
    await view.user.click(confirm(dialog));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(await screen.findByRole('heading', { level: 1 })).toHaveTextContent(/not found/i);
    expect(document.body.style.pointerEvents).not.toBe('none');
    await waitFor(() => expect(screen.getByRole('main')).toHaveFocus());
  });

  it('the change worked but the lists cannot be read: the dialog closes, the message and the error are shown', async () => {
    const view = setup([site(1)]);
    const dialog = await open(view, 'Yard 01');
    server.use(http.get('*/v1/admin/source-sites', () => view.problem(500)));
    await view.user.click(confirm(dialog));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(screen.getByText(/Retired DATOMS site/)).toBeInTheDocument();
    expect(screen.getByText('Service problem')).toBeInTheDocument();
  });
});

describe('names are text', () => {
  it('an HTML-like name is shown as it is in the button, the confirm and the message', async () => {
    const view = setup([site(1, { name: HTML, link: link({ projectName: HTML }) })]);
    const button = await screen.findByRole('button', { name: /^Retire this site/ });
    expect(button.textContent).toContain(HTML);
    await view.user.click(button);
    const dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).getAllByText(HTML)).toHaveLength(2);
    expect(dialog.querySelector('img, b')).toBeNull();
    await view.user.click(confirm(dialog));
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(HTML));
    expect(screen.getByRole('status').querySelector('img, b')).toBeNull();
  });
});

describe('open findings', () => {
  it.fails(
    'F1: a link made by an admin never claims that Nexus did not create the project from this site',
    async () => {
      // True after "unlink, restore, link again", the way back this confirm describes: the link is `admin` then.
      const view = setup([site(1, { link: link({ linkMethod: 'admin' }) })]);
      expect(textOf(await open(view, 'Yard 01'))).not.toContain('did not create it from this site');
    },
  );

  it.fails(
    'F2: an admin linked the site meanwhile and the list was read again: the confirm says so',
    async () => {
      const view = setup([site(1)]);
      const dialog = await open(view, 'Yard 01');
      expect(textOf(dialog)).toContain('It is not linked to a project, so no project changes.');
      view.sites[0]!.link = link({ linkMethod: 'admin' });
      await view.refresh();
      await waitFor(() =>
        expect(screen.getByRole('table', { hidden: true })).toHaveTextContent('Marina'),
      );
      expect(textOf(dialog)).not.toContain('It is not linked to a project');
    },
  );

  it.fails(
    'F3: with the network down, the message does not say that the list was refreshed',
    async () => {
      const view = setup([site(1)]);
      const dialog = await open(view, 'Yard 01');
      view.answer.retire = () => HttpResponse.error();
      server.use(http.get('*/v1/admin/source-sites', () => HttpResponse.error()));
      await view.user.click(confirm(dialog));
      const alert = await within(dialog).findByRole('alert');
      await waitFor(() => expect(view.client.isFetching()).toBe(0));
      expect(alert).not.toHaveTextContent('The list was refreshed');
    },
  );
});
