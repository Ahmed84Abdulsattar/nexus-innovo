import type { PermissionKey } from '@nexus/shared';
import { type QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import axe from 'axe-core';
import { http, HttpResponse } from 'msw';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createQueryClient } from '../src/app/queryClient';
import { ApiError } from '../src/api/client';
import { markSeen, type EventItem } from '../src/api/queries';
import { eventReadRetry } from '../src/api/queries/useEvents';
import { AccessProvider, type Access } from '../src/auth';
import { NotificationsPage } from '../src/features/notifications/NotificationsPage';
import {
  customWindow,
  dubaiDayStart,
  dubaiToday,
  recordedNote,
} from '../src/features/notifications/time';
import {
  coversUnreadWindow,
  NO_FILTERS,
  parseFilters,
  toSearchParams,
  unreadNotificationsLink,
  unreadWindowFilters,
} from '../src/features/notifications/filters';
import {
  EVENT_ASSETS,
  EVENT_PROJECT_A,
  createEventsFake,
  eventsHandlers,
  makeEvent,
  sampleEvents,
  type EventsFake,
} from '../src/test/events';
import { server } from '../src/test/server';

/**
 * D21-04d: the Notifications list against the MSW fake of the planned events API
 * (src/test/events.ts, the D21-04a/04b contract). Events are shown exactly as stored: every field,
 * "—" for a missing value, unknown values raw, a violation and its revocation as two rows.
 */
const PERMISSIONS: PermissionKey[] = [
  'portfolio.read',
  'project.read',
  'asset.read',
  'events.read',
];
const access: Access = { status: 'signed-in', permissions: PERMISSIONS, allProjects: false };

function setWidth(width: number) {
  vi.stubGlobal('matchMedia', (query: string) => {
    const min = Number(/min-width:\s*(\d+)px/.exec(query)?.[1] ?? 0);
    return {
      matches: width >= min,
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
    };
  });
}

let currentSearch = '';
function Where() {
  currentSearch = useLocation().search;
  return null;
}

let fake: EventsFake;
beforeEach(() => {
  setWidth(1440);
  fake = createEventsFake();
  server.use(...eventsHandlers(fake));
});
afterEach(() => {
  vi.unstubAllGlobals();
});

