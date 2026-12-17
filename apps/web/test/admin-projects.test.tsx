import { screen, waitFor, within } from '@testing-library/react';
import type { QueryClient } from '@tanstack/react-query';
import { delay, http, HttpResponse } from 'msw';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { server } from '../src/test/server';
import {
  A,
  ADMIN_KEYS,
  asset,
  B,
  CREEK,
  ID,
  mockAdminProjects,
  openProjects,
  problem,
  project,
  setWidth,
  source,
  violations,
} from './admin-projects-helpers';

/** The admin Projects screen (S3-09): the list, a new project, its fields, and retire / restore. */
const LIST = '/admin/projects';
const PAGE = `${LIST}/${A}`;

afterEach(() => vi.unstubAllGlobals());

/** Every cached answer for one project, whoever it was read for. */
const storedProjects = (client: QueryClient, id: string) =>
  client
    .getQueryCache()
    .findAll({ queryKey: ['admin', 'projects'] })
    .filter((query) => query.queryKey.at(-1) === id && query.state.data !== undefined)
    .map((query) => query.state.data);

const heading = (name: string) => screen.findByRole('heading', { level: 1, name });
const alertText = async () => (await screen.findByRole('alert')).textContent;

describe('the list', () => {
  const seed = () => [
    project({ sources: [source(11)] }),
    project({ id: B, name: 'Creek Yard', code: null, state: 'in_bid', district: null }),
    project({ id: ID(3), name: 'Old Depot', code: 'OD', retiredAt: '2026-12-02T20:30:00.000Z' }),
  ];

  it.each([390, 768, 1440])('shows each project with its counts at %i px', async (width) => {
    setWidth(width);
    mockAdminProjects({ projects: seed(), assets: [asset(21, { projectId: A })] });
    const { container } = openProjects(LIST);
    const link = await screen.findByRole('link', { name: 'Marina Tower' });
    expect(link).toHaveAttribute('href', PAGE);
    const row = link.closest(width >= 1280 ? 'tr' : 'article') as HTMLElement;
    expect(row).toHaveTextContent('MT-01');
    expect(row).toHaveTextContent('Dubai Marina');
    expect(await within(row).findByText('Active')).toBeInTheDocument();
    expect(within(row).getAllByText('1')).toHaveLength(2);
    const creek = screen.getByRole('link', { name: 'Creek Yard' });
    const other = creek.closest(width >= 1280 ? 'tr' : 'article') as HTMLElement;
    expect(other).toHaveTextContent('None linked');
    expect(other).toHaveTextContent('No code');
    expect(other).toHaveTextContent('No district');
    expect(screen.queryByText('Old Depot')).toBeNull();
    expect(await violations(container)).toEqual([]);
  });

  it('reads the filters from the URL, sends them and writes changes back', async () => {
    const { calls } = mockAdminProjects({ projects: seed() });
    const { user, router } = openProjects(`${LIST}?status=retired`);
    expect(await screen.findByRole('link', { name: 'Old Depot' })).toBeInTheDocument();
    expect(screen.getByText(/03 Dec 2026, 00:30:00 \(Dubai\)/)).toBeInTheDocument();

    await user.selectOptions(screen.getByLabelText('Status'), 'all');
    await user.selectOptions(screen.getByLabelText('DATOMS site'), 'No DATOMS site linked');
    // The state names come from /config, which may answer after the projects.
    await screen.findByRole('option', { name: 'In bid' });
    await user.selectOptions(screen.getByLabelText('State'), 'In bid');
    await user.type(screen.getByLabelText('Search name or code'), 'creek​');
    await waitFor(() =>
      expect(router.state.location.search).toBe('?q=creek&state=in_bid&status=all&linked=false'),
    );
    await waitFor(() => {
      const query = calls.filter((c) => c.path === '/projects').at(-1)!.query;
      expect(Object.fromEntries(query)).toMatchObject({
        q: 'creek',
        state: 'in_bid',
        status: 'all',
        awaitingSource: 'true',
      });
    });
    // After that request: the list before it also had this link, and goes while the new one loads.
    await waitFor(() =>
      expect(screen.getByRole('link', { name: 'Creek Yard' })).toBeInTheDocument(),
    );
  });

  it('the state names did not load: the filter in force stays, says why, and can still be cleared', async () => {
    const { calls } = mockAdminProjects();
    server.use(http.get('*/v1/config', () => problem(500)));
    const { user } = openProjects(`${LIST}?state=active`);
    await screen.findByRole('link', { name: 'Marina Tower' });
    expect(screen.getByLabelText('State')).toHaveDisplayValue('active');
    expect(await alertText()).toContain('The states could not be loaded.');
    await user.selectOptions(screen.getByLabelText('State'), 'Any state');
    await waitFor(() => expect(calls.at(-1)!.query.get('state')).toBeNull());
  });

  it('nothing found: the filters can be cleared, the search box too', async () => {
    mockAdminProjects({ projects: seed() });
    const { user, router } = openProjects(`${LIST}?q=nothing&state=made_up`);
    await user.click(await screen.findByRole('button', { name: 'Clear the filters' }));
    expect(await screen.findByRole('link', { name: 'Marina Tower' })).toBeInTheDocument();
    expect(router.state.location.search).toBe('');
    expect(screen.getByLabelText('Search name or code')).toHaveValue('');
  });

  it('loads more by cursor, and a failed page keeps the rows', async () => {
    const many = Array.from({ length: 30 }, (_, n) =>
      project({ id: ID(100 + n), name: `Project ${String(n + 1).padStart(2, '0')}` }),
    );
    const { refuse } = mockAdminProjects({ projects: many });
    const { user } = openProjects(LIST);
    expect(await screen.findByText('25 projects shown, by name, more available')).toBeVisible();
    refuse.set('GET /projects', () => problem(500));
    await user.click(screen.getByRole('button', { name: 'Load more projects' }));
    expect(await alertText()).toContain('Service problem');
    expect(screen.getByRole('link', { name: 'Project 25' })).toBeInTheDocument();
    refuse.clear();
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('30 projects shown, by name')).toBeInTheDocument();
    await waitFor(() =>
      expect(screen.getByRole('link', { name: 'Project 26' })).toBeInTheDocument(),
    );
  });

  it('offers "New project" only to a role with all projects', async () => {
    mockAdminProjects();
    openProjects(LIST);
    expect(await screen.findByRole('link', { name: 'New project' })).toHaveAttribute(
      'href',
      `${LIST}/new`,
    );
  });

  it('a scoped administrator has the list, no "New project", and the page for it does not exist', async () => {
    mockAdminProjects();
    const { router } = openProjects(LIST, { allProjects: false });
    await screen.findByRole('link', { name: 'Marina Tower' });
    expect(screen.queryByRole('link', { name: 'New project' })).toBeNull();
    await router.navigate(`${LIST}/new`);
    expect(await heading('Page not found')).toBeInTheDocument();
  });

  it('a first load that fails says so and can be tried again; a refusal is the not-found page', async () => {
    const { refuse } = mockAdminProjects();
    refuse.set('GET /projects', () => problem(500));
    const { user, unmount } = openProjects(LIST);
    expect(await alertText()).toContain('Service problem');
    refuse.clear();
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('link', { name: 'Marina Tower' })).toBeInTheDocument();
    unmount();
    refuse.set('GET /projects', () => problem(403));
    openProjects(LIST);
    expect(await heading('Page not found')).toBeInTheDocument();
  });
});

