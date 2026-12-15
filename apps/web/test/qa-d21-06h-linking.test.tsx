import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { delay, http, HttpResponse } from 'msw';
import { MemoryRouter, useLocation } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AdminLinkTodo, AdminSourceSite } from '@nexus/shared';
import { AccessProvider } from '../src/auth';
import { LinkingPage } from '../src/features/admin/linking/LinkingPage';
import { IN_PROJECTS, reasonView } from '../src/features/admin/linking/reasons';
import { projectsHandler } from '../src/test/handlers';
import { SAMPLE_PROJECTS } from '../src/test/sampleProjects';
import { server } from '../src/test/server';

/**
 * QA of D21-06h: the linking screen with the items the worker really writes (apps/worker/src/linking/site-linker.ts,
 * packages/connectors/core/src/catalogue), and the edges of the "DATOMS sites" tab.
 */
const NOW = '2026-12-15T09:00:00.000Z';
const PROJECT = SAMPLE_PROJECTS[0]!;
const ID = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

const source = (path: string) =>
  readFileSync(join(process.cwd(), '../../packages/connectors/core/src/catalogue', path), 'utf8');
/** The members of a string union type in the worker's own code, so a reason added there is seen here. */
function unionMembers(path: string, type: string): string[] {
  const code = source(path)
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/.*$/gm, '')
    .split(`export type ${type} =`)[1]!
    .split(';')[0]!;
  return [...code.matchAll(/'([a-z_]+)'/g)].map((m) => m[1]!);
}
const SITE_REASONS = unionMembers('linking.ts', 'SiteTodoReason');
const ASSET_REASONS = unionMembers('types.ts', 'LinkTodoReason');

