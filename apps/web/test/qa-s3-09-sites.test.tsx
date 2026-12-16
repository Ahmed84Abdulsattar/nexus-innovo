import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { HttpResponse } from 'msw';
import { describe, expect, it } from 'vitest';
import {
  A,
  ID,
  mockAdminProjects,
  openProjects,
  problem,
  project,
  site,
  source,
} from './admin-projects-helpers';

/**
 * QA of S3-09 step 4: linking a DATOMS site never happens without the question (review finding M2), and what else the
 * tests of the task leave open on the "DATOMS sites" tab (admin-project-links.test.tsx).
 */
const LIST = '/admin/projects';
const SITES = `${LIST}/${A}?tab=sites`;

type User = ReturnType<typeof openProjects>['user'];
const openLink = async (user: User) => {
  await user.click(await screen.findByRole('button', { name: 'Link a site' }));
  await screen.findByRole('option', { name: 'Site 31 (S-31)' });
};
const pickSite = (user: User) =>
  user.selectOptions(screen.getByLabelText('DATOMS site'), 'Site 31 (S-31)');
const typeId = (value: string) => {
  fireEvent.change(screen.getByLabelText('Site id'), { target: { value } });
  fireEvent.change(screen.getByLabelText('Source system'), { target: { value: 'datoms' } });
};
const posts = (calls: { method: string }[]) => calls.filter((c) => c.method === 'POST');
const answer = async (user: User, name: string) =>
  user.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name }));

describe('a site is never linked without the question (M2)', () => {
  it('Enter in every field and box, and Enter again in the question, links nothing', async () => {
    const { calls } = mockAdminProjects({ sites: [site(31)] });
    const { user } = openProjects(SITES);
    await openLink(user);
    await pickSite(user);
    const closed = () => waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    for (const box of [screen.getByRole('checkbox'), ...screen.getAllByRole('radio')]) {
      box.focus();
      await user.keyboard('{Enter}{Enter}');
      await closed();
    }
    await user.click(screen.getByRole('radio', { name: 'Type a site id' }));
    typeId('S-31');
    for (const label of ['Site id', 'Source system']) {
      screen.getByLabelText(label).focus();
      await user.keyboard('{Enter}');
      // The question starts on Cancel, so a second Enter closes it.
      await waitFor(() => expect(screen.getByRole('button', { name: 'Cancel' })).toHaveFocus());
      await user.keyboard('{Enter}');
      await closed();
    }
    expect(posts(calls)).toEqual([]);
  });

  it('a form sent twice asks once and links nothing; a double click on the question links once', async () => {
    const { calls } = mockAdminProjects({ sites: [site(31)] });
    const { user } = openProjects(SITES);
    await openLink(user);
    await pickSite(user);
    const form = screen.getByRole('form', { name: 'Link a site' });
    fireEvent.submit(form);
    fireEvent.submit(form);
    const dialog = await screen.findByRole('alertdialog');
    expect(posts(calls)).toEqual([]);
    await user.dblClick(within(dialog).getByRole('button', { name: 'Link site' }));
    await screen.findByText(/^Linked site Site 31/);
    expect(posts(calls)).toHaveLength(1);
  });

  it('the question is about the site that is sent, whatever is chosen or typed the other way', async () => {
    const { sent, refuse } = mockAdminProjects({ sites: [site(31)] });
    refuse.set('POST', () => problem(409, 'data_busy'));
    const { user } = openProjects(SITES);
    await openLink(user);
    await pickSite(user);
    await user.click(screen.getByRole('radio', { name: 'Type a site id' }));
    typeId('4127');
    await user.click(screen.getByRole('button', { name: 'Link this site' }));
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveTextContent('The site with id 4127 (datoms)');
    expect(dialog).not.toHaveTextContent('S-31');
    await answer(user, 'Link site');
    await within(dialog).findByRole('alert');
    await answer(user, 'Cancel');
    await user.click(screen.getByRole('radio', { name: 'Choose from the DATOMS sites' }));
    await user.click(screen.getByRole('button', { name: 'Link this site' }));
    await answer(user, 'Link site');
    await within(await screen.findByRole('alertdialog')).findByRole('alert');
    expect(sent('POST', `/projects/${A}/sources`)).toMatchObject([
      { externalId: '4127' },
      { externalId: 'S-31' },
    ]);
  });
});

it('a late link answer of a person who signed out says nothing and is kept for nobody', async () => {
  const { refuse } = mockAdminProjects({ sites: [site(31)] });
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  refuse.set('POST', async () => {
    await held;
    return HttpResponse.json(source(31, { sourceName: 'Late site' }), { status: 201 });
  });
  const { user, client, changeAccess } = openProjects(SITES);
  await openLink(user);
  await pickSite(user);
  await user.click(screen.getByRole('button', { name: 'Link this site' }));
  await answer(user, 'Link site');
  await waitFor(() => expect(client.isMutating()).toBe(1));
  refuse.set('GET', () => problem(401));
  changeAccess({ status: 'signed-out', permissions: [], allProjects: false });
  release();
  await waitFor(() => expect(client.isMutating()).toBe(0));
  expect(document.body).not.toHaveTextContent(/Linked site|Late site|Marina Tower/);
});

describe('the links of a project', () => {
  it('the filling moves from one site to the other: stop the first, then let the second', async () => {
    const { sent } = mockAdminProjects({
      projects: [project({ sources: [source(11, { feedsFields: true }), source(12)] })],
    });
    const { user } = openProjects(SITES);
    expect(await screen.findByRole('button', { name: /Stop filling/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Let it fill/ })).toBeNull();
    await user.click(screen.getByRole('button', { name: /Stop filling/ }));
    await user.click(await screen.findByRole('button', { name: /Let it fill.*: S-12/ }));
    await screen.findByText(/S-12 now fills/);
    expect(sent('PATCH', `/projects/${A}/sources/${ID(12)}`)).toEqual([{ feedsFields: true }]);
  });

  it('unlinking the site that made the project opens the way to retire it; no reason is sent as none', async () => {
    const { sent } = mockAdminProjects({
      projects: [project({ sources: [source(11, { linkMethod: 'created' })] })],
    });
    const { user } = openProjects(SITES);
    await screen.findByRole('heading', { level: 3, name: 'S-11' });
    expect(screen.queryByRole('button', { name: 'Retire project' })).toBeNull();
    await user.click(screen.getByRole('button', { name: /^Unlink/ }));
    await answer(user, 'Unlink site');
    expect(await screen.findByRole('button', { name: 'Retire project' })).toBeInTheDocument();
    expect(sent('POST', `/projects/${A}/sources/${ID(11)}/unlink`)).toEqual([{}]);
    expect(screen.getByRole('region', { name: 'Removed links' })).toHaveTextContent(
      'No reason was given',
    );
  });

  it('BUG B2 the "DATOMS sites" link of the Retire box loses the view "Back to projects" returns to', async () => {
    mockAdminProjects({
      projects: [project({ sources: [source(11, { linkMethod: 'created' })] })],
    });
    const { user, router } = openProjects(`${LIST}?q=marina`);
    await user.click(await screen.findByRole('link', { name: 'Marina Tower' }));
    const box = await screen.findByRole('region', { name: 'Retire this project' });
    await user.click(within(box).getByRole('link', { name: 'DATOMS sites' }));
    await screen.findByText('Linked sites');
    await user.click(screen.getByRole('link', { name: 'Back to projects' }));
    expect(router.state.location).toMatchObject({ pathname: LIST, search: '?q=marina' });
  });
});
