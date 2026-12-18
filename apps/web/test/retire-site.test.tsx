import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import axe from 'axe-core';
import { http, HttpResponse } from 'msw';
import { useState } from 'react';
import { MemoryRouter, useLocation } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AdminSourceSite } from '@nexus/shared';
import {
  adminProjectsKey,
  integrationKey,
  linkTodoKey,
  projectsQueryKey,
  sourceSitesKey,
} from '../src/api/queries';
import { AccessProvider, type Access } from '../src/auth';
import { LinkingPage } from '../src/features/admin/linking/LinkingPage';
import { server } from '../src/test/server';
import { sourceSitesFake } from '../src/test/sourceSites';

/** D21-06j, web part: "Retire this site" on the DATOMS sites tab. */
const ID = (n: number) => `00000000-0000-4000-8000-0000000002${String(n).padStart(2, '0')}`;
const RTL = 'مشروع واحة الخليج';
const LONG = `DG_SET_0001_${'PRIMARY_'.repeat(20)}END`;
const NEW_ID = 'If DATOMS gave this site a new id, link the new id to the project afterwards.';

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
  name: `Yard ${n}`,
  siteTypeId: null,
  siteTypeName: null,
  latitude: null,
  longitude: null,
  firstSeenAt: '2026-12-01T08:00:00.000Z',
  lastSeenAt: '2026-12-14T20:30:00.000Z',
  retiredAt: null,
  link: null,
  assetCount: 0,
  retirable: false,
  ...over,
});
const MISSING = site(1, { name: 'Old Yard', retirable: true, link: link() });
const LISTED = site(2, { name: 'New Yard' });

const ADMIN: Access = {
  status: 'signed-in',
  permissions: ['admin.integrations', 'admin.projects.manage'],
  allProjects: true,
  userId: 'user-1',
  scopeKey: 'all',
};

function setWidth(width: number) {
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: width >= Number(/min-width:\s*(\d+)px/.exec(query)?.[1] ?? 0),
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
}

/** Queries of the other screens, open at the same time: they must be read again after the change. */
const others = { projects: 0, adminProjects: 0, todos: 0, health: 0 };
function Others() {
  const read = (key: readonly unknown[], name: keyof typeof others) => ({
    queryKey: [...key, 'elsewhere'],
    queryFn: () => ++others[name],
  });
  useQuery(read(projectsQueryKey, 'projects'));
  useQuery(read(adminProjectsKey, 'adminProjects'));
  useQuery(read(linkTodoKey, 'todos'));
  useQuery(read(integrationKey, 'health'));
  return null;
}

function Url() {
  const { pathname, search } = useLocation();
  return <span data-testid="url">{pathname + search}</span>;
}
const url = () => screen.getByTestId('url').textContent;

