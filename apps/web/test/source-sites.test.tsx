import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import axe from 'axe-core';
import { http, HttpResponse } from 'msw';
import { MemoryRouter, useLocation } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AdminLinkTodo, AdminSourceSite } from '@nexus/shared';
import { AccessProvider } from '../src/auth';
import { LinkingPage } from '../src/features/admin/linking/LinkingPage';
import { projectsHandler } from '../src/test/handlers';
import { SAMPLE_PROJECTS } from '../src/test/sampleProjects';
import { server } from '../src/test/server';

/** D21-06h: the "DATOMS sites" tab of the linking screen, and the site fields and new reasons of the to-do items. */
const NOW = '2026-12-15T09:00:00.000Z';
const PROJECT = SAMPLE_PROJECTS[0]!;
const ID = (n: number) => `00000000-0000-4000-8000-0000000001${String(n).padStart(2, '0')}`;
const LONG = `DG_SET_0001_${'PRIMARY_'.repeat(20)}END`;
const RTL = 'مشروع واحة الخليج';

const site = (over: Partial<AdminSourceSite> & { id: string }): AdminSourceSite => ({
  sourceSystem: 'datoms',
  externalId: `site-${over.id.slice(-2)}`,
  name: null,
  siteTypeId: null,
  siteTypeName: null,
  latitude: null,
  longitude: null,
  firstSeenAt: '2026-12-01T08:00:00.000Z',
  lastSeenAt: '2026-12-15T20:30:00.000Z',
  retiredAt: null,
  link: null,
  assetCount: 0,
  ...over,
});

const ALPHA = site({
  id: ID(1),
  externalId: '4127',
  name: 'Alpha Plant',
  siteTypeId: '12',
  siteTypeName: 'Water Treatment Plant',
  latitude: 18.520431,
  longitude: 73.8567,
  link: {
    projectId: PROJECT.id,
    projectName: PROJECT.name,
    linkMethod: 'created',
    feedsFields: true,
    retiredAt: null,
  },
  assetCount: 3,
});
const BARE = site({ id: ID(2), externalId: '1270' });
const GONE = site({
  id: ID(3),
  externalId: 'old-9',
  name: 'Old Yard',
  retiredAt: '2026-12-10T20:30:00.000Z',
  link: {
    projectId: PROJECT.id,
    projectName: null,
    linkMethod: 'auto_name',
    feedsFields: false,
    retiredAt: '2026-12-10T20:30:00.000Z',
  },
});

const todo = (over: Partial<AdminLinkTodo> & { id: string }): AdminLinkTodo => ({
  sourceSystem: 'datoms',
  entityType: 'site',
  externalId: `todo-${over.id.slice(-2)}`,
  reason: 'site_not_linked',
  name: null,
  suggestedProjectId: null,
  suggestedProjectName: null,
  candidateProjectIds: [],
  status: 'open',
  resolvedBy: null,
  resolvedAt: null,
  createdAt: '2026-12-14T08:00:00.000Z',
  ...over,
});

const problem = (status: number, detail: string) =>
  HttpResponse.json(
    { type: 'about:blank', title: 'Problem', status, detail },
    { status, headers: { 'Content-Type': 'application/problem+json' } },
  );

function mock(sites: AdminSourceSite[], todos: AdminLinkTodo[] = []) {
  const calls: URLSearchParams[] = [];
  server.use(
    http.get('*/v1/admin/source-sites', ({ request }) => {
      const query = new URL(request.url).searchParams;
      calls.push(query);
      const status = query.get('status') ?? 'active';
      const linked = query.get('linked');
      const q = query.get('q')?.toLowerCase();
      const from = Number(query.get('cursor') ?? 0);
      const limit = Number(query.get('limit') ?? 50);
      const all = sites.filter(
        (s) =>
          (status === 'all' || (status === 'retired') === (s.retiredAt !== null)) &&
          (!linked || (linked === 'true') === (s.link !== null)) &&
          (!q || `${s.externalId} ${s.name ?? ''}`.toLowerCase().includes(q)),
      );
      return HttpResponse.json({
        items: all.slice(from, from + limit),
        nextCursor: from + limit < all.length ? String(from + limit) : null,
      });
    }),
    http.get('*/v1/admin/link-todo', () => HttpResponse.json({ items: todos, nextCursor: null })),
    projectsHandler(),
  );
  return calls;
}

function setWidth(width: number) {
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: width >= Number(/min-width:\s*(\d+)px/.exec(query)?.[1] ?? 0),
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
}

