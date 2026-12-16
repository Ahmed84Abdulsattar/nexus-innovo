import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import axe from 'axe-core';
import { http, HttpResponse } from 'msw';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import type { AdminLinkTodo, PermissionKey } from '@nexus/shared';
import { AccessProvider } from '../src/auth';
import { LinkingPage } from '../src/features/admin/linking/LinkingPage';
import { projectsHandler } from '../src/test/handlers';
import { SAMPLE_PROJECTS } from '../src/test/sampleProjects';
import { server } from '../src/test/server';

const PROJECT_A = SAMPLE_PROJECTS[0]!.id;
const PROJECT_B = SAMPLE_PROJECTS[1]!.id;
const NAME_A = SAMPLE_PROJECTS[0]!.name;
const NAME_B = SAMPLE_PROJECTS[1]!.name;

function todo(over: Partial<AdminLinkTodo> & { id: string }): AdminLinkTodo {
  return {
    sourceSystem: 'datoms',
    entityType: 'site',
    externalId: `site-${over.id.slice(-2)}`,
    reason: 'site_not_linked',
    name: null,
    suggestedProjectId: null,
    suggestedProjectName: null,
    candidateProjectIds: [],
    status: 'open',
    resolvedBy: null,
    resolvedAt: null,
    createdAt: '2026-11-27T08:00:00.000Z',
    ...over,
  };
}

const ID = (n: number) => `00000000-0000-4000-8000-0000000000${String(n).padStart(2, '0')}`;

const seed = (): AdminLinkTodo[] => [
  todo({
    id: ID(1),
    externalId: 'S-100',
    name: 'Marina Tower',
    reason: 'name_match',
    suggestedProjectId: PROJECT_A,
    suggestedProjectName: NAME_A,
  }),
  todo({
    id: ID(2),
    externalId: 'S-200',
    name: 'Creek Park',
    reason: 'ambiguous_name',
    candidateProjectIds: [PROJECT_A, PROJECT_B],
  }),
  todo({
    id: ID(3),
    externalId: 'S-300',
    name: 'Old Yard',
    reason: 'name_match_blocked',
    suggestedProjectId: PROJECT_B,
    suggestedProjectName: NAME_B,
  }),
  todo({ id: ID(4), externalId: 'A-7', entityType: 'asset', reason: 'no_site', name: null }),
];

/** A refused confirm: the problem `code` (docs/10) and the text of the API. */
type Confirm409 = { code?: string; detail: string };

function mock(
  items: AdminLinkTodo[] = seed(),
  opts: { confirm409?: Confirm409; status?: number } = {},
) {
  const calls: { path: string; query?: string; body?: unknown }[] = [];
  server.use(
    http.get('*/v1/admin/link-todo', ({ request }) => {
      const url = new URL(request.url);
      calls.push({ path: 'list', query: url.searchParams.toString() });
      if (opts.status) {
        return HttpResponse.json(
          {
            type: 'about:blank',
            title: 'Forbidden',
            status: opts.status,
            detail: 'Needs a role with all projects.',
          },
          { status: opts.status, headers: { 'Content-Type': 'application/problem+json' } },
        );
      }
      const status = url.searchParams.get('status') ?? 'open';
      const kind = url.searchParams.get('entityType');
      const q = url.searchParams.get('q')?.toLowerCase();
      const sug = url.searchParams.get('hasSuggestion');
      const limit = Number(url.searchParams.get('limit') ?? 25);
      const cursor = Number(url.searchParams.get('cursor') ?? 0);
      const all = items.filter(
        (i) =>
          (status === 'all' || i.status === status) &&
          (!kind || i.entityType === kind) &&
          (!sug || (sug === 'true') === (i.suggestedProjectId !== null)) &&
          (!q || `${i.externalId} ${i.name ?? ''}`.toLowerCase().includes(q)),
      );
      const page = all.slice(cursor, cursor + limit);
      return HttpResponse.json({
        items: page,
        nextCursor: cursor + limit < all.length ? String(cursor + limit) : null,
      });
    }),
    http.post('*/v1/admin/link-todo/:id/confirm', ({ params }) => {
      calls.push({ path: `confirm ${String(params['id'])}` });
      if (opts.confirm409) {
        return HttpResponse.json(
          { type: 'about:blank', title: 'Conflict', status: 409, ...opts.confirm409 },
          { status: 409, headers: { 'Content-Type': 'application/problem+json' } },
        );
      }
      const item = items.find((i) => i.id === params['id'])!;
      item.status = 'linked';
      item.resolvedAt = '2026-11-30T09:00:00.000Z';
      return HttpResponse.json(
        {
          item,
          link: {
            id: ID(90),
            projectId: item.suggestedProjectId,
            sourceSystem: 'datoms',
            externalId: item.externalId,
            linkMethod: 'admin',
            feedsFields: false,
            sourceName: null,
            firstSeenAt: null,
            lastSeenAt: null,
            retiredAt: null,
            linkedAt: '2026-11-30T09:00:00.000Z',
            linkedBy: null,
            unlinkedAt: null,
            unlinkedBy: null,
            unlinkReason: null,
            active: true,
          },
        },
        { status: 201 },
      );
    }),
    http.post('*/v1/admin/link-todo/:id/dismiss', async ({ params, request }) => {
      const body = (await request.json()) as { reason?: string };
      calls.push({ path: `dismiss ${String(params['id'])}`, body });
      const item = items.find((i) => i.id === params['id'])!;
      item.status = 'ignored';
      item.resolvedAt = '2026-11-30T09:05:00.000Z';
      return HttpResponse.json(item);
    }),
    // No DATOMS site is stored: the to-do list is the only tab (the sites tab: source-sites.test.tsx).
    http.get('*/v1/admin/source-sites', () => HttpResponse.json({ items: [], nextCursor: null })),
    projectsHandler(),
  );
  return calls;
}

