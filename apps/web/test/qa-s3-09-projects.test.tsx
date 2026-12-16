import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { delay, http, HttpResponse } from 'msw';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PermissionKey } from '@nexus/shared';
import { server } from '../src/test/server';
import {
  A,
  ADMIN_KEYS,
  B,
  ID,
  mockAdminProjects,
  openProjects,
  problem,
  project,
  setWidth,
  site,
  source,
} from './admin-projects-helpers';

/**
 * QA of S3-09 step 4: who sees what, the fields and the list, where the tests of the task leave something open
 * (admin-projects.test.tsx). The DATOMS sites and the equipment are in the other two qa-s3-09 files.
 */
const LIST = '/admin/projects';
const PAGE = `${LIST}/${A}`;
const SITES = `${PAGE}?tab=sites`;

afterEach(() => vi.unstubAllGlobals());

type User = ReturnType<typeof openProjects>['user'];
const heading = (name: string) => screen.findByRole('heading', { level: 1, name });
const save = (user: User) => user.click(screen.getByRole('button', { name: 'Save changes' }));
/** Replaces the text of a field in one go. */
const set = (label: string, value: string) =>
  fireEvent.change(screen.getByLabelText(label), { target: { value } });

describe('who sees what', () => {
  const WITHOUT: PermissionKey[] = ['admin.projects.manage', 'project.read'];
  const signedIn = (permissions: PermissionKey[], allProjects: boolean) => ({
    status: 'signed-in' as const,
    permissions,
    allProjects,
    userId: 'user-1',
    scopeKey: 'scope-1',
  });

  it.each([
    ['all projects, with the site list', true, ADMIN_KEYS, true, true],
    ['all projects, without the site list', true, WITHOUT, true, false],
    ['some projects, with the site list', false, ADMIN_KEYS, false, false],
    ['some projects, without the site list', false, WITHOUT, false, false],
  ])('%s', async (_who, allProjects, permissions, links, picks) => {
    const { calls } = mockAdminProjects({
      projects: [project({ sources: [source(11)] })],
      sites: [site(31)],
    });
    const { user } = openProjects(SITES, { allProjects, permissions });
    await screen.findByRole('heading', { level: 3, name: 'S-11' });
    const button = screen.queryByRole('button', { name: 'Link a site' });
    expect(button !== null).toBe(links);
    if (button) {
      await user.click(button);
      expect(screen.queryAllByRole('radio')).toHaveLength(picks ? 2 : 0);
    }
    await waitFor(() => expect(calls.some((c) => c.path === '/source-sites')).toBe(picks));
    expect(screen.getByRole('button', { name: /^Unlink/ })).toBeInTheDocument();
    await user.click(screen.getByRole('tab', { name: 'Equipment' }));
    await user.click(screen.getByRole('button', { name: 'Add equipment' }));
    expect(screen.queryByLabelText('Which assets') !== null).toBe(allProjects);
    await user.click(screen.getByRole('tab', { name: 'Details' }));
    expect(screen.getByLabelText('Name').hasAttribute('readonly')).toBe(!allProjects);
  });

  it('the site list permission goes while its list is open: an id can be typed, the list is not asked again', async () => {
    const { calls } = mockAdminProjects({ sites: [site(31)] });
    const { user, changeAccess } = openProjects(SITES);
    await user.click(await screen.findByRole('button', { name: 'Link a site' }));
    await screen.findByRole('option', { name: 'Site 31 (S-31)' });
    const asked = calls.filter((c) => c.path === '/source-sites').length;
    changeAccess(signedIn(WITHOUT, true));
    expect(screen.queryByRole('option', { name: 'Site 31 (S-31)' })).toBeNull();
    expect(screen.getByLabelText('Site id')).toBeInTheDocument();
    expect(calls.filter((c) => c.path === '/source-sites')).toHaveLength(asked);
  });

  it('the role gets smaller while the new-project form is open: the form goes', async () => {
    mockAdminProjects();
    const { changeAccess } = openProjects(`${LIST}/new`);
    await screen.findByLabelText('Name');
    set('Name', 'Half typed');
    changeAccess(signedIn(ADMIN_KEYS, false));
    expect(await heading('Page not found')).toBeInTheDocument();
  });

  it('a new project that is answered after a sign-out is stored for nobody', async () => {
    const { refuse } = mockAdminProjects();
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    refuse.set('POST', async () => {
      await held;
      return HttpResponse.json(project({ id: ID(900), name: 'Late one' }), { status: 201 });
    });
    const { user, router, client, changeAccess } = openProjects(`${LIST}/new`);
    await screen.findByLabelText('Name');
    set('Name', 'Late one');
    await user.click(screen.getByRole('button', { name: 'Create project' }));
    await waitFor(() => expect(client.isMutating()).toBe(1));
    changeAccess({ status: 'signed-out', permissions: [], allProjects: false });
    release();
    await waitFor(() => expect(client.isMutating()).toBe(0));
    expect(router.state.location.pathname).toBe(`${LIST}/new`);
    const cached = client
      .getQueryCache()
      .getAll()
      .map((query) => query.state.data);
    expect(JSON.stringify(cached)).not.toContain('Late one');
  });
});