function setup(
  sites: AdminSourceSite[],
  { access = ADMIN, query = '' }: { access?: Access; query?: string } = {},
) {
  const fake = sourceSitesFake(sites);
  server.use(
    ...fake.handlers,
    http.get('*/v1/admin/link-todo', () => HttpResponse.json({ items: [], nextCursor: null })),
  );
  Object.assign(others, { projects: 0, adminProjects: 0, todos: 0, health: 0 });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  let change!: (next: Access) => void;
  function App() {
    const [value, set] = useState(access);
    change = set;
    return (
      <AccessProvider access={value}>
        <LinkingPage />
        <Url />
        <Others />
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
  };
}

const block = async (width: number, externalId: string) =>
  (await screen.findByText(externalId)).closest(width >= 1280 ? 'tr' : 'article') as HTMLElement;
const retireButton = (name = 'Old Yard') =>
  screen.findByRole('button', { name: `Retire this site: ${name}` });
const confirmButton = (dialog: HTMLElement) =>
  within(dialog).getByRole('button', { name: /Retire site|Working/ });
const textOf = (node: HTMLElement) => node.textContent.replace(/\s+/g, ' ');
const violations = async (node: HTMLElement) =>
  (await axe.run(node, { rules: { 'color-contrast': { enabled: false } } })).violations.map(
    (v) => v.id,
  );
const deferred = () => {
  let answer!: (response: Response) => void;
  const promise = new Promise<Response>((resolve) => (answer = resolve));
  return { promise, answer };
};

async function openDialog(sites: AdminSourceSite[], name?: string) {
  const view = setup(sites);
  await view.user.click(await retireButton(name));
  return { ...view, dialog: await screen.findByRole('alertdialog') };
}

beforeEach(() => setWidth(1440));
afterEach(() => vi.unstubAllGlobals());

describe.each([390, 1440])('the action at %i px', (width) => {
  beforeEach(() => setWidth(width));

  it('only where the API says the site is retirable', async () => {
    setup(
      [
        MISSING,
        LISTED,
        site(3, { retiredAt: '2026-12-10T08:00:00.000Z' }),
        // An older API does not send the field: no action then.
        { ...site(4), retirable: undefined },
      ],
      { query: '&status=all' },
    );
    const missing = await block(width, 'S-1');
    expect(within(missing).getByText('Missing from the list')).toBeInTheDocument();
    expect(within(missing).queryByText('Listed')).toBeNull();
    expect(
      within(missing).getByRole('button', { name: 'Retire this site: Old Yard' }),
    ).toBeInTheDocument();
    for (const id of ['S-2', 'S-3', 'S-4']) {
      expect(within(await block(width, id)).queryByRole('button')).toBeNull();
    }
    expect(within(await block(width, 'S-2')).getByText('Listed')).toBeInTheDocument();
  });

  it('retires: sends the reason, says so, moves the focus there and reads everything again', async () => {
    const { user, retires } = setup([MISSING, LISTED]);
    await user.click(await retireButton());
    const dialog = await screen.findByRole('alertdialog', { name: 'Retire this site?' });
    // The safe choice has the focus.
    expect(within(dialog).getByRole('button', { name: 'Cancel' })).toHaveFocus();
    await user.type(within(dialog).getByLabelText(/^Reason \(optional/), '  id replaced  ');
    await user.click(confirmButton(dialog));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(retires).toEqual([
      { id: ID(1), body: { expectedProjectId: ID(90), reason: 'id replaced' } },
    ]);
    const notice = screen.getByRole('status');
    expect(textOf(notice)).toBe(
      'Retired DATOMS site Old Yard. Nothing was deleted, and this did not change its project.',
    );
    expect(notice).toHaveFocus();
    // The default list holds active sites only, so the row has left it.
    expect(screen.queryByText('S-1')).toBeNull();
    expect(screen.getByText('S-2')).toBeInTheDocument();
    expect(others).toEqual({ projects: 2, adminProjects: 2, todos: 2, health: 2 });
  });

  it('has no axe violations, closed and open, with long and right-to-left names', async () => {
    const { container, user } = setup([
      { ...MISSING, name: RTL, link: link({ projectName: LONG }) },
      site(5, { name: LONG, retirable: true }),
    ]);
    const button = await retireButton(RTL);
    expect(within(button).getByText(RTL).tagName).toBe('BDI');
    expect(await violations(container)).toEqual([]);
    await user.click(button);
    const dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).getByText(RTL).tagName).toBe('BDI');
    expect(within(dialog).getByText(LONG).tagName).toBe('BDI');
    expect(dialog.className).toContain('[overflow-wrap:anywhere]');
    expect(await violations(dialog)).toEqual([]);
  });
});

