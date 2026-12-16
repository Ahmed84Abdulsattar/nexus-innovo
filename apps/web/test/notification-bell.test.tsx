import type { PermissionKey } from '@nexus/shared';
import { focusManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import axe from 'axe-core';
import { http, HttpResponse } from 'msw';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { eventsKey } from '../src/api/queries';
import { Header } from '../src/app/layout';
import { bellLabel } from '../src/app/layout/NotificationBell';
import { AccessProvider, type Access } from '../src/auth';
import { badgeText } from '../src/components/data/unreadCount';
import { createEventsFake, eventsHandlers } from '../src/test/events';
import { server } from '../src/test/server';

/**
 * D21-04c: the header bell. It shows the unread count exactly as `GET /v1/events/unread-count`
 * returns it (the API decides which categories count), only with `events.read`, and makes no request
 * without it. MSW answers with the events fake (src/test/events.ts).
 */
const WITH_EVENTS: PermissionKey[] = ['portfolio.read', 'project.read', 'events.read'];
const signedIn = (permissions: PermissionKey[]): Access => ({
  status: 'signed-in',
  permissions,
  allProjects: false,
});

afterEach(() => {
  server.events.removeAllListeners();
  vi.useRealTimers();
  focusManager.setFocused(undefined);
});

function countRequests() {
  const seen: string[] = [];
  server.events.on('request:start', ({ request }) => {
    const path = new URL(request.url).pathname;
    if (path.includes('/events')) seen.push(path);
  });
  return seen;
}

function unread(body: Record<string, unknown>, status = 200) {
  server.use(http.get('*/v1/events/unread-count', () => HttpResponse.json(body, { status })));
}

function renderHeader(access: Access) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const tree = (current: Access) => (
    <AccessProvider access={current}>
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <Header session={{ user: { name: 'Sample User' }, signOut: vi.fn() }} />
        </MemoryRouter>
      </QueryClientProvider>
    </AccessProvider>
  );
  const result = render(tree(access));
  return { ...result, client, setAccess: (next: Access) => result.rerender(tree(next)) };
}

const banner = () => screen.getByRole('banner');

describe('badge and name', () => {
  it.each([
    [0, false, null, 'Notifications'],
    [1, false, '1', 'Notifications, 1 unread'],
    [99, false, '99', 'Notifications, 99 unread'],
    [100, true, '99+', 'Notifications, more than 99 unread'],
  ])('count %s, capped %s', (count, capped, badge, label) => {
    expect(badgeText(count, capped)).toBe(badge);
    expect(bellLabel(count, capped)).toBe(label);
  });

  it('is "Notifications" while the count is not known', () => {
    expect(bellLabel(undefined, false)).toBe('Notifications');
  });
});

describe('the bell in the header', () => {
  it('with no unread events: no badge, named "Notifications"', async () => {
    unread({ count: 0, capped: false });
    renderHeader(signedIn(WITH_EVENTS));
    const bell = within(banner()).getByRole('link', { name: 'Notifications' });
    await waitFor(() => expect(bell).toHaveAttribute('href', '/notifications'));
    // Let the request settle; the name stays the same and no number appears.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(bell.textContent).toBe('');
  });

  it('shows the count the API returns', async () => {
    unread({ count: 3, capped: false });
    renderHeader(signedIn(WITH_EVENTS));
    const bell = await within(banner()).findByRole('link', { name: 'Notifications, 3 unread' });
    expect(bell).toHaveTextContent('3');
  });

  it('Q101: with a count it opens the unread events of the whole unread window; without one the default view', async () => {
    unread({ count: 3, capped: false });
    renderHeader(signedIn(WITH_EVENTS));
    const bell = await within(banner()).findByRole('link', { name: 'Notifications, 3 unread' });
    expect(bell).toHaveAttribute('href', '/notifications?range=30d&unread=1');
  });

  it('Q101: a capped count opens the unread view too; a failed count the default view', async () => {
    unread({ count: 100, capped: true });
    const { unmount } = renderHeader(signedIn(WITH_EVENTS));
    expect(
      await within(banner()).findByRole('link', { name: 'Notifications, more than 99 unread' }),
    ).toHaveAttribute('href', '/notifications?range=30d&unread=1');
    unmount();
    unread({ title: 'Internal Server Error', status: 500, detail: 'x', type: 'about:blank' }, 500);
    renderHeader(signedIn(WITH_EVENTS));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(within(banner()).getByRole('link', { name: 'Notifications' })).toHaveAttribute(
      'href',
      '/notifications',
    );
  });

  it('shows "99+" when the API caps the count', async () => {
    unread({ count: 100, capped: true });
    renderHeader(signedIn(WITH_EVENTS));
    const bell = await within(banner()).findByRole('link', {
      name: 'Notifications, more than 99 unread',
    });
    expect(bell).toHaveTextContent('99+');
  });

  it('counts what the fake API counts: fault, violation and maintenance only', async () => {
    // The sample events hold 5 unread of those categories in project A and 1 in B; activity and an
    // unknown category are not counted by the API (events.bell_categories).
    server.use(...eventsHandlers(createEventsFake()));
    renderHeader(signedIn(WITH_EVENTS));
    expect(
      await within(banner()).findByRole('link', { name: 'Notifications, 6 unread' }),
    ).toBeInTheDocument();
  });

  it('keeps the bell, with no badge, when the count fails', async () => {
    const seen = countRequests();
    unread({ title: 'Internal Server Error', status: 500, detail: 'x', type: 'about:blank' }, 500);
    renderHeader(signedIn(WITH_EVENTS));
    await waitFor(() => expect(seen).toContain('/v1/events/unread-count'));
    await new Promise((resolve) => setTimeout(resolve, 50));
    const bell = within(banner()).getByRole('link', { name: 'Notifications' });
    expect(bell.textContent).toBe('');
  });

  it('is a 44 px target', () => {
    unread({ count: 0, capped: false });
    renderHeader(signedIn(WITH_EVENTS));
    expect(within(banner()).getByRole('link', { name: 'Notifications' })).toHaveClass('size-11');
  });

  it('has no axe violations', async () => {
    unread({ count: 3, capped: false });
    const { container } = renderHeader(signedIn(WITH_EVENTS));
    await within(banner()).findByRole('link', { name: 'Notifications, 3 unread' });
    const results = await axe.run(container, {
      rules: { 'color-contrast': { enabled: false }, region: { enabled: false } },
    });
    expect(results.violations.map((v) => v.id)).toEqual([]);
  });
});

