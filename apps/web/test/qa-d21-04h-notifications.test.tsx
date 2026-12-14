import { EVENTS_AS_OF_MARGIN_SECONDS, type PermissionKey } from '@nexus/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AccessProvider, type Access } from '../src/auth';
import { NotificationsPage } from '../src/features/notifications/NotificationsPage';
import {
  EVENT_ASSETS,
  EVENT_PROJECT_A,
  createEventsFake,
  eventsHandlers,
  sampleEvents,
  type EventsFake,
} from '../src/test/events';
import { server } from '../src/test/server';

/**
 * D21-04h QA (Q89, Q90; Ahmed 2026-12-07), against the MSW fake of the events API:
 * - the "See all" link of an asset (`?asset=` only) asks for the asset with no project; there the button is "Mark these
 *   read" (security review L3): it posts only the loaded unread events of that asset and never moves a marker;
 * - `before` is the `asOf` of the list on screen (the read time minus EVENTS_AS_OF_MARGIN_SECONDS), also after the
 *   list was asked again (it follows the newest page, never the first one ever loaded).
 */
const PERMISSIONS: PermissionKey[] = [
  'portfolio.read',
  'project.read',
  'asset.read',
  'events.read',
];
const access: Access = { status: 'signed-in', permissions: PERMISSIONS, allProjects: false };

let clock = 0;
let fake: EventsFake;
beforeEach(() => {
  clock = Date.parse('2026-12-07T08:00:00.000Z');
  // The page takes its period from the browser clock: freeze only Date at the fake's clock (timers stay real), so the
  // fixed fixture times never age out of the period on a later day.
  vi.useFakeTimers({ toFake: ['Date'], now: clock });
  fake = createEventsFake({ events: sampleEvents(clock), now: () => clock });
  server.use(...eventsHandlers(fake));
});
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

const lists = () => fake.requests.filter((r) => r.path === '/v1/events');
const posts = () => fake.requests.filter((r) => r.path === '/v1/events/read');
const loaded = () => screen.findByRole('region', { name: 'Events' });

describe('Q90: the asset-only "See all" link', () => {
  it('asks for the asset without a project; "Mark these read" posts its loaded unread events, never a marker', async () => {
    const user = userEvent.setup();
    renderPage(`?asset=${EVENT_ASSETS.generator.id}`);
    await loaded();
    const query = lists()[0]!.query;
    expect(query['assetId']).toBe(EVENT_ASSETS.generator.id);
    expect(query['projectId']).toBeUndefined();
    expect(screen.queryByRole('button', { name: 'Mark all read' })).toBeNull();
    const shown = fake.events.filter((e) => e.asset?.id === EVENT_ASSETS.generator.id && !e.read);
    expect(shown.length).toBeGreaterThan(0);
    await user.click(screen.getByRole('button', { name: 'Mark these read' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Mark these read?' });
    expect(dialog).toHaveTextContent(
      `This marks the ${shown.length} unread ${shown.length === 1 ? 'event' : 'events'} loaded in this list as read, for you only. Events outside this list's period and filters, events not loaded yet, and events that arrive later stay unread.`,
    );
    await user.click(within(dialog).getByRole('button', { name: 'Mark these read' }));
    await waitFor(() => expect(posts().length).toBeGreaterThan(0));
    // Only `items`, and only this asset's events: no marker moved for any project.
    for (const post of posts()) expect(post.body).not.toHaveProperty('all');
    const ids = posts().flatMap((p) => (p.body as { items: { eventId: string }[] }).items);
    expect(ids.map((i) => i.eventId).sort()).toEqual(shown.map((e) => e.id).sort());
  });
});

describe('Q89: `before` is the asOf of the list on screen', () => {
  it('the exact confirm text for one project', async () => {
    const user = userEvent.setup();
    renderPage(`?project=${EVENT_PROJECT_A.id}&range=30d`);
    await loaded();
    await user.click(screen.getByRole('button', { name: 'Mark all read' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Mark all read?' });
    expect(dialog).toHaveTextContent(
      `This marks every event of ${EVENT_PROJECT_A.name} that Nexus had received when this list was loaded as read, for you only. Events that arrive later stay unread.`,
    );
  });

  it('follows the newest read of the list (after "Mark read" asks it again), not the first one', async () => {
    const user = userEvent.setup();
    renderPage('?range=30d');
    await loaded();
    const asOf = (at: number) => new Date(at - EVENTS_AS_OF_MARGIN_SECONDS * 1000).toISOString();
    const first = asOf(clock);
    // Five minutes later the user marks one event read: the list is asked again with the new clock.
    clock += 5 * 60_000;
    vi.setSystemTime(clock);
    const before = lists().length;
    const buttons = screen.getAllByRole('button', { name: 'Mark read' }).length;
    await user.click(screen.getAllByRole('button', { name: 'Mark read' })[0]!);
    await waitFor(() => expect(lists().length).toBeGreaterThan(before));
    const second = asOf(clock);
    expect(second).not.toBe(first);
    // Wait until the refreshed page is on screen (nothing is patched locally: one "Mark read" button fewer).
    await waitFor(() =>
      expect(screen.getAllByRole('button', { name: 'Mark read' })).toHaveLength(buttons - 1),
    );
    expect(posts()).toHaveLength(1);
    await user.click(screen.getByRole('button', { name: 'Mark all read' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Mark all read?' });
    await user.click(within(dialog).getByRole('button', { name: 'Mark all read' }));
    await waitFor(() => expect(posts().length).toBeGreaterThanOrEqual(2));
    // The marker first, at the newest asOf; then (L1) any shown event stored inside the margin, one by one.
    expect(posts()[1]!.body).toEqual({ all: true, before: second });
    for (const post of posts().slice(2)) expect(post.body).toHaveProperty('items');
  });
});
