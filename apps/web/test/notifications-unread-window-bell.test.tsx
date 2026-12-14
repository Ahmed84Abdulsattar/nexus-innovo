import type { PermissionKey } from '@nexus/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NotificationBell } from '../src/app/layout/NotificationBell';
import { AccessProvider, type Access } from '../src/auth';
import { NotificationsPage } from '../src/features/notifications/NotificationsPage';
import { createEventsFake, eventsHandlers, type EventsFake } from '../src/test/events';
import { server } from '../src/test/server';

/**
 * Q113 (answered 2026-12-14, option b) and the D21-04h QA low findings: the bell's link and the page's "Mark all
 * read" use the unread window the API counted, `windowDays` of `GET /v1/events/unread-count` (the stored
 * `events.unread_window_days`), never a window named in the web. The API fake answers with the window it is given.
 * - 60 days: the link opens custom dates from 60 days ago to today, which covers the window ("Mark all read").
 * - 120 days: longer than the list can show (92 days, the API's limit), so the link opens the widest list and the
 *   page says so; never the 7-day default.
 * - No `windowDays` in the answer: the shared default (30).
 */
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

afterEach(() => {
  vi.useRealTimers();
});

/** The fake API with a stored unread window of `windowDays`, and Date frozen at NOW. */
function storedWindow(windowDays: number): EventsFake {
  vi.useFakeTimers({ toFake: ['Date'], now: NOW });
  const fake = createEventsFake({ now: () => NOW, unreadWindowDays: windowDays });
  server.use(...eventsHandlers(fake));
  return fake;
}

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

const findBell = () =>
  within(screen.getByRole('banner')).findByRole('link', {
    name: /^Notifications, (\d+|more than 99) unread$/,
  });
const listRequest = (fake: EventsFake) =>
  fake.requests.find((r) => r.method === 'GET' && r.path === '/v1/events');

describe('the bell with a stored 60-day unread window', () => {
  it('opens custom dates over the whole window, and the page offers "Mark all read"', async () => {
    const fake = storedWindow(60);
    const user = userEvent.setup();
    renderApp('/elsewhere');
    const bell = await findBell();
    const link = '/notifications?range=custom&from=2026-10-09&to=2026-12-08&unread=1';
    expect(bell).toHaveAttribute('href', link);
    await user.click(bell);
    await screen.findByRole('region', { name: 'Events' });
    expect(current).toBe(link);
    expect(screen.getByRole('combobox', { name: 'Time' })).toHaveValue('custom');
    expect(screen.getByRole('checkbox', { name: 'Unread only' })).toBeChecked();
    expect(screen.queryByRole('note')).toBeNull();
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Mark all read' })).toBeEnabled(),
    );
    expect(listRequest(fake)?.query).toMatchObject({
      from: '2026-10-08T20:00:00.000Z',
      to: '2026-12-08T20:00:00.000Z',
      unread: 'true',
    });
  });

  it('"Last 30 days" no longer covers the window: "Mark these read"', async () => {
    storedWindow(60);
    renderApp('/notifications?range=30d&unread=1');
    await screen.findByRole('region', { name: 'Events' });
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Mark these read' })).toBeEnabled(),
    );
    expect(screen.queryByRole('button', { name: 'Mark all read' })).toBeNull();
  });
});

describe('the bell with a stored 120-day unread window', () => {
  const CLAMPED = '/notifications?range=custom&from=2026-09-08&to=2026-12-08&unread=1';

  it('opens the widest list the API accepts, and the page says it shows the last 92 days', async () => {
    const fake = storedWindow(120);
    const user = userEvent.setup();
    renderApp('/elsewhere');
    const bell = await findBell();
    expect(bell).toHaveAttribute('href', CLAMPED);
    await user.click(bell);
    await screen.findByRole('region', { name: 'Events' });
    // The page keeps the link's period (custom dates), not the 7-day default.
    expect(current).toBe(CLAMPED);
    expect(screen.getByRole('combobox', { name: 'Time' })).toHaveValue('custom');
    expect(screen.getByLabelText('From')).toHaveValue('2026-09-08');
    expect(screen.getByLabelText('To')).toHaveValue('2026-12-08');
    expect(screen.getByRole('checkbox', { name: 'Unread only' })).toBeChecked();
    expect(await screen.findByRole('note')).toHaveTextContent(
      /^Showing the last 92 days, the longest period one list can show\. Unread events reach back 120 days; those from before 08 Sept? 2026 are not listed here and stay unread\.$/,
    );
    // The view does not cover the whole window, so only the loaded events can be marked (Q100).
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Mark these read' })).toBeEnabled(),
    );
    expect(screen.queryByRole('button', { name: 'Mark all read' })).toBeNull();
    // The list asked for 92 days, unread only, and the API accepted it.
    const list = listRequest(fake);
    expect(list?.query).toMatchObject({
      from: '2026-09-07T20:00:00.000Z',
      to: '2026-12-08T20:00:00.000Z',
      unread: 'true',
    });
    expect(Date.parse(list!.query['to']!) - Date.parse(list!.query['from']!)).toBe(92 * DAY);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('on other views the page shows no note', async () => {
    storedWindow(120);
    renderApp('/notifications?range=30d&unread=1');
    await screen.findByRole('region', { name: 'Events' });
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Mark these read' })).toBeEnabled(),
    );
    expect(screen.queryByRole('note')).toBeNull();
  });
});

describe('an answer without windowDays', () => {
  it('uses the shared default of 30 days', async () => {
    storedWindow(60);
    server.use(
      http.get('*/v1/events/unread-count', () => HttpResponse.json({ count: 3, capped: false })),
    );
    renderApp('/elsewhere');
    expect(await findBell()).toHaveAttribute('href', '/notifications?range=30d&unread=1');
  });

  it('an invalid windowDays is dropped, never fatal: the badge still shows', async () => {
    storedWindow(60);
    server.use(
      http.get('*/v1/events/unread-count', () =>
        HttpResponse.json({ count: 3, capped: false, windowDays: 0 }),
      ),
    );
    renderApp('/elsewhere');
    const bell = await findBell();
    expect(bell).toHaveAccessibleName('Notifications, 3 unread');
    expect(bell).toHaveAttribute('href', '/notifications?range=30d&unread=1');
  });
});
