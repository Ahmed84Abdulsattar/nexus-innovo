import { QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import axe from 'axe-core';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { createQueryClient } from '../src/app/queryClient';
import { UsersAdminPage } from '../src/features/admin/users/UsersAdminPage';
import { ADMIN_GROUP_ID, VIEWER_GROUP_ID, createAdminFake } from '../src/test/adminHandlers';
import { SAMPLE_PROJECTS } from '../src/test/sampleProjects';
import { server } from '../src/test/server';

function setup(url = '/admin/users') {
  const fake = createAdminFake();
  server.use(...fake.handlers);
  const client = createQueryClient({ retry: false });
  const utils = render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[url]}>
        <UsersAdminPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return { fake, user: userEvent.setup(), ...utils };
}

describe('users tab', () => {
  it('lists users with roles, status and last seen ("—" when never)', async () => {
    setup();
    const list = await screen.findByRole('list', { name: 'Users' });
    const rows = within(list).getAllByRole('listitem');
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveTextContent('Demo Admin');
    expect(rows[0]).toHaveTextContent('Admin');
    expect(rows[0]).toHaveTextContent('Active');
    expect(rows[1]).toHaveTextContent('Last seen —');
  });

  it('searches and filters by status through the API', async () => {
    const { user } = setup();
    await screen.findByRole('list', { name: 'Users' });
    await user.type(screen.getByLabelText('Search users by name or email'), 'viewer');
    await waitFor(() => {
      expect(
        within(screen.getByRole('list', { name: 'Users' })).getAllByRole('listitem'),
      ).toHaveLength(1);
    });
    await user.clear(screen.getByLabelText('Search users by name or email'));
    await user.type(screen.getByLabelText('Search users by name or email'), 'nobody');
    expect(await screen.findByText('No users match')).toBeInTheDocument();
  });

  it('opens the drawer with direct roles, group roles, groups, last seen and direct grants', async () => {
    const { user } = setup();
    await user.click(await screen.findByRole('button', { name: /Demo Admin/ }));
    const drawer = await screen.findByRole('dialog');
    expect(
      await within(drawer).findByText('Through groups', { selector: 'h4' }),
    ).toBeInTheDocument();
    const via = within(drawer).getByRole('list', { name: 'Roles through groups' });
    expect(via).toHaveTextContent('via Demo: Nexus-Admins');
    expect(within(drawer).getByText(/Last seen:/)).toHaveTextContent('Nov 2026');
    expect(within(drawer).getByText('No direct roles.')).toBeInTheDocument();
    expect(within(drawer).getByText('No projects granted directly.')).toBeInTheDocument();
  });

  it('grants a direct role and revokes it behind a confirm dialog', async () => {
    const { user, fake } = setup();
    await user.click(await screen.findByRole('button', { name: /Demo Admin/ }));
    const drawer = await screen.findByRole('dialog');
    await user.selectOptions(await within(drawer).findByLabelText('Grant a role'), 'leadership');
    await user.click(within(drawer).getByRole('button', { name: 'Grant role' }));
    const direct = await within(drawer).findByRole('list', { name: 'Direct roles' });
    expect(direct).toHaveTextContent('Leadership');

    await user.click(within(direct).getByRole('button', { name: 'Revoke Leadership role' }));
    const confirm = await screen.findByRole('alertdialog');
    expect(confirm).toHaveTextContent('Revoke the Leadership role?');
    expect(fake.calls.some((c) => c.method === 'DELETE')).toBe(false);
    await user.click(within(confirm).getByRole('button', { name: 'Revoke role' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
    await waitFor(() => expect(within(drawer).getByText('No direct roles.')).toBeInTheDocument());
    expect(fake.calls.at(-1)).toEqual({
      method: 'DELETE',
      path: `users/${fake.users[0]!.id}/roles/leadership`,
    });
  });

  it('cancelling the confirm dialog changes nothing', async () => {
    const { user, fake } = setup();
    await user.click(await screen.findByRole('button', { name: /Demo Viewer/ }));
    const drawer = await screen.findByRole('dialog');
    await user.click(await within(drawer).findByRole('button', { name: 'Revoke Viewer role' }));
    const confirm = await screen.findByRole('alertdialog');
    await user.click(within(confirm).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
    expect(fake.calls).toHaveLength(0);
    expect(fake.users[1]!.directRoles).toEqual(['viewer']);
  });

  it('shows the 409 last-admin explanation when deactivating the only admin', async () => {
    const { user } = setup();
    await user.click(await screen.findByRole('button', { name: /Demo Admin/ }));
    const drawer = await screen.findByRole('dialog');
    await user.click(await within(drawer).findByRole('button', { name: 'Deactivate user' }));
    const confirm = await screen.findByRole('alertdialog');
    await user.click(within(confirm).getByRole('button', { name: 'Deactivate' }));
    const alert = await within(confirm).findByRole('alert');
    expect(alert).toHaveTextContent('Nexus must keep an administrator');
    expect(alert).toHaveTextContent('Add the new admin group first, then remove the old one.');
    expect(confirm).toBeInTheDocument();
  });

  it('deactivates and reactivates an ordinary user', async () => {
    const { user } = setup();
    await user.click(await screen.findByRole('button', { name: /Demo Viewer/ }));
    const drawer = await screen.findByRole('dialog');
    await user.click(await within(drawer).findByRole('button', { name: 'Deactivate user' }));
    await user.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Deactivate' }),
    );
    await user.click(await within(drawer).findByRole('button', { name: 'Activate user' }));
    expect(
      await within(drawer).findByRole('button', { name: 'Deactivate user' }),
    ).toBeInTheDocument();
  });

  it('grants and revokes a direct project from the drawer', async () => {
    const { user } = setup();
    await user.click(await screen.findByRole('button', { name: /Demo Viewer/ }));
    const drawer = await screen.findByRole('dialog');
    const list = await within(drawer).findByRole('list', { name: 'Direct project grants' });
    expect(list).toHaveTextContent('Sample project 01 (SP-01)');
    await user.click(
      within(list).getByRole('button', { name: 'Revoke access to Sample project 01' }),
    );
    const confirm = await screen.findByRole('alertdialog');
    await user.click(within(confirm).getByRole('button', { name: 'Revoke access' }));
    expect(await within(drawer).findByText('No projects granted directly.')).toBeInTheDocument();
  });
});

describe('group mappings tab', () => {
  it('lists mappings with the seen-in-token state and count', async () => {
    setup('/admin/users?tab=groups');
    const list = await screen.findByRole('list', { name: 'Mappings' });
    const [admin, viewer] = within(list).getAllByRole('listitem');
    expect(admin).toHaveTextContent('Demo: Nexus-Admins');
    expect(admin).toHaveTextContent('Seen in 1 user');
    expect(viewer).toHaveTextContent('Not seen in any token');
    expect(viewer).toHaveTextContent('assigned to the Nexus application in Entra');
  });

  it('validates the GUID on the client before calling the API', async () => {
    const { user, fake } = setup('/admin/users?tab=groups');
    await screen.findByRole('list', { name: 'Mappings' });
    await user.type(screen.getByLabelText('Group id (GUID)'), 'not-a-guid');
    await user.selectOptions(screen.getByLabelText('Role'), 'leadership');
    await user.click(screen.getByRole('button', { name: 'Add mapping' }));
    expect(await screen.findByText(/Enter a group object id/)).toBeInTheDocument();
    expect(screen.getByLabelText('Group id (GUID)')).toHaveAttribute('aria-invalid', 'true');
    expect(fake.calls).toHaveLength(0);
  });

  it('adds a mapping with a label and lists it', async () => {
    const { user, fake } = setup('/admin/users?tab=groups');
    await screen.findByRole('list', { name: 'Mappings' });
    await user.type(
      screen.getByLabelText('Group id (GUID)'),
      '00000000-0000-4000-8000-00000000A002',
    );
    await user.selectOptions(screen.getByLabelText('Role'), 'leadership');
    await user.type(screen.getByLabelText('Group name (label, optional)'), 'Leaders');
    await user.click(screen.getByRole('button', { name: 'Add mapping' }));
    await waitFor(() =>
      expect(
        within(screen.getByRole('list', { name: 'Mappings' })).getAllByRole('listitem'),
      ).toHaveLength(3),
    );
    expect(fake.calls[0]!.body).toEqual({
      groupId: '00000000-0000-4000-8000-00000000a002',
      roleCode: 'leadership',
      groupName: 'Leaders',
    });
  });

  it('shows "already exists" for a duplicate mapping (409)', async () => {
    const { user } = setup('/admin/users?tab=groups');
    await screen.findByRole('list', { name: 'Mappings' });
    await user.type(screen.getByLabelText('Group id (GUID)'), VIEWER_GROUP_ID);
    await user.selectOptions(screen.getByLabelText('Role'), 'viewer');
    await user.click(screen.getByRole('button', { name: 'Add mapping' }));
    expect(await screen.findByText('Already exists')).toBeInTheDocument();
  });

  it('asks before removing, and removes an ordinary mapping', async () => {
    const { user, fake } = setup('/admin/users?tab=groups');
    await user.click(
      await screen.findByRole('button', { name: /Remove Viewer mapping for Demo: Nexus-Viewers/ }),
    );
    const confirm = await screen.findByRole('alertdialog');
    expect(confirm).toHaveTextContent('lose the Viewer role');
    expect(fake.calls).toHaveLength(0);
    await user.click(within(confirm).getByRole('button', { name: 'Remove mapping' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
    await waitFor(() =>
      expect(
        within(screen.getByRole('list', { name: 'Mappings' })).getAllByRole('listitem'),
      ).toHaveLength(1),
    );
  });

  it('explains the 409 when the last admin mapping is removed, and keeps the dialog open', async () => {
    const { user, fake } = setup('/admin/users?tab=groups');
    await user.click(
      await screen.findByRole('button', { name: /Remove Admin mapping for Demo: Nexus-Admins/ }),
    );
    const confirm = await screen.findByRole('alertdialog');
    await user.click(within(confirm).getByRole('button', { name: 'Remove mapping' }));
    const alert = await within(confirm).findByRole('alert');
    expect(alert).toHaveTextContent('Nexus must keep an administrator');
    expect(alert).toHaveTextContent('This is the last mapping that gives an admin role.');
    expect(alert.textContent?.match(/last (group )?mapping/g)).toHaveLength(1);
    expect(alert).toHaveTextContent('Add the new admin group first, then remove the old one.');
    expect(fake.mappings.some((m) => m.groupId === ADMIN_GROUP_ID)).toBe(true);
  });
});

describe('ConfirmDialog', () => {
  it('starts focus on Cancel and closes on Esc without acting', async () => {
    const { user, fake } = setup('/admin/users?tab=groups');
    await user.click(
      await screen.findByRole('button', { name: /Remove Viewer mapping for Demo: Nexus-Viewers/ }),
    );
    const confirm = await screen.findByRole('alertdialog');
    await waitFor(() =>
      expect(within(confirm).getByRole('button', { name: 'Cancel' })).toHaveFocus(),
    );
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
    expect(fake.calls).toHaveLength(0);
    // Back to the button that opened it (D21-06h QA B6).
    expect(
      screen.getByRole('button', { name: /Remove Viewer mapping for Demo: Nexus-Viewers/ }),
    ).toHaveFocus();
  });
});

describe('project access tab', () => {
  async function pickProject(user: ReturnType<typeof userEvent.setup>) {
    const project = SAMPLE_PROJECTS[0]!;
    const select = await screen.findByLabelText('Project');
    await waitFor(() => expect(within(select).getAllByRole('option').length).toBeGreaterThan(1));
    await user.selectOptions(select, project.id);
    return project;
  }

  it('shows an empty state, then grants a project to a user and lists it', async () => {
    const { user, fake } = setup('/admin/users?tab=projects');
    expect(await screen.findByText('No project grants')).toBeInTheDocument();
    const project = await pickProject(user);
    await user.selectOptions(await screen.findByLabelText('User'), fake.users[1]!.id);
    await user.click(screen.getByRole('button', { name: 'Grant project' }));
    const list = await screen.findByRole('list', { name: 'Grants' });
    expect(list).toHaveTextContent(project.name);
    expect(list).toHaveTextContent('Demo Viewer');
    expect(fake.calls[0]!.body).toEqual({ projectId: project.id, userId: fake.users[1]!.id });
  });

  it('grants a project to a group by GUID, and validates the GUID', async () => {
    const { user, fake } = setup('/admin/users?tab=projects');
    await screen.findByText('No project grants');
    await user.click(screen.getByRole('radio', { name: 'A group' }));
    const project = await pickProject(user);
    await user.type(screen.getByLabelText('Group id (GUID)'), 'oops');
    await user.click(screen.getByRole('button', { name: 'Grant project' }));
    expect(await screen.findByText('Enter a group object id (a GUID).')).toBeInTheDocument();
    expect(fake.calls).toHaveLength(0);
    await user.clear(screen.getByLabelText('Group id (GUID)'));
    await user.type(screen.getByLabelText('Group id (GUID)'), VIEWER_GROUP_ID);
    await user.click(screen.getByRole('button', { name: 'Grant project' }));
    const list = await screen.findByRole('list', { name: 'Grants' });
    expect(list).toHaveTextContent('Demo: Nexus-Viewers');
    expect(fake.calls[0]!.body).toEqual({ projectId: project.id, groupId: VIEWER_GROUP_ID });
  });

  it('revokes only after the confirm dialog', async () => {
    const { user, fake } = setup('/admin/users?tab=projects');
    await screen.findByText('No project grants');
    await pickProject(user);
    await user.selectOptions(await screen.findByLabelText('User'), fake.users[0]!.id);
    await user.click(screen.getByRole('button', { name: 'Grant project' }));
    const list = await screen.findByRole('list', { name: 'Grants' });
    await user.click(within(list).getByRole('button', { name: /^Revoke Sample project 01 from/ }));
    const confirm = await screen.findByRole('alertdialog');
    expect(fake.calls.filter((c) => c.method === 'DELETE')).toHaveLength(0);
    await user.click(within(confirm).getByRole('button', { name: 'Revoke access' }));
    expect(await screen.findByText('No project grants')).toBeInTheDocument();
  });

  it('shows the 404 message when the grant was already removed', async () => {
    const { user, fake } = setup('/admin/users?tab=projects');
    await screen.findByText('No project grants');
    await pickProject(user);
    await user.selectOptions(await screen.findByLabelText('User'), fake.users[0]!.id);
    await user.click(screen.getByRole('button', { name: 'Grant project' }));
    const list = await screen.findByRole('list', { name: 'Grants' });
    fake.grants.splice(0); // someone else revoked it
    await user.click(within(list).getByRole('button', { name: /^Revoke Sample project 01 from/ }));
    await user.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Revoke access' }),
    );
    expect(await screen.findByText('No longer there')).toBeInTheDocument();
  });
});

describe('accessibility', () => {
  it('has no axe violations on the three tabs', async () => {
    for (const url of ['/admin/users', '/admin/users?tab=groups', '/admin/users?tab=projects']) {
      const { container, unmount } = setup(url);
      await waitFor(() => expect(container.querySelector('[aria-busy="true"]')).toBeNull());
      await screen.findByRole('tablist');
      await new Promise((r) => setTimeout(r, 200));
      const results = await axe.run(container, { rules: { 'color-contrast': { enabled: false } } });
      expect(results.violations.map((v) => v.id)).toEqual([]);
      unmount();
    }
  });
});