let client: QueryClient;
function renderPage(search = '', as: Access = access) {
  client = createQueryClient({ retry: false });
  return render(
    <AccessProvider access={as}>
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={[`/notifications${search}`]}>
          <Where />
          <Routes>
            <Route path="notifications" element={<NotificationsPage />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>
    </AccessProvider>,
  );
}

const lists = () => fake.requests.filter((r) => r.path === '/v1/events');
/** The rows of the events table itself (not the rule-parameter tables inside it). */
const rows = () =>
  Array.from(
    screen.getByRole('region', { name: 'Events' }).querySelector('table')!.rows,
  ) as HTMLElement[];
/** The data row whose text contains `text` (the main row, not a details row). */
const rowWith = (text: string) =>
  rows().find((row) => row.textContent?.includes(text) && row.querySelector('time'))!;

async function loaded() {
  await screen.findByRole('region', { name: 'Events' });
}

describe('rows as reported', () => {
  it('shows every event of the window, newest first, with the completeness note', async () => {
    renderPage();
    await loaded();
    expect(
      screen.getByText(
        'Events as DATOMS records them, read every minute. An event DATOMS records more than a day late may be missing.',
      ),
    ).toBeInTheDocument();
    // 8 events plus the header row.
    expect(rows()).toHaveLength(9);
    expect(screen.getByText('8 events shown, newest first.')).toBeInTheDocument();
    const query = lists()[0]!.query;
    expect(query['limit']).toBe('50');
    expect(Date.parse(query['to']!) - Date.parse(query['from']!)).toBe(7 * 86_400_000);
  });

  it('shows a violation and its revocation as two rows, never paired', async () => {
    renderPage();
    await loaded();
    const fuel = rows().filter((row) => row.textContent?.includes('Fuel level low'));
    expect(fuel).toHaveLength(2);
    const tags = (row: HTMLElement) => within(row).getAllByRole('cell')[2]!.textContent;
    expect(tags(fuel[0]!)).toBe('Category: violationTrigger: revocation');
    expect(within(fuel[0]!).getByText('Fuel level back above 20 %')).toBeInTheDocument();
    expect(tags(fuel[1]!)).toBe('Category: violationTrigger: violation');
    // No pairing, state or duration of Nexus's own in the rows (the help text explains the triggers).
    const table = screen.getByRole('region', { name: 'Events' });
    expect(within(table).queryByText(/cleared|active|duration/i)).toBeNull();
  });

  it('shows the rule parameters with display names, raw keys, units and "—"; a reported 0 stays 0', async () => {
    renderPage();
    await loaded();
    const row = rowWith('Fuel level below 20 %');
    const params = within(row).getByRole('table', { name: 'Rule parameters' });
    const cells = within(params)
      .getAllByRole('row')
      .map((r) =>
        within(r)
          .queryAllByRole('cell')
          .map((c) => c.textContent),
      );
    expect(cells[1]).toEqual(['Fuel levelKey fuel_lvl', '0', '<', '20', '%']);
    // A key with no display name is the raw key; every missing value is "—".
    expect(cells[2]).toEqual([
      'raw_flag',
      '—not reported',
      '—not reported',
      '—not reported',
      '—not reported',
    ]);
  });

  it('shows an unknown category and trigger type exactly as received, and a site event as "Site"', async () => {
    renderPage();
    await loaded();
    const row = rowWith('Site check');
    expect(within(row).getByText('energy_audit')).toBeInTheDocument();
    expect(within(row).getByText('acknowledged')).toBeInTheDocument();
    expect(within(row).getByText('Site')).toBeInTheDocument();
    expect(within(row).getByText('No message')).toBeInTheDocument();
  });

  it('says "Hidden for privacy" for a withheld message and rule name, and that the position was withheld', async () => {
    renderPage();
    await loaded();
    const row = rowWith(EVENT_ASSETS.forklift.name);
    expect(within(row).getAllByText('Hidden for privacy')).toHaveLength(2);
    expect(within(row).getByText('Position details withheld')).toBeInTheDocument();
  });

  it('says "Hidden for privacy" only from the withheld flags, never from positionWithheld alone (L3)', async () => {
    const [base] = sampleEvents();
    const event = (id: string, fields: Partial<EventItem>): EventItem => ({
      ...base!,
      id: `e0000000-0000-4000-8000-0000000000${id}`,
      externalId: `flags-${id}`,
      ruleParams: [],
      ...fields,
    });
    fake = createEventsFake({
      events: [
        // A position element was removed, but DATOMS sent no rule name and the message was kept.
        event('b1', {
          ruleTemplateName: null,
          message: 'Kept message',
          positionWithheld: true,
          ruleNameWithheld: false,
          messageWithheld: false,
        }),
        // The message was withheld; the rule name was not.
        event('b2', {
          occurredAt: new Date(Date.parse(base!.occurredAt) - 60_000).toISOString(),
          ruleTemplateName: 'Geofence',
          message: null,
          positionWithheld: true,
          ruleNameWithheld: false,
          messageWithheld: true,
        }),
      ],
    });
    server.use(...eventsHandlers(fake));
    renderPage();
    await loaded();
    const first = within(rowWith('Kept message')).getAllByRole('cell')[4]!;
    expect(first.textContent).toBe('—not reportedKept messagePosition details withheld');
    const second = within(rowWith('Geofence')).getAllByRole('cell')[4]!;
    expect(second.textContent).toBe('GeofenceHidden for privacyPosition details withheld');
  });

  it('shows "—" for an absent message and "recorded hh:mm" for a late recording', async () => {
    const now = Date.now();
    const [base] = sampleEvents(now);
    const absent: EventItem = {
      ...base!,
      id: 'e0000000-0000-4000-8000-0000000000aa',
      message: null,
      ruleTemplateName: null,
      positionWithheld: false,
      ruleParams: [],
      category: null,
      triggerType: null,
      recordedAt: new Date(Date.parse(base!.occurredAt) + 2 * 3_600_000).toISOString(),
    };
    fake = createEventsFake({ events: [absent] });
    server.use(...eventsHandlers(fake));
    renderPage();
    await loaded();
    const row = rows()[1]!;
    const cells = within(row).getAllByRole('cell');
    expect(cells[2]!.textContent).toBe('Category: —not reportedTrigger: —not reported');
    expect(cells[4]!.textContent).toBe('—not reported—not reported');
    expect(within(row).getByText(/^recorded /)).toBeInTheDocument();
    expect(within(row).getByText('No rule parameters')).toBeInTheDocument();
  });

  it('marks unread rows with text and a dot, not colour alone', async () => {
    renderPage();
    await loaded();
    expect(within(rows()[1]!).getByText('Unread')).toBeInTheDocument();
  });

  it('links the asset to its device card with asset.read, and shows the name only without it', async () => {
    const { unmount } = renderPage();
    await loaded();
    const link = within(rowWith('Overload')).getByRole('link', { name: EVENT_ASSETS.crane.name });
    expect(link).toHaveAttribute('href', `/assets/${EVENT_ASSETS.crane.id}`);
    unmount();
    renderPage('', {
      ...access,
      permissions: PERMISSIONS.filter((key) => key !== 'asset.read'),
    });
    await loaded();
    expect(within(rowWith('Overload')).queryByRole('link')).toBeNull();
    expect(within(rowWith('Overload')).getByText(EVENT_ASSETS.crane.name)).toBeInTheDocument();
  });

  it('renders hostile text literally', async () => {
    const [base] = sampleEvents();
    fake = createEventsFake({
      events: [
        {
          ...base!,
          message: '<img src=x onerror="alert(1)">',
          ruleTemplateName: '<b>bold</b>',
          category: '<script>x</script>',
          asset: { ...base!.asset!, name: '<a href="javascript:1">asset</a>' },
          ruleParams: [
            {
              param: '<i>p</i>',
              displayName: null,
              value: '<u>v</u>',
              operator: '<>',
              threshold: null,
              unit: '<s>u</s>',
            },
          ],
        },
      ],
    });
    server.use(...eventsHandlers(fake));
    const { container } = renderPage();
    await loaded();
    expect(screen.getByText('<img src=x onerror="alert(1)">')).toBeInTheDocument();
    expect(screen.getByText('<b>bold</b>')).toBeInTheDocument();
    expect(
      within(screen.getByRole('region', { name: 'Events' })).getByText('<script>x</script>'),
    ).toBeInTheDocument();
    expect(screen.getByText('<u>v</u>')).toBeInTheDocument();
    expect(container.querySelector('img, b, script, u, s, i')).toBeNull();
  });
});

describe('filters in the URL', () => {
  it('offers the categories present in the data and sends the one chosen', async () => {
    const user = userEvent.setup();
    renderPage();
    await loaded();
    const select = screen.getByRole('combobox', { name: 'Category' });
    expect(
      within(select)
        .getAllByRole('option')
        .map((o) => o.textContent),
    ).toEqual(['All categories', 'activity', 'energy_audit', 'fault', 'maintenance', 'violation']);
    await user.selectOptions(select, 'fault');
    await waitFor(() => expect(currentSearch).toBe('?category=fault'));
    await waitFor(() => expect(lists().at(-1)!.query['category']).toBe('fault'));
    await waitFor(() => expect(rows()).toHaveLength(3));
    // The other categories stay offered, so the filter can be changed back.
    expect(within(select).getAllByRole('option')).toHaveLength(6);
  });

  it('QA M1: two filter changes before a re-render both stay in the URL', async () => {
    renderPage('?category=violation');
    await loaded();
    const category = screen.getByRole('combobox', { name: 'Category' });
    const time = screen.getByRole('combobox', { name: 'Time' });
    // One act(): React renders once at the end, so the second handler still sees the first render's filters.
    act(() => {
      fireEvent.change(category, { target: { value: '' } });
      fireEvent.change(time, { target: { value: '30d' } });
    });
    await waitFor(() => expect(currentSearch).toBe('?range=30d'));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Mark all read' })).toBeEnabled(),
    );
    // And the other way round, with the project and the period.
    act(() => {
      fireEvent.change(time, { target: { value: '24h' } });
      fireEvent.click(screen.getByRole('checkbox', { name: 'Unread only' }));
    });
    await waitFor(() => expect(currentSearch).toBe('?range=24h&unread=1'));
  });

  it('filters by project and then by one of its assets', async () => {
    const user = userEvent.setup();
    renderPage();
    await loaded();
    const asset = screen.getByRole('combobox', { name: 'Asset' });
    expect(asset).toBeDisabled();
    await user.selectOptions(
      screen.getByRole('combobox', { name: 'Project' }),
      await screen.findByRole('option', { name: EVENT_PROJECT_A.name }),
    );
    await waitFor(() => expect(currentSearch).toBe(`?project=${EVENT_PROJECT_A.id}`));
    await waitFor(() => expect(lists().at(-1)!.query['projectId']).toBe(EVENT_PROJECT_A.id));
    await waitFor(() => expect(asset).toBeEnabled());
    await user.selectOptions(
      asset,
      await within(asset).findByRole('option', { name: EVENT_ASSETS.generator.name }),
    );
    await waitFor(() => expect(lists().at(-1)!.query['assetId']).toBe(EVENT_ASSETS.generator.id));
    await waitFor(() => expect(rows()).toHaveLength(4));
  });

  it('sends unread=true for "Unread only"', async () => {
    const user = userEvent.setup();
    renderPage();
    await loaded();
    await user.click(screen.getByRole('checkbox', { name: 'Unread only' }));
    await waitFor(() => expect(currentSearch).toBe('?unread=1'));
    await waitFor(() => expect(lists().at(-1)!.query['unread']).toBe('true'));
  });

  it('a link reproduces the view; malformed values are ignored', async () => {
    renderPage(`?project=${EVENT_PROJECT_A.id}&asset=nope&category=a,b&range=bogus&unread=yes`);
    await loaded();
    const query = lists()[0]!.query;
    expect(query['projectId']).toBe(EVENT_PROJECT_A.id);
    expect(query['assetId']).toBeUndefined();
    expect(query['category']).toBeUndefined();
    expect(query['unread']).toBeUndefined();
    expect(Date.parse(query['to']!) - Date.parse(query['from']!)).toBe(7 * 86_400_000);
  });

  it('a custom range is whole Dubai days', async () => {
    renderPage('?range=custom&from=2026-11-01&to=2026-11-03');
    await screen.findByText('No events in this period');
    const query = lists()[0]!.query;
    expect(query['from']).toBe('2026-10-31T20:00:00.000Z');
    expect(query['to']).toBe('2026-11-03T20:00:00.000Z');
    expect(screen.getByLabelText('From')).toHaveValue('2026-11-01');
  });

  it('24 hours and 30 days send their windows', async () => {
    const user = userEvent.setup();
    renderPage();
    await loaded();
    await user.selectOptions(screen.getByRole('combobox', { name: 'Time' }), 'Last 24 hours');
    await waitFor(() => expect(currentSearch).toBe('?range=24h'));
    await waitFor(() => {
      const q = lists().at(-1)!.query;
      expect(Date.parse(q['to']!) - Date.parse(q['from']!)).toBe(86_400_000);
    });
    await user.selectOptions(screen.getByRole('combobox', { name: 'Time' }), 'Last 30 days');
    await waitFor(() => {
      const q = lists().at(-1)!.query;
      expect(Date.parse(q['to']!) - Date.parse(q['from']!)).toBe(30 * 86_400_000);
    });
  });

  it('shows "No events in this period" with "Clear filters"', async () => {
    const user = userEvent.setup();
    renderPage('?category=nothing_here');
    expect(await screen.findByText('No events in this period')).toBeInTheDocument();
    const clear = screen.getAllByRole('button', { name: 'Clear filters' });
    await user.click(clear.at(-1)!);
    await waitFor(() => expect(currentSearch).toBe(''));
    await loaded();
  });
});