describe('a new project', () => {
  it('sends only what was filled, opens the new project and says what is next', async () => {
    const { sent } = mockAdminProjects();
    const { user, router, container } = openProjects(`${LIST}/new`);
    await user.type(await screen.findByLabelText('Name'), '  Al Reem Villas ');
    await user.selectOptions(await screen.findByLabelText('District'), 'Al Reem (Abu Dhabi)');
    await screen.findByRole('option', { name: 'In bid' });
    await user.selectOptions(screen.getByLabelText('State'), 'In bid');
    await user.type(screen.getByLabelText('Latitude'), '24.5');
    await user.type(screen.getByLabelText('Longitude'), '54.4');
    expect(await violations(container)).toEqual([]);
    await user.click(screen.getByRole('button', { name: 'Create project' }));
    expect(await heading('Al Reem Villas')).toBeInTheDocument();
    expect(sent('POST', '/projects')).toEqual([
      {
        name: 'Al Reem Villas',
        districtId: CREEK,
        state: 'in_bid',
        latitude: 24.5,
        longitude: 54.4,
      },
    ]);
    expect(router.state.location.pathname).toBe(`${LIST}/${ID(900)}`);
    expect(screen.getByText(/The project was created\. Next/)).toBeInTheDocument();
  });

  it('refuses what cannot be sent, on its field, with the focus there', async () => {
    const { calls } = mockAdminProjects();
    const { user } = openProjects(`${LIST}/new`);
    const name = await screen.findByLabelText('Name');
    const create = screen.getByRole('button', { name: 'Create project' });
    await user.click(create);
    expect(name).toHaveAccessibleDescription(/Give the project a name/);
    expect(name).toHaveFocus();
    await user.type(name, 'X');
    await user.type(screen.getByLabelText('Latitude'), '25,2');
    await user.click(create);
    expect(screen.getByLabelText('Latitude')).toHaveAccessibleDescription(/a number from -90/);
    await user.clear(screen.getByLabelText('Latitude'));
    await user.type(screen.getByLabelText('Latitude'), '25.2');
    await user.click(create);
    expect(screen.getByLabelText('Longitude')).toHaveAccessibleDescription(/both latitude and/);
    await user.type(screen.getByLabelText('Longitude'), '181');
    await user.click(create);
    expect(screen.getByLabelText('Longitude')).toHaveAccessibleDescription(/from -180 to 180/);
    expect(calls.filter((c) => c.method === 'POST')).toEqual([]);
  });

  it.each([
    ['project_name_taken', 409, 'Name', /Another active project has this name/],
    ['project_code_taken', 409, 'Code', /A retired project keeps its code/],
    ['unknown_district', 422, 'District', /no longer has this district/],
    ['unknown_time_zone', 422, 'Time zone', /Use a name such as Asia\/Dubai/],
  ])(
    '%s is explained on its field, without the words of the API',
    async (code, status, label, text) => {
      const { refuse } = mockAdminProjects();
      refuse.set('POST', () => problem(status, code));
      const { user } = openProjects(`${LIST}/new`);
      await user.type(await screen.findByLabelText('Name'), 'X');
      await user.click(screen.getByRole('button', { name: 'Create project' }));
      await waitFor(() => expect(screen.getByLabelText(label)).toHaveAccessibleDescription(text));
      expect(screen.getByLabelText(label)).toHaveFocus();
      expect(document.body).not.toHaveTextContent('RAW DETAIL');
      // What was typed is still there.
      expect(screen.getByLabelText('Name')).toHaveValue('X');
    },
  );

  it('shows the errors of the API for a boundary on that field, opening "Advanced"', async () => {
    const { refuse, sent } = mockAdminProjects();
    const { user, container } = openProjects(`${LIST}/new`);
    await user.type(await screen.findByLabelText('Name'), 'X');
    const boundary = screen.getByLabelText('Boundary (GeoJSON)');
    await user.click(boundary);
    await user.paste('not json');
    await user.click(screen.getByRole('button', { name: 'Create project' }));
    expect(boundary).toHaveAccessibleDescription(/This is not GeoJSON/);
    expect(container.querySelector('details')).toHaveAttribute('open');
    refuse.set('POST', () =>
      problem(422, undefined, {
        errors: [{ path: 'boundary.coordinates.0', message: 'A ring must be closed.' }],
      }),
    );
    await user.clear(boundary);
    await user.paste('{"type":"Polygon","coordinates":[[[55,25],[55,26],[56,26],[56,25]]]}');
    await user.click(screen.getByRole('button', { name: 'Create project' }));
    await waitFor(() =>
      expect(boundary).toHaveAccessibleDescription(
        /boundary\.coordinates\.0: A ring must be closed/,
      ),
    );
    expect(sent('POST', '/projects')[0]).toMatchObject({ boundary: { type: 'Polygon' } });
  });

  it.each([
    [403, undefined, /needs a role that covers all projects/],
    [409, 'data_busy', /nothing was changed\. Try again/],
    [409, 'a_new_code', /RAW DETAIL/],
    [500, undefined, /may or may not have been made/],
  ])('%i %s in plain words', async (status, code, text) => {
    const { refuse } = mockAdminProjects();
    refuse.set('POST', () => problem(status, code));
    const { user } = openProjects(`${LIST}/new`);
    await user.type(await screen.findByLabelText('Name'), 'X');
    await user.click(screen.getByRole('button', { name: 'Create project' }));
    expect(await alertText()).toMatch(text);
  });

  it('a late answer does not take the person away from another page', async () => {
    const { refuse } = mockAdminProjects();
    let answered = false;
    refuse.set('POST', async () => {
      await delay(150);
      answered = true;
      return HttpResponse.json(project({ id: ID(900), name: 'Late' }), { status: 201 });
    });
    const { user, router } = openProjects(`${LIST}/new`);
    await user.type(await screen.findByLabelText('Name'), 'Late');
    await user.click(screen.getByRole('button', { name: 'Create project' }));
    await router.navigate(PAGE);
    await heading('Marina Tower');
    await waitFor(() => expect(answered).toBe(true));
    await delay(50);
    expect(router.state.location.pathname).toBe(PAGE);
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Marina Tower');
  });
});