function setup(url = '/admin/linking', permissions: PermissionKey[] = ['portfolio.read']) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const utils = render(
    <QueryClientProvider client={client}>
      <AccessProvider access={{ status: 'signed-in', permissions, allProjects: true }}>
        <MemoryRouter initialEntries={[url]}>
          <LinkingPage />
        </MemoryRouter>
      </AccessProvider>
    </QueryClientProvider>,
  );
  return { user: userEvent.setup(), ...utils };
}

const cardOf = async (name: string) =>
  (await screen.findByRole('heading', { name, level: 2 })).closest('article') as HTMLElement;

describe('linking to-do list', () => {
  it('shows each item as reported, with the reason code, its explanation and a suggestion', async () => {
    mock();
    setup();
    const marina = await cardOf('Marina Tower');
    expect(within(marina).getByText('S-100')).toBeInTheDocument();
    expect(within(marina).getByText('Name matches one project')).toBeInTheDocument();
    expect(within(marina).getByText('(name_match)')).toBeInTheDocument();
    expect(within(marina).getByText(/same as exactly one active project/)).toBeInTheDocument();
    expect(within(marina).getByText('Suggested project')).toBeInTheDocument();
    expect(within(marina).getByRole('link', { name: NAME_A })).toHaveAttribute(
      'href',
      `/projects/${PROJECT_A}`,
    );
    expect(within(marina).getByText(/\(Dubai\)/, { selector: 'time' })).toBeInTheDocument();
    expect(within(marina).getByRole('button', { name: /Confirm link/ })).toBeInTheDocument();
  });

  it('shows "—" for a missing name and a plain reason for an asset with no site', async () => {
    mock();
    setup();
    const asset = (await screen.findByText('A-7')).closest('article') as HTMLElement;
    expect(within(asset).getByRole('heading', { level: 2 })).toHaveTextContent('—');
    expect(within(asset).getByText('Asset has no site')).toBeInTheDocument();
    expect(within(asset).queryByRole('button', { name: /Confirm link/ })).toBeNull();
    expect(within(asset).getByRole('button', { name: /Dismiss/ })).toBeInTheDocument();
  });

  it('lists the candidate projects of an ambiguous name with their names, and offers no confirm', async () => {
    mock();
    setup();
    const creek = await cardOf('Creek Park');
    const list = await within(creek).findByRole('list', { name: 'Candidate projects' });
    await waitFor(() => expect(within(list).getAllByRole('link')).toHaveLength(2));
    expect(within(list).getByRole('link', { name: NAME_B })).toBeInTheDocument();
    expect(within(creek).queryByRole('button', { name: /Confirm link/ })).toBeNull();
  });

  it('shows a blocked name match with its project but no confirm button', async () => {
    mock();
    setup();
    const yard = await cardOf('Old Yard');
    expect(within(yard).getByText('Matching project')).toBeInTheDocument();
    expect(within(yard).getByText(/already has a link from this source/)).toBeInTheDocument();
    expect(within(yard).queryByRole('button', { name: /Confirm link/ })).toBeNull();
  });

  it('opens on the kind from the integration health link and sends the filters to the API', async () => {
    const calls = mock();
    const { user } = setup('/admin/linking?kind=asset');
    await screen.findByText('A-7');
    expect(calls[0]!.query).toContain('entityType=asset');
    expect(screen.queryByText('S-100')).toBeNull();

    await user.selectOptions(screen.getByLabelText('Type'), '');
    await user.selectOptions(screen.getByLabelText('Suggestion'), 'true');
    await screen.findByText('S-100');
    expect(calls.at(-1)!.query).toContain('hasSuggestion=true');

    await user.type(screen.getByLabelText('Search id or name'), 'creek');
    await waitFor(() => expect(calls.at(-1)!.query).toContain('q=creek'));
    await user.selectOptions(screen.getByLabelText('Status'), 'ignored');
    expect(await screen.findByText('No items match')).toBeInTheDocument();
    expect(calls.at(-1)!.query).toContain('status=ignored');
  });

  it('pages by cursor with Load more', async () => {
    const many = Array.from({ length: 30 }, (_, n) =>
      todo({ id: ID(n + 1), externalId: `S-${n + 1}`, name: `Site ${n + 1}` }),
    );
    const calls = mock(many);
    const { user } = setup();
    await screen.findByText('S-1');
    expect(screen.getAllByRole('article')).toHaveLength(25);
    await user.click(screen.getByRole('button', { name: 'Load more items' }));
    await waitFor(() => expect(screen.getAllByRole('article')).toHaveLength(30));
    expect(calls.at(-1)!.query).toContain('cursor=25');
  });

  it('shows the empty state', async () => {
    mock([]);
    setup();
    expect(await screen.findByText('Nothing is waiting to be linked')).toBeInTheDocument();
  });

  it('is the not-found page for an admin without all projects (403)', async () => {
    mock(seed(), { status: 403 });
    setup();
    expect(await screen.findByRole('heading', { name: 'Page not found' })).toBeInTheDocument();
  });
});