describe('paging', () => {
  it('"Load more" follows nextCursor with the same window', async () => {
    const now = Date.now();
    const [base] = sampleEvents(now);
    const many: EventItem[] = Array.from({ length: 60 }, (_, i) => ({
      ...base!,
      id: `e0000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`,
      externalId: `bulk-${i + 1}`,
      occurredAt: new Date(now - (i + 1) * 60_000).toISOString(),
      message: `Message ${i + 1}`,
    }));
    fake = createEventsFake({ events: many });
    server.use(...eventsHandlers(fake));
    const user = userEvent.setup();
    renderPage();
    await loaded();
    expect(rows()).toHaveLength(51);
    await user.click(screen.getByRole('button', { name: 'Load more' }));
    await waitFor(() => expect(rows()).toHaveLength(61));
    const [first, second] = lists();
    expect(second!.query['cursor']).toBeTruthy();
    expect(second!.query['from']).toBe(first!.query['from']);
    expect(second!.query['to']).toBe(first!.query['to']);
    expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull();
  });

  it.each([1440, 390])(
    '"Load more" keeps the keyboard focus, and the last page moves it to its first event, at %i px (DI-05 QA B5)',
    async (width) => {
      setWidth(width);
      const now = Date.now();
      const [base] = sampleEvents(now);
      fake = createEventsFake({
        events: Array.from({ length: 120 }, (_, i) => ({
          ...base!,
          id: `e0000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`,
          externalId: `bulk-${i + 1}`,
          occurredAt: new Date(now - (i + 1) * 60_000).toISOString(),
          message: `Message ${i + 1}.`,
        })),
      });
      server.use(...eventsHandlers(fake));
      const user = userEvent.setup();
      renderPage();
      await screen.findByText('Message 50.');
      const more = () => screen.getByRole('button', { name: 'Load more' });
      more().focus();
      await user.keyboard('{Enter}');
      await screen.findByText('Message 100.');
      expect(more()).toHaveFocus();
      await user.keyboard('{Enter}');
      await screen.findByText('Message 101.');
      expect(screen.queryByRole('button', { name: /^Load/ })).toBeNull();
      expect(document.activeElement).toHaveTextContent('Message 101.');
      expect(document.activeElement).not.toHaveTextContent('Message 102.');
      expect(lists()).toHaveLength(3);
    },
  );
});

