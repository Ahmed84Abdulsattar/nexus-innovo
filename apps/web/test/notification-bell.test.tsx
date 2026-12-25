import type { PermissionKey } from '@nexus/shared';
import { focusManager, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import axe from 'axe-core';
import { http, HttpResponse } from 'msw';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createQueryClient } from '../src/app/queryClient';
import { eventsKey } from '../src/api/queries';
import { Header } from '../src/app/layout';
import { bellLabel, type BellCount } from '../src/app/layout/NotificationBell';
import { AccessProvider, type Access } from '../src/auth';
import { badgeText } from '../src/components/data/unreadCount';
import { createEventsFake, eventsHandlers } from '../src/test/events';
import { server } from '../src/test/server';

/**
 * D21-04c, DI-07: the header bell. It shows the unread count exactly as `GET /v1/events/unread-count`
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
    if (path.includes('/events') || path.includes('/data-issues')) seen.push(path);
  });
  return seen;
}

function unread(body: Record<string, unknown>, status = 200) {
  server.use(http.get('*/v1/events/unread-count', () => HttpResponse.json(body, { status })));
}

function renderHeader(access: Access) {
  const client = createQueryClient({ retry: false });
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
  ])('events only: count %s, capped %s', (count, capped, badge, label) => {
    expect(badgeText(count, capped)).toBe(badge);
    expect(bellLabel({ count, capped }, null)).toBe(label);
  });

  it('events only: "Notifications" while the count is not known', () => {
    expect(bellLabel('loading', null)).toBe('Notifications');
    expect(bellLabel('failed', null)).toBe('Notifications');
  });

  const n = (count: number, capped = false) => ({ count, capped });
  it.each<[BellCount | null, BellCount, string]>([
    [n(3), n(1), 'Notifications, 3 unread DATOMS events, 1 unread data issue report'],
    [n(1), n(2), 'Notifications, 1 unread DATOMS event, 2 unread data issue reports'],
    [n(0), n(0), 'Notifications, no unread DATOMS events, no unread data issue reports'],
    [
      n(100, true),
      n(100, true),
      'Notifications, more than 99 unread DATOMS events, more than 99 unread data issue reports',
    ],
    [
      'loading',
      'failed',
      'Notifications, DATOMS events not counted yet, data issue reports count not available',
    ],
    [null, n(4), 'Notifications, 4 unread data issue reports'],
  ])('with the reports, both in words: %j and %j', (events, reports, label) => {
    expect(bellLabel(events, reports)).toBe(label);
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
    expect(within(banner()).getByRole('link', { name: 'Notifications' })).toHaveClass(
      'h-11',
      'min-w-11',
    );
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

/** DI-07 (Q95): a second badge for data issue reports, with its own count and key. */
describe('the reports badge', () => {
  const WITH_BOTH: PermissionKey[] = [...WITH_EVENTS, 'data_issue.read'];
  const EVENTS = '/v1/events/unread-count';
  const REPORTS = '/v1/data-issues/unread-count';
  const reports = (body: Record<string, unknown>, status = 200) =>
    server.use(http.get(`*${REPORTS}`, () => HttpResponse.json(body, { status })));
  const count = (value: number, capped = false) => ({ count: value, capped, windowDays: 30 });
  const bell = (name: string) => within(banner()).findByRole('link', { name });
  const badge = (kind: 'events' | 'reports') =>
    banner().querySelector(`[data-badge="${kind}"]`)?.textContent ?? null;

  it('two numbers, two badges, never one sum', async () => {
    unread(count(3));
    reports(count(1));
    const { container } = renderHeader(signedIn(WITH_BOTH));
    const link = await bell('Notifications, 3 unread DATOMS events, 1 unread data issue report');
    expect(badge('events')).toBe('3');
    expect(badge('reports')).toBe('1report');
    expect(banner()).not.toHaveTextContent('4');
    expect(link).toHaveAttribute('href', '/notifications?range=30d&unread=1');
    const results = await axe.run(container, {
      rules: { 'color-contrast': { enabled: false }, region: { enabled: false } },
    });
    expect(results.violations.map((v) => v.id)).toEqual([]);
  });

  it('only reports unread: no events badge, and the link opens the unread reports', async () => {
    unread(count(0));
    reports(count(2));
    renderHeader(signedIn(WITH_BOTH));
    const link = await bell('Notifications, no unread DATOMS events, 2 unread data issue reports');
    expect(badge('events')).toBeNull();
    expect(link).toHaveAttribute('href', '/notifications/data-issues?unread=1');
  });

  it('both capped: "99+" twice, as the API says', async () => {
    unread(count(100, true));
    reports(count(100, true));
    renderHeader(signedIn(WITH_BOTH));
    await bell(
      'Notifications, more than 99 unread DATOMS events, more than 99 unread data issue reports',
    );
    expect(badge('events')).toBe('99+');
    expect(badge('reports')).toBe('99+reports');
  });

  it.each([
    [
      'reports',
      'Notifications, 3 unread DATOMS events, data issue reports count not available',
      '3',
      null,
    ],
    [
      'events',
      'Notifications, DATOMS events count not available, 2 unread data issue reports',
      null,
      '2reports',
    ],
  ])(
    'the %s count fails: no badge for it, never 0, and the other one stays',
    async (failed, name, events, shown) => {
      const down = { title: 'Internal Server Error', status: 500, type: 'about:blank' };
      if (failed === 'events') unread(down, 500);
      else unread(count(3));
      if (failed === 'reports') reports(down, 500);
      else reports(count(2));
      renderHeader(signedIn(WITH_BOTH));
      await within(banner()).findByRole('link', { name }, { timeout: 10_000 });
      expect(badge('events')).toBe(events);
      expect(badge('reports')).toBe(shown);
    },
  );

  it('is never 0 while loading', async () => {
    unread(count(3));
    reports(count(1));
    renderHeader(signedIn(WITH_BOTH));
    expect(within(banner()).getByRole('link', { name: /^Notifications/ })).toHaveAccessibleName(
      'Notifications, DATOMS events not counted yet, data issue reports not counted yet',
    );
    expect(badge('events') ?? badge('reports')).toBeNull();
    await bell('Notifications, 3 unread DATOMS events, 1 unread data issue report');
  });

  it.each([
    ['events.read', EVENTS, 'Notifications, 3 unread', '/notifications?range=30d&unread=1'],
    [
      'data_issue.read',
      REPORTS,
      'Notifications, 2 unread data issue reports',
      '/notifications/data-issues?unread=1',
    ],
  ] as [PermissionKey, string, string, string][])(
    'with only %s, only %s is asked',
    async (key, path, name, href) => {
      const seen = countRequests();
      unread(count(3));
      reports(count(2));
      renderHeader(signedIn(['portfolio.read', key]));
      expect(await bell(name)).toHaveAttribute('href', href);
      expect(new Set(seen)).toEqual(new Set([path]));
    },
  );

  it('the number goes with the permission, and is not shown to the next person', async () => {
    unread(count(0));
    reports(count(2));
    const as = (userId: string, permissions = WITH_BOTH): Access => ({
      ...signedIn(permissions),
      scopeKey: 'all',
      userId,
    });
    const { setAccess } = renderHeader(as('u1'));
    await bell('Notifications, no unread DATOMS events, 2 unread data issue reports');
    reports(count(0));
    setAccess(as('u2'));
    expect(badge('reports')).toBeNull();
    await bell('Notifications, no unread DATOMS events, no unread data issue reports');
    setAccess(as('u2', WITH_EVENTS));
    await bell('Notifications');
  });

  it('asks each count every 60 s while the tab is visible, once, and not while it is hidden', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const seen = countRequests();
    const times = (path: string) => seen.filter((p) => p === path).length;
    unread(count(1));
    reports(count(1));
    renderHeader(signedIn(WITH_BOTH));
    await waitFor(() => expect([times(EVENTS), times(REPORTS)]).toEqual([1, 1]));
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    await waitFor(() => expect([times(EVENTS), times(REPORTS)]).toEqual([2, 2]));
    act(() => focusManager.setFocused(false));
    await act(() => vi.advanceTimersByTimeAsync(120_000));
    expect([times(EVENTS), times(REPORTS)]).toEqual([2, 2]);
  });
});
