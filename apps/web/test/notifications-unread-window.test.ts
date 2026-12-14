import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  coversUnreadWindow,
  MAX_LISTED_UNREAD_DAYS,
  NO_FILTERS,
  parseFilters,
  toListFilters,
  toSearchParams,
  unreadNotificationsLink,
  unreadWindowDaysOf,
  unreadWindowFilters,
  unreadWindowNote,
} from '../src/features/notifications/filters';
import { MAX_RANGE_DAYS } from '../src/features/notifications/time';

/**
 * D21-04h QA low finding: an unread window of 92 days or more built a bell link the URL parser refused, so the page
 * fell back to 7 days without saying so. `events.unread_window_days` allows 1 to 365, but `GET /v1/events` lists at
 * most 92 days (docs/10). The link is clamped to the widest list the API accepts, parses back to itself, and the page
 * says which period it shows (`unreadWindowNote`).
 */
const DAY = 86_400_000;
// 12:00 on 8 Dec 2026 in Dubai.
const NOW = Date.parse('2026-12-08T08:00:00Z');

afterEach(() => {
  vi.useRealTimers();
});

/** The span the list asks the API for, in days. */
function spanDays(filters: ReturnType<typeof unreadWindowFilters>): number {
  const window = toListFilters(filters).window;
  if ('hours' in window) return window.hours / 24;
  return (Date.parse(window.to) - Date.parse(window.from)) / DAY;
}

describe('the bell link and the URL parser agree for every window the setting allows', () => {
  it.each([
    [7, { range: '7d' }, true],
    [30, { range: '30d' }, true],
    [91, { range: 'custom', from: '2026-09-08', to: '2026-12-08' }, true],
    [92, { range: 'custom', from: '2026-09-08', to: '2026-12-08' }, false],
    [93, { range: 'custom', from: '2026-09-08', to: '2026-12-08' }, false],
    [365, { range: 'custom', from: '2026-09-08', to: '2026-12-08' }, false],
  ] as const)('%s days', (days, period, covers) => {
    vi.useFakeTimers({ toFake: ['Date'], now: NOW });
    const view = unreadWindowFilters(days, NOW);
    expect(view).toEqual({
      ...NO_FILTERS,
      from: undefined,
      to: undefined,
      ...period,
      unread: true,
    });
    // The parser takes the link as it is: never the 7-day default instead.
    expect(parseFilters(toSearchParams(view))).toEqual(view);
    // Never more than the API lists (92 days, docs/10 `GET /v1/events`).
    expect(spanDays(view)).toBeLessThanOrEqual(MAX_RANGE_DAYS);
    // Up to 91 days the view covers the whole window ("Mark all read", Q100); beyond, it cannot.
    expect(coversUnreadWindow(view, days, NOW)).toBe(covers);
  });

  it('the clamped view is exactly the widest list, 92 Dubai days ending today', () => {
    expect(MAX_LISTED_UNREAD_DAYS).toBe(91);
    expect(spanDays(unreadWindowFilters(365, NOW))).toBe(MAX_RANGE_DAYS);
    // Just after midnight in Dubai (still 8 Dec in UTC) "today" is 9 Dec.
    const lateNight = Date.parse('2026-12-08T21:30:00Z');
    expect(unreadWindowFilters(120, lateNight)).toMatchObject({
      from: '2026-09-09',
      to: '2026-12-09',
    });
    expect(spanDays(unreadWindowFilters(120, lateNight))).toBe(MAX_RANGE_DAYS);
  });

  it('the default link is unchanged (30 days)', () => {
    expect(unreadNotificationsLink(NOW)).toBe('/notifications?range=30d&unread=1');
    expect(unreadNotificationsLink(NOW, undefined)).toBe('/notifications?range=30d&unread=1');
    expect(unreadWindowDaysOf(undefined)).toBe(30);
  });

  it("the link follows the count's windowDays (Q113)", () => {
    expect(unreadWindowDaysOf(60)).toBe(60);
    expect(unreadNotificationsLink(NOW, 7)).toBe('/notifications?unread=1');
    expect(unreadNotificationsLink(NOW, 60)).toBe(
      '/notifications?range=custom&from=2026-10-09&to=2026-12-08&unread=1',
    );
    expect(unreadNotificationsLink(NOW, 365)).toBe(
      '/notifications?range=custom&from=2026-09-08&to=2026-12-08&unread=1',
    );
  });
});

describe('the page says which period it shows when the window is clamped', () => {
  it.each([7, 30, 91])('%s days: no note (the view covers the window)', (days) => {
    expect(unreadWindowNote(unreadWindowFilters(days, NOW), days, NOW)).toBeNull();
  });

  it.each([
    [92, 'Unread events reach back 92 days'],
    [93, 'Unread events reach back 93 days'],
    [365, 'Unread events reach back 365 days'],
  ])('%s days: the note names the period and what is left out', (days, reach) => {
    const view = parseFilters(toSearchParams(unreadWindowFilters(days, NOW)));
    // The month as the event times write it ("Sep", or "Sept" with newer ICU data).
    expect(unreadWindowNote(view, days, NOW)).toMatch(
      new RegExp(
        `^Showing the last 92 days, the longest period one list can show\\. ${reach}; those from before 08 Sept? 2026 are not listed here and stay unread\\.$`,
      ),
    );
  });

  it('only on the clamped view itself, with "Unread only"', () => {
    const view = unreadWindowFilters(120, NOW);
    expect(unreadWindowNote({ ...view, unread: false }, 120, NOW)).toBeNull();
    expect(unreadWindowNote({ ...view, from: '2026-10-01' }, 120, NOW)).toBeNull();
    expect(unreadWindowNote({ ...NO_FILTERS, range: '30d', unread: true }, 120, NOW)).toBeNull();
    // A project filter keeps the period, so the note stays true.
    expect(
      unreadWindowNote({ ...view, project: '7b0c3c5e-1f7a-4b8e-9a43-3d9b2a1f0c11' }, 120, NOW),
    ).not.toBeNull();
    // The next day the link's dates are no longer "the last 92 days".
    expect(unreadWindowNote(view, 120, NOW + DAY)).toBeNull();
  });
});