describe('confirm a suggestion', () => {
  it('asks first, then links, tells the admin and the item leaves the open list', async () => {
    const calls = mock();
    const { user } = setup();
    const marina = await cardOf('Marina Tower');
    await user.click(within(marina).getByRole('button', { name: /Confirm link/ }));
    const dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).getByText(/Link DATOMS site/)).toHaveTextContent('Marina Tower');
    expect(calls.some((c) => c.path.startsWith('confirm'))).toBe(false);
    expect(dialog).toHaveTextContent(
      /never in a project joins this one.*sees its earlier readings/,
    );
    expect(dialog).toHaveTextContent(/Unlinking the site later does not take that equipment out/);
    await user.click(within(dialog).getByRole('button', { name: 'Confirm link' }));
    expect(await screen.findByRole('status')).toHaveTextContent(/Linked site Marina Tower/);
    await waitFor(() =>
      expect(screen.queryByRole('heading', { name: 'Marina Tower', level: 2 })).toBeNull(),
    );
    expect(calls.filter((c) => c.path === `confirm ${ID(1)}`)).toHaveLength(1);
  });

  it.each([
    [
      'link_todo_suggestion_stale',
      'The suggestion is no longer valid: the exact-name match changed. Link the site from the project instead.',
      'The suggestion is out of date',
      true,
    ],
    [
      'project_retired',
      'The project is retired. Restore it first.',
      'The project is retired',
      true,
    ],
    [
      'source_already_linked',
      'This source id is already linked to a project. Unlink it first.',
      'Already linked',
      true,
    ],
    ['link_todo_not_open', 'The item is not open.', 'Already handled', false],
    ['link_todo_no_suggestion', 'The item has no suggested project.', 'No suggestion', false],
    ['data_busy', 'The data was busy.', 'Nexus was busy', false],
  ])(
    '409 %s ("%s") shows only "%s" and keeps the dialog open',
    async (code, detail, title, advice) => {
      mock(seed(), { confirm409: { code, detail } });
      const { user } = setup('/admin/linking', ['portfolio.read', 'admin.projects.manage']);
      const marina = await cardOf('Marina Tower');
      await user.click(within(marina).getByRole('button', { name: /Confirm link/ }));
      const dialog = await screen.findByRole('alertdialog');
      await user.click(within(dialog).getByRole('button', { name: 'Confirm link' }));
      const alert = await within(dialog).findByRole('alert');
      expect(alert).toHaveTextContent(title);
      expect(alert).not.toHaveTextContent(detail);
      // What the linking screen cannot do is done on the Projects screen: the words say so, with a link (Q171).
      const link = within(alert).queryByRole('link', { name: 'Open Admin, Projects' });
      if (advice) {
        expect(alert).toHaveTextContent(/ in Admin, Projects\./);
        expect(link).toHaveAttribute('href', '/admin/projects');
      } else {
        expect(alert).not.toHaveTextContent('Admin, Projects');
        expect(link).toBeNull();
      }
      expect(screen.getByRole('alertdialog')).toBeInTheDocument();
    },
  );
});