const site = (n: number, over: Partial<AdminSourceSite> = {}): AdminSourceSite => ({
  id: ID(n),
  sourceSystem: 'datoms',
  externalId: `S-${n}`,
  name: `Site ${n}`,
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

const todo = (n: number, over: Partial<AdminLinkTodo> = {}): AdminLinkTodo => ({
  id: ID(n),
  sourceSystem: 'datoms',
  entityType: 'site',
  externalId: `T-${n}`,
  reason: 'site_not_linked',
  name: 'New Yard',
  suggestedProjectId: null,
  suggestedProjectName: null,
  candidateProjectIds: [],
  candidateProjects: [],
  siteTypeName: null,
  latitude: null,
  longitude: null,
  recordRetired: false,
  status: 'open',
  resolvedBy: null,
  resolvedAt: null,
  createdAt: '2026-12-14T08:00:00.000Z',
  ...over,
});

const problem = (status: number, detail = 'boom') =>
  HttpResponse.json(
    { type: 'about:blank', title: 'Problem', status, detail },
    { status, headers: { 'Content-Type': 'application/problem+json' } },
  );

function mock(sites: AdminSourceSite[], todos: AdminLinkTodo[] = []) {
  const calls: URLSearchParams[] = [];
  const todoCalls: URLSearchParams[] = [];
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
    http.get('*/v1/admin/link-todo', ({ request }) => {
      todoCalls.push(new URL(request.url).searchParams);
      return HttpResponse.json({ items: todos, nextCursor: null });
    }),
    projectsHandler(),
  );
  return { calls, todoCalls, list: () => calls.filter((c) => c.get('limit') !== '1') };
}

function Url() {
  const { pathname, search } = useLocation();
  return <output data-testid="url">{pathname + search}</output>;
}
const url = () => screen.getByTestId('url').textContent;

function setup(path: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const utils = render(
    <QueryClientProvider client={client}>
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
  return { user: userEvent.setup(), client, ...utils };
}

const card = async (externalId: string) =>
  (await screen.findByText(externalId)).closest('article') as HTMLElement;
const valueOf = (node: HTMLElement, label: string) =>
  within(node).getByText(label).nextElementSibling as HTMLElement;
const pause = (ms: number) => act(() => new Promise((resolve) => setTimeout(resolve, ms)));

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date(NOW) });
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: 1440 >= Number(/min-width:\s*(\d+)px/.exec(query)?.[1] ?? 0),
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("the worker's reasons, read from its own code", () => {
  it('the reason lists are found (guards the tests below)', () => {
    expect(SITE_REASONS).toEqual(
      expect.arrayContaining(['name_match', 'site_retired', 'project_has_equipment', 'dismissed']),
    );
    expect(SITE_REASONS.length).toBeGreaterThanOrEqual(11);
    expect(ASSET_REASONS).toEqual(['unknown_asset_type', 'no_type', 'no_site', 'site_not_linked']);
  });

  it.each([...new Set([...SITE_REASONS, ...ASSET_REASONS])])('%s is explained', (reason) => {
    const view = reasonView(reason)!;
    expect(view.text).not.toContain('no explanation');
    expect(view.text.length).toBeGreaterThan(20);
    expect(view.label).not.toMatch(/_/);
    const all = `${view.text} ${view.action ?? ''}`;
    // Screens that do not exist: only the one advice constant may name the Projects screen, and it says so.
    expect(all.replaceAll(IN_PROJECTS, '')).not.toMatch(
      /Admin,|project page|projects screen|settings?\b|\bscreen\b/i,
    );
  });

  it('a reason the web does not know: shown as written, said to be unexplained, HTML as text', async () => {
    mock(
      [],
      [
        todo(1, { reason: 'some_future_reason' }),
        todo(2, { reason: '<img src=x onerror=alert(1)>' }),
        // What the API sends for a reason that is missing or not text.
        todo(3, { reason: null }),
        // Object.prototype keys must not be taken for a known reason.
        todo(4, { reason: 'constructor' }),
      ],
    );
    const { container } = setup('/admin/linking');
    const first = valueOf(await card('T-1'), 'Why it is here');
    expect(first).toHaveTextContent('(some_future_reason)');
    expect(first).toHaveTextContent('no explanation for this reason code yet');
    expect(valueOf(await card('T-2'), 'Why it is here')).toHaveTextContent('<img src=x');
    expect(container.querySelector('img')).toBeNull();
    expect(valueOf(await card('T-3'), 'Why it is here')).toHaveTextContent('—');
    expect(valueOf(await card('T-4'), 'Why it is here')).toHaveTextContent('(constructor)');
  });

  it('asset, asset type and status items as the worker writes them', async () => {
    mock(
      [],
      [
        todo(1, { entityType: 'asset', reason: 'no_site', name: 'DG 1' }),
        // payload { reason, sourceTypeName, ... }: no name.
        todo(2, { entityType: 'asset_type', reason: 'unknown_asset_type', name: null }),
        // payload { label }: no reason and no name.
        todo(3, { entityType: 'status_value', reason: null, name: null }),
      ],
    );
    setup('/admin/linking');
    for (const [id, kind] of [
      ['T-1', 'Asset'],
      ['T-2', 'Asset type'],
      ['T-3', 'Status value'],
    ] as const) {
      const node = await card(id);
      expect(within(node).getByText(kind)).toBeInTheDocument();
      expect(within(node).queryByText('Position')).toBeNull();
      expect(within(node).queryByRole('button', { name: /Confirm/ })).toBeNull();
      expect(within(node).getByRole('button', { name: /Dismiss/ })).toBeInTheDocument();
    }
  });

  it('BUG B2: an asset waiting for its site is told about the asset, not called a site', async () => {
    // siteTodo() in packages/connectors/core/src/catalogue/sync.ts: entity `asset`, reason `site_not_linked`, the
    // asset's own name. It is the usual item for a new asset whose site has no project.
    mock([], [todo(1, { entityType: 'asset', reason: 'site_not_linked', name: 'DG 1' })]);
    setup('/admin/linking');
    const why = valueOf(await card('T-1'), 'Why it is here');
    expect(why).not.toHaveTextContent('The source reports this site');
    expect(why).toHaveTextContent(/asset/i);
  });

  it('a retired site whose item was rewritten to previously_unlinked still says it is gone', async () => {
    // keepEquipmentTodos(): `payload || {"reason": "previously_unlinked"}` keeps recordRetired.
    mock([], [todo(1, { reason: 'previously_unlinked', recordRetired: true })]);
    setup('/admin/linking');
    const node = await card('T-1');
    expect(valueOf(node, 'In the DATOMS list')).toHaveTextContent(
      /^DATOMS no longer lists this site\.$/,
    );
    expect(within(node).queryByRole('button', { name: /Confirm/ })).toBeNull();
  });

  it('positions: negative, zero and six decimals as given; half a position is none', async () => {
    mock(
      [],
      [
        todo(1, { latitude: -33.865143, longitude: -70.6 }),
        todo(2, { latitude: 0, longitude: 0 }),
        todo(3, { latitude: 25.2, longitude: null }),
      ],
    );
    setup('/admin/linking');
    expect(valueOf(await card('T-1'), 'Position')).toHaveTextContent(
      'Latitude -33.865143, longitude -70.6',
    );
    expect(valueOf(await card('T-2'), 'Position')).toHaveTextContent('Latitude 0, longitude 0');
    expect(valueOf(await card('T-3'), 'Position')).toHaveTextContent('—');
    expect(valueOf(await card('T-3'), 'Position')).not.toHaveTextContent('25.2');
  });
});

