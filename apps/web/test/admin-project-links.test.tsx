import { screen, waitFor, within } from '@testing-library/react';
import { delay, HttpResponse } from 'msw';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MAX_ASSET_IDS_PER_CALL } from '@nexus/shared';
import {
  A,
  asset,
  B,
  ID,
  mockAdminProjects,
  openProjects,
  problem,
  project,
  site,
  source,
  violations,
} from './admin-projects-helpers';

/** The admin Projects screen (S3-09): the DATOMS sites of a project and its equipment. */
const SITES = `/admin/projects/${A}?tab=sites`;
const EQUIPMENT = `/admin/projects/${A}?tab=equipment`;

afterEach(() => vi.unstubAllGlobals());

type User = ReturnType<typeof openProjects>['user'];

/** Presses "Link site" in the question, and returns the dialog. */
const confirmLink = async (user: User) => {
  const dialog = await screen.findByRole('alertdialog', { name: 'Link this site?' });
  await user.click(within(dialog).getByRole('button', { name: 'Link site' }));
  return dialog;
};

/** The body of an add: each asset with the project the person was shown. */
const from = (...assets: [number, string | null][]) => ({
  assetIds: assets.map(([n]) => ID(n)),
  expectedProjects: assets.map(([n, projectId]) => ({ assetId: ID(n), projectId })),
});

const card = async (name: string) =>
  (await screen.findByRole('heading', { level: 3, name })).closest('article') as HTMLElement;

