import type { PermissionKey } from '@nexus/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from 'react-router';
import { beforeEach, describe, expect, it } from 'vitest';
import { NotificationBell } from '../src/app/layout/NotificationBell';
import { AccessProvider, type Access } from '../src/auth';
import { NotificationsPage } from '../src/features/notifications/NotificationsPage';
import {
  coversUnreadWindow,
  parseFilters,
  toSearchParams,
  unreadWindowFilters,
} from '../src/features/notifications/filters';
import {
  EVENT_PROJECT_A,
  createEventsFake,
  eventsHandlers,
  type EventsFake,
} from '../src/test/events';
import { server } from '../src/test/server';

/**
 * D21-04h QA of 643f06b:
 * - M1: filter changes build from the newest URL (a ref synced in a layout effect), so quick changes keep each other.
 *   Tried: three changes in one render, "Clear filters" then a change, a navigation from outside the page (the bell)
 *   followed by a change, and Back to an earlier entry followed by a change.
 * - Q101: with a count the bell opens `?range=30d&unread=1`; the page lands with "Unread only" checked, "Last 30
 *   days" and "Mark all read" offered. The derivation round-trips through the URL for every window the list can show.
 */
const PERMISSIONS: PermissionKey[] = [
  'portfolio.read',
  'project.read',
  'asset.read',
  'events.read',
];
const access: Access = { status: 'signed-in', permissions: PERMISSIONS, allProjects: false };

let fake: EventsFake;
beforeEach(() => {
  fake = createEventsFake();
  server.use(...eventsHandlers(fake));
});

let current = '';
function Where() {
  const location = useLocation();
  current = `${location.pathname}${location.search}`;
  return null;
}
/** Test-only buttons that navigate like a link elsewhere in the app, and like the browser's Back. */
function Nav() {
  const navigate = useNavigate();
  return (
    <>
      <button type="button" onClick={() => navigate('/notifications?category=violation')}>
        open violations
      </button>
      <button type="button" onClick={() => navigate(-1)}>
        browser back
      </button>
    </>
  );
}

function renderApp(entries: string[]) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <AccessProvider access={access}>
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={entries} initialIndex={entries.length - 1}>
          <Where />
          <Nav />
          <header>
            <NotificationBell />
          </header>
          <Routes>
            <Route path="notifications" element={<NotificationsPage />} />
            <Route path="elsewhere" element={<p>Elsewhere</p>} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>
    </AccessProvider>,
  );
}

const loaded = () => screen.findByRole('region', { name: 'Events' });
const combo = (name: string) => screen.getByRole('combobox', { name });

describe('M1: filter changes keep each other', () => {
  it('three changes before one re-render all stay', async () => {
    renderApp([`/notifications?category=violation`]);
    await loaded();
    act(() => {
      fireEvent.change(combo('Category'), { target: { value: '' } });
      fireEvent.change(combo('Time'), { target: { value: '30d' } });
      fireEvent.click(screen.getByRole('checkbox', { name: 'Unread only' }));
    });
    await waitFor(() => expect(current).toBe('/notifications?range=30d&unread=1'));
  });

  it('"Clear filters" then a change in the same render: the change applies to the cleared view', async () => {
    renderApp([`/notifications?project=${EVENT_PROJECT_A.id}&category=violation&unread=1`]);
    await loaded();
    act(() => {
      fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }));
      fireEvent.change(combo('Time'), { target: { value: '24h' } });
    });
    await waitFor(() => expect(current).toBe('/notifications?range=24h'));
  });

  it('after a navigation from outside the page, the next change builds from the new URL', async () => {
    const user = userEvent.setup();
    renderApp([`/notifications?project=${EVENT_PROJECT_A.id}&range=24h`]);
    await loaded();
    await user.click(screen.getByRole('button', { name: 'open violations' }));
    await waitFor(() => expect(current).toBe('/notifications?category=violation'));
    act(() => {
      fireEvent.click(screen.getByRole('checkbox', { name: 'Unread only' }));
    });
    // Not the old project or period (the ref is synced from the new URL).
    await waitFor(() => expect(current).toBe('/notifications?category=violation&unread=1'));
  });

  it('after Back to an earlier entry, the next change builds from the restored URL', async () => {
    const user = userEvent.setup();
    renderApp([`/notifications?project=${EVENT_PROJECT_A.id}&range=24h`]);
    await loaded();
    await user.click(screen.getByRole('button', { name: 'open violations' }));
    await waitFor(() => expect(current).toBe('/notifications?category=violation'));
    // A change replaces the entry; Back returns to the entry before it.
    fireEvent.change(combo('Time'), { target: { value: '30d' } });
    await waitFor(() => expect(current).toBe('/notifications?category=violation&range=30d'));
    await user.click(screen.getByRole('button', { name: 'browser back' }));
    await waitFor(() =>
      expect(current).toBe(`/notifications?project=${EVENT_PROJECT_A.id}&range=24h`),
    );
    act(() => {
      fireEvent.click(screen.getByRole('checkbox', { name: 'Unread only' }));
    });
    await waitFor(() =>
      expect(current).toBe(`/notifications?project=${EVENT_PROJECT_A.id}&range=24h&unread=1`),
    );
  });
});