describe('what the fields send', () => {
  it.each([
    ['zero and below zero', '0', '-55.5', { latitude: 0, longitude: -55.5 }],
    ['the far corners', '-90', '180', { latitude: -90, longitude: 180 }],
    ['spaces around and a plus sign', ' +1.5 ', ' 2 ', { latitude: 1.5, longitude: 2 }],
    ['both cleared', '', '', { latitude: null, longitude: null }],
  ])('a position: %s', async (_what, latitude, longitude, body) => {
    const { sent } = mockAdminProjects();
    const { user } = openProjects(PAGE);
    await heading('Marina Tower');
    set('Latitude', latitude);
    set('Longitude', longitude);
    await save(user);
    await screen.findByText('Saved.');
    expect(sent('PATCH', `/projects/${A}`)).toEqual([body]);
  });

  it.each([
    ['Latitude', '90.0001'],
    ['Latitude', '-91'],
    ['Latitude', '2e1'],
    ['Latitude', '٢٥'],
    ['Latitude', '25° N'],
    ['Latitude', ''],
    ['Longitude', '-180.5'],
    ['Longitude', 'NaN'],
    ['Longitude', ''],
  ])('%s "%s" is refused on its own field and nothing is sent', async (label, value) => {
    const { calls } = mockAdminProjects();
    const { user } = openProjects(PAGE);
    await heading('Marina Tower');
    set(label, value);
    await save(user);
    expect(screen.getByLabelText(label)).toBeInvalid();
    expect(screen.getByLabelText(label)).toHaveFocus();
    expect(document.querySelectorAll('[aria-invalid="true"]')).toHaveLength(1);
    expect(calls.filter((c) => c.method === 'PATCH')).toEqual([]);
  });

  it('a stored 0, 0 is a position, not an empty one', async () => {
    const zero = { latitude: 0, longitude: 0 };
    const { calls } = mockAdminProjects({
      projects: [
        project({
          ...zero,
          sources: [
            source(11, {
              sourceSite: { name: 'Zero', siteTypeName: null, ...zero, retiredAt: null },
            }),
          ],
        }),
      ],
    });
    const { user } = openProjects(PAGE);
    await heading('Marina Tower');
    expect(screen.getByLabelText('Latitude')).toHaveValue('0');
    await save(user);
    await screen.findByText(/Nothing was changed/);
    expect(calls.filter((c) => c.method === 'PATCH')).toEqual([]);
    await user.click(screen.getByRole('tab', { name: 'DATOMS sites' }));
    expect(await screen.findAllByText('Latitude 0,')).toHaveLength(2);
  });

  it('clearing a type and a position DATOMS gives asks first, and sends null', async () => {
    const { sent } = mockAdminProjects({
      projects: [project({ locationOrigin: 'source', typeOrigin: 'source' })],
    });
    const { user } = openProjects(PAGE);
    await heading('Marina Tower');
    set('Type', '');
    set('Latitude', '');
    set('Longitude', '');
    await save(user);
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveTextContent('Take over the position and the type from DATOMS?');
    expect(sent('PATCH', `/projects/${A}`)).toEqual([]);
    await user.click(within(dialog).getByRole('button', { name: 'Save changes' }));
    await screen.findByText('Saved.');
    expect(sent('PATCH', `/projects/${A}`)).toEqual([
      { type: null, latitude: null, longitude: null },
    ]);
  });

  it('every optional field can be cleared; the time zone cannot', async () => {
    const { sent } = mockAdminProjects({
      projects: [project({ address: 'a', consultantName: 'b', managerName: 'c' })],
    });
    const { user } = openProjects(PAGE);
    await heading('Marina Tower');
    for (const label of ['Code', 'Type', 'Address', 'Client', 'Consultant', 'Project manager']) {
      set(label, '   ');
    }
    await user.selectOptions(screen.getByLabelText('District'), 'No district');
    set('Time zone', '');
    await save(user);
    expect(screen.getByLabelText('Time zone')).toBeInvalid();
    expect(sent('PATCH', `/projects/${A}`)).toEqual([]);
    set('Time zone', 'Asia/Dubai');
    await save(user);
    await screen.findByText('Saved.');
    expect(sent('PATCH', `/projects/${A}`)).toEqual([
      {
        code: null,
        type: null,
        address: null,
        clientName: null,
        consultantName: null,
        managerName: null,
        districtId: null,
      },
    ]);
  });

  it('Arabic, markup and very long text is sent and shown as it is', async () => {
    const name = 'برج المارينا <b>2</b>';
    const clientName = '<img src=x onerror=alert(1)>';
    const address = 'ش'.repeat(500);
    const { sent } = mockAdminProjects();
    const { user, container } = openProjects(PAGE);
    await heading('Marina Tower');
    set('Name', name);
    set('Client', clientName);
    set('Address', address);
    expect(screen.getByLabelText('Name')).toHaveAttribute('dir', 'auto');
    await save(user);
    expect(await heading(name)).toBeInTheDocument();
    expect(container.querySelector('h1 b, img[src="x"]')).toBeNull();
    expect(sent('PATCH', `/projects/${A}`)).toEqual([{ name, clientName, address }]);
  });

  it.each(['{"type":"Polygon"', '"Polygon"', 'null', '12'])(
    'a boundary of %s is refused before it is sent',
    async (text) => {
      const { calls } = mockAdminProjects();
      const { user } = openProjects(PAGE);
      await heading('Marina Tower');
      set('Boundary (GeoJSON)', text);
      await save(user);
      expect(screen.getByLabelText('Boundary (GeoJSON)')).toHaveAccessibleDescription(
        /This is not GeoJSON/,
      );
      expect(calls.filter((c) => c.method === 'PATCH')).toEqual([]);
    },
  );

  it('the stored boundary written with other spaces is no change; emptied, it is null', async () => {
    const ring = [
      [55, 25],
      [55, 26],
      [56, 26],
      [55, 25],
    ];
    const boundary = { type: 'Polygon' as const, coordinates: [ring] };
    const { sent } = mockAdminProjects({ projects: [project({ boundary })] });
    const { user } = openProjects(PAGE);
    await heading('Marina Tower');
    set('Boundary (GeoJSON)', JSON.stringify(boundary, null, 2));
    await save(user);
    await screen.findByText(/Nothing was changed/);
    set('Boundary (GeoJSON)', '');
    await save(user);
    await screen.findByText('Saved.');
    expect(sent('PATCH', `/projects/${A}`)).toEqual([{ boundary: null }]);
  });

  it.each([
    ['name', 'Name'],
    ['code', 'Code'],
    ['state', 'State'],
    ['type', 'Type'],
    ['districtId', 'District'],
    ['address', 'Address'],
    ['latitude', 'Latitude'],
    ['longitude', 'Longitude'],
    ['clientName', 'Client'],
    ['consultantName', 'Consultant'],
    ['managerName', 'Project manager'],
    ['timezone', 'Time zone'],
    ['boundary', 'Boundary (GeoJSON)'],
  ])('a 422 of the API for %s stands on "%s" only, with the focus there', async (path, label) => {
    const { refuse } = mockAdminProjects();
    refuse.set('PATCH', () =>
      problem(422, undefined, { errors: [{ path, message: 'Must be something else.' }] }),
    );
    const { user } = openProjects(PAGE);
    await heading('Marina Tower');
    set('Client', 'Other');
    await save(user);
    await waitFor(() =>
      expect(screen.getByLabelText(label)).toHaveAccessibleDescription(/Must be something else\./),
    );
    expect(screen.getByLabelText(label)).toHaveFocus();
    expect(document.querySelectorAll('[aria-invalid="true"]')).toHaveLength(1);
    expect(document.body).not.toHaveTextContent('RAW DETAIL');
  });

  it('two administrators at once: only my field is sent, and the other change shows after the save', async () => {
    const mock = mockAdminProjects();
    const { user } = openProjects(PAGE);
    await heading('Marina Tower');
    set('Client', 'My client');
    Object.assign(mock.projects[0]!, { address: 'Their street', managerName: 'Their manager' });
    await save(user);
    await screen.findByText('Saved.');
    expect(mock.sent('PATCH', `/projects/${A}`)).toEqual([{ clientName: 'My client' }]);
    expect(screen.getByLabelText('Address')).toHaveValue('Their street');
    expect(screen.getByLabelText('Project manager')).toHaveValue('Their manager');
    expect(screen.queryByText('Not saved yet')).toBeNull();
  });

  it('an edit that is not saved survives a change made on another tab', async () => {
    mockAdminProjects({ projects: [project({ sources: [source(11)] })] });
    const { user } = openProjects(PAGE);
    await heading('Marina Tower');
    set('Address', 'Pier 7');
    await user.click(screen.getByRole('tab', { name: 'DATOMS sites' }));
    await user.click(await screen.findByRole('button', { name: /Let it fill/ }));
    await screen.findByText(/S-11 now fills/);
    await user.click(screen.getByRole('tab', { name: 'Details' }));
    expect(screen.getByLabelText('Address')).toHaveValue('Pier 7');
    expect(screen.getByText('Not saved yet')).toBeInTheDocument();
  });

  it('BUG B3 a retired project shows what was typed and never saved as if it were stored', async () => {
    mockAdminProjects();
    const { user } = openProjects(PAGE);
    await heading('Marina Tower');
    set('Client', 'Never saved');
    await user.click(screen.getByRole('button', { name: 'Retire project' }));
    const dialog = await screen.findByRole('alertdialog');
    await user.click(within(dialog).getByRole('button', { name: 'Retire project' }));
    await screen.findByText(/Marina Tower is retired\./);
    // Either the stored value, or the words that this one is not stored.
    const client = screen.getByLabelText<HTMLInputElement>('Client');
    expect(client).toBeDisabled();
    expect(client.value === 'Client One' || screen.queryByText('Not saved yet') !== null).toBe(
      true,
    );
  });
});