describe('the DATOMS sites of a project', () => {
  const LISTED = {
    name: 'Alpha Plant',
    siteTypeName: null,
    latitude: 25.204849,
    longitude: 55.2708,
    retiredAt: null,
  };

  it('puts the site beside the project, "—" for what is missing, and keeps the history', async () => {
    mockAdminProjects({
      projects: [
        project({
          type: null,
          sources: [
            source(11, {
              sourceSite: LISTED,
              feedsFields: true,
              lastSeenAt: '2026-12-15T20:30:00Z',
            }),
            source(12),
            source(13, {
              active: false,
              sourceName: 'Old Yard',
              unlinkedAt: '2026-12-10T20:30:00.000Z',
              unlinkReason: 'Wrong site',
            }),
            source(14, { active: false, unlinkedAt: '2026-12-09T20:30:00.000Z' }),
          ],
        }),
      ],
    });
    const { container } = openProjects(SITES);
    const alpha = await card('Alpha Plant');
    const cells = (row: string) =>
      within(within(alpha).getByRole('row', { name: new RegExp(`^${row}`) }))
        .getAllByRole('cell')
        .map((cell) => cell.textContent);
    expect(cells('Name')).toEqual(['Alpha Plant', 'Marina Tower']);
    expect(cells('Type')).toEqual(['—The source gave no site type', '—The project has no type']);
    expect(cells('Position')).toEqual([
      'Latitude 25.204849, longitude 55.2708',
      'Latitude 25.08, longitude 55.14',
    ]);
    expect(alpha).toHaveTextContent('16 Dec 2026, 00:30:00 (Dubai)');
    expect(alpha).toHaveTextContent('Yes, unless an administrator set them');

    // Nexus holds no record of the second site: its id is the only name, and nothing is made up.
    const bare = await card('S-12');
    expect(within(bare).getAllByText('Nexus holds no record of this site')).toHaveLength(3);
    expect(bare).toHaveTextContent('Another site of this project fills its position and type');
    expect(within(bare).queryByRole('button', { name: /Let it fill/ })).toBeNull();

    const past = screen.getByRole('region', { name: 'Removed links' });
    expect(past).toHaveTextContent('Old Yard');
    expect(past).toHaveTextContent('Wrong site');
    expect(past).toHaveTextContent('11 Dec 2026, 00:30:00 (Dubai)');
    expect(past).toHaveTextContent('No reason was given');
    expect(within(past).queryByRole('button')).toBeNull();
    expect(await violations(container)).toEqual([]);
  });

  it('says when DATOMS no longer lists the site', async () => {
    mockAdminProjects({
      projects: [
        project({
          sources: [
            source(11, { sourceSite: { ...LISTED, retiredAt: '2026-12-10T20:30:00.000Z' } }),
          ],
        }),
      ],
    });
    openProjects(SITES);
    const alpha = await card('Alpha Plant');
    expect(alpha).toHaveTextContent('No longer listed');
    expect(alpha).toHaveTextContent('11 Dec 2026, 00:30:00 (Dubai)');
  });

  it('links a site chosen from the DATOMS list, with its own type and position shown first', async () => {
    const { calls, sent } = mockAdminProjects({
      sites: [site(31), site(32, { name: null, siteTypeName: null })],
    });
    const { user, container } = openProjects(SITES);
    await user.click(await screen.findByRole('button', { name: 'Link a site' }));
    expect(screen.getByRole('radio', { name: 'Choose from the DATOMS sites' })).toBeChecked();
    await user.click(screen.getByRole('button', { name: 'Link this site' }));
    expect(screen.getByRole('alert')).toHaveTextContent('Choose a site.');
    await screen.findByRole('option', { name: 'No name (S-32)' });
    await user.selectOptions(screen.getByLabelText('DATOMS site'), 'Site 31 (S-31)');
    const form = screen.getByRole('form', { name: 'Link a site' });
    expect(form).toHaveTextContent('Depot');
    expect(form).toHaveTextContent('Latitude 25.1, longitude 55.2');
    expect(form).toHaveTextContent('An administrator set both');
    expect(await violations(container)).toEqual([]);

    // A search that no longer finds the chosen site does not lose the choice.
    await user.type(screen.getByLabelText('Find a site'), 'nothing');
    expect(await screen.findByText(/No site without a project matches/)).toBeInTheDocument();
    expect(screen.getByLabelText('DATOMS site')).toHaveDisplayValue('Site 31 (S-31)');
    const asked = calls.filter((c) => c.path === '/source-sites').at(-1)!.query;
    expect(Object.fromEntries(asked)).toMatchObject({ linked: 'false', status: 'active' });

    await user.click(screen.getByRole('button', { name: 'Link this site' }));
    await confirmLink(user);
    await waitFor(() =>
      expect(screen.getByText(/Linked site Site 31 to Marina Tower/)).toHaveFocus(),
    );
    expect(sent('POST', `/projects/${A}/sources`)).toEqual([
      { sourceSystem: 'datoms', externalId: 'S-31', feedsFields: false },
    ]);
    expect(await card('S-31')).toBeInTheDocument();
  });

  it('links a typed id, checked before it is sent', async () => {
    const { sent } = mockAdminProjects({
      projects: [project({ locationOrigin: 'source', sources: [source(11)] })],
    });
    const { user } = openProjects(SITES);
    await user.click(await screen.findByRole('button', { name: 'Link a site' }));
    await user.click(screen.getByRole('radio', { name: 'Type a site id' }));
    // The only source system this project uses is offered.
    expect(screen.getByLabelText('Source system')).toHaveValue('datoms');
    await user.type(screen.getByLabelText('Site id'), 'bad id');
    await user.click(screen.getByRole('button', { name: 'Link this site' }));
    expect(screen.getByLabelText('Site id')).toBeInvalid();
    await user.clear(screen.getByLabelText('Site id'));
    await user.type(screen.getByLabelText('Site id'), ' 4127 ');
    await user.click(screen.getByRole('checkbox', { name: /fill the position and type/ }));
    await user.click(screen.getByRole('button', { name: 'Link this site' }));
    expect(await confirmLink(user)).toHaveTextContent(
      'The site with id 4127 (datoms) will be linked to Marina Tower.',
    );
    await screen.findByText(/Linked site 4127/);
    expect(sent('POST', `/projects/${A}/sources`)).toEqual([
      { sourceSystem: 'datoms', externalId: '4127', feedsFields: true },
    ]);
  });

  it.each([
    [409, 'source_already_linked', /already linked to a project/],
    [409, 'source_feed_taken', /Stop that one first/],
    [409, 'project_retired', /Restore it first/],
    [409, 'data_busy', /nothing was changed\. Try again/],
    [422, 'source_system_unavailable', /no source system with this code/],
    [404, undefined, /your role does not cover all projects/],
  ])('a refused link is explained (%i %s)', async (status, code, text) => {
    const { refuse } = mockAdminProjects({ sites: [site(31)] });
    refuse.set('POST', () => problem(status, code));
    const { user } = openProjects(SITES);
    await user.click(await screen.findByRole('button', { name: 'Link a site' }));
    await screen.findByRole('option', { name: 'Site 31 (S-31)' });
    await user.selectOptions(screen.getByLabelText('DATOMS site'), 'Site 31 (S-31)');
    await user.click(screen.getByRole('button', { name: 'Link this site' }));
    const dialog = await confirmLink(user);
    const alert = await within(dialog).findByRole('alert');
    expect(alert).toHaveTextContent(text);
    expect(alert).not.toHaveTextContent('RAW DETAIL');
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByLabelText('DATOMS site')).toHaveDisplayValue('Site 31 (S-31)');
  });

  it('Enter in the search links nothing, and a link is asked about first (M2)', async () => {
    const { calls } = mockAdminProjects({ sites: [site(31), site(32)] });
    const { user, container } = openProjects(SITES);
    await user.click(await screen.findByRole('button', { name: 'Link a site' }));
    await screen.findByRole('option', { name: 'Site 31 (S-31)' });
    await user.selectOptions(screen.getByLabelText('DATOMS site'), 'Site 31 (S-31)');
    await user.type(screen.getByLabelText('Find a site'), '32{Enter}');
    await waitFor(() =>
      expect(
        calls
          .filter((c) => c.path === '/source-sites')
          .at(-1)!
          .query.get('q'),
      ).toBe('32'),
    );
    expect(screen.queryByRole('alertdialog')).toBeNull();

    const link = screen.getByRole('button', { name: 'Link this site' });
    await user.click(link);
    const dialog = await screen.findByRole('alertdialog', { name: 'Link this site?' });
    expect(dialog).toHaveTextContent(
      'Site 31 with site id S-31 (datoms) will be linked to Marina Tower.',
    );
    expect(dialog).toHaveTextContent(
      'At the next catalogue run, the equipment of this site that was never in a project joins this one.',
    );
    expect(dialog).toHaveTextContent('also sees its earlier readings');
    expect(dialog).toHaveTextContent(
      'Unlinking the site later does not take that equipment out again.',
    );
    expect(await violations(container.ownerDocument.body)).toEqual([]);
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(link).toHaveFocus());

    // Enter in a typed id asks too.
    await user.click(screen.getByRole('radio', { name: 'Type a site id' }));
    await user.type(screen.getByLabelText('Source system'), 'datoms');
    await user.type(screen.getByLabelText('Site id'), '4127{Enter}');
    expect(await screen.findByRole('alertdialog')).toHaveTextContent('4127');
    expect(calls.filter((c) => c.method === 'POST')).toEqual([]);
  });

  it('a typed id that breaks the rule takes the focus and is read with its rule; nothing is asked', async () => {
    const { calls } = mockAdminProjects();
    const { user } = openProjects(SITES);
    await user.click(await screen.findByRole('button', { name: 'Link a site' }));
    await user.click(screen.getByRole('radio', { name: 'Type a site id' }));
    const id = screen.getByLabelText('Site id');
    const system = screen.getByLabelText('Source system');
    const submit = screen.getByRole('button', { name: 'Link this site' });
    await user.type(id, 'not an id');
    await user.type(system, 'DATOMS');
    await user.click(submit);
    expect(id).toHaveFocus();
    expect(id).toBeInvalid();
    expect(id).toHaveAccessibleDescription(/letters, digits and \. _ : - only/);
    await user.clear(id);
    await user.type(id, '4127');
    await user.click(submit);
    expect(system).toHaveFocus();
    expect(system).toBeInvalid();
    expect(system).toHaveAccessibleDescription(/in small letters/);
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(calls.filter((c) => c.method === 'POST')).toEqual([]);
  });

  it('a scoped administrator is told that an unlink cannot be undone by them (L4)', async () => {
    const UNDO = /only an administrator whose role covers all projects can link the site again/;
    mockAdminProjects({ projects: [project({ sources: [source(11)] })] });
    const { user, unmount } = openProjects(SITES, { allProjects: false });
    await user.click(await screen.findByRole('button', { name: /^Unlink/ }));
    expect(await screen.findByRole('alertdialog')).toHaveTextContent(UNDO);
    unmount();
    const { user: admin } = openProjects(SITES);
    await admin.click(await screen.findByRole('button', { name: /^Unlink/ }));
    expect(await screen.findByRole('alertdialog')).not.toHaveTextContent(UNDO);
  });

  it('without the site list permission only an id can be typed, and the list is never asked for', async () => {
    const { calls } = mockAdminProjects();
    const { user } = openProjects(SITES, { permissions: ['admin.projects.manage'] });
    await user.click(await screen.findByRole('button', { name: 'Link a site' }));
    expect(screen.getByLabelText('Site id')).toBeInTheDocument();
    expect(screen.queryByRole('radio')).toBeNull();
    expect(calls.some((c) => c.path === '/source-sites')).toBe(false);
    expect(screen.queryByRole('link', { name: 'Open the project page' })).toBeNull();
  });

  it('a scoped administrator cannot link, but can unlink and switch the filling', async () => {
    const { sent } = mockAdminProjects({ projects: [project({ sources: [source(11)] })] });
    const { user } = openProjects(SITES, { allProjects: false });
    await card('S-11');
    expect(screen.queryByRole('button', { name: 'Link a site' })).toBeNull();
    await user.click(screen.getByRole('button', { name: /Let it fill position and type/ }));
    expect(await screen.findByText(/S-11 now fills the position and type/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /Stop filling position and type/ }));
    expect(await screen.findByText(/The values stay as they are/)).toBeInTheDocument();
    expect(sent('PATCH', `/projects/${A}/sources/${ID(11)}`)).toEqual([
      { feedsFields: true },
      { feedsFields: false },
    ]);
  });

  it('unlinks with an optional reason, and the link moves to the history', async () => {
    const { sent } = mockAdminProjects({ projects: [project({ sources: [source(11)] })] });
    const { user } = openProjects(SITES);
    await user.click(await screen.findByRole('button', { name: /^Unlink/ }));
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveTextContent('Nothing is deleted');
    await user.type(within(dialog).getByLabelText(/Reason/), ' Wrong site ');
    await user.click(within(dialog).getByRole('button', { name: 'Unlink site' }));
    await waitFor(() => expect(screen.getByText(/^Unlinked S-11/)).toHaveFocus());
    expect(sent('POST', `/projects/${A}/sources/${ID(11)}/unlink`)).toEqual([
      { reason: 'Wrong site' },
    ]);
    expect(screen.getByRole('region', { name: 'Removed links' })).toHaveTextContent('Wrong site');
    expect(screen.getByText('No DATOMS site is linked')).toBeInTheDocument();
  });

  it('refusals of the filling and of an unlink stay where they belong', async () => {
    const { refuse } = mockAdminProjects({
      projects: [project({ sources: [source(11), source(12)] })],
    });
    refuse.set('PATCH', () => problem(409, 'source_feed_taken'));
    refuse.set('POST', () => problem(409, 'source_link_unlinked'));
    const { user } = openProjects(SITES);
    const second = await card('S-12');
    await user.click(within(second).getByRole('button', { name: /Let it fill/ }));
    expect(await within(second).findByRole('alert')).toHaveTextContent('Stop that one first');
    expect(within(await card('S-11')).queryByRole('alert')).toBeNull();
    await user.click(within(second).getByRole('button', { name: /^Unlink/ }));
    const dialog = await screen.findByRole('alertdialog');
    await user.click(within(dialog).getByRole('button', { name: 'Unlink site' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('Already unlinked');
  });

  it('a retired project takes no site, but its site can be unlinked', async () => {
    mockAdminProjects({
      projects: [project({ retiredAt: '2026-12-02T20:30:00.000Z', sources: [source(11)] })],
    });
    openProjects(SITES);
    await card('S-11');
    expect(screen.queryByRole('button', { name: 'Link a site' })).toBeNull();
    expect(screen.getByRole('button', { name: /^Unlink/ })).toBeInTheDocument();
  });
});

describe('the equipment of a project', () => {
  const inA = { projectId: A, projectName: 'Marina Tower' };
  const inB = { projectId: B, projectName: 'Creek Yard' };
  const seed = () => ({
    projects: [project(), project({ id: B, name: 'Creek Yard' })],
    assets: [
      asset(21, inA),
      asset(22, { ...inA, kind: 'site_metric', sourceTypeName: null }),
      asset(23, { ...inA, retired: true }),
      asset(24),
      asset(25),
      asset(26, inB),
    ],
  });
  const openAdd = async (user: ReturnType<typeof openProjects>['user']) => {
    await user.click(await screen.findByRole('button', { name: 'Add equipment' }));
    return screen.findByRole('list', { name: 'Assets to add' });
  };

  it('lists what is in it; retired assets on request', async () => {
    mockAdminProjects(seed());
    const { user, container } = openProjects(EQUIPMENT);
    const list = await screen.findByRole('list', { name: 'Assets in this project' });
    expect(within(list).getAllByRole('listitem')).toHaveLength(2);
    expect(list).toHaveTextContent('Type: DG Set');
    expect(list).toHaveTextContent('Id: 21 (datoms)');
    expect(list).toHaveTextContent('Site reading, not equipment');
    expect(list).toHaveTextContent('The source gave no type');
    await user.click(screen.getByRole('checkbox', { name: 'Show retired assets too' }));
    expect(await screen.findByRole('checkbox', { name: /Generator 23.*Retired/ })).toBeVisible();
    expect(await violations(container)).toEqual([]);
  });

  it('adds assets that are in no project, in one request, without a question', async () => {
    const { sent, calls } = mockAdminProjects(seed());
    const { user, container } = openProjects(EQUIPMENT);
    const list = await openAdd(user);
    expect(within(list).getAllByRole('listitem')).toHaveLength(2);
    expect(
      calls
        .filter((c) => c.path === '/assets')
        .at(-1)!
        .query.get('unassigned'),
    ).toBe('true');
    await user.click(screen.getByRole('checkbox', { name: /Generator 24/ }));
    // The choice survives a search that does not find it.
    const add = screen.getByRole('region', { name: 'Add equipment' });
    await user.type(within(add).getByLabelText('Search name'), '25');
    await waitFor(() =>
      expect(screen.queryByRole('checkbox', { name: /Generator 24/ })).toBeNull(),
    );
    await user.click(await screen.findByRole('checkbox', { name: /Generator 25/ }));
    expect(within(add).getByText('2 chosen')).toBeInTheDocument();
    expect(await violations(container)).toEqual([]);
    await user.click(screen.getByRole('button', { name: 'Add to this project' }));
    expect(await screen.findByText('Added 2 assets to Marina Tower.')).toBeInTheDocument();
    expect(sent('POST', `/projects/${A}/assets`)).toEqual([from([24, null], [25, null])]);
    expect(await screen.findByRole('checkbox', { name: /Generator 24/ })).toBeInTheDocument();
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  it('asks before a move: which project loses it, where readings stay, what is cleared', async () => {
    const { sent } = mockAdminProjects(seed());
    const { user } = openProjects(EQUIPMENT);
    await openAdd(user);
    await user.click(screen.getByRole('checkbox', { name: /Generator 24/ }));
    await user.selectOptions(screen.getByLabelText('Which assets'), 'All');
    const own = await screen.findByRole('checkbox', { name: /Generator 21.*Already in this/ });
    expect(own).toBeDisabled();
    await user.click(screen.getByRole('checkbox', { name: /Generator 26.*In Creek Yard/ }));
    expect(screen.getByText('2 chosen, 1 from another project')).toBeInTheDocument();
    const add = screen.getByRole('button', { name: 'Add to this project' });
    await user.click(add);
    let dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveTextContent(/1 asset leaves Creek Yard:\s*Generator 26/);
    expect(dialog).toHaveTextContent('Past readings stay with the old project');
    expect(dialog).toHaveTextContent('building, level and zone of the moved equipment are cleared');
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(sent('POST', `/projects/${A}/assets`)).toEqual([]);
    await waitFor(() => expect(add).toHaveFocus());
    await user.click(add);
    dialog = await screen.findByRole('alertdialog');
    await user.click(within(dialog).getByRole('button', { name: 'Move and add' }));
    expect(await screen.findByText('Added 2 assets to Marina Tower.')).toBeInTheDocument();
    expect(sent('POST', `/projects/${A}/assets`)).toEqual([from([24, null], [26, B])]);
  });

  describe('an asset that someone else moved after the list was read (M1)', () => {
    const CHANGED = 'The equipment changed in the meantime';

    it('shown as in no project, now in another: nothing is added, then the move is asked about', async () => {
      const data = seed();
      const { sent, assets } = mockAdminProjects(data);
      const { user } = openProjects(EQUIPMENT);
      await openAdd(user);
      await user.click(screen.getByRole('checkbox', { name: /Generator 24/ }));
      await user.click(screen.getByRole('checkbox', { name: /Generator 25/ }));
      // Another search: the list no longer holds the chosen asset, so only a new read can tell where it is.
      const panel = screen.getByRole('region', { name: 'Add equipment' });
      await user.type(within(panel).getByLabelText('Search name'), '25');
      await waitFor(() =>
        expect(screen.queryByRole('checkbox', { name: /Generator 24/ })).toBeNull(),
      );
      Object.assign(
        assets.find((a) => a.id === ID(24))!,
        inB,
      );
      await user.click(screen.getByRole('button', { name: 'Add to this project' }));
      const dialog = await screen.findByRole('alertdialog');
      expect(dialog).toHaveTextContent(/1 asset leaves Creek Yard:\s*Generator 24/);
      expect(dialog).toHaveTextContent('1 asset in no project yet is added too.');
      expect(within(dialog).getByRole('alert')).toHaveTextContent(CHANGED);
      expect(within(dialog).getByRole('alert')).toHaveTextContent('confirm again');
      expect(dialog).not.toHaveTextContent('RAW DETAIL');
      expect(assets.find((a) => a.id === ID(25))!.projectId).toBeNull();
      await user.click(within(dialog).getByRole('button', { name: 'Move and add' }));
      expect(await screen.findByText('Added 2 assets to Marina Tower.')).toBeInTheDocument();
      expect(sent('POST', `/projects/${A}/assets`)).toEqual([
        from([24, null], [25, null]),
        from([24, B], [25, null]),
      ]);
      expect(screen.queryByText(/^[1-9]\d* chosen/)).toBeNull();
    });

    it('many are read again by id, 100 at a time, never by name', async () => {
      const many = Array.from({ length: 250 }, (_, n) => asset(1000 + n));
      const { assets, calls } = mockAdminProjects({ ...seed(), assets: many });
      const { user } = openProjects(EQUIPMENT);
      const list = await openAdd(user);
      const panel = screen.getByRole('region', { name: 'Add equipment' });
      for (let shown = 50; shown < 250; shown += 50) {
        await user.click(within(panel).getByRole('button', { name: 'Load more assets' }));
        await waitFor(() => expect(within(list).getAllByRole('listitem')).toHaveLength(shown + 50));
      }
      await user.click(within(panel).getByRole('button', { name: 'Choose all shown' }));
      Object.assign(assets[249]!, inB);
      await user.click(screen.getByRole('button', { name: 'Add to this project' }));
      const dialog = await screen.findByRole('alertdialog');
      expect(dialog).toHaveTextContent(/1 asset leaves Creek Yard:\s*Generator 1249/);
      expect(dialog).toHaveTextContent('249 assets in no project yet are added too.');
      const reads = calls.filter((c) => c.path === '/assets' && c.query.has('ids'));
      expect(reads.map((c) => c.query.get('ids')!.split(',').length)).toEqual([100, 100, 50]);
      expect(reads.every((c) => c.query.get('limit') === '100' && !c.query.has('q'))).toBe(true);
    });

    it('moved on while the question was open: it is asked again with the new project', async () => {
      const data = seed();
      data.projects.push(project({ id: ID(3), name: 'Palm Depot' }));
      const { sent, assets } = mockAdminProjects(data);
      const { user } = openProjects(EQUIPMENT);
      await openAdd(user);
      await user.selectOptions(screen.getByLabelText('Which assets'), 'In a project');
      await user.click(await screen.findByRole('checkbox', { name: /Generator 26/ }));
      await user.click(screen.getByRole('button', { name: 'Add to this project' }));
      const dialog = await screen.findByRole('alertdialog');
      expect(dialog).toHaveTextContent('leaves Creek Yard');
      Object.assign(
        assets.find((a) => a.id === ID(26))!,
        {
          projectId: ID(3),
          projectName: 'Palm Depot',
        },
      );
      await user.click(within(dialog).getByRole('button', { name: 'Move' }));
      await waitFor(() => expect(dialog).toHaveTextContent('leaves Palm Depot'));
      expect(dialog).not.toHaveTextContent('Creek Yard');
      expect(within(dialog).getByRole('alert')).toHaveTextContent(CHANGED);
      await user.click(within(dialog).getByRole('button', { name: 'Move' }));
      await screen.findByText('Added 1 asset to Marina Tower.');
      expect(sent('POST', `/projects/${A}/assets`)).toEqual([from([26, B]), from([26, ID(3)])]);
    });

    it('taken out of its project: the question closes, the choice stays, and it can be added', async () => {
      const { sent, assets } = mockAdminProjects(seed());
      const { user } = openProjects(EQUIPMENT);
      await openAdd(user);
      await user.selectOptions(screen.getByLabelText('Which assets'), 'In a project');
      await user.click(await screen.findByRole('checkbox', { name: /Generator 26/ }));
      await user.click(screen.getByRole('button', { name: 'Add to this project' }));
      const dialog = await screen.findByRole('alertdialog');
      Object.assign(
        assets.find((a) => a.id === ID(26))!,
        { projectId: null, projectName: null },
      );
      await user.click(within(dialog).getByRole('button', { name: 'Move' }));
      await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
      expect(screen.getByRole('alert')).toHaveTextContent('1 asset is still chosen. Add it again.');
      expect(screen.getByText('1 chosen')).toBeInTheDocument();
      await user.click(screen.getByRole('button', { name: 'Add to this project' }));
      await screen.findByText('Added 1 asset to Marina Tower.');
      expect(sent('POST', `/projects/${A}/assets`).at(-1)).toEqual(from([26, null]));
    });

    it('what is already here or gone leaves the choice', async () => {
      const { assets, refuse } = mockAdminProjects(seed());
      const { user } = openProjects(EQUIPMENT);
      await openAdd(user);
      const panel = screen.getByRole('region', { name: 'Add equipment' });
      await user.click(within(panel).getByRole('button', { name: 'Choose all shown' }));
      // Between the list and the answer: one came into this project, one was retired.
      refuse.set(`POST /projects/${A}/assets`, () => {
        Object.assign(
          assets.find((a) => a.id === ID(24))!,
          inA,
        );
        assets.find((a) => a.id === ID(25))!.retired = true;
        return problem(409, 'asset_project_changed');
      });
      await user.click(screen.getByRole('button', { name: 'Add to this project' }));
      const alert = await screen.findByRole('alert');
      expect(alert).toHaveTextContent('1 asset is already in this project.');
      expect(alert).toHaveTextContent('1 asset is retired or no longer available to you');
      expect(alert).toHaveTextContent('Nothing is left to add.');
      expect(screen.queryByText(/^[1-9]\d* chosen/)).toBeNull();
    });

    it('another project opened while they are read again: nothing of it shows there', async () => {
      const { assets, refuse } = mockAdminProjects(seed());
      const { user, router } = openProjects(EQUIPMENT);
      await openAdd(user);
      await user.click(screen.getByRole('checkbox', { name: /Generator 24/ }));
      Object.assign(
        assets.find((a) => a.id === ID(24))!,
        inB,
      );
      let read = false;
      refuse.set('GET /assets', async () => {
        await delay(150);
        read = true;
        return HttpResponse.json({ items: [asset(24, inB)], nextCursor: null });
      });
      await user.click(screen.getByRole('button', { name: 'Add to this project' }));
      await router.navigate(`/admin/projects/${B}?tab=equipment`);
      await screen.findByRole('heading', { level: 1, name: 'Creek Yard' });
      await waitFor(() => expect(read).toBe(true));
      await delay(50);
      expect(screen.queryByRole('alertdialog')).toBeNull();
      expect(document.body).not.toHaveTextContent(CHANGED);
    });

    it('when the assets cannot be read again, it says so and a new try works', async () => {
      const { assets, refuse } = mockAdminProjects(seed());
      const { user } = openProjects(EQUIPMENT);
      await openAdd(user);
      await user.click(screen.getByRole('checkbox', { name: /Generator 24/ }));
      Object.assign(
        assets.find((a) => a.id === ID(24))!,
        inB,
      );
      refuse.set('GET /assets', () => problem(500));
      await user.click(screen.getByRole('button', { name: 'Add to this project' }));
      expect(await screen.findByText(/could not be read again\. Try again/)).toBeInTheDocument();
      expect(screen.getByText(/^1 chosen/)).toBeInTheDocument();
      refuse.clear();
      await user.click(screen.getByRole('button', { name: 'Add to this project' }));
      expect(await screen.findByRole('alertdialog')).toHaveTextContent('leaves Creek Yard');
    });
  });

  it('a refused page takes the rows away, a failed one keeps them (L3)', async () => {
    const { refuse } = mockAdminProjects({
      assets: Array.from({ length: 60 }, (_, n) => asset(1000 + n, inA)),
    });
    const { user } = openProjects(EQUIPMENT);
    const list = await screen.findByRole('list', { name: 'Assets in this project' });
    refuse.set('GET /assets', () => problem(500));
    await user.click(screen.getByRole('button', { name: 'Load more assets' }));
    await screen.findByRole('alert');
    expect(within(list).getAllByRole('listitem')).toHaveLength(50);
    refuse.set('GET /assets', () => problem(403));
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() =>
      expect(screen.queryByRole('list', { name: 'Assets in this project' })).toBeNull(),
    );
    expect(screen.getByRole('alert')).toHaveTextContent('No access');
    expect(document.body).not.toHaveTextContent('Generator 1000');
  });

  it('a scoped administrator is offered only moves, and told what they cannot undo (L4)', async () => {
    const { calls } = mockAdminProjects(seed());
    const { user, unmount } = openProjects(EQUIPMENT, { allProjects: false });
    const list = await openAdd(user);
    expect(list).toHaveTextContent('Generator 26');
    expect(list).not.toHaveTextContent('Generator 24');
    expect(screen.queryByLabelText('Which assets')).toBeNull();
    expect(screen.getByText(/sees equipment that is in no project yet/)).toBeInTheDocument();
    expect(calls.some((c) => c.query.get('unassigned') === 'true')).toBe(false);
    expect(screen.queryByText(/brings its earlier readings/)).toBeNull();
    const own = screen.getByRole('region', { name: 'Equipment of this project' });
    await user.click(await within(own).findByRole('checkbox', { name: /Generator 21/ }));
    await user.click(screen.getByRole('button', { name: 'Remove from this project' }));
    expect(await screen.findByRole('alertdialog')).toHaveTextContent(
      'You cannot undo this: only an administrator whose role covers all projects can add it',
    );
    unmount();
    const { user: admin } = openProjects(EQUIPMENT);
    await openAdd(admin);
    expect(
      screen.getByText(
        'Equipment that was never in a project brings its earlier readings into this one.',
      ),
    ).toBeInTheDocument();
  });

  it.each([
    [409, 'asset_retired', /nothing was added\. Clear the selection/],
    [409, 'project_retired', /Restore it first/],
    [409, 'data_busy', /nothing was changed/],
    [404, undefined, /at least one chosen asset was not found/],
  ])('a refused add keeps the choice (%i %s)', async (status, code, text) => {
    const { refuse } = mockAdminProjects(seed());
    refuse.set('POST', () => problem(status, code));
    const { user } = openProjects(EQUIPMENT);
    await openAdd(user);
    await user.click(screen.getByRole('checkbox', { name: /Generator 24/ }));
    await user.click(screen.getByRole('button', { name: 'Add to this project' }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(text);
    expect(alert).not.toHaveTextContent('RAW DETAIL');
    expect(screen.getByText('1 chosen')).toBeInTheDocument();
  });

  it(`never chooses more than ${MAX_ASSET_IDS_PER_CALL}`, async () => {
    mockAdminProjects({
      assets: Array.from({ length: MAX_ASSET_IDS_PER_CALL + 1 }, (_, n) => asset(1000 + n)),
    });
    const { user } = openProjects(EQUIPMENT);
    const list = await openAdd(user);
    for (let shown = 50; shown <= MAX_ASSET_IDS_PER_CALL; shown += 50) {
      await user.click(screen.getByRole('button', { name: 'Load more assets' }));
      await waitFor(() =>
        expect(within(list).getAllByRole('listitem').length).toBeGreaterThan(shown),
      );
    }
    await user.click(screen.getByRole('button', { name: 'Choose all shown' }));
    expect(screen.getByText('500 chosen')).toBeInTheDocument();
    expect(screen.getByText(/the most for one change/)).toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: /Generator 1500/ })).toBeDisabled();
    await user.click(screen.getByRole('button', { name: 'Clear the selection' }));
    expect(screen.getByRole('checkbox', { name: /Generator 1500/ })).toBeEnabled();
  }, 120_000);

  it('removes after a question that says nothing is deleted', async () => {
    const { sent } = mockAdminProjects(seed());
    const { user } = openProjects(EQUIPMENT);
    await user.click(await screen.findByRole('checkbox', { name: /Generator 21/ }));
    await user.click(screen.getByRole('button', { name: 'Remove from this project' }));
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveTextContent('Generator 21');
    expect(dialog).toHaveTextContent('Nothing is deleted');
    expect(dialog).toHaveTextContent('does not put it back on its own');
    await user.click(within(dialog).getByRole('button', { name: 'Remove' }));
    expect(await screen.findByText(/Removed 1 asset from Marina Tower/)).toBeInTheDocument();
    expect(sent('POST', `/projects/${A}/assets/remove`)).toEqual([{ assetIds: [ID(21)] }]);
    expect(screen.queryByRole('checkbox', { name: /Generator 21/ })).toBeNull();
  });

  it('a retired project takes nothing, but equipment can leave it', async () => {
    const data = seed();
    data.projects[0]!.retiredAt = '2026-12-02T20:30:00.000Z';
    mockAdminProjects(data);
    openProjects(EQUIPMENT);
    expect(await screen.findByRole('checkbox', { name: /Generator 21/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Add equipment' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Remove from this project' })).toBeInTheDocument();
  });

  it('another project opened while assets are being added: its page shows nothing of it', async () => {
    const { refuse } = mockAdminProjects(seed());
    let answered = false;
    refuse.set('POST', async () => {
      await delay(150);
      answered = true;
      return HttpResponse.json({ changed: [ID(24)], unchanged: [] });
    });
    const { user, router } = openProjects(EQUIPMENT);
    await openAdd(user);
    await user.click(screen.getByRole('checkbox', { name: /Generator 24/ }));
    await user.click(screen.getByRole('button', { name: 'Add to this project' }));
    await router.navigate(`/admin/projects/${B}?tab=equipment`);
    await screen.findByRole('heading', { level: 1, name: 'Creek Yard' });
    await waitFor(() => expect(answered).toBe(true));
    await delay(50);
    expect(await screen.findByRole('checkbox', { name: /Generator 26/ })).not.toBeChecked();
    expect(document.body).not.toHaveTextContent('Added 1 asset');
    expect(screen.getByRole('button', { name: 'Add equipment' })).toHaveAttribute(
      'aria-expanded',
      'false',
    );
  });
});
