import type { PermissionKey } from '@nexus/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { http, HttpResponse } from 'msw';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AccessProvider, type Access } from '../src/auth';
import { NotificationsPage } from '../src/features/notifications/NotificationsPage';
import { dubaiToday } from '../src/features/notifications/time';
import {
  createEventsFake,
  eventsHandlers,
  makeEvent,
  sampleEvents,
  type EventsFake,
} from '../src/test/events';
import { server } from '../src/test/server';

/**
 * D21-04h QA of Q100 (Ahmed 2026-12-08): "Mark all read" only on a view whose period covers the bell's whole 30-day
 * unread window up to now, with no asset or category filter; any narrower period is "Mark these read" (loaded unread
 * events only, never a marker). Edge cases: a custom range at the Dubai day edge while the UTC date is a day behind,
 * switching ranges while the previous rows are still shown, and "Unread only" combined with each kind of period.
 */
const PERMISSIONS: PermissionKey[] = [
  'portfolio.read',
  'project.read',
  'asset.read',
  'events.read',
];
const access: Access = { status: 'signed-in', permissions: PERMISSIONS, allProjects: false };
const DAY = 86_400_000;

let fake: EventsFake;
function setup(now: number, events = sampleEvents(now)) {
  fake = createEventsFake({ events, now: () => now });
  server.use(...eventsHandlers(fake));
}
afterEach(() => {
  vi.useRealTimers();
});

function renderPage(search = '') {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <AccessProvider access={access}>
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={[`/notifications${search}`]}>
          <Routes>
            <Route path="notifications" element={<NotificationsPage />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>
    </AccessProvider>,
  );
}

const posts = () => fake.requests.filter((r) => r.path === '/v1/events/read');
const loaded = () => screen.findByRole('region', { name: 'Events' });
const markButton = () => screen.getByRole('button', { name: /^Mark (all|these) read$/ });

describe('Q100 at the Dubai day edge (01:30 in Dubai, still the day before in UTC)', () => {
  // 2026-12-07 21:30 UTC is 2026-12-08 01:30 in Dubai: "today" is the 8th in Dubai, the 7th in UTC.
  const NOW = Date.parse('2026-12-07T21:30:00Z');

  it('a custom range ending on the UTC date (Dubai yesterday) is "Mark these read"; ending on the Dubai date is "Mark all read"', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: NOW });
    setup(NOW);
    expect(dubaiToday()).toBe('2026-12-08');
    const utcToday = renderPage('?range=custom&from=2026-10-01&to=2026-12-07');
    await loaded();
    await waitFor(() => expect(markButton()).toBeEnabled());
    expect(markButton()).toHaveTextContent('Mark these read');
    utcToday.unmount();

    renderPage('?range=custom&from=2026-10-01&to=2026-12-08');
    await loaded();
    await waitFor(() => expect(markButton()).toBeEnabled());
    expect(markButton()).toHaveTextContent('Mark all read');
  });

  it('a custom range starting on the Dubai day 30 days back covers the window; one day later does not', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: NOW });
    setup(NOW);
    // Dubai 2026-11-08 starts 2026-11-07 20:00 UTC, before now minus 30 days (2026-11-07 21:30 UTC).
    const covering = renderPage('?range=custom&from=2026-11-08&to=2026-12-08');
    await loaded();
    await waitFor(() => expect(markButton()).toBeEnabled());
    expect(markButton()).toHaveTextContent('Mark all read');
    covering.unmount();

    renderPage('?range=custom&from=2026-11-09&to=2026-12-08');
    await loaded();
    await waitFor(() => expect(markButton()).toBeEnabled());
    expect(markButton()).toHaveTextContent('Mark these read');
  });
});

describe('Q100: switching the period while the previous rows are still shown', () => {
  it("the button is never enabled with the previous period's label or asOf; it follows the new period once loaded", async () => {
    const now = Date.now();
    setup(now);
    // The 7-day list answers only when released, so the 30-day rows stay on screen (placeholder) meanwhile.
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    server.use(
      http.get('*/v1/events', async ({ request }) => {
        const url = new URL(request.url);
        const span =
          Date.parse(url.searchParams.get('to')!) - Date.parse(url.searchParams.get('from')!);
        if (span < 20 * DAY) await gate;
        const response = fake.handle({
          method: 'GET',
          path: url.pathname,
          query: Object.fromEntries(url.searchParams),
        } as never);
        return HttpResponse.json(response.body as Record<string, unknown>, {
          status: response.status,
        });
      }),
    );
    const user = userEvent.setup();
    renderPage('?range=30d');
    await loaded();
    await waitFor(() => expect(markButton()).toBeEnabled());
    expect(markButton()).toHaveTextContent('Mark all read');

    await user.selectOptions(screen.getByRole('combobox', { name: 'Time' }), 'Last 7 days');
    // While the 30-day rows are the placeholder: the new label, and disabled (no asOf of the new list yet).
    await waitFor(() => expect(markButton()).toHaveTextContent('Mark these read'));
    expect(markButton()).toBeDisabled();
    release();
    await waitFor(() => expect(markButton()).toBeEnabled());
    expect(markButton()).toHaveTextContent('Mark these read');
    // "Mark these read" posts only the loaded unread events, never a marker.
    await user.click(markButton());
    const dialog = await screen.findByRole('alertdialog', { name: 'Mark these read?' });
    await user.click(within(dialog).getByRole('button', { name: 'Mark these read' }));
    await waitFor(() => expect(posts().length).toBeGreaterThan(0));
    for (const post of posts()) expect(post.body).not.toHaveProperty('all');
  });
});

describe('Q100 with "Unread only"', () => {
  it('unread=1 over 7 days is "Mark these read" and posts its loaded unread events only', async () => {
    const now = Date.now();
    // One unread event 20 days old: counted by the bell, outside the 7-day list.
    const old = makeEvent(20 * 24 * 60, { category: 'fault', message: 'Twenty days old' }, now);
    setup(now, [...sampleEvents(now), old]);
    const user = userEvent.setup();
    renderPage('?unread=1');
    await loaded();
    await waitFor(() => expect(markButton()).toBeEnabled());
    expect(markButton()).toHaveTextContent('Mark these read');
    await user.click(markButton());
    const dialog = await screen.findByRole('alertdialog', { name: 'Mark these read?' });
    await user.click(within(dialog).getByRole('button', { name: 'Mark these read' }));
    await waitFor(() => expect(posts().length).toBeGreaterThan(0));
    for (const post of posts()) expect(post.body).not.toHaveProperty('all');
    const marked = posts().flatMap((p) => (p.body as { items: { eventId: string }[] }).items);
    expect(marked.map((i) => i.eventId)).not.toContain(old.id);
    expect(fake.readIds.has(old.id)).toBe(false);
  });

  it('unread=1 over 30 days is "Mark all read": the marker moves to the list\'s asOf', async () => {
    const now = Date.now();
    setup(now);
    const user = userEvent.setup();
    renderPage('?unread=1&range=30d');
    await loaded();
    await waitFor(() => expect(markButton()).toBeEnabled());
    expect(markButton()).toHaveTextContent('Mark all read');
    await user.click(markButton());
    const dialog = await screen.findByRole('alertdialog', { name: 'Mark all read?' });
    await user.click(within(dialog).getByRole('button', { name: 'Mark all read' }));
    await waitFor(() => expect(posts().length).toBeGreaterThan(0));
    expect(posts()[0]!.body).toEqual({ all: true, before: expect.stringMatching(/Z$/) });
  });
});