describe('the way to the admin Projects screen (S3-09, Q171)', () => {
  const manage = { name: /^Manage in Admin, Projects/ };

  it('each project an item names can be opened there, on its DATOMS sites', async () => {
    mock();
    setup('/admin/linking', ['portfolio.read', 'admin.projects.manage']);
    const marina = await cardOf('Marina Tower');
    expect(within(marina).getByRole('link', manage)).toHaveAttribute(
      'href',
      `/admin/projects/${PROJECT_A}?tab=sites`,
    );
    const creek = await cardOf('Creek Park');
    await waitFor(() => expect(within(creek).getAllByRole('link', manage)).toHaveLength(2));
    expect(within(creek).getByRole('link', { name: 'Open Admin, Projects' })).toBeInTheDocument();
  });

  it('without its permission the advice stays and no link is offered', async () => {
    mock();
    setup();
    const creek = await cardOf('Creek Park');
    expect(creek).toHaveTextContent('in Admin, Projects');
    await within(creek).findByRole('link', { name: NAME_B });
    expect(screen.queryByRole('link', { name: /Admin, Projects/ })).toBeNull();
  });
});

describe('a refusal the web does not know', () => {
  it.each([{ code: 'some_future_code' }, { code: 'constructor' }, {}])(
    '409 %o shows the detail of the API as received',
    async (code) => {
      mock(seed(), { confirm409: { ...code, detail: 'Something new happened.' } });
      const { user } = setup();
      await user.click(
        within(await cardOf('Marina Tower')).getByRole('button', { name: /Confirm link/ }),
      );
      const dialog = await screen.findByRole('alertdialog');
      await user.click(within(dialog).getByRole('button', { name: 'Confirm link' }));
      const alert = await within(dialog).findByRole('alert');
      expect(alert).toHaveTextContent('Not accepted');
      expect(alert).toHaveTextContent('Something new happened.');
    },
  );
});

describe('keyboard focus', () => {
  it('goes back to the opener on Escape and on Cancel, and to the notice when the item is done', async () => {
    mock();
    const { user } = setup();
    const open = within(await cardOf('Marina Tower')).getByRole('button', { name: /Confirm link/ });
    await user.click(open);
    await screen.findByRole('alertdialog');
    await user.keyboard('{Escape}');
    await waitFor(() => expect(open).toHaveFocus());
    await user.click(open);
    await user.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Cancel' }),
    );
    await waitFor(() => expect(open).toHaveFocus());
    await user.click(open);
    await user.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Confirm link' }),
    );
    await waitFor(() => expect(screen.getByRole('status')).toHaveFocus());
    expect(screen.getByRole('status')).toHaveTextContent(/Linked site Marina Tower/);
  });

  it('"Load more items" hands the focus to the first new item', async () => {
    mock(
      Array.from({ length: 30 }, (_, n) =>
        todo({ id: ID(n + 1), externalId: `S-${n + 1}`, name: `Site ${n + 1}` }),
      ),
    );
    const { user } = setup();
    await user.click(await screen.findByRole('button', { name: 'Load more items' }));
    await waitFor(() => expect(screen.getByText('S-26').closest('li')).toHaveFocus());
  });
});