describe('without events.read', () => {
  it('shows no bell and asks nothing', async () => {
    const seen = countRequests();
    renderHeader(signedIn(['portfolio.read', 'project.read', 'asset.read']));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(within(banner()).queryByRole('link', { name: /^Notifications/ })).toBeNull();
    expect(seen).toEqual([]);
  });

  it('shows no bell while signed out or while /v1/me loads', () => {
    const seen = countRequests();
    renderHeader({ status: 'loading', permissions: [], allProjects: false });
    expect(within(banner()).queryByRole('link', { name: /^Notifications/ })).toBeNull();
    expect(seen).toEqual([]);
  });

  it('drops every cached event when the key goes', async () => {
    unread({ count: 3, capped: false });
    const { client, setAccess } = renderHeader(signedIn(WITH_EVENTS));
    await within(banner()).findByRole('link', { name: 'Notifications, 3 unread' });
    client.setQueryData([...eventsKey, 'list', 'probe'], { items: ['secret'] });
    setAccess(signedIn(['portfolio.read', 'project.read']));
    expect(within(banner()).queryByRole('link', { name: /^Notifications/ })).toBeNull();
    await waitFor(() =>
      expect(client.getQueryCache().findAll({ queryKey: eventsKey })).toEqual([]),
    );
  });
});

describe('project scope changes (security review L2)', () => {
  it('drops cached events and asks again when /v1/me returns another project scope', async () => {
    const seen = countRequests();
    unread({ count: 3, capped: false });
    const scoped = (scopeKey: string): Access => ({ ...signedIn(WITH_EVENTS), scopeKey });
    const { client, setAccess } = renderHeader(scoped('p1,p2'));
    await within(banner()).findByRole('link', { name: 'Notifications, 3 unread' });
    client.setQueryData([...eventsKey, 'list', 'probe'], { items: ['from project p2'] });
    const before = seen.length;

    // The same scope again (a refetch of /v1/me) keeps the cache.
    setAccess(scoped('p1,p2'));
    expect(client.getQueryData([...eventsKey, 'list', 'probe'])).toBeDefined();

    // p2 revoked: the unused list is dropped and the bell's count is asked again.
    unread({ count: 1, capped: false });
    setAccess(scoped('p1'));
    await waitFor(() =>
      expect(client.getQueryData([...eventsKey, 'list', 'probe'])).toBeUndefined(),
    );
    expect(
      await within(banner()).findByRole('link', { name: 'Notifications, 1 unread' }),
    ).toBeInTheDocument();
    expect(seen.length).toBeGreaterThan(before);
  });
});

describe('polling', () => {
  it('asks again every 60 s while the tab is visible, and not while it is hidden', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const seen = countRequests();
    unread({ count: 1, capped: false });
    renderHeader(signedIn(WITH_EVENTS));
    await waitFor(() => expect(seen).toHaveLength(1));
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    await waitFor(() => expect(seen).toHaveLength(2));
    act(() => focusManager.setFocused(false));
    await act(() => vi.advanceTimersByTimeAsync(120_000));
    expect(seen).toHaveLength(2);
  });
});