describe('read state', () => {
  const posts = () => fake.requests.filter((r) => r.path === '/v1/events/read');

  it('"Mark read" posts the event and the list is asked again', async () => {
    const user = userEvent.setup();
    renderPage();
    await loaded();
    const row = rowWith('Overload');
    const event = fake.events.find((e) => e.ruleTemplateName === 'Overload')!;
    const before = lists().length;
    await user.click(within(row).getByRole('button', { name: 'Mark read' }));
    await waitFor(() =>
      expect(posts()[0]!.body).toEqual({
        items: [{ eventId: event.id, occurredAt: event.occurredAt }],
      }),
    );
    await waitFor(() => expect(lists().length).toBeGreaterThan(before));
    await waitFor(() => expect(within(rowWith('Overload')).getByText('Read')).toBeInTheDocument());
    expect(within(rowWith('Overload')).queryByRole('button', { name: 'Mark read' })).toBeNull();
  });

  it('opening the details marks the event read and shows its identifiers', async () => {
    const user = userEvent.setup();
    renderPage();
    await loaded();
    const event = fake.events.find((e) => e.ruleTemplateName === 'Service due')!;
    const details = within(rowWith('Service due')).getByRole('button', { name: 'Details' });
    await user.click(details);
    expect(details).toHaveAttribute('aria-expanded', 'true');
    expect(await screen.findByText(event.externalId)).toBeInTheDocument();
    expect(screen.getByText('Recorded by DATOMS')).toBeInTheDocument();
    await waitFor(() => expect(posts()).toHaveLength(1));
  });

  it('"Mark all read" asks first, then moves the marker for the chosen project', async () => {
    const user = userEvent.setup();
    renderPage(`?project=${EVENT_PROJECT_A.id}&range=30d`);
    await loaded();
    await user.click(screen.getByRole('button', { name: 'Mark all read' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Mark all read?' });
    expect(dialog).toHaveTextContent(EVENT_PROJECT_A.name);
    expect(posts()).toHaveLength(0);
    await user.click(within(dialog).getByRole('button', { name: 'Mark all read' }));
    // `before` is the asOf of the list on screen (Q89).
    await waitFor(() =>
      expect(posts()[0]!.body).toEqual({
        all: true,
        projectId: EVENT_PROJECT_A.id,
        before: expect.stringMatching(/Z$/),
      }),
    );
    await waitFor(() => expect(screen.queryByText('Unread')).toBeNull());
  });

  it('"Mark all read" leaves an event Nexus stored after the list was loaded unread (Q89)', async () => {
    let clock = Date.now();
    fake = createEventsFake({ events: sampleEvents(clock), now: () => clock });
    server.use(...eventsHandlers(fake));
    const user = userEvent.setup();
    renderPage('?range=30d');
    await loaded();
    // asOf: the fake's clock when the list was read, minus the API's 120 s margin (security review L1).
    const seenAt = new Date(clock - 120_000).toISOString();
    // A minute later Nexus stores an event DATOMS recorded late: it happened two hours ago.
    clock += 60_000;
    fake.addEvent(
      makeEvent(
        120,
        {
          category: 'fault',
          ruleTemplateName: 'Recorded late',
          message: 'Recorded late',
          receivedAt: new Date(clock - 1_000).toISOString(),
        },
        clock,
      ),
    );
    await user.click(screen.getByRole('button', { name: 'Mark all read' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Mark all read?' });
    expect(dialog).toHaveTextContent('received when this list was loaded');
    await user.click(within(dialog).getByRole('button', { name: 'Mark all read' }));
    await waitFor(() => expect(posts()[0]!.body).toEqual({ all: true, before: seenAt }));
    // The list is asked again: the late event is listed, and it is the only unread one.
    await waitFor(() => expect(screen.getAllByText('Unread')).toHaveLength(1));
    expect(rowWith('Recorded late')).toHaveTextContent('Unread');
  });

  it('"Mark all read" without a project marks everything; Cancel sends nothing', async () => {
    const user = userEvent.setup();
    renderPage('?range=30d');
    await loaded();
    await user.click(screen.getByRole('button', { name: 'Mark all read' }));
    await user.click(await screen.findByRole('button', { name: 'Cancel' }));
    expect(posts()).toHaveLength(0);
    await user.click(screen.getByRole('button', { name: 'Mark all read' }));
    const dialog = await screen.findByRole('alertdialog');
    await user.click(within(dialog).getByRole('button', { name: 'Mark all read' }));
    await waitFor(() =>
      expect(posts()[0]!.body).toEqual({ all: true, before: expect.stringMatching(/Z$/) }),
    );
  });

  it('L4: the button stays disabled until the list (and its asOf) is loaded', async () => {
    renderPage('?range=30d');
    expect(screen.getByRole('button', { name: 'Mark all read' })).toBeDisabled();
    await loaded();
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Mark all read' })).toBeEnabled(),
    );
  });

  it('Nit-2: a failed refetch disables the button again; the stale asOf is never sent', async () => {
    const user = userEvent.setup();
    renderPage('?range=30d');
    await loaded();
    const button = () => screen.getByRole('button', { name: 'Mark all read' });
    await waitFor(() => expect(button()).toBeEnabled());
    server.use(
      http.get('*/v1/events', () =>
        HttpResponse.json(
          { type: 'about:blank', title: 'Error', status: 500, detail: 'Down.' },
          { status: 500 },
        ),
      ),
    );
    await client.refetchQueries({ queryKey: ['events'] });
    await waitFor(() => expect(button()).toBeDisabled());
    await user.click(button());
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(posts()).toHaveLength(0);
    // The next good answer brings a fresh asOf and enables it again.
    server.resetHandlers();
    server.use(...eventsHandlers(fake));
    await client.refetchQueries({ queryKey: ['events'] });
    await waitFor(() => expect(button()).toBeEnabled());
  });

  it('L1: events shown on screen but stored inside the 120 s margin are marked one by one', async () => {
    const clock = Date.now();
    const base = sampleEvents(clock); // first: it restarts the fake's ids
    const recent = makeEvent(
      3,
      {
        category: 'fault',
        ruleTemplateName: 'Stored a minute ago',
        message: 'Stored a minute ago',
        receivedAt: new Date(clock - 60_000).toISOString(),
      },
      clock,
    );
    fake = createEventsFake({ events: [...base, recent], now: () => clock });
    server.use(...eventsHandlers(fake));
    const user = userEvent.setup();
    renderPage('?range=30d');
    await loaded();
    await user.click(screen.getByRole('button', { name: 'Mark all read' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Mark all read?' });
    await user.click(within(dialog).getByRole('button', { name: 'Mark all read' }));
    await waitFor(() => expect(posts()).toHaveLength(2));
    expect(posts()[0]!.body).toMatchObject({ all: true });
    // Only the event the marker does not cover (stored after asOf), as the API names it.
    expect(posts()[1]!.body).toEqual({
      items: [{ eventId: recent.id, occurredAt: recent.occurredAt }],
    });
    await waitFor(() => expect(screen.queryByText('Unread')).toBeNull());
  });

  it('Q100: the default 7-day view is "Mark these read"; an unseen event 8 to 30 days old stays unread', async () => {
    const clock = Date.now();
    const base = sampleEvents(clock); // first: it restarts the fake's ids
    const old = makeEvent(
      10 * 24 * 60,
      { category: 'fault', ruleTemplateName: 'Ten days ago', message: 'Ten days ago' },
      clock,
    );
    fake = createEventsFake({ events: [...base, old], now: () => clock });
    server.use(...eventsHandlers(fake));
    const user = userEvent.setup();
    renderPage();
    await loaded();
    expect(screen.queryByText('Ten days ago')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Mark all read' })).toBeNull();
    const shown = screen.getAllByText('Unread').length;
    await user.click(screen.getByRole('button', { name: 'Mark these read' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Mark these read?' });
    expect(dialog).toHaveTextContent(`${shown} unread events loaded in this list`);
    expect(dialog).toHaveTextContent("Events outside this list's period and filters");
    await user.click(within(dialog).getByRole('button', { name: 'Mark these read' }));
    await waitFor(() => expect(posts()).toHaveLength(1));
    const body = posts()[0]!.body as { items: { eventId: string }[] };
    expect(body).not.toHaveProperty('all');
    expect(body.items).toHaveLength(shown);
    expect(body.items.map((i) => i.eventId)).not.toContain(old.id);
    await waitFor(() => expect(screen.queryByText('Unread')).toBeNull());
    // No marker moved: the 30-day view (the bell's window) still shows the old event as unread.
    expect(fake.readIds.has(old.id)).toBe(false);
    await user.selectOptions(screen.getByLabelText('Time'), '30d');
    await waitFor(() => expect(rowWith('Ten days ago')).toHaveTextContent('Unread'));
    expect(screen.getAllByText('Unread')).toHaveLength(1);
    expect(screen.getByRole('button', { name: 'Mark all read' })).toBeEnabled();
  });

  it('Q100: the last 24 hours are "Mark these read" and post only the loaded events of that day', async () => {
    const user = userEvent.setup();
    renderPage('?range=24h');
    await loaded();
    expect(screen.queryByRole('button', { name: 'Mark all read' })).toBeNull();
    const shown = screen.getAllByText('Unread').length;
    expect(shown).toBeGreaterThan(0);
    await user.click(screen.getByRole('button', { name: 'Mark these read' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Mark these read?' });
    await user.click(within(dialog).getByRole('button', { name: 'Mark these read' }));
    await waitFor(() => expect(posts()).toHaveLength(1));
    const body = posts()[0]!.body as { items: { eventId: string; occurredAt: string }[] };
    expect(body).not.toHaveProperty('all');
    expect(body.items).toHaveLength(shown);
    const dayAgo = Date.now() - 24 * 3_600_000 - 60_000;
    for (const item of body.items) expect(Date.parse(item.occurredAt)).toBeGreaterThan(dayAgo);
  });

  it('Q100: 30 days, or custom dates covering the last 30 days up to today, keep "Mark all read"', async () => {
    const day = 86_400_000;
    const wide = `?range=custom&from=${dubaiToday(Date.now() - 40 * day)}&to=${dubaiToday()}`;
    for (const search of ['?range=30d', wide]) {
      const { unmount } = renderPage(search);
      await loaded();
      await waitFor(() =>
        expect(screen.getByRole('button', { name: 'Mark all read' })).toBeEnabled(),
      );
      unmount();
    }
    // Wide, but ending yesterday: today's events are not in it.
    const past = `?range=custom&from=${dubaiToday(Date.now() - 40 * day)}&to=${dubaiToday(Date.now() - day)}`;
    renderPage(past);
    await screen.findByRole('button', { name: 'Mark these read' });
    expect(screen.queryByRole('button', { name: 'Mark all read' })).toBeNull();
  });

  it('L3: a list filtered by asset says "Mark these read" and marks only its loaded events, never a marker', async () => {
    const user = userEvent.setup();
    renderPage(`?asset=${EVENT_ASSETS.generator.id}`);
    await loaded();
    expect(screen.queryByRole('button', { name: 'Mark all read' })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Mark these read' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Mark these read?' });
    expect(dialog).toHaveTextContent('3 unread events loaded in this list');
    await user.click(within(dialog).getByRole('button', { name: 'Mark these read' }));
    await waitFor(() => expect(posts()).toHaveLength(1));
    const body = posts()[0]!.body as { items: { eventId: string }[]; all?: unknown };
    expect(body.all).toBeUndefined();
    const generatorIds = sampleEvents()
      .filter((e) => e.asset?.id === EVENT_ASSETS.generator.id)
      .map((e) => e.id);
    expect(body.items.map((i) => i.eventId).sort()).toEqual([...generatorIds].sort());
    await waitFor(() => expect(screen.queryByText('Unread')).toBeNull());
    // Nothing left to mark: the button is disabled.
    expect(screen.getByRole('button', { name: 'Mark these read' })).toBeDisabled();
  });

  it('L3: a category filter is "Mark these read" too and moves no marker', async () => {
    const user = userEvent.setup();
    renderPage('?category=fault');
    await loaded();
    await user.click(screen.getByRole('button', { name: 'Mark these read' }));
    const dialog = await screen.findByRole('alertdialog', { name: 'Mark these read?' });
    await user.click(within(dialog).getByRole('button', { name: 'Mark these read' }));
    await waitFor(() => expect(posts()).toHaveLength(1));
    expect(posts()[0]!.body).not.toHaveProperty('all');
  });

  it('marks loaded events in requests of at most 200', async () => {
    const clock = Date.now();
    const many = Array.from({ length: 450 }, (_, n) =>
      makeEvent(n + 1, { category: 'fault', message: `Event ${n}` }, clock),
    );
    fake = createEventsFake({ events: many, now: () => clock });
    server.use(...eventsHandlers(fake));
    await markSeen({ events: many });
    expect(posts().map((p) => (p.body as { items: unknown[] }).items.length)).toEqual([
      200, 200, 50,
    ]);
    expect(fake.readIds.size).toBe(450);
  });
});

describe('states', () => {
  it('a project the API answers 404 for is the not-found page', async () => {
    renderPage('?project=00000000-0000-4000-8000-00000000ffff');
    expect(await screen.findByRole('heading', { name: 'Project not found' })).toBeInTheDocument();
  });

  it('an error shows the reference and a retry', async () => {
    server.use(
      http.get('*/v1/events', () =>
        HttpResponse.json(
          {
            type: 'about:blank',
            title: 'Internal Server Error',
            status: 500,
            detail: 'Failed.',
            correlationId: 'ref-123',
          },
          { status: 500 },
        ),
      ),
    );
    renderPage();
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Reference: ref-123');
    expect(within(alert).getByRole('button', { name: 'Try again' })).toBeInTheDocument();
  });

  it('Low-2: a 429 is asked again once, after its Retry-After; a second 429 is shown', async () => {
    let refused = 0;
    const tooMany = () => {
      refused += 1;
      return HttpResponse.json(
        { type: 'about:blank', title: 'Too Many Requests', status: 429, detail: 'Busy.' },
        { status: 429, headers: { 'Retry-After': '1' } },
      );
    };
    server.use(http.get('*/v1/events', tooMany, { once: true }));
    const started = Date.now();
    renderPage();
    await loaded();
    expect(refused).toBe(1);
    expect(lists()).toHaveLength(1);
    expect(Date.now() - started).toBeGreaterThanOrEqual(900);

    server.use(http.get('*/v1/events', tooMany));
    await client.refetchQueries({ queryKey: ['events'] }).catch(() => undefined);
    await waitFor(() => expect(refused).toBe(3));
    expect(await screen.findByRole('alert')).toHaveTextContent('Too many requests');
    expect(lists()).toHaveLength(1);
  });

  it('Low-2: the event retry policy keeps the client default for every other error', () => {
    const tooMany = new ApiError(429, undefined, 2);
    const failed = new ApiError(500, undefined);
    const off = eventReadRetry({ retry: false });
    expect(off.retry(0, tooMany)).toBe(true);
    expect(off.retry(1, tooMany)).toBe(false);
    expect(off.retryDelay(0, tooMany)).toBe(2000);
    expect(off.retry(0, failed)).toBe(false);
    expect(eventReadRetry({ retryDelay: 5 }).retryDelay(0, new ApiError(429, undefined, 600))).toBe(
      30_000,
    );
    expect(eventReadRetry({ retryDelay: 5 }).retryDelay(0, new ApiError(429, undefined))).toBe(
      1000,
    );
    const policy = eventReadRetry({ retry: (count) => count < 2, retryDelay: () => 7 });
    expect(policy.retry(1, failed)).toBe(true);
    expect(policy.retry(2, failed)).toBe(false);
    expect(policy.retryDelay(1, failed)).toBe(7);
  });

  it('phones get cards, not a table', async () => {
    setWidth(390);
    renderPage();
    const cards = await screen.findAllByRole('article');
    expect(cards).toHaveLength(8);
    expect(screen.queryByRole('region', { name: 'Events' })).toBeNull();
    const card = cards.find((c) => c.textContent?.includes('Fuel level below 20 %'))!;
    expect(within(card).getByRole('list', { name: 'Rule parameters' })).toBeInTheDocument();
    expect(within(card).getByRole('button', { name: 'Mark read' })).toBeInTheDocument();
  });

  it.each([1440, 390])('has no axe violations at %s px', async (width) => {
    setWidth(width);
    const { container } = renderPage();
    await screen.findByText('8 events shown, newest first.');
    const results = await axe.run(container, { rules: { 'color-contrast': { enabled: false } } });
    expect(results.violations.map((v) => `${v.id}: ${v.nodes.length}`)).toEqual([]);
  });
});

describe('helpers', () => {
  it('Q101: the bell opens unread only over the narrowest period covering the unread window', () => {
    const now = Date.parse('2026-12-08T08:00:00Z'); // 12:00 in Dubai
    expect(unreadWindowFilters(30, now)).toEqual({ ...NO_FILTERS, range: '30d', unread: true });
    expect(unreadWindowFilters(7, now)).toMatchObject({ range: '7d', unread: true });
    expect(unreadWindowFilters(1, now)).toMatchObject({ range: '24h', unread: true });
    const wide = unreadWindowFilters(45, now);
    expect(wide).toMatchObject({
      range: 'custom',
      from: '2026-10-24',
      to: '2026-12-08',
      unread: true,
    });
    expect(coversUnreadWindow(wide, 45, now)).toBe(true);
    expect(unreadNotificationsLink(now)).toBe('/notifications?range=30d&unread=1');
    // The link opens exactly that view.
    expect(parseFilters(new URLSearchParams('range=30d&unread=1'))).toEqual(
      unreadWindowFilters(30, now),
    );
  });

  it('Q100: only a period reaching back the whole unread window and up to now covers it', () => {
    const now = Date.parse('2026-12-08T08:00:00Z'); // 12:00 in Dubai
    const day = 86_400_000;
    const view = (range: '24h' | '7d' | '30d') => ({ ...NO_FILTERS, range });
    const custom = (from: string, to: string) => ({
      ...NO_FILTERS,
      range: 'custom' as const,
      from,
      to,
    });
    expect(coversUnreadWindow(view('24h'), 30, now)).toBe(false);
    expect(coversUnreadWindow(view('7d'), 30, now)).toBe(false);
    expect(coversUnreadWindow(view('30d'), 30, now)).toBe(true);
    // Derived from the window, not from a list of ranges.
    expect(coversUnreadWindow(view('7d'), 7, now)).toBe(true);
    expect(coversUnreadWindow(view('30d'), 31, now)).toBe(false);
    expect(coversUnreadWindow(custom('2026-11-01', '2026-12-08'), 30, now)).toBe(true);
    expect(coversUnreadWindow(custom('2026-11-08', '2026-12-08'), 30, now)).toBe(true);
    expect(coversUnreadWindow(custom('2026-11-20', '2026-12-08'), 30, now)).toBe(false);
    expect(coversUnreadWindow(custom('2026-10-01', '2026-12-07'), 30, now)).toBe(false);
    expect(coversUnreadWindow(custom('2026-10-01', '2026-12-07'), 30, now - day)).toBe(true);
  });

  it('Dubai days start at 20:00 UTC the day before; bad dates are rejected', () => {
    expect(dubaiDayStart('2026-12-04')).toBe(Date.parse('2026-12-03T20:00:00Z'));
    expect(dubaiDayStart('2026-02-30')).toBeNull();
    expect(dubaiDayStart('04/12/2026')).toBeNull();
    expect(customWindow('2026-12-05', '2026-12-04')).toBeNull();
    expect(customWindow('2026-01-01', '2026-04-02')).not.toBeNull(); // 92 days
    expect(customWindow('2026-01-01', '2026-04-03')).toBeNull(); // 93 days
  });

  it('"recorded" is shown only for a minute or more', () => {
    expect(recordedNote('2026-12-04T10:00:00Z', '2026-12-04T10:00:59Z')).toBeNull();
    expect(recordedNote('2026-12-04T10:00:00Z', '2026-12-04T10:01:00Z')).toBe('recorded 14:01');
    expect(recordedNote('2026-12-04T10:00:00Z', '2026-12-05T10:00:00Z')).toMatch(
      /^recorded 05 Dec,? 14:00$/,
    );
    expect(recordedNote('2026-12-04T10:00:00Z', null)).toBeNull();
  });

  it('round-trips the filters through the URL', () => {
    const params = new URLSearchParams(
      `project=${EVENT_PROJECT_A.id}&category=fault&range=custom&from=2026-11-01&to=2026-11-02&unread=1`,
    );
    expect(toSearchParams(parseFilters(params)).toString()).toBe(params.toString());
  });
});