describe.each([390, 1440])('the filter "Missing from the list" at %i px', (width) => {
  beforeEach(() => setWidth(width));
  const filter = () => screen.getByLabelText('In the DATOMS list');

  it('asks the API for status=missing, keeps it in the URL, and drops it for the default', async () => {
    const { user, lists } = setup([MISSING, LISTED]);
    await screen.findByText('S-2');
    expect(
      within(filter())
        .getAllByRole('option')
        .map((o) => o.textContent),
    ).toEqual(['Active (not retired)', 'Missing from the list', 'No longer listed', 'All']);
    await user.selectOptions(filter(), 'Missing from the list');
    await waitFor(() => expect(screen.queryByText('S-2')).toBeNull());
    expect(await screen.findByText('S-1')).toBeInTheDocument();
    expect(lists.at(-1)!.get('status')).toBe('missing');
    expect(url()).toBe('/admin/linking?tab=sites&status=missing');
    await user.selectOptions(filter(), 'active');
    expect(url()).toBe('/admin/linking?tab=sites');
  });

  it('opened by its link; after the last one is retired it says that none is missing', async () => {
    const { user, lists, container } = setup([MISSING, LISTED], { query: '&status=missing' });
    await user.click(await retireButton());
    expect(filter()).toHaveValue('missing');
    expect(lists.every((l) => ['missing', 'all'].includes(l.get('status')!))).toBe(true);
    await user.click(confirmButton(await screen.findByRole('alertdialog')));
    expect(await screen.findByText('No missing sites')).toBeInTheDocument();
    expect(container).toHaveTextContent('None is missing now, or Nexus read no complete list');
    expect(screen.queryByText('No DATOMS sites')).toBeNull();
    await waitFor(() => expect(screen.getByRole('status')).toHaveFocus());
    expect(await violations(container)).toEqual([]);
  });

  it('with another filter that leaves nothing, the filters are named instead', async () => {
    setup([MISSING], { query: '&status=missing&q=nothing' });
    expect(await screen.findByText('No sites match')).toBeInTheDocument();
    expect(screen.queryByText('No missing sites')).toBeNull();
  });
});

describe('who gets it', () => {
  it.each([
    ['a role without all projects', { ...ADMIN, allProjects: false }],
    ['a role without admin.integrations', { ...ADMIN, permissions: ['admin.projects.manage'] }],
  ] as [string, Access][])('%s is not offered it', async (_, access) => {
    setup([MISSING], { access });
    // The row itself: the filter has an option with the words of the tag, before any row is there.
    const row = await block(1440, 'S-1');
    expect(within(row).getByText('Missing from the list')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Retire/ })).toBeNull();
  });
});