describe('dismiss', () => {
  it('says dismissing blocks automatic linking and sends the optional reason', async () => {
    const calls = mock();
    const { user } = setup();
    const creek = await cardOf('Creek Park');
    await user.click(within(creek).getByRole('button', { name: /Dismiss/ }));
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveTextContent('Dismissing blocks automatic linking');
    await user.type(within(dialog).getByLabelText(/Reason \(optional/), 'Test yard');
    await user.click(within(dialog).getByRole('button', { name: 'Dismiss item' }));
    expect(await screen.findByRole('status')).toHaveTextContent(/Dismissed Creek Park/);
    expect(calls.find((c) => c.path === `dismiss ${ID(2)}`)!.body).toEqual({ reason: 'Test yard' });
    await waitFor(() =>
      expect(screen.queryByRole('heading', { name: 'Creek Park', level: 2 })).toBeNull(),
    );
  });

  it('an asset: says only the item goes, because its site decides its project', async () => {
    mock([
      todo({
        id: ID(70),
        entityType: 'asset',
        externalId: 'A-70',
        name: 'DG 70',
        reason: 'no_site',
      }),
    ]);
    const { user } = setup();
    await user.click(within(await cardOf('DG 70')).getByRole('button', { name: /Dismiss/ }));
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveTextContent('Nexus still places the asset there');
    expect(dialog).not.toHaveTextContent('blocks automatic linking');
    await user.click(within(dialog).getByRole('button', { name: 'Dismiss item' }));
    expect(await screen.findByRole('status')).toHaveTextContent(
      /Dismissed DG 70\. It is off this list/,
    );
  });

  it('sends an empty body when no reason is given', async () => {
    const calls = mock();
    const { user } = setup();
    const creek = await cardOf('Creek Park');
    await user.click(within(creek).getByRole('button', { name: /Dismiss/ }));
    await user.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Dismiss item' }),
    );
    await waitFor(() => expect(calls.some((c) => c.path === `dismiss ${ID(2)}`)).toBe(true));
    expect(calls.find((c) => c.path === `dismiss ${ID(2)}`)!.body).toEqual({});
  });
});

describe('dismiss refused', () => {
  it('a 422 on dismiss talks about the reason, not about confirming', async () => {
    mock();
    server.use(
      http.post('*/v1/admin/link-todo/:id/dismiss', () =>
        HttpResponse.json(
          {
            type: 'about:blank',
            title: 'Unprocessable',
            status: 422,
            detail: 'Validation failed.',
          },
          { status: 422, headers: { 'Content-Type': 'application/problem+json' } },
        ),
      ),
    );
    const { user } = setup();
    const creek = await cardOf('Creek Park');
    await user.click(within(creek).getByRole('button', { name: /Dismiss/ }));
    const dialog = await screen.findByRole('alertdialog');
    await user.click(within(dialog).getByRole('button', { name: 'Dismiss item' }));
    const alert = await within(dialog).findByRole('alert');
    expect(alert).toHaveTextContent('did not accept the reason');
    expect(alert).not.toHaveTextContent('can be confirmed');
  });
});

describe('accessibility', () => {
  it('has no axe violations with items and an open dialog', async () => {
    mock();
    const { user, container } = setup();
    const marina = await cardOf('Marina Tower');
    const before = await axe.run(container, { rules: { 'color-contrast': { enabled: false } } });
    expect(before.violations.map((v) => v.id)).toEqual([]);
    await user.click(within(marina).getByRole('button', { name: /Confirm link/ }));
    await screen.findByRole('alertdialog');
    const after = await axe.run(document.body, { rules: { 'color-contrast': { enabled: false } } });
    expect(after.violations.map((v) => v.id)).toEqual([]);
  });
});
