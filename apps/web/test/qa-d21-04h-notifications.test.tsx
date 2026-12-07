import type { PermissionKey } from '@nexus/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router';
import { beforeEach, describe, expect, it } from 'vitest';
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
 * - the "See all" link of an asset (`?asset=` only) asks for the asset with no project, and "Mark all read" there
 *   covers all the user's projects, with the exact confirm text;
 * - `before` is the `asOf` of the list on screen, also after the list was asked again (it follows the newest page,
 *   never the first one ever loaded).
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
  fake = createEventsFake({ events: sampleEvents(clock), now: () => clock });
  server.use(...eventsHandlers(fake));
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
  it('asks for the asset without a project; "Mark all read" covers all projects and says so', async () => {
    const user = userEvent.setup();
    renderPage(`?asset=${EVENT_ASSETS.generator.id}`);
    await loaded();
    const query = lists()[0]!.query;
    expect(query['assetId']).toBe(EVENT_ASSETS.generator.id);
    expect(query['projectId']).toBeUndefined();
    await user.click(screen.getByRole('button', { name: 'Mark all read' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Mark all read?' });
    expect(dialog).toHaveTextContent(
      'This marks every event of all your projects that Nexus had received when this list was loaded as read, for you only. Events that arrive later stay unread.',
    );
    await user.click(within(dialog).getByRole('button', { name: 'Mark all read' }));
    await waitFor(() =>
      expect(posts()[0]!.body).toEqual({ all: true, before: new Date(clock).toISOString() }),
    );
  });
});

describe('Q89: `before` is the asOf of the list on screen', () => {
  it('the exact confirm text for one project', async () => {
    const user = userEvent.setup();
    renderPage(`?project=${EVENT_PROJECT_A.id}`);
    await loaded();
    await user.click(screen.getByRole('button', { name: 'Mark all read' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Mark all read?' });
    expect(dialog).toHaveTextContent(
      `This marks every event of ${EVENT_PROJECT_A.name} that Nexus had received when this list was loaded as read, for you only. Events that arrive later stay unread.`,
    );
  });

  it('follows the newest read of the list (after "Mark read" asks it again), not the first one', async () => {
    const user = userEvent.setup();
    renderPage();
    await loaded();
    const first = new Date(clock).toISOString();
    // Five minutes later the user marks one event read: the list is asked again with the new clock.
    clock += 5 * 60_000;
    const before = lists().length;
    const buttons = screen.getAllByRole('button', { name: 'Mark read' }).length;
    await user.click(screen.getAllByRole('button', { name: 'Mark read' })[0]!);
    await waitFor(() => expect(lists().length).toBeGreaterThan(before));
    const second = new Date(clock).toISOString();
    expect(second).not.toBe(first);
    // Wait until the refreshed page is on screen (nothing is patched locally: one "Mark read" button fewer).
    await waitFor(() =>
      expect(screen.getAllByRole('button', { name: 'Mark read' })).toHaveLength(buttons - 1),
    );
    expect(posts()).toHaveLength(1);
    await user.click(screen.getByRole('button', { name: 'Mark all read' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Mark all read?' });
    await user.click(within(dialog).getByRole('button', { name: 'Mark all read' }));
    await waitFor(() => expect(posts()).toHaveLength(2));
    expect(posts()[1]!.body).toEqual({ all: true, before: second });
  });
});