describe('the confirm', () => {
  it('a project Nexus created from the site: every consequence, in this order', async () => {
    const { dialog } = await openDialog([MISSING]);
    expect(textOf(dialog)).toBe(
      'Retire this site?' +
        'Retire DATOMS site Old Yard, id S-1. DATOMS no longer lists it: it was missing from the last complete site lists. Last listed 15 Dec 2026, 00:30:00 (Dubai).' +
        'Its link to project Marina Tower is retired now, together with the site. The project itself does not change now. At a catalogue run at least 24 hours later, Nexus retires it on its own if it is still active, so it leaves the map and the lists. Nexus does not retire it while another site, or equipment that is not from this site, still keeps it.' +
        'No history is deleted: the site, its link, the equipment and all past readings are kept.' +
        'If DATOMS lists the site again, the next catalogue run brings the site back. Its link comes back too, but only while the project has not retired. A retired project does not come back on its own: unlink the site, restore the project, then link the site again, in Admin, Projects.' +
        NEW_ID +
        'Other missing sites: once this one is retired, the next catalogue run may retire them on its own, and their projects can follow at least 24 hours later.' +
        'Reason (optional)Kept in the audit log with this change. If the site is already retired by then, nothing changes and the reason is not kept.' +
        'CancelRetire site',
    );
  });

  it.each(['admin', 'auto_name'] as const)(
    'a project linked by %s is not said to retire because of this site',
    async (linkMethod) => {
      const { dialog } = await openDialog([{ ...MISSING, link: link({ linkMethod }) }]);
      expect(textOf(dialog)).toContain(
        'The project itself does not change now. Nexus does not retire it because of this site: an administrator or a name match linked them. Nexus can retire it later only if it created it from another site that DATOMS no longer lists either.',
      );
      // It may be retired already, and Nexus may have created it from this very site (B1, B4).
      expect(textOf(dialog)).not.toMatch(/It stays|did not create/);
      expect(textOf(dialog)).not.toContain('At a catalogue run at least 24 hours later');
      expect(textOf(dialog)).toContain(NEW_ID);
    },
  );

  it('a link that is already retired says when, and does not claim the project is active', async () => {
    const { dialog } = await openDialog([
      { ...MISSING, link: link({ retiredAt: '2026-12-10T20:30:00.000Z' }) },
    ]);
    expect(textOf(dialog)).toContain(
      'Its link to project Marina Tower was already retired 11 Dec 2026, 00:30:00 (Dubai). The project itself does not change now.',
    );
    expect(textOf(dialog)).toContain('retires it on its own if it is still active, so');
    expect(textOf(dialog)).toContain(NEW_ID);
  });

  it('a site without a link or a name: no project is named, and the id stands for the name', async () => {
    const { dialog, user } = await openDialog([{ ...MISSING, name: null, link: null }], 'S-1');
    expect(textOf(dialog)).toContain('Retire the DATOMS site without a name, id S-1.');
    expect(textOf(dialog)).toContain('It is not linked to a project, so no project changes now.');
    expect(textOf(dialog)).not.toContain('Its link comes back too');
    expect(textOf(dialog)).toContain(
      'No history is deleted: the site, the equipment and all past readings are kept.',
    );
    // "The project" of Q261 would be no project here.
    expect(textOf(dialog)).not.toContain('new id');
    await user.click(confirmButton(dialog));
    await waitFor(() =>
      expect(textOf(screen.getByRole('status'))).toBe(
        'Retired DATOMS site S-1. Nothing was deleted.',
      ),
    );
  });

  it('keyboard: Enter opens it, Escape closes it without a request, and the focus returns', async () => {
    const { user, retires } = setup([MISSING]);
    const button = await retireButton();
    button.focus();
    await user.keyboard('{Enter}');
    await screen.findByRole('alertdialog');
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(button).toHaveFocus();
    expect(retires).toEqual([]);
  });

  it('an empty reason is not sent; the next dialog starts without the old reason', async () => {
    const { user, retires } = setup([MISSING]);
    await user.click(await retireButton());
    await user.type(screen.getByLabelText(/^Reason/), 'not sent');
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    await user.click(await retireButton());
    expect(screen.getByLabelText(/^Reason/)).toHaveValue('');
    await user.type(screen.getByLabelText(/^Reason/), '   ');
    await user.click(confirmButton(screen.getByRole('alertdialog')));
    await waitFor(() =>
      expect(retires).toEqual([{ id: ID(1), body: { expectedProjectId: ID(90) } }]),
    );
  });

  it('two quick clicks send one request, and it cannot be closed while it waits', async () => {
    const { dialog, user, retires, answer, sites } = await openDialog([MISSING]);
    const late = deferred();
    answer.retire = () => late.promise;
    const button = confirmButton(dialog);
    // Both before React renders again.
    act(() => {
      button.click();
      button.click();
    });
    await waitFor(() => expect(button).toHaveTextContent('Working…'));
    expect(button).toHaveAttribute('aria-disabled', 'true');
    await user.keyboard('{Escape}');
    expect(screen.getByRole('alertdialog')).toBeInTheDocument();
    sites[0]!.retiredAt = '2026-12-15T09:00:00.000Z';
    late.answer(HttpResponse.json(sites[0]));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(retires).toHaveLength(1);
  });
});