describe('Q101: the bell with a count opens the unread view of the whole unread window', () => {
  it('from another page, and from the Notifications page itself: unread only, 30 days, "Mark all read"', async () => {
    const user = userEvent.setup();
    renderApp(['/elsewhere']);
    const bell = await within(screen.getByRole('banner')).findByRole('link', {
      name: /^Notifications, (\d+|more than 99) unread$/,
    });
    expect(bell).toHaveAttribute('href', '/notifications?range=30d&unread=1');
    await user.click(bell);
    await loaded();
    expect(current).toBe('/notifications?range=30d&unread=1');
    expect(screen.getByRole('checkbox', { name: 'Unread only' })).toBeChecked();
    expect(combo('Time')).toHaveValue('30d');
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Mark all read' })).toBeEnabled(),
    );
    // On the page with other filters, the bell replaces them with the unread view (and a change then builds from it).
    fireEvent.change(combo('Time'), { target: { value: '24h' } });
    await waitFor(() => expect(current).toBe('/notifications?range=24h&unread=1'));
    await user.click(
      within(screen.getByRole('banner')).getByRole('link', { name: /^Notifications, / }),
    );
    await waitFor(() => expect(current).toBe('/notifications?range=30d&unread=1'));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Unread only' }));
    await waitFor(() => expect(current).toBe('/notifications?range=30d'));
  });

  it('the derived view round-trips through the URL and covers the window for every window the list can show (1 to 91 days)', () => {
    const now = Date.parse('2026-12-08T21:30:00Z'); // 01:30 on 9 Dec in Dubai, still 8 Dec in UTC
    for (let days = 1; days <= 91; days += 1) {
      const view = unreadWindowFilters(days, now);
      expect(parseFilters(toSearchParams(view)), `${days} days`).toEqual(view);
      expect(coversUnreadWindow(view, days, now), `${days} days`).toBe(true);
      expect(view.unread).toBe(true);
    }
    // The custom form names Dubai days: at this instant "today" is 9 Dec in Dubai.
    expect(unreadWindowFilters(45, now)).toMatchObject({ from: '2026-10-25', to: '2026-12-09' });
  });

  it('a window of 92 days or more is clamped to the widest list (92 days) and never falls back to 7 days', () => {
    // events.unread_window_days accepts 1 to 365 (packages/shared/src/events-settings.ts). This test recorded the
    // fallback to 7 days as a QA finding; D21-04h-unread-window clamps instead (test/notifications-unread-window*).
    const now = Date.parse('2026-12-08T08:00:00Z');
    const view = unreadWindowFilters(92, now);
    expect(parseFilters(toSearchParams(view))).toEqual(view);
    expect(view).toMatchObject({ range: 'custom', from: '2026-09-08', to: '2026-12-08' });
  });
});