describe('typing and a filter change at the same moment', () => {
  it('BUG B1: the sites tab keeps a filter chosen while the search text is still waiting', async () => {
    const api = mock([site(1), site(2, { retiredAt: NOW })]);
    setup('/admin/linking?tab=sites');
    await screen.findByText('S-1');
    fireEvent.change(screen.getByLabelText('Search id or name'), { target: { value: 'site' } });
    // Within the 300 ms the search waits.
    fireEvent.change(screen.getByLabelText('In the DATOMS list'), { target: { value: 'all' } });
    expect(url()).toBe('/admin/linking?tab=sites&status=all');
    await waitFor(() => expect(api.list().at(-1)!.get('q')).toBe('site'));
    await pause(400);
    expect(url()).toBe('/admin/linking?tab=sites&status=all&q=site');
    expect(screen.getByLabelText('In the DATOMS list')).toHaveValue('all');
  });

  it('BUG B1: the to-do tab keeps a filter chosen while the search text is still waiting', async () => {
    const api = mock([], [todo(1)]);
    setup('/admin/linking');
    await screen.findByText('T-1');
    fireEvent.change(screen.getByLabelText('Search id or name'), { target: { value: 'yard' } });
    fireEvent.change(screen.getByLabelText('Status'), { target: { value: 'all' } });
    expect(url()).toBe('/admin/linking?status=all');
    await waitFor(() => expect(api.todoCalls.at(-1)!.get('q')).toBe('yard'));
    await pause(400);
    expect(url()).toBe('/admin/linking?status=all&q=yard');
  });

  it('a tab change while the search text is still waiting stays, and carries no filter', async () => {
    mock([site(1)], [todo(1)]);
    const { user } = setup('/admin/linking?tab=sites');
    await screen.findByText('S-1');
    fireEvent.change(screen.getByLabelText('Search id or name'), { target: { value: 'zzz' } });
    await user.click(screen.getByRole('tab', { name: 'Items to link' }));
    await pause(400);
    expect(url()).toBe('/admin/linking');
    expect(await screen.findByText('T-1')).toBeInTheDocument();
  });
});