describe('refused', () => {
  it('listed again (409): says so, reads the list again, and the action is gone', async () => {
    const { dialog, user, sites } = await openDialog([MISSING]);
    Object.assign(sites[0]!, { retirable: false, lastSeenAt: '2026-12-15T08:00:00.000Z' });
    await user.click(confirmButton(dialog));
    const alert = await within(dialog).findByRole('alert');
    expect(textOf(alert)).toBe(
      'Not missing from DATOMS nowDATOMS lists this site again, or it has not been missing for long enough, or no complete site list was read in the last 24 hours. Nothing was retired.',
    );
    await waitFor(() => expect(screen.getByText('Listed')).toBeInTheDocument());
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('button', { name: /Retire this site/ })).toBeNull();
    // Its button is gone, so the focus goes to the page, never to <body>.
    await waitFor(() => expect(screen.getByRole('main')).toHaveFocus());
    expect(screen.getByRole('status', { hidden: true })).toBeEmptyDOMElement();
  });

  it.each([
    [409, 'data_busy', 'Nexus was busy', 'so nothing was done. Try again.'],
    [404, undefined, 'No longer there', 'The site was not found, so nothing was retired.'],
    [403, undefined, 'Not allowed', 'needs an admin role that covers all projects'],
    [422, undefined, 'Not accepted', 'Nexus did not accept the reason.'],
    [500, undefined, 'Service problem', 'may or may not have been retired'],
    ['network', undefined, 'Cannot reach the service', 'may or may not have been retired'],
  ] as const)('%s %s: the reason stays in the dialog and it can be tried again', async (...row) => {
    const [status, code, title, message] = row;
    const { dialog, user, answer, problem, retires } = await openDialog([MISSING]);
    await user.type(within(dialog).getByLabelText(/^Reason/), 'typed');
    answer.retire = () => (status === 'network' ? HttpResponse.error() : problem(status, code));
    await user.click(confirmButton(dialog));
    const alert = await within(dialog).findByRole('alert');
    expect(alert).toHaveTextContent(title);
    expect(alert).toHaveTextContent(message);
    expect(alert.textContent.includes('RAW DETAIL')).toBe(status === 422);
    // The read after a refusal can fail too.
    expect(alert).not.toHaveTextContent('refreshed');
    await waitFor(() => expect(confirmButton(dialog)).toHaveFocus());
    expect(within(dialog).getByLabelText(/^Reason/)).toHaveValue('typed');
    answer.retire = null;
    await user.click(confirmButton(dialog));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(screen.getByRole('status')).toHaveTextContent('Retired DATOMS site Old Yard.');
    expect(retires).toHaveLength(2);
  });

  it('a refusal is gone when the dialog is opened again', async () => {
    const { dialog, user, answer, problem } = await openDialog([MISSING]);
    answer.retire = () => problem(409, 'data_busy');
    await user.click(confirmButton(dialog));
    await within(dialog).findByRole('alert');
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await user.click(await retireButton());
    expect(within(await screen.findByRole('alertdialog')).queryByRole('alert')).toBeNull();
  });
});