describe('the fields of a project', () => {
  it('shows every stored field, the owners, and no axe violation', async () => {
    mockAdminProjects({
      projects: [project({ locationOrigin: 'source', address: 'Street 5', managerName: 'Sara' })],
    });
    const { container } = openProjects(PAGE);
    await heading('Marina Tower');
    const value = (label: string) => screen.getByLabelText<HTMLInputElement>(label).value;
    expect(value('Name')).toBe('Marina Tower');
    expect(value('Code')).toBe('MT-01');
    expect(value('Type')).toBe('Residential');
    expect(value('Address')).toBe('Street 5');
    expect(value('Latitude')).toBe('25.08');
    expect(value('Longitude')).toBe('55.14');
    expect(value('Client')).toBe('Client One');
    expect(value('Project manager')).toBe('Sara');
    expect(value('Time zone')).toBe('Asia/Dubai');
    expect(await screen.findByRole('option', { name: 'Dubai Marina (Dubai)' })).toHaveProperty(
      'selected',
      true,
    );
    expect(screen.getByRole('group', { name: /Position From DATOMS/ })).toBeInTheDocument();
    expect(screen.getAllByText('Set by an admin')).toHaveLength(1);
    expect(await violations(container)).toEqual([]);
  });

  it('sends only the changed fields, null for a cleared one, and shows what was stored', async () => {
    const { sent } = mockAdminProjects();
    const { user } = openProjects(PAGE);
    await heading('Marina Tower');
    const code = screen.getByLabelText('Code');
    await user.clear(code);
    await user.type(screen.getByLabelText('Consultant'), ' Consult Co ');
    expect(screen.getByText('Not saved yet')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Save changes' }));
    expect(await screen.findByText('Saved.')).toBeInTheDocument();
    expect(sent('PATCH', `/projects/${A}`)).toEqual([{ code: null, consultantName: 'Consult Co' }]);
    expect(screen.getByLabelText('Consultant')).toHaveValue('Consult Co');
    expect(screen.queryByText('Not saved yet')).toBeNull();
  });

  it('sends both coordinates when one changes; an admin-owned position is not asked about', async () => {
    const { sent } = mockAdminProjects();
    const { user } = openProjects(PAGE);
    await heading('Marina Tower');
    await user.type(screen.getByLabelText('Latitude'), '1');
    await user.click(screen.getByRole('button', { name: 'Save changes' }));
    await screen.findByText('Saved.');
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(sent('PATCH', `/projects/${A}`)).toEqual([{ latitude: 25.081, longitude: 55.14 }]);
  });

  it('the same value written another way, or nothing changed, sends nothing', async () => {
    const { calls } = mockAdminProjects();
    const { user } = openProjects(PAGE);
    await heading('Marina Tower');
    await user.type(screen.getByLabelText('Latitude'), '0000001');
    await user.type(screen.getByLabelText('Name'), '  ');
    await user.click(screen.getByRole('button', { name: 'Save changes' }));
    expect(await screen.findByText(/Nothing was changed/)).toBeInTheDocument();
    expect(calls.filter((c) => c.method !== 'GET')).toEqual([]);
  });

  it('asks before taking a field over from DATOMS, and Cancel saves nothing', async () => {
    const { sent, calls } = mockAdminProjects({
      projects: [project({ locationOrigin: 'source', typeOrigin: 'source' })],
    });
    const { user } = openProjects(PAGE);
    await heading('Marina Tower');
    expect(screen.getAllByText('From DATOMS')).toHaveLength(2);
    await user.type(screen.getByLabelText('Type'), ' tower');
    await user.type(screen.getByLabelText('Longitude'), '2');
    const save = screen.getByRole('button', { name: 'Save changes' });
    await user.click(save);
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveTextContent('Take over the position and the type from DATOMS?');
    expect(dialog).toHaveTextContent('DATOMS will no longer update them');
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(calls.filter((c) => c.method === 'PATCH')).toEqual([]);
    await waitFor(() => expect(save).toHaveFocus());
    await user.click(save);
    await user.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Save changes' }),
    );
    await screen.findByText('Saved.');
    expect(sent('PATCH', `/projects/${A}`)).toEqual([
      { type: 'Residential tower', latitude: 25.08, longitude: 55.142 },
    ]);
    await waitFor(() => expect(screen.getAllByText('Set by an admin')).toHaveLength(2));
  });

  it('another field of a project DATOMS feeds is saved without the question', async () => {
    const { sent } = mockAdminProjects({
      projects: [project({ locationOrigin: 'source', typeOrigin: 'source' })],
    });
    const { user } = openProjects(PAGE);
    await heading('Marina Tower');
    await user.type(screen.getByLabelText('Address'), 'Pier 7');
    await user.click(screen.getByRole('button', { name: 'Save changes' }));
    await screen.findByText('Saved.');
    expect(sent('PATCH', `/projects/${A}`)).toEqual([{ address: 'Pier 7' }]);
  });

  it('edits survive another tab, and can be undone', async () => {
    mockAdminProjects();
    const { user } = openProjects(PAGE);
    await heading('Marina Tower');
    await user.type(screen.getByLabelText('Address'), 'Pier 7');
    await user.click(screen.getByRole('tab', { name: 'DATOMS sites' }));
    await screen.findByText('No DATOMS site is linked');
    await user.click(screen.getByRole('tab', { name: 'Details' }));
    expect(screen.getByLabelText('Address')).toHaveValue('Pier 7');
    await user.click(screen.getByRole('button', { name: 'Undo changes' }));
    expect(screen.getByLabelText('Address')).toHaveValue('');
    expect(screen.getByText('Your changes were undone.')).toHaveFocus();
  });

  it('keeps what was typed while a save was running', async () => {
    const { refuse, projects } = mockAdminProjects();
    // The save ends only after the typing: typing after it would clear "Saved.".
    let finishSave = () => {};
    const typed = new Promise<void>((resolve) => (finishSave = resolve));
    refuse.set('PATCH', async () => {
      await typed;
      return HttpResponse.json(Object.assign(projects[0]!, { address: 'Pier 7' }));
    });
    const { user } = openProjects(PAGE);
    await heading('Marina Tower');
    await user.type(screen.getByLabelText('Address'), 'Pier 7');
    await user.click(screen.getByRole('button', { name: 'Save changes' }));
    await user.type(screen.getByLabelText('Project manager'), 'Sara');
    expect(screen.getByRole('button', { name: 'Saving…' })).toBeInTheDocument();
    finishSave();
    await screen.findByText('Saved.');
    expect(screen.getByLabelText('Project manager')).toHaveValue('Sara');
    expect(screen.getByText('Not saved yet')).toBeInTheDocument();
  });

  it('a project retired in the meantime: said so, and the page shows it', async () => {
    const { refuse, projects } = mockAdminProjects();
    refuse.set('PATCH', () => {
      projects[0]!.retiredAt = '2026-12-02T20:30:00.000Z';
      return problem(409, 'project_retired');
    });
    const { user } = openProjects(PAGE);
    await heading('Marina Tower');
    await user.type(screen.getByLabelText('Address'), 'x');
    await user.click(screen.getByRole('button', { name: 'Save changes' }));
    expect(await screen.findByText(/cannot be changed until it is restored/)).toBeInTheDocument();
    expect(screen.getByLabelText('Address')).toBeDisabled();
    expect(screen.getByLabelText('Address')).toHaveValue('');
    expect(screen.getByText(/Your changes that were not saved were dropped/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Save changes' })).toBeNull();
  });

  it('a scoped administrator edits the other fields, but not the name or the code', async () => {
    const { sent } = mockAdminProjects();
    const { user } = openProjects(PAGE, { allProjects: false });
    await heading('Marina Tower');
    expect(screen.getByLabelText('Name')).toHaveAttribute('readonly');
    expect(screen.getByLabelText('Code')).toHaveAccessibleDescription(/covers all projects/);
    await user.type(screen.getByLabelText('Address'), 'Pier 7');
    await user.click(screen.getByRole('button', { name: 'Save changes' }));
    await screen.findByText('Saved.');
    expect(sent('PATCH', `/projects/${A}`)).toEqual([{ address: 'Pier 7' }]);
  });

  it('a refused save blames the name only when the name was sent and the role is too small (L4)', async () => {
    const { refuse } = mockAdminProjects();
    refuse.set('PATCH', () => problem(403));
    const { user, changeAccess } = openProjects(PAGE);
    await heading('Marina Tower');
    const save = async () => {
      await user.click(screen.getByRole('button', { name: 'Save changes' }));
      return alertText();
    };
    // Every project, and still refused: the name is not the reason.
    await user.type(screen.getByLabelText('Name'), ' 2');
    expect(await save()).toContain('You do not have access to this');
    await user.click(screen.getByRole('button', { name: 'Undo changes' }));
    await user.type(screen.getByLabelText('Address'), 'Pier 7');
    const scoped = {
      status: 'signed-in' as const,
      permissions: ADMIN_KEYS,
      allProjects: false,
      userId: 'user-1',
      scopeKey: 'scope-1',
    };
    changeAccess(scoped);
    expect(await save()).not.toContain('name or the code');
    // The role became smaller while a new name was typed.
    changeAccess({ ...scoped, allProjects: true });
    await user.type(screen.getByLabelText('Name'), ' 2');
    changeAccess(scoped);
    expect(await save()).toContain('Changing the name or the code needs a role that covers all');
  });

  it('shows the position on the map only when asked', async () => {
    mockAdminProjects();
    const { user } = openProjects(PAGE);
    await heading('Marina Tower');
    expect(screen.queryByRole('region', { name: 'Project position' })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Show on the map' }));
    expect(await screen.findByRole('region', { name: 'Project position' })).toBeInTheDocument();
  });

  it('districts that did not load: the stored one stays and nothing is changed by opening the form', async () => {
    const { refuse } = mockAdminProjects();
    refuse.set('GET /districts', () => problem(500));
    openProjects(PAGE);
    expect(await screen.findByText(/The districts could not be loaded/)).toBeInTheDocument();
    expect(screen.getByLabelText('District')).toHaveDisplayValue('Dubai Marina (Dubai)');
    expect(screen.queryByText('Not saved yet')).toBeNull();
  });
});

describe('one page per project id', () => {
  it('an id that is not a UUID, an unknown one and one out of scope are the not-found page', async () => {
    const { calls } = mockAdminProjects();
    const { router } = openProjects(`${LIST}/nonsense`);
    expect(await heading('Page not found')).toBeInTheDocument();
    expect(calls).toEqual([]);
    await router.navigate(`${LIST}/${ID(77)}`);
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(await heading('Page not found')).toBeInTheDocument();
  });

  it('an edit, an open dialog and a late answer stay with their own project', async () => {
    const { refuse, projects } = mockAdminProjects({
      projects: [project(), project({ id: B, name: 'Creek Yard', address: null })],
    });
    refuse.set(`PATCH /projects/${A}`, async () => {
      await delay(200);
      return HttpResponse.json(Object.assign(projects[0]!, { address: 'Pier 7' }));
    });
    const { user, router, client } = openProjects(PAGE);
    await heading('Marina Tower');
    await user.type(screen.getByLabelText('Address'), 'Pier 7');
    await user.click(screen.getByRole('button', { name: 'Save changes' }));
    await user.click(screen.getByRole('button', { name: 'Retire project' }));
    await screen.findByRole('alertdialog');
    await router.navigate(`${LIST}/${B}`);
    await heading('Creek Yard');
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(screen.getByLabelText('Address')).toHaveValue('');
    await waitFor(() =>
      expect(storedProjects(client, A)).toEqual([expect.objectContaining({ address: 'Pier 7' })]),
    );
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Creek Yard');
    expect(screen.getByLabelText('Address')).toHaveValue('');
    expect(screen.queryByText('Saved.')).toBeNull();
  });

  it.each([
    ['another scope', { allProjects: false, scopeKey: 'scope-2', userId: 'user-1' }],
    ['another person', { scopeKey: 'scope-2', userId: 'user-2' }],
    ['signed out', null],
  ])(
    'a write that is answered after the access changed is kept for nobody: %s (L1)',
    async (_, next) => {
      const { refuse } = mockAdminProjects();
      let answered = false;
      refuse.set('PATCH', async () => {
        await delay(150);
        answered = true;
        return HttpResponse.json(project({ address: 'Pier 7' }));
      });
      const { user, client, changeAccess } = openProjects(PAGE);
      await heading('Marina Tower');
      await user.type(screen.getByLabelText('Address'), 'Pier 7');
      await user.click(screen.getByRole('button', { name: 'Save changes' }));
      // The new access may not see this project.
      refuse.set('GET', () => problem(404));
      changeAccess(
        next
          ? { status: 'signed-in', permissions: ADMIN_KEYS, allProjects: true, ...next }
          : { status: 'signed-out', permissions: [], allProjects: false },
      );
      await waitFor(() => expect(answered).toBe(true));
      await delay(50);
      expect(storedProjects(client, A)).toEqual([]);
      expect(document.body).not.toHaveTextContent('Marina Tower');
    },
  );

  it('"Back to projects" returns to the same view of the list', async () => {
    mockAdminProjects();
    const { user, router } = openProjects(`${LIST}?q=marina`);
    await user.click(await screen.findByRole('link', { name: 'Marina Tower' }));
    await heading('Marina Tower');
    await user.click(screen.getByRole('tab', { name: 'Equipment' }));
    expect(router.state.location.search).toBe('?tab=equipment');
    await user.click(screen.getByRole('link', { name: 'Back to projects' }));
    expect(router.state.location).toMatchObject({ pathname: LIST, search: '?q=marina' });
  });

  it('a failed refresh keeps the project on screen; losing access takes it away', async () => {
    const { refuse } = mockAdminProjects();
    const { client } = openProjects(PAGE);
    await heading('Marina Tower');
    refuse.set('GET', () => problem(500));
    void client.invalidateQueries();
    expect((await screen.findAllByText(/Could not refresh/)).length).toBeGreaterThan(0);
    expect(screen.getByLabelText('Name')).toHaveValue('Marina Tower');
    refuse.set('GET', () => problem(404));
    void client.invalidateQueries();
    expect(await heading('Page not found')).toBeInTheDocument();
    expect(document.body).not.toHaveTextContent('Marina Tower');
  });
});

describe('retire and restore', () => {
  it('asks, never says delete as an action, then offers Restore', async () => {
    const { sent } = mockAdminProjects({ assets: [asset(21, { projectId: A })] });
    const { user } = openProjects(PAGE);
    await heading('Marina Tower');
    expect(screen.getByRole('link', { name: 'Open the project page' })).toHaveAttribute(
      'href',
      `/projects/${A}`,
    );
    await user.click(screen.getByRole('button', { name: 'Retire project' }));
    let dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveTextContent('Nothing is deleted');
    expect(dialog).toHaveTextContent('Its 1 asset stays in it and is not shown either');
    expect(dialog).not.toHaveTextContent('not saved');
    await user.click(within(dialog).getByRole('button', { name: 'Retire project' }));
    expect(await screen.findByText(/Marina Tower is retired\./)).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Open the project page' })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Restore project' }));
    dialog = await screen.findByRole('alertdialog');
    await user.click(within(dialog).getByRole('button', { name: 'Restore project' }));
    expect(await screen.findByText(/Marina Tower is active again/)).toBeInTheDocument();
    expect(sent('PATCH', `/projects/${A}`)).toEqual([{ retired: true }, { retired: false }]);
    expect(screen.queryByRole('button', { name: /delete/i })).toBeNull();
  });

  it.each([null, '2026-12-02T20:30:00.000Z'])(
    'a link DATOMS made: no button, but what to do first (retired: %s)',
    async (retiredAt) => {
      mockAdminProjects({
        projects: [project({ retiredAt, sources: [source(11, { linkMethod: 'created' })] })],
      });
      const { user } = openProjects(PAGE);
      const card = await screen.findByRole('region', { name: /Retire/ });
      expect(card).toHaveTextContent(/Unlink that site first/);
      expect(within(card).queryByRole('button')).toBeNull();
      await user.click(within(card).getByRole('link', { name: 'DATOMS sites' }));
      expect(screen.getByRole('tab', { name: 'DATOMS sites' })).toHaveAttribute(
        'aria-selected',
        'true',
      );
    },
  );

  it.each([
    ['retire', null, 'project_has_created_link', /not retired\. Unlink that site first/],
    ['retire', null, 'data_busy', /nothing was changed/],
    ['restore', '2026-12-02T20:30:00.000Z', 'project_name_taken', /Rename the other project first/],
  ])('a refused %s stays in the dialog (%s, %s)', async (_what, retiredAt, code, text) => {
    const { refuse } = mockAdminProjects({ projects: [project({ retiredAt })] });
    refuse.set('PATCH', () => problem(409, code));
    const { user } = openProjects(PAGE);
    const name = retiredAt ? 'Restore project' : 'Retire project';
    await user.click(await screen.findByRole('button', { name }));
    const dialog = await screen.findByRole('alertdialog');
    await user.click(within(dialog).getByRole('button', { name }));
    const alert = await within(dialog).findByRole('alert');
    expect(alert).toHaveTextContent(text);
    expect(alert).not.toHaveTextContent('RAW DETAIL');
  });

  it('says before retiring that unsaved changes are dropped, and then shows the stored fields', async () => {
    const { sent } = mockAdminProjects({
      assets: [asset(21, { projectId: A }), asset(22, { projectId: A })],
    });
    const { user } = openProjects(PAGE);
    await heading('Marina Tower');
    await user.type(screen.getByLabelText('Address'), 'Pier 7');
    const press = async (name: string) => {
      await user.click(screen.getByRole('button', { name }));
      return screen.findByRole('alertdialog');
    };
    let dialog = await press('Retire project');
    expect(dialog).toHaveTextContent('Its 2 assets stay in it and are not shown either');
    expect(dialog).toHaveTextContent('changes to its fields that are not saved yet are dropped');
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(screen.getByLabelText('Address')).toHaveValue('Pier 7');
    dialog = await press('Retire project');
    await user.click(within(dialog).getByRole('button', { name: 'Retire project' }));
    await screen.findByText(/Marina Tower is retired\./);
    expect(screen.getByLabelText('Address')).toHaveValue('');
    expect(screen.getByText(/Your changes that were not saved were dropped/)).toBeInTheDocument();
    dialog = await press('Restore project');
    await user.click(within(dialog).getByRole('button', { name: 'Restore project' }));
    await screen.findByText(/Marina Tower is active again/);
    expect(screen.getByLabelText('Address')).toHaveValue('');
    expect(screen.queryByText(/were dropped|Not saved yet/)).toBeNull();
    expect(sent('PATCH', `/projects/${A}`)).toEqual([{ retired: true }, { retired: false }]);
  });

  it('a scoped administrator can retire, but not restore', async () => {
    mockAdminProjects();
    const { user } = openProjects(PAGE, { allProjects: false, permissions: ADMIN_KEYS });
    await user.click(await screen.findByRole('button', { name: 'Retire project' }));
    await user.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', {
        name: 'Retire project',
      }),
    );
    expect(await screen.findByText(/role covers all projects can restore it/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Restore project' })).toBeNull();
    await waitFor(() => expect(document.body).not.toHaveFocus());
  });
});
