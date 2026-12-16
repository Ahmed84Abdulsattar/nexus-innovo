import { focusManager } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { receivedDataIssuesKey } from '../src/api/queries';
import {
  coversUnread,
  NO_FILTERS,
  parseFilters,
  toListFilters,
  toSearchParams,
} from '../src/features/data-issues/filters';
import { useUrlFilters } from '../src/lib/useUrlFilters';
import { makeReceived } from '../src/test/dataIssues';
import { SAMPLE_PROJECTS } from '../src/test/sampleProjects';
import { server } from '../src/test/server';
import { setWidth, signedIn } from './data-issue-helpers';
import { MANAGER, many, NOW, openTab, PATH, press, row, rows, url } from './qa-di-06-helpers';

/** QA DI-06 and DI-07: the filters in the URL, paging while rows arrive, and the two counts over time. */
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: NOW });
  setWidth(1440);
});
afterEach(() => {
  // First the page: setFocused below would make it ask again, into the next test's count.
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  server.events.removeAllListeners();
  focusManager.setFocused(undefined);
});

const P1 = SAMPLE_PROJECTS[0]!.id;
const parse = (search: string) => parseFilters(new URLSearchParams(search));
const select = (label: string, value: string) =>
  fireEvent.change(screen.getByLabelText(label), { target: { value } });

describe('what a URL may hold', () => {
  it.each([
    ['project=../../admin', {}],
    [`project=${P1}%00`, {}],
    [`project=${P1.toUpperCase()}`, { project: P1 }],
    ['status=OPEN&range=__proto__&unread=true', {}],
    ['range=constructor', {}],
    ['range=custom', {}],
    ['range=custom&from=2026-12-01', {}],
    ['range=custom&from=2026-12-02&to=2026-12-01', {}],
    ['range=custom&from=2026-02-30&to=2026-03-01', {}],
    ['range=custom&from=0002-01-01&to=2026-12-01', {}],
    ['range=custom&from=2025-01-01&to=2026-12-01', {}],
    ['range=7d&from=2026-12-01&to=2026-12-02', { range: '7d' }],
    ['from=2026-12-01&to=2026-12-02', {}],
    ['status=all&status=resolved', { status: 'all' }],
  ])('?%s', (search, expected) => {
    expect(parse(search)).toEqual({ ...NO_FILTERS, ...expected });
  });

  it('what is written reads back the same, and the longest range is the API’s 400 days', () => {
    const custom = {
      project: P1,
      status: 'resolved',
      range: 'custom',
      from: '2025-11-11',
      to: '2026-12-15',
      unread: true,
    } as const;
    expect(parse(toSearchParams(custom).toString())).toEqual(custom);
    const { window } = toListFilters(custom);
    expect(window).toEqual({ from: '2025-11-10T20:00:00.000Z', to: '2026-12-15T20:00:00.000Z' });
    expect(parse('range=custom&from=2025-11-10&to=2026-12-15').range).toBeNull();
  });

  it('"Mark all read" only for a view that holds the whole unread window (Q100)', () => {
    const at = (search: string, days: number | undefined) =>
      coversUnread(parse(search), days, NOW.getTime());
    expect(at('', 30)).toBe(true);
    expect(at('', 31)).toBe(false);
    expect(at('unread=1', 365)).toBe(true);
    expect(at('unread=1', undefined)).toBe(false);
    expect(at('unread=1&range=7d', 30)).toBe(false);
    expect(at('unread=1&status=all', 30)).toBe(false);
    expect(at('range=90d', 90)).toBe(true);
    // 08:30 UTC: thirty days ago is inside 15 November in Dubai.
    expect(at('range=custom&from=2026-11-15&to=2026-12-15', 30)).toBe(true);
    expect(at('range=custom&from=2026-11-16&to=2026-12-15', 30)).toBe(false);
    expect(at('range=custom&from=2026-11-01&to=2026-12-14', 30)).toBe(false);
    expect(at(`project=${P1}`, 30)).toBe(true);
  });
});