function Url() {
  const { pathname, search } = useLocation();
  return <output data-testid="url">{pathname + search}</output>;
}
const url = () => screen.getByTestId('url').textContent;

function setup(path = '/admin/linking?tab=sites') {
  const utils = render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <AccessProvider
        access={{ status: 'signed-in', permissions: ['portfolio.read'], allProjects: true }}
      >
        <MemoryRouter initialEntries={[path]}>
          <LinkingPage />
          <Url />
        </MemoryRouter>
      </AccessProvider>
    </QueryClientProvider>,
  );
  return { user: userEvent.setup(), ...utils };
}

const violations = async (node: HTMLElement) =>
  (await axe.run(node, { rules: { 'color-contrast': { enabled: false } } })).violations.map(
    (v) => v.id,
  );

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date(NOW) });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** The block of one site: a table row on desktop, a card on a phone. */
const siteBlock = async (width: number, externalId: string) =>
  (await screen.findByText(externalId)).closest(width >= 1280 ? 'tr' : 'article') as HTMLElement;

describe.each([390, 1440])('DATOMS sites tab at %i px', (width) => {
  beforeEach(() => setWidth(width));

  it('shows every field as the API sent it, in Dubai time, with the project as a link', async () => {
    mock([ALPHA, BARE]);
    setup();
    const alpha = await siteBlock(width, '4127');
    expect(alpha).toHaveTextContent('Alpha Plant');
    expect(alpha).toHaveTextContent('Water Treatment Plant');
    // The position as given: not rounded, no digits added.
    expect(alpha).toHaveTextContent('Latitude 18.520431, longitude 73.8567');
    expect(alpha).not.toHaveTextContent('73.85670');
    expect(alpha).toHaveTextContent('Last 16 Dec 2026, 00:30:00 (Dubai)');
    expect(alpha).toHaveTextContent('First 01 Dec 2026, 12:00:00 (Dubai)');
    expect(within(alpha).getByRole('link', { name: PROJECT.name })).toHaveAttribute(
      'href',
      `/projects/${PROJECT.id}`,
    );
    expect(alpha).toHaveTextContent('Nexus created the project from this site');
    expect(within(alpha).getByText('Listed')).toBeInTheDocument();
    expect(within(alpha).getByText('3')).toBeInTheDocument();
    expect(screen.getAllByText('Assets reporting this site')[0]).toBeInTheDocument();
    expect(screen.queryAllByRole('table')).toHaveLength(width >= 1280 ? 1 : 0);
  });

  it('a site with nothing but an id: "—" for the name, type and position, and a real 0', async () => {
    mock([BARE]);
    setup();
    const bare = await siteBlock(width, '1270');
    for (const why of [
      'The source gave no name',
      'The source gave no site type',
      'The source gave no position',
    ]) {
      expect(within(bare).getByText(why).previousElementSibling).toHaveTextContent('—');
    }
    expect(bare).toHaveTextContent('Not linked');
    expect(within(bare).getByText('0')).toBeInTheDocument();
    expect(bare).not.toHaveTextContent('Latitude');
    expect(within(bare).queryByRole('link')).toBeNull();
  });

  it('a position of 0, 0 is a position', async () => {
    mock([{ ...BARE, latitude: 0, longitude: 0 }]);
    setup();
    expect(await siteBlock(width, '1270')).toHaveTextContent('Latitude 0, longitude 0');
  });

  it('a retired site says so with its time, and so does its link', async () => {
    mock([GONE]);
    setup('/admin/linking?tab=sites&status=retired');
    const gone = await siteBlock(width, 'old-9');
    expect(within(gone).getByText('No longer listed')).toBeInTheDocument();
    expect(gone).toHaveTextContent('Retired in Nexus 11 Dec 2026, 00:30:00 (Dubai)');
    expect(gone).toHaveTextContent('Link retired 11 Dec 2026, 00:30:00 (Dubai)');
    // The API sent no project name: none is made up.
    expect(within(gone).getByRole('link', { name: 'Unnamed project' })).toBeInTheDocument();
  });

  it('long and right-to-left names are isolated and may wrap', async () => {
    mock([
      { ...BARE, name: LONG },
      { ...ALPHA, name: RTL, siteTypeName: RTL },
    ]);
    setup();
    const long = await screen.findByText(LONG);
    expect(long.tagName).toBe('BDI');
    expect(long.closest('.\\[overflow-wrap\\:anywhere\\]')).not.toBeNull();
    const rtl = screen.getAllByText(RTL);
    expect(rtl).toHaveLength(2);
    expect(rtl.every((el) => el.tagName === 'BDI')).toBe(true);
  });

  it('filters go to the API and to the URL', async () => {
    const calls = mock([ALPHA, BARE, GONE]);
    const { user } = setup();
    await screen.findByText('4127');
    expect(screen.queryByText('old-9')).toBeNull();
    await user.selectOptions(screen.getByLabelText('Project'), 'false');
    await waitFor(() => expect(screen.queryByText('4127')).toBeNull());
    expect(await screen.findByText('1270')).toBeInTheDocument();
    expect(calls.at(-1)!.get('linked')).toBe('false');
    await user.selectOptions(screen.getByLabelText('Project'), '');
    await user.selectOptions(screen.getByLabelText('In the DATOMS list'), 'all');
    await screen.findByText('old-9');
    await user.type(screen.getByLabelText('Search id or name'), ' yard ');
    await waitFor(() => expect(calls.at(-1)!.get('q')).toBe('yard'));
    expect(url()).toBe('/admin/linking?tab=sites&status=all&q=yard');
    await waitFor(() => expect(screen.queryByText('1270')).toBeNull());
    await user.clear(screen.getByLabelText('Search id or name'));
    await user.type(screen.getByLabelText('Search id or name'), 'nothing like it');
    expect(await screen.findByText('No sites match')).toBeInTheDocument();
  });

  it('two filters changed at once, and the text typed before them, are all kept', async () => {
    const calls = mock([ALPHA, BARE, GONE]);
    setup();
    await screen.findByText('4127');
    act(() => {
      fireEvent.change(screen.getByLabelText('Search id or name'), { target: { value: 'yard' } });
      fireEvent.change(screen.getByLabelText('In the DATOMS list'), { target: { value: 'all' } });
      fireEvent.change(screen.getByLabelText('Project'), { target: { value: 'false' } });
    });
    expect(url()).toBe('/admin/linking?tab=sites&status=all&linked=false');
    await waitFor(() => expect(calls.at(-1)!.get('q')).toBe('yard'));
    expect(url()).toBe('/admin/linking?tab=sites&status=all&linked=false&q=yard');
  });

  it('"Load more sites" hands the focus to the first new site', async () => {
    mock(
      Array.from({ length: 30 }, (_, n) =>
        site({ id: ID(n + 1), externalId: `S-${n + 1}`, name: `Site ${n + 1}` }),
      ),
    );
    const { user } = setup();
    await user.click(await screen.findByRole('button', { name: 'Load more sites' }));
    await waitFor(() => expect(screen.getByText('S-26').closest('tr, li')).toHaveFocus());
  });

  it('an unknown filter value in the URL falls back to the default', async () => {
    const calls = mock([ALPHA]);
    setup('/admin/linking?tab=sites&status=open&linked=maybe');
    await screen.findByText('4127');
    const list = calls.find((c) => c.get('limit') === '25')!;
    expect(list.get('status')).toBe('active');
    expect(list.has('linked')).toBe(false);
  });

  it('pages with "Load more sites"; a failed page keeps the rows and can be tried again', async () => {
    const many = Array.from({ length: 30 }, (_, n) =>
      site({ id: ID(n + 1), externalId: `S-${n + 1}`, name: `Site ${n + 1}` }),
    );
    mock(many);
    const { user } = setup();
    await screen.findByText('S-25');
    expect(screen.getByText(/25 sites shown, by name, more available/)).toBeInTheDocument();
    expect(screen.queryByText('S-26')).toBeNull();
    server.use(http.get('*/v1/admin/source-sites', () => problem(500, 'boom'), { once: true }));
    await user.click(screen.getByRole('button', { name: 'Load more sites' }));
    const retry = await screen.findByRole('button', { name: 'Try again' });
    expect(screen.getByText('S-1')).toBeInTheDocument();
    await user.click(retry);
    expect(await screen.findByText('S-30')).toBeInTheDocument();
    expect(screen.getByText('S-1')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Load more sites' })).toBeNull();
  });

  it('loading, then empty: says that nothing is stored and links to integration health', async () => {
    mock([]);
    const { container } = setup();
    expect(screen.getByText('Loading DATOMS sites…')).toBeInTheDocument();
    expect(await screen.findByText('No DATOMS sites')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open integration health' })).toHaveAttribute(
      'href',
      '/admin/integrations',
    );
    expect(await violations(container)).toEqual([]);
  });

  it('an error can be tried again', async () => {
    mock([ALPHA]);
    let fail = true;
    server.use(
      http.get('*/v1/admin/source-sites', () => (fail ? problem(500, 'boom') : undefined)),
    );
    const { user } = setup();
    const retry = await screen.findByRole('button', { name: 'Try again' });
    fail = false;
    await user.click(retry);
    expect(await screen.findByText('4127')).toBeInTheDocument();
  });

  it.each([403, 404])('%i is the not-found page, with nothing of the screen left', async (code) => {
    mock([ALPHA]);
    server.use(
      http.get('*/v1/admin/source-sites', () => problem(code, 'Needs a role with all projects.')),
    );
    setup();
    expect(await screen.findByRole('heading', { name: 'Page not found' })).toBeInTheDocument();
    expect(screen.queryByText('DATOMS sites')).toBeNull();
  });

  it('has no axe violations with every kind of row, and draws no map', async () => {
    mock([ALPHA, BARE, GONE, site({ id: ID(4), externalId: 'x', name: RTL })]);
    const { container } = setup('/admin/linking?tab=sites&status=all');
    await screen.findByText('old-9');
    expect(await violations(container)).toEqual([]);
    expect(container.querySelector('canvas, arcgis-map, [data-testid="adapter"]')).toBeNull();
  });

  it('keyboard: the arrow keys change the tab, keep the focus and drop the filters', async () => {
    mock([ALPHA], [todo({ id: ID(50), externalId: 'T-1', name: 'New Yard' })]);
    const { user } = setup('/admin/linking?q=yard');
    const sitesTab = await screen.findByRole('tab', { name: 'DATOMS sites' });
    await user.click(screen.getByRole('tab', { name: 'Items to link' }));
    await user.keyboard('{ArrowRight}');
    expect(await screen.findByText('4127')).toBeInTheDocument();
    expect(sitesTab).toHaveFocus();
    expect(sitesTab).toHaveAttribute('aria-selected', 'true');
    expect(url()).toBe('/admin/linking?tab=sites');
    await user.keyboard('{ArrowLeft}');
    expect(await screen.findByText('T-1')).toBeInTheDocument();
    expect(url()).toBe('/admin/linking');
  });
});

describe('the tab is offered only when there is something to show', () => {
  it('hidden while Nexus holds no site', async () => {
    const calls = mock([]);
    setup('/admin/linking');
    expect(await screen.findByText('Nothing is waiting to be linked')).toBeInTheDocument();
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(Object.fromEntries(calls[0]!)).toEqual({ limit: '1', status: 'all' });
    expect(screen.queryByRole('tab', { name: 'DATOMS sites' })).toBeNull();
  });

  it('shown when only retired sites are stored, and when that could not be read', async () => {
    mock([GONE]);
    const first = setup('/admin/linking');
    expect(await screen.findByRole('tab', { name: 'DATOMS sites' })).toBeInTheDocument();
    first.unmount();
    server.use(http.get('*/v1/admin/source-sites', () => problem(500, 'boom')));
    setup('/admin/linking');
    expect(await screen.findByRole('tab', { name: 'DATOMS sites' })).toBeInTheDocument();
  });
});

describe('site type and position on the to-do items', () => {
  const itemOf = async (externalId: string) =>
    (await screen.findByText(externalId)).closest('article') as HTMLElement;
  const valueOf = (card: HTMLElement, label: string) =>
    within(card).getByText(label).nextElementSibling as HTMLElement;

  it.each([390, 1440])('at %i px: as reported, or "—"; only on sites', async (width) => {
    setWidth(width);
    mock(
      [],
      [
        todo({
          id: ID(51),
          externalId: 'T-1',
          name: RTL,
          siteTypeName: 'Depot',
          latitude: 25.2,
          longitude: 55.2708,
        }),
        todo({
          id: ID(52),
          externalId: 'T-2',
          siteTypeName: null,
          latitude: null,
          longitude: null,
        }),
        // An older API sends none of the three.
        todo({ id: ID(53), externalId: 'T-3' }),
        todo({ id: ID(54), externalId: 'T-4', entityType: 'asset', reason: 'no_site' }),
      ],
    );
    const { container } = setup('/admin/linking');
    const full = await itemOf('T-1');
    expect(valueOf(full, 'Site type')).toHaveTextContent('Depot');
    expect(valueOf(full, 'Position')).toHaveTextContent('Latitude 25.2, longitude 55.2708');
    expect(within(full).getByText(RTL).tagName).toBe('BDI');
    for (const id of ['T-2', 'T-3']) {
      const bare = await itemOf(id);
      expect(valueOf(bare, 'Site type')).toHaveTextContent('—');
      expect(valueOf(bare, 'Position')).toHaveTextContent('—');
    }
    expect(within(await itemOf('T-4')).queryByText('Site type')).toBeNull();
    expect(within(await itemOf('T-4')).queryByText('Position')).toBeNull();
    expect(await violations(container)).toEqual([]);
  });

  it.each([
    [
      'site_retired',
      'Site no longer listed',
      /at least one asset still names it/,
      /Check the site/,
    ],
    ['project_has_equipment', 'Project kept', /still has equipment/, /Move that equipment/],
    ['project_retired', 'Linked project retired', /not on the map/, /restore it/],
    ['previously_unlinked', 'Previously unlinked', /unlinked this site/, /To link it again/],
  ])('%s says what happened and what the admin can do', async (reason, label, what, action) => {
    mock([], [todo({ id: ID(55), externalId: 'T-5', reason })]);
    setup('/admin/linking');
    const why = valueOf(await itemOf('T-5'), 'Why it is here');
    expect(why).toHaveTextContent(label);
    expect(why).toHaveTextContent(`(${reason})`);
    expect(why).toHaveTextContent(what);
    expect(why).toHaveTextContent(/What you can do:/);
    expect(why).toHaveTextContent(action);
    expect(why).toHaveTextContent(/dismiss this item/);
  });

  it.each([
    ['site_not_linked', /Link it to its project in Admin, Projects/],
    ['ambiguous_name', /Link the site to the project it belongs to in Admin, Projects/],
    ['no_site', /Assign it to a project in Admin, Projects/],
  ])('%s sends nobody to a screen that cannot do it (Q171)', async (reason, action) => {
    mock([], [todo({ id: ID(57), externalId: 'T-7', reason })]);
    setup('/admin/linking');
    const why = valueOf(await itemOf('T-7'), 'Why it is here');
    expect(why).toHaveTextContent(action);
    expect(why).toHaveTextContent('not available yet; until it is, ask the Nexus team');
    expect(why).not.toHaveTextContent(/project page|from the project/);
  });

  describe.each([390, 1440])(
    'a suggested site DATOMS no longer lists, at %i px (Q170)',
    (width) => {
      const UNLISTED = 'DATOMS no longer lists this site.';
      const suggested = (over: Partial<AdminLinkTodo> = {}) =>
        todo({
          id: ID(58),
          externalId: 'T-8',
          name: 'Old Yard',
          reason: 'name_match',
          suggestedProjectId: PROJECT.id,
          suggestedProjectName: PROJECT.name,
          recordRetired: true,
          ...over,
        });
      beforeEach(() => setWidth(width));

      it('says so on the card and in the dialog, and Confirm still works', async () => {
        mock([], [suggested()]);
        let confirmed = 0;
        server.use(
          http.post('*/v1/admin/link-todo/:id/confirm', () => {
            confirmed += 1;
            return problem(409, 'The item is not open.');
          }),
        );
        const { user, container } = setup('/admin/linking');
        const card = await itemOf('T-8');
        expect(valueOf(card, 'In the DATOMS list')).toHaveTextContent(
          `${UNLISTED}You can still link`,
        );
        expect(await violations(container)).toEqual([]);
        await user.click(within(card).getByRole('button', { name: /Confirm link/ }));
        const dialog = await screen.findByRole('alertdialog');
        expect(dialog).toHaveTextContent(UNLISTED);
        expect(dialog).toHaveTextContent('removed later in Admin, Projects (that screen is not');
        await user.click(within(dialog).getByRole('button', { name: 'Confirm link' }));
        await waitFor(() => expect(confirmed).toBe(1));
      });

      it.each([
        ['false', { recordRetired: false }],
        ['not sent (an older API)', { recordRetired: undefined }],
        ['true on a handled item', { status: 'linked' as const }],
      ])('says nothing when it is %s', async (_name, over) => {
        mock([], [suggested(over)]);
        setup('/admin/linking?status=all');
        expect(await itemOf('T-8')).not.toHaveTextContent('no longer lists');
      });

      it.each(['site_retired', 'project_has_equipment'])('says it once for %s', async (reason) => {
        mock([], [todo({ id: ID(59), externalId: 'T-9', reason, recordRetired: true })]);
        setup('/admin/linking');
        const card = await itemOf('T-9');
        expect(card.textContent?.match(/DATOMS no longer lists this site/g)).toHaveLength(1);
      });
    },
  );

  it('a handled item no longer says what to do', async () => {
    mock([], [todo({ id: ID(56), externalId: 'T-6', reason: 'site_retired', status: 'ignored' })]);
    setup('/admin/linking?status=ignored');
    expect(valueOf(await itemOf('T-6'), 'Why it is here')).not.toHaveTextContent('What you can do');
  });
});