describe('the list', () => {
  const many = () =>
    Array.from({ length: 30 }, (_, n) =>
      project({ id: ID(100 + n), name: `Project ${String(n + 1).padStart(2, '0')}` }),
    );
  const marinaAndCreek = () => [project(), project({ id: B, name: 'Creek Yard', state: 'in_bid' })];

  it('Back and Forward of the browser bring the same filters, the search box too', async () => {
    setWidth(1440);
    const { calls } = mockAdminProjects({ projects: marinaAndCreek() });
    const { user, router, client } = openProjects(LIST);
    await screen.findByRole('link', { name: 'Creek Yard' });
    await screen.findByRole('option', { name: 'In bid' });
    await user.type(screen.getByLabelText('Search name or code'), 'creek');
    // At once, before the search is written: no filter may lose another.
    await user.selectOptions(screen.getByLabelText('State'), 'In bid');
    await user.selectOptions(screen.getByLabelText('Status'), 'all');
    const view = '?q=creek&state=in_bid&status=all';
    await waitFor(() => expect(router.state.location.search).toBe(view));
    // The list for this view, not the one before it.
    await waitFor(() => {
      expect(calls.some((c) => c.query.get('q') === 'creek')).toBe(true);
      expect(client.isFetching()).toBe(0);
    });
    await user.click(await screen.findByRole('link', { name: 'Creek Yard' }));
    await heading('Creek Yard');
    await act(() => router.navigate(-1));
    expect(await screen.findByRole('link', { name: 'Creek Yard' })).toBeInTheDocument();
    expect(router.state.location.search).toBe(view);
    expect(screen.getByLabelText('Search name or code')).toHaveValue('creek');
    expect(screen.getByLabelText('State')).toHaveValue('in_bid');
    expect(screen.getByLabelText('Status')).toHaveValue('all');
    await act(() => router.navigate(1));
    expect(await heading('Creek Yard')).toBeInTheDocument();
  });

  it('the last page: the focus goes to the first project it brought', async () => {
    mockAdminProjects({ projects: many() });
    const { user } = openProjects(LIST);
    const more = await screen.findByRole('button', { name: 'Load more projects' });
    more.focus();
    await user.keyboard('{Enter}');
    await screen.findByText('30 projects shown, by name');
    const first = screen.getByRole('link', { name: 'Project 26' });
    await waitFor(() => expect(document.activeElement).toContainElement(first));
    expect(document.body).not.toHaveFocus();
  });

  it('a refused "Load more" takes the names away (L2)', async () => {
    const { refuse } = mockAdminProjects({ projects: many() });
    const { user } = openProjects(LIST);
    const more = await screen.findByRole('button', { name: 'Load more projects' });
    refuse.set('GET /projects', () => problem(403));
    await user.click(more);
    expect(await heading('Page not found')).toBeInTheDocument();
    expect(document.body).not.toHaveTextContent('Project 01');
  });

  it('a failed refresh keeps the rows and says so', async () => {
    const { refuse } = mockAdminProjects();
    const { client } = openProjects(LIST);
    await screen.findByRole('link', { name: 'Marina Tower' });
    refuse.set('GET /projects', () => problem(500));
    void client.invalidateQueries();
    expect((await screen.findAllByText(/Could not refresh/)).length).toBeGreaterThan(0);
    expect(screen.getByRole('link', { name: 'Marina Tower' })).toBeInTheDocument();
  });

  it('nothing yet, and nothing in the access of a scoped administrator, are said apart', async () => {
    mockAdminProjects({ projects: [] });
    const { unmount } = openProjects(LIST);
    expect(await screen.findByText(/Nexus holds no active project yet/)).toBeInTheDocument();
    unmount();
    openProjects(LIST, { allProjects: false });
    expect(
      await screen.findByText('No active project is in your project access.'),
    ).toBeInTheDocument();
  });

  it('BUG B4 the state names did not load: the state filter in force reads "Any state"', async () => {
    mockAdminProjects({ projects: marinaAndCreek() });
    server.use(http.get('*/v1/config', () => problem(500)));
    openProjects(`${LIST}?state=in_bid`);
    await screen.findByRole('link', { name: 'Creek Yard' });
    expect(screen.queryByRole('link', { name: 'Marina Tower' })).toBeNull();
    expect(screen.getByLabelText('State')).not.toHaveDisplayValue('Any state');
  });

  it('the state names may come after the projects: the filter then shows its name', async () => {
    mockAdminProjects({ projects: marinaAndCreek() });
    // Late, then answered by the usual fake.
    server.use(http.get('*/v1/config', () => delay(300)));
    openProjects(`${LIST}?state=in_bid`);
    await screen.findByRole('link', { name: 'Creek Yard' });
    await waitFor(() => expect(screen.getByLabelText('State')).toHaveDisplayValue('In bid'));
  });
});
