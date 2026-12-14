import type { PermissionKey } from '@nexus/shared';
import type * as SharedModule from '@nexus/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NotificationBell } from '../src/app/layout/NotificationBell';
import { AccessProvider, type Access } from '../src/auth';
import { NotificationsPage } from '../src/features/notifications/NotificationsPage';
import { createEventsFake, eventsHandlers, type EventsFake } from '../src/test/events';
import { server } from '../src/test/server';

/**
 * D21-04h QA low finding: with an unread window longer than the list can show, the bell's link must open a view the
 * page accepts (never the 7-day default) and the page must say which period it shows.
 *
 * The web cannot read the stored `events.unread_window_days` (no API returns it, Q110); it uses the shared default
 * `DEFAULT_EVENTS_SETTINGS.unreadWindowDays`. This test replaces that default with 120 days, the window the API fake
 * also counts, to run the bell, the link and the page together with a non-default window.
 */
const WINDOW_DAYS = 120;
vi.mock('@nexus/shared', async (importOriginal) => {
  const shared = await importOriginal<typeof SharedModule>();
  return {
    ...shared,
    DEFAULT_EVENTS_SETTINGS: { ...shared.DEFAULT_EVENTS_SETTINGS, unreadWindowDays: 120 },
  };
});

// 12:00 on 8 Dec 2026 in Dubai.
const NOW = Date.parse('2026-12-08T08:00:00Z');
const DAY = 86_400_000;
const PERMISSIONS: PermissionKey[] = [
  'portfolio.read',
  'project.read',
  'asset.read',
  'events.read',
];
const access: Access = { status: 'signed-in', permissions: PERMISSIONS, allProjects: false };

let fake: EventsFake;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: NOW });
  fake = createEventsFake({ now: () => NOW, unreadWindowDays: WINDOW_DAYS });
  server.use(...eventsHandlers(fake));
});
afterEach(() => {
  vi.useRealTimers();
});

let current = '';
function Where() {
  const location = useLocation();
  current = `${location.pathname}${location.search}`;
  return null;
}

function renderApp(entry: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <AccessProvider access={access}>
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={[entry]}>
          <Where />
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

const CLAMPED = '/notifications?range=custom&from=2026-09-08&to=2026-12-08&unread=1';

describe('the bell with a 120-day unread window', () => {
  it('opens the widest list the API accepts, and the page says it shows the last 92 days', async () => {
    const user = userEvent.setup();
    renderApp('/elsewhere');
    const bell = await within(screen.getByRole('banner')).findByRole('link', {
      name: /^Notifications, (\d+|more than 99) unread$/,
    });
    expect(bell).toHaveAttribute('href', CLAMPED);
    await user.click(bell);
    await screen.findByRole('region', { name: 'Events' });
    // The page keeps the link's period (custom dates), not the 7-day default.
    expect(current).toBe(CLAMPED);
    expect(screen.getByRole('combobox', { name: 'Time' })).toHaveValue('custom');
    expect(screen.getByLabelText('From')).toHaveValue('2026-09-08');
    expect(screen.getByLabelText('To')).toHaveValue('2026-12-08');
    expect(screen.getByRole('checkbox', { name: 'Unread only' })).toBeChecked();
    expect(screen.getByRole('note')).toHaveTextContent(
      /^Showing the last 92 days, the longest period one list can show\. Unread events reach back 120 days; those from before 08 Sept? 2026 are not listed here and stay unread\.$/,
    );
    // The view does not cover the whole window, so only the loaded events can be marked (Q100).
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Mark these read' })).toBeEnabled(),
    );
    expect(screen.queryByRole('button', { name: 'Mark all read' })).toBeNull();
    // The list asked for 92 days, unread only, and the API accepted it.
    const list = fake.requests.find((r) => r.method === 'GET' && r.path === '/v1/events');
    expect(list?.query).toMatchObject({
      from: '2026-09-07T20:00:00.000Z',
      to: '2026-12-08T20:00:00.000Z',
      unread: 'true',
    });
    expect(Date.parse(list!.query['to']!) - Date.parse(list!.query['from']!)).toBe(92 * DAY);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('on other views the page shows no note', async () => {
    renderApp('/notifications?range=30d&unread=1');
    await screen.findByRole('region', { name: 'Events' });
    expect(screen.queryByRole('note')).toBeNull();
  });
});