describe('the link is not the one that was shown (Q330)', () => {
  const CHANGED =
    'The link of this site changedIts link to a project is not the one this dialog showed. Nothing was retired. Close this dialog and choose “Retire this site” again to read what happens now.';
  const OTHER = link({ projectId: ID(91), projectName: 'Creek Depot', linkMethod: 'admin' });
  const name = 'Retire DATOMS site Old Yard, id S-1.';

  it.each([
    ['linked meanwhile', null, OTHER],
    ['linked to another project', link(), OTHER],
    ['unlinked meanwhile', link(), null],
    ['a retired link, then another', link({ retiredAt: '2026-12-10T20:30:00.000Z' }), OTHER],
  ])(
    '%s (409): the old words go, nothing more is sent, the next dialog is right',
    async (...row) => {
      const [, before, after] = row;
      const { dialog, user, sites, retires, lists } = await openDialog([
        { ...MISSING, link: before },
      ]);
      sites[0]!.link = after;
      const read = lists.length;
      await user.click(confirmButton(dialog));
      expect(textOf(await within(dialog).findByRole('alert'))).toBe(CHANGED);
      await waitFor(() => expect(lists.length).toBeGreaterThan(read));
      await waitFor(() =>
        expect(textOf(dialog)).toBe(`Retire this site?${name}${CHANGED}CancelRetire site`),
      );
      const button = confirmButton(dialog);
      expect(button).toHaveFocus();
      expect(button).toHaveAttribute('aria-disabled', 'true');
      await user.click(button);
      await user.keyboard('{Enter} ');
      expect(retires).toEqual([
        { id: ID(1), body: { expectedProjectId: before?.projectId ?? null } },
      ]);
      expect(await violations(dialog)).toEqual([]);

      await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
      await user.click(await retireButton());
      const again = await screen.findByRole('alertdialog');
      expect(within(again).queryByRole('alert')).toBeNull();
      expect(textOf(again)).toContain(
        after ? 'Its link to project Creek Depot is retired now' : 'It is not linked to a project',
      );
      await user.click(confirmButton(again));
      await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
      expect(retires.at(-1)!.body).toEqual({ expectedProjectId: after?.projectId ?? null });
      expect(sites[0]!.retiredAt).not.toBeNull();
    },
  );

  it('the list is read again with the dialog open: it says so at once and sends nothing', async () => {
    const { dialog, user, sites, retires, client } = await openDialog([MISSING]);
    // The same project, linked by an administrator now: another outcome, so other words.
    sites[0]!.link = link({ linkMethod: 'admin' });
    await act(() => client.invalidateQueries({ queryKey: sourceSitesKey }));
    const alert = await within(dialog).findByRole('alert');
    expect(textOf(alert)).toBe(CHANGED.replace('Nothing was retired. ', ''));
    expect(textOf(dialog)).not.toContain('Nexus retires it on its own');
    await user.click(confirmButton(dialog));
    expect(retires).toEqual([]);
  });

  it('an answer that was lost, then another link in the list: both are said', async () => {
    const { dialog, user, sites, answer, retires } = await openDialog([MISSING]);
    answer.retire = () => {
      sites[0]!.link = OTHER;
      return HttpResponse.error();
    };
    await user.click(confirmButton(dialog));
    await waitFor(() => expect(within(dialog).getAllByRole('alert')).toHaveLength(2));
    expect(dialog).toHaveTextContent('may or may not have been retired');
    expect(dialog).not.toHaveTextContent('Nothing was retired');
    await user.click(confirmButton(dialog));
    expect(retires).toHaveLength(1);
  });

  it('the list is read again and only the site itself is newer, or retired: no such message', async () => {
    const { dialog, sites, client } = await openDialog([MISSING]);
    for (const change of [
      { lastSeenAt: '2026-12-14T21:30:00.000Z' },
      {
        retiredAt: '2026-12-15T07:00:00.000Z',
        link: link({ retiredAt: '2026-12-15T07:00:00.000Z' }),
      },
    ]) {
      Object.assign(sites[0]!, change);
      await act(() => client.invalidateQueries({ queryKey: sourceSitesKey }));
      expect(within(dialog).queryByRole('alert')).toBeNull();
    }
  });
});

describe('the user or the access changes while it waits', () => {
  it.each([
    ['another user', { ...ADMIN, userId: 'user-2' }],
    ['another scope', { ...ADMIN, allProjects: false, scopeKey: 'project-9' }],
  ] as [string, Access][])('%s: no dialog, no message and no answer stay', async (_, next) => {
    const { dialog, user, answer, client, changeAccess, sites } = await openDialog([MISSING]);
    const late = deferred();
    answer.retire = () => late.promise;
    await user.click(confirmButton(dialog));
    changeAccess(next);
    expect(screen.queryByRole('alertdialog')).toBeNull();
    const secret = 'SECRET LATE ANSWER';
    late.answer(HttpResponse.json({ ...sites[0], name: secret }));
    await waitFor(() => expect(client.isMutating()).toBe(0));
    expect(screen.getByRole('status', { hidden: true })).toBeEmptyDOMElement();
    expect(screen.queryByRole('alertdialog')).toBeNull();
    const kept = JSON.stringify([
      client
        .getMutationCache()
        .getAll()
        .map((m) => m.state.data),
      client
        .getQueryCache()
        .getAll()
        .map((q) => q.state.data),
    ]);
    expect(kept).not.toContain(secret);
    // The lists are read again rather than patched with the answer.
    expect(client.getQueryCache().findAll({ queryKey: sourceSitesKey }).length).toBeGreaterThan(0);
  });
});