it('four filters changed before the page draws again all stay, and each is sent', async () => {
  const { fake } = openTab({ reports: [makeReceived(5)] });
  await rows();
  await waitFor(() => expect(screen.getByLabelText('Project').children.length).toBeGreaterThan(1));
  act(() => {
    select('Project', P1);
    select('Status', 'all');
    select('Reported', '90d');
    fireEvent.click(screen.getByRole('checkbox', { name: 'Unread only' }));
  });
  expect(url()).toBe(`${PATH}?project=${P1}&status=all&range=90d&unread=1`);
  await waitFor(() =>
    expect(fake.listed.at(-1)).toEqual({
      projectId: P1,
      status: 'all',
      unread: 'true',
      from: new Date(NOW.getTime() - 90 * 86_400_000).toISOString(),
    }),
  );
});

it('Back and Forward: each entry keeps its own filters, and a change after Back starts from that entry', async () => {
  function Page() {
    const { filters, update } = useUrlFilters(parseFilters, toSearchParams);
    return (
      <button type="button" onClick={() => update({ unread: true })}>
        {JSON.stringify(filters.status)}
      </button>
    );
  }
  const router = createMemoryRouter([{ path: '/r', element: <Page /> }], {
    initialEntries: ['/r?status=resolved', '/r?status=all'],
    initialIndex: 1,
  });
  render(<RouterProvider router={router} />);
  expect(screen.getByRole('button')).toHaveTextContent('all');
  await act(() => router.navigate(-1));
  expect(screen.getByRole('button')).toHaveTextContent('resolved');
  fireEvent.click(screen.getByRole('button'));
  await waitFor(() => expect(router.state.location.search).toBe('?status=resolved&unread=1'));
  await act(() => router.navigate(1));
  expect(screen.getByRole('button')).toHaveTextContent('all');
  await act(() => router.navigate(-1));
  expect(router.state.location.search).toBe('?status=resolved&unread=1');
});

