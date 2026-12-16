import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { UsersAdminPage } from '../src/features/admin/users/UsersAdminPage';
import { createAdminFake } from '../src/test/adminHandlers';
import { createEventsFake, eventsHandlers } from '../src/test/events';
import { SAMPLE_PROJECTS } from '../src/test/sampleProjects';
import { server } from '../src/test/server';
import { renderWithDialog, setWidth, signedIn } from './data-issue-helpers';
import { MANAGER, NOW, tabs, url } from './qa-di-06-helpers';

/** QA DI-06: the shared code it changed, at the screens that already used it. */
describe('where the keyboard is after a ConfirmDialog of the admin pages', () => {
  function setup(path: string) {
    const fake = createAdminFake();
    server.use(...fake.handlers);
    render(
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
      >
        <MemoryRouter initialEntries={[path]}>
          <UsersAdminPage />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    return { fake, user: userEvent.setup() };
  }
  const confirm = async (user: ReturnType<typeof userEvent.setup>, name: string) => {
    await user.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
  };
  const openDrawer = async (user: ReturnType<typeof userEvent.setup>) => {
    await user.click(await screen.findByRole('button', { name: /Demo Viewer/ }));
    const drawer = await screen.findByRole('dialog');
    await within(drawer).findByRole('button', { name: 'Deactivate user' });
    return drawer;
  };
  /** Focus moves back one task after the dialog has closed. */
  const settled = () => new Promise((done) => setTimeout(done, 50));

  it.each([
    ['Revoke Viewer role', 'Escape'],
    ['Revoke access to Sample project 01', 'Cancel'],
    ['Deactivate user', 'Escape'],
  ])('user drawer, "%s", then %s: back on the button', async (opener, how) => {
    const { user } = setup('/admin/users');
    const drawer = await openDrawer(user);
    await user.click(within(drawer).getByRole('button', { name: opener }));
    if (how === 'Escape') {
      await screen.findByRole('alertdialog');
      await user.keyboard('{Escape}');
      await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    } else await confirm(user, 'Cancel');
    await waitFor(() => expect(within(drawer).getByRole('button', { name: opener })).toHaveFocus());
  });

  it.each([
    ['Revoke Viewer role', 'Revoke role', 'No direct roles.'],
    ['Revoke access to Sample project 01', 'Revoke access', 'No projects granted directly.'],
    ['Deactivate user', 'Deactivate', 'Inactive'],
  ])(
    'BUG B4: user drawer, "%s" confirmed: the open drawer keeps the keyboard',
    async (opener, action, after) => {
      const { user } = setup('/admin/users');
      const drawer = await openDrawer(user);
      await user.click(within(drawer).getByRole('button', { name: opener }));
      await confirm(user, action);
      expect(await within(drawer).findByText(after)).toBeInTheDocument();
      await settled();
      expect(drawer.contains(document.activeElement)).toBe(true);
      // And Tab stays in it: what is behind a modal panel is not reachable.
      await user.tab();
      expect(drawer.contains(document.activeElement)).toBe(true);
    },
  );

  it('group mappings: Cancel gives the button back, removing one leaves the keyboard on the page', async () => {
    const { user } = setup('/admin/users?tab=groups');
    if (!screen.queryByRole('button', { name: /^Remove / }))
      await user.click(await screen.findByRole('tab', { name: /group/i }));
    const before = await screen.findAllByRole('button', { name: /^Remove / });
    const last = before.at(-1)!;
    await user.click(last);
    await confirm(user, 'Cancel');
    await waitFor(() => expect(last).toHaveFocus());
    await user.click(last);
    await confirm(user, 'Remove mapping');
    await waitFor(() =>
      expect(screen.getAllByRole('button', { name: /^Remove / })).toHaveLength(before.length - 1),
    );
    await settled();
    expect(document.body).not.toHaveFocus();
  });

  it('project access: Cancel gives the button back, revoking one leaves the keyboard on the page', async () => {
    const { fake, user } = setup('/admin/users?tab=projects');
    const select = await screen.findByLabelText('Project');
    await waitFor(() => expect(within(select).getAllByRole('option').length).toBeGreaterThan(1));
    await user.selectOptions(select, SAMPLE_PROJECTS[0]!.id);
    await user.selectOptions(await screen.findByLabelText('User'), fake.users[0]!.id);
    await user.click(screen.getByRole('button', { name: 'Grant project' }));
    const opener = await screen.findByRole('button', { name: /^Revoke Sample project 01 from/ });
    await user.click(opener);
    await confirm(user, 'Cancel');
    await waitFor(() => expect(opener).toHaveFocus());
    await user.click(opener);
    await confirm(user, 'Revoke access');
    await waitFor(() => expect(opener).not.toBeInTheDocument());
    await settled();
    expect(document.body).not.toHaveFocus();
  });
});

describe('the DATOMS events tab', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'], now: NOW });
    setWidth(1440);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });
  function open(path: string) {
    const fake = createEventsFake();
    server.use(...eventsHandlers(fake));
    return renderWithDialog(tabs, { path, access: signedIn(MANAGER) });
  }

  it('"Mark these read" gives the keyboard back, and not to <body> when the button is off afterwards', async () => {
    open('/notifications');
    const button = await screen.findByRole('button', { name: 'Mark these read' });
    await waitFor(() => expect(button).toBeEnabled());
    const user = userEvent.setup();
    await user.click(button);
    await user.keyboard('{Escape}');
    await waitFor(() => expect(button).toHaveFocus());
    await user.click(button);
    await user.click(
      within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Mark these read' }),
    );
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    await waitFor(() => expect(button).toBeDisabled());
    await new Promise((done) => setTimeout(done, 50));
    expect(document.body).not.toHaveFocus();
  });

  it('a date being typed keeps the last good dates in the URL, and another filter keeps both', async () => {
    open('/notifications?range=custom&from=2026-12-01&to=2026-12-02');
    const from = await screen.findByLabelText('From');
    fireEvent.change(from, { target: { value: '0002-12-01' } });
    expect(url()).toBe('/notifications?range=custom&from=2026-12-01&to=2026-12-02');
    expect(from).toHaveValue('0002-12-01');
    fireEvent.click(screen.getByRole('checkbox', { name: 'Unread only' }));
    expect(from).toHaveValue('0002-12-01');
    fireEvent.change(from, { target: { value: '2026-11-20' } });
    const params = new URL(url()!, 'http://x').searchParams;
    expect(Object.fromEntries(params)).toEqual({
      range: 'custom',
      from: '2026-11-20',
      to: '2026-12-02',
      unread: '1',
    });
  });
});