describe('DATOMS sites tab: the URL', () => {
  it.each([
    ['status=RETIRED&linked=1', 'active', null],
    ['status=&linked=', 'active', null],
    ['status=constructor&linked=__proto__', 'active', null],
    ['status=retired&status=all&linked=false&linked=true', 'retired', 'false'],
  ])('?%s asks for status %s, linked %s', async (search, status, linked) => {
    const api = mock([site(1), site(2, { retiredAt: NOW })]);
    setup(`/admin/linking?tab=sites&${search}`);
    await screen.findByText(/shown, by name/);
    expect(api.list()).toHaveLength(1);
    expect(api.list()[0]!.get('status')).toBe(status);
    expect(api.list()[0]!.get('linked')).toBe(linked);
  });

  it('an unknown tab is the to-do list, and the sites list is not asked for', async () => {
    const api = mock([site(1)], [todo(1)]);
    setup('/admin/linking?tab=SITES&status=retired');
    expect(await screen.findByText('T-1')).toBeInTheDocument();
    await waitFor(() => expect(api.calls).toHaveLength(1));
    expect(api.list()).toHaveLength(0);
    expect(api.todoCalls[0]!.get('status')).toBe('open');
  });

  it('a search text over 100 characters is cut before it is asked for', async () => {
    const api = mock([site(1)]);
    setup(`/admin/linking?tab=sites&q=${'a'.repeat(5000)}`);
    expect(await screen.findByText('No sites match')).toBeInTheDocument();
    expect(api.list()[0]!.get('q')).toHaveLength(100);
  });

  it('a filter link shows its values in the form, so it can be undone', async () => {
    mock([site(1, { retiredAt: NOW })]);
    const { user } = setup('/admin/linking?tab=sites&status=retired&linked=false&q=site');
    await screen.findByText('S-1');
    expect(screen.getByLabelText('In the DATOMS list')).toHaveValue('retired');
    expect(screen.getByLabelText('Project')).toHaveValue('false');
    expect(screen.getByLabelText('Search id or name')).toHaveValue('site');
    await user.clear(screen.getByLabelText('Search id or name'));
    await waitFor(() => expect(url()).toBe('/admin/linking?tab=sites&status=retired&linked=false'));
  });
});