describe('paging while rows arrive and change', () => {
  it('a report that arrives between two pages is listed once, on top, and none is lost or shown twice', async () => {
    const { client, fake } = openTab({ reports: many(120) });
    await rows();
    await press('Load more');
    await screen.findByText(/^100 reports shown/);
    fake.reports.push(makeReceived(0, { description: 'Just in' }));
    vi.setSystemTime(NOW.getTime() + 60_000);
    await act(() => client.refetchQueries({ queryKey: [...receivedDataIssuesKey] }));
    await waitFor(() => expect(screen.getAllByRole('article')[0]).toHaveTextContent('Just in'));
    await press('Load more');
    await screen.findByText(/^121 reports shown, newest first\. /);
    const texts = screen
      .getAllByRole('article')
      .map((a) => a.querySelector('[data-user-text]')?.textContent);
    expect(new Set(texts).size).toBe(121);
    expect(texts.slice(0, 3)).toEqual(['Just in', 'No. 1.', 'No. 2.']);
    expect(texts.at(-1)).toBe('No. 120.');
  }, 60_000);

  it('a failed "Load more" keeps the rows, says so, and the next press works', async () => {
    const { fake } = openTab({ reports: many(60) });
    await rows();
    server.use(
      http.get('*/v1/data-issues', ({ request }) =>
        new URL(request.url).searchParams.has('cursor')
          ? HttpResponse.json({ status: 503, title: 'Down' }, { status: 503 })
          : fake.list(request),
      ),
    );
    await press('Load more');
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(screen.getAllByRole('article')).toHaveLength(50);
    expect(screen.getByRole('button', { name: 'Mark all read' })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
    server.use(http.get('*/v1/data-issues', ({ request }) => fake.list(request)));
    await press('Load more');
    await screen.findByText(/^60 reports shown/);
    expect(screen.queryByRole('alert')).toBeNull();
  }, 60_000);
});

describe('the counts over time', () => {
  const asked = () => {
    const seen: string[] = [];
    server.events.on('request:start', ({ request }) => {
      const { pathname } = new URL(request.url);
      if (/^\/v1\/(events|data-issues)/.test(pathname)) seen.push(pathname.replace('/v1/', ''));
    });
    return (path: string) => seen.filter((p) => p === path).length;
  };
  const EVENTS = 'events/unread-count';
  const REPORTS = 'data-issues/unread-count';

  it.each([
    [PATH, 'data-issues'],
    ['/notifications', 'events'],
  ])(
    'on %s with the bell above it: each count once a minute, not once per place that shows it',
    async (path, list) => {
      vi.useRealTimers();
      vi.useFakeTimers({ shouldAdvanceTime: true, now: NOW });
      const times = asked();
      openTab({ reports: many(3) }, { path, header: true });
      await screen.findByRole('link', { name: /3 unread data issue reports$/ });
      await waitFor(() => expect(times(list)).toBe(1));
      const start = [times(EVENTS), times(REPORTS), times(list)];
      expect(start).toEqual([1, 1, 1]);
      for (let minute = 1; minute <= 3; minute += 1) {
        await act(() => vi.advanceTimersByTimeAsync(60_000));
        await waitFor(() =>
          expect([times(EVENTS), times(REPORTS), times(list)]).toEqual([
            1 + minute,
            1 + minute,
            1 + minute,
          ]),
        );
      }
      act(() => focusManager.setFocused(false));
      await act(() => vi.advanceTimersByTimeAsync(600_000));
      expect([times(EVENTS), times(REPORTS), times(list)]).toEqual([4, 4, 4]);
      // Seen again: the counts at once, not a minute later.
      act(() => focusManager.setFocused(true));
      await waitFor(() => expect([times(EVENTS), times(REPORTS)]).toEqual([5, 5]));
    },
    60_000,
  );

  it('the bell and the tab say the same number, and reading one report changes both', async () => {
    openTab({ reports: many(3) }, { header: true });
    await rows();
    const bell = () => within(screen.getByRole('banner')).getByRole('link', { name: /^Notif/ });
    const tab = () => screen.getByRole('link', { name: /^Data issue reports/ });
    await waitFor(() => expect(bell()).toHaveAccessibleName(/, 3 unread data issue reports$/));
    expect(tab()).toHaveAccessibleName('Data issue reports, 3 unread');
    await press('Mark read', row('No. 2.'));
    await waitFor(() => expect(bell()).toHaveAccessibleName(/, 2 unread data issue reports$/));
    expect(tab()).toHaveAccessibleName('Data issue reports, 2 unread');
  });

  it('the reports count fails later: both places drop the old number, and it comes back', async () => {
    const { client, fake } = openTab({ reports: many(2) }, { header: true });
    await rows();
    const tab = () => screen.getByRole('link', { name: /^Data issue reports/ });
    await waitFor(() => expect(tab()).toHaveAccessibleName(/2 unread/));
    server.use(http.get('*/v1/data-issues/unread-count', () => HttpResponse.error()));
    await act(() => client.refetchQueries({ queryKey: [...receivedDataIssuesKey] }));
    await waitFor(() => expect(tab()).toHaveAccessibleName(/unread count not available$/));
    expect(screen.getByRole('banner').querySelector('[data-badge=reports]')).toBeNull();
    expect(
      screen.getByRole('link', { name: /data issue reports count not available$/ }),
    ).toBeInTheDocument();
    server.use(http.get('*/v1/data-issues/unread-count', () => fake.unreadCount()));
    await act(() => client.refetchQueries({ queryKey: [...receivedDataIssuesKey] }));
    await waitFor(() => expect(tab()).toHaveAccessibleName(/2 unread/));
  });
});

it('names that are missing, very long, right-to-left or look like markup are shown as text', async () => {
  const name = `مولد <script>alert(1)</script> ${'W'.repeat(300)}`;
  openTab(
    {
      reports: [
        makeReceived(5, {
          description: 'Names',
          project: { id: P1, name: '<i>P</i> \u0645' },
          asset: { id: P1, name, externalId: '' },
          parameter: { key: '<b>k</b>م', displayName: null },
          reporter: { id: P1, displayName: null },
          context: 'a_new_place',
        }),
      ],
    },
    { access: signedIn(MANAGER) },
  );
  await rows();
  await press('Details', row('Names'));
  const card = row('Names');
  expect(within(card).getByRole('link')).toHaveTextContent(name);
  expect(card.querySelector('script, b, i')).toBeNull();
  expect(card).toHaveTextContent('Name not known');
  expect(card).toHaveTextContent('a_new_place');
  const value = (label: string) => within(card).getByText(label).nextElementSibling;
  expect(value('Parameter key')).toHaveTextContent('<b>k</b>م');
  expect(value('Asset ID in DATOMS')).toHaveTextContent('None');
  expect(value('Parameter')).toHaveTextContent('<b>k</b>\u0645');
  expect(value('Project')).toHaveTextContent('<i>P</i> \u0645');
});