describe('DATOMS sites tab: lists', () => {
  const ids = () => screen.getAllByText(/^S-\d+$/).map((el) => el.textContent);

  it.each([
    [25, false],
    [26, true],
    [50, true],
  ])('%i sites: the page edge is exact', async (count, more) => {
    mock(Array.from({ length: count }, (_, n) => site(n + 1)));
    const { user } = setup('/admin/linking?tab=sites');
    await screen.findByText('S-25');
    expect(ids()).toHaveLength(25);
    expect(screen.queryAllByRole('button', { name: 'Load more sites' })).toHaveLength(more ? 1 : 0);
    if (!more) return;
    await user.click(screen.getByRole('button', { name: 'Load more sites' }));
    await screen.findByText(`S-${count}`);
    expect(new Set(ids()).size).toBe(count);
    expect(screen.queryByRole('button', { name: 'Load more sites' })).toBeNull();
    expect(screen.getByText(`${count} sites shown, by name`)).toBeInTheDocument();
  });

  it('thousands of sites: only the first page is asked for and drawn', async () => {
    const api = mock(Array.from({ length: 3000 }, (_, n) => site(n + 1)));
    setup('/admin/linking?tab=sites');
    await screen.findByText('S-25');
    await pause(100);
    expect(ids()).toHaveLength(25);
    expect(api.list()).toHaveLength(1);
  });

  it('equal names stay apart by id, each with its own link', async () => {
    mock(
      Array.from({ length: 30 }, (_, n) =>
        site(n + 1, {
          name: 'Same Name',
          link:
            n === 29
              ? {
                  projectId: PROJECT.id,
                  projectName: PROJECT.name,
                  linkMethod: 'admin',
                  feedsFields: false,
                  retiredAt: null,
                }
              : null,
        }),
      ),
    );
    const { user } = setup('/admin/linking?tab=sites');
    await screen.findByText('S-25');
    await user.click(screen.getByRole('button', { name: 'Load more sites' }));
    const last = (await screen.findByText('S-30')).closest('tr')!;
    expect(new Set(ids()).size).toBe(30);
    expect(last).toHaveTextContent('Linked by an administrator');
    expect(screen.getByText('S-29').closest('tr')).toHaveTextContent('Not linked');
  });

  it('a late answer to the old filter never shows under the new one', async () => {
    mock([site(1), site(2, { name: 'Old Yard', retiredAt: NOW })]);
    server.use(
      http.get('*/v1/admin/source-sites', async ({ request }) => {
        const query = new URL(request.url).searchParams;
        if (query.get('limit') === '1' || query.get('status') !== 'active') return undefined;
        await delay(400);
        return HttpResponse.json({ items: [site(1)], nextCursor: null });
      }),
    );
    const { user } = setup('/admin/linking?tab=sites');
    await user.selectOptions(screen.getByLabelText('In the DATOMS list'), 'retired');
    await screen.findByText('S-2');
    await pause(600);
    expect(ids()).toEqual(['S-2']);
    expect(screen.getByText('1 site shown, by name')).toBeInTheDocument();
  });

  it('a filter change during "Load more" starts the new list at its first page', async () => {
    const many = Array.from({ length: 30 }, (_, n) => site(n + 1));
    const api = mock([...many, site(90, { retiredAt: NOW })]);
    server.use(
      http.get('*/v1/admin/source-sites', async ({ request }) => {
        if (new URL(request.url).searchParams.has('cursor')) await delay(400);
        return undefined;
      }),
    );
    const { user } = setup('/admin/linking?tab=sites');
    await screen.findByText('S-25');
    await user.click(screen.getByRole('button', { name: 'Load more sites' }));
    await user.selectOptions(screen.getByLabelText('In the DATOMS list'), 'retired');
    await screen.findByText('S-90');
    await pause(600);
    expect(ids()).toEqual(['S-90']);
    expect(api.list().filter((c) => c.get('status') === 'retired')).toHaveLength(1);
    expect(api.list().some((c) => c.get('status') === 'retired' && c.has('cursor'))).toBe(false);
  });

  it('a failed refresh keeps the rows and says so', async () => {
    mock([site(1)]);
    const { client } = setup('/admin/linking?tab=sites');
    await screen.findByText('S-1');
    server.use(http.get('*/v1/admin/source-sites', () => problem(500)));
    await act(() => client.invalidateQueries());
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
    expect(screen.getByText('S-1')).toBeInTheDocument();
  });

  it.each([403, 404])('a refresh that answers %i takes every row away', async (status) => {
    mock([site(1, { name: 'Secret Yard' })]);
    const { client, container } = setup('/admin/linking?tab=sites');
    await screen.findByText('Secret Yard');
    server.use(http.get('*/v1/admin/source-sites', () => problem(status)));
    await act(() => client.invalidateQueries());
    expect(await screen.findByRole('heading', { name: 'Page not found' })).toBeInTheDocument();
    expect(container).not.toHaveTextContent('Secret Yard');
    expect(container).not.toHaveTextContent('DATOMS sites');
  });

  it('names and types with HTML, or with direction overrides, are plain isolated text', async () => {
    const html = '<b onclick="x()">Yard</b><script>window.pwned=1</script>';
    const override = 'Yard \u202Eevil\u202C end';
    mock([
      site(1, { name: html, siteTypeName: '<i>Depot</i>' }),
      site(2, { name: override }),
      site(3, {
        link: {
          projectId: PROJECT.id,
          projectName: html,
          linkMethod: 'admin',
          feedsFields: true,
          retiredAt: null,
        },
      }),
    ]);
    const { container } = setup('/admin/linking?tab=sites');
    await screen.findByText('S-3');
    expect(screen.getAllByText(html).map((el) => el.tagName)).toEqual(['BDI', 'BDI']);
    expect(screen.getByText('<i>Depot</i>').tagName).toBe('BDI');
    expect(container.querySelector('script, main b, main i')).toBeNull();
    const row = screen.getByText('S-2').closest('tr')!;
    expect(row.querySelector('bdi')!.textContent).toBe(override);
  });

  it('positions and counts as given: negative, zero, and a real 0 of assets', async () => {
    mock([
      site(1, { latitude: -33.865143, longitude: 151.2 }),
      site(2, { latitude: 0, longitude: 0, assetCount: 0 }),
      site(3, { latitude: 25.2, longitude: null }),
    ]);
    setup('/admin/linking?tab=sites');
    const row = async (id: string) => (await screen.findByText(id)).closest('tr')!;
    expect(await row('S-1')).toHaveTextContent('Latitude -33.865143, longitude 151.2');
    expect(await row('S-2')).toHaveTextContent('Latitude 0, longitude 0');
    expect((await row('S-2')).lastElementChild).toHaveTextContent(/^0$/);
    expect(await row('S-3')).not.toHaveTextContent('Latitude');
    expect(await row('S-3')).toHaveTextContent('The source gave no position');
  });
});
