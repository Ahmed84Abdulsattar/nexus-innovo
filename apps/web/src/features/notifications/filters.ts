import { DEFAULT_EVENTS_SETTINGS } from '@nexus/shared';
import type { EventListFilters } from '../../api/queries';
import { customWindow, dubaiToday, formatDubaiDay, MAX_RANGE_DAYS } from './time';

/**
 * The Notifications filters, kept in the URL (`?project=&asset=&category=&range=&from=&to=&unread=1`)
 * so a link reproduces the view. A malformed value is ignored (the default is used), never sent.
 */
export const RANGES = ['24h', '7d', '30d', 'custom'] as const;
export type RangeKey = (typeof RANGES)[number];

export const RANGE_LABELS: Record<RangeKey, string> = {
  '24h': 'Last 24 hours',
  '7d': 'Last 7 days',
  '30d': 'Last 30 days',
  custom: 'Custom dates',
};

const RANGE_HOURS: Record<Exclude<RangeKey, 'custom'>, number> = {
  '24h': 24,
  '7d': 7 * 24,
  '30d': 30 * 24,
};

/** The API's default window, so a plain link shows the same rows as the API would. */
export const DEFAULT_RANGE = '7d' satisfies RangeKey;

export interface NotificationFilters {
  project: string | undefined;
  asset: string | undefined;
  /** One category, as stored. The options come from the data, never from a list here. */
  category: string | undefined;
  range: RangeKey;
  /** Dubai days (YYYY-MM-DD); only with `range: 'custom'`. */
  from: string | undefined;
  to: string | undefined;
  unread: boolean;
}

export const NO_FILTERS: NotificationFilters = {
  project: undefined,
  asset: undefined,
  category: undefined,
  range: DEFAULT_RANGE,
  from: undefined,
  to: undefined,
  unread: false,
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A category the API accepts: 1 to 64 characters, and no comma (the API reads a comma as a list). */
export function isCategory(value: string | null | undefined): value is string {
  return (
    typeof value === 'string' && value.length >= 1 && value.length <= 64 && !value.includes(',')
  );
}

export function parseFilters(params: URLSearchParams): NotificationFilters {
  const project = params.get('project') ?? '';
  const asset = params.get('asset') ?? '';
  const category = params.get('category');
  const rawRange = params.get('range');
  let range: RangeKey = (RANGES as readonly string[]).includes(rawRange ?? '')
    ? (rawRange as RangeKey)
    : DEFAULT_RANGE;
  const from = params.get('from') ?? '';
  const to = params.get('to') ?? '';
  const custom = range === 'custom' ? customWindow(from, to) : null;
  if (range === 'custom' && !custom) range = DEFAULT_RANGE;
  return {
    project: UUID.test(project) ? project.toLowerCase() : undefined,
    asset: UUID.test(asset) ? asset.toLowerCase() : undefined,
    category: isCategory(category) ? category : undefined,
    range,
    from: custom ? from : undefined,
    to: custom ? to : undefined,
    unread: params.get('unread') === '1',
  };
}

/** Only what differs from the defaults, so the URL stays short. */
export function toSearchParams(filters: NotificationFilters): URLSearchParams {
  const params = new URLSearchParams();
  if (filters.project) params.set('project', filters.project);
  if (filters.asset) params.set('asset', filters.asset);
  if (filters.category) params.set('category', filters.category);
  if (filters.range !== DEFAULT_RANGE) params.set('range', filters.range);
  if (filters.range === 'custom' && filters.from && filters.to) {
    params.set('from', filters.from);
    params.set('to', filters.to);
  }
  if (filters.unread) params.set('unread', '1');
  return params;
}

export function hasFilters(filters: NotificationFilters): boolean {
  return toSearchParams(filters).toString() !== '';
}

/** What the list asks the API for. */
export function toListFilters(filters: NotificationFilters): EventListFilters {
  const window =
    filters.range === 'custom' && filters.from && filters.to
      ? customWindow(filters.from, filters.to)
      : null;
  return {
    projectId: filters.project,
    assetId: filters.asset,
    category: filters.category,
    unread: filters.unread,
    window: window ?? {
      hours: RANGE_HOURS[filters.range === 'custom' ? DEFAULT_RANGE : filters.range],
    },
  };
}

/**
 * Whether the list's period covers the bell's whole unread window (Q100, Ahmed 2026-12-08): it reaches back at least
 * `unreadWindowDays` and up to now. Only then may "Mark all read" move a marker; a narrower period ("Last 7 days", the
 * default, or "Last 24 hours", or custom dates that start later or end before today) is "Mark these read" and marks
 * only the loaded events, so unseen unread events outside it stay unread. Derived from the window, never from a list
 * of ranges. `unreadWindowDays` is the API's `events.unread_window_days` as `GET /v1/events/unread-count` returns it
 * (`windowDays`, Q113), through `unreadWindowDaysOf`; the shared default only when the answer has none.
 */
export function coversUnreadWindow(
  filters: NotificationFilters,
  unreadWindowDays: number = DEFAULT_EVENTS_SETTINGS.unreadWindowDays,
  now: number = Date.now(),
): boolean {
  const window = toListFilters(filters).window;
  const span = unreadWindowDays * 86_400_000;
  // A window of hours always ends at the time of the request.
  if ('hours' in window) return window.hours * 3_600_000 >= span;
  return Date.parse(window.from) <= now - span && Date.parse(window.to) >= now;
}

/**
 * The longest unread window the list can show whole: 91 days. The list asks for at most `MAX_RANGE_DAYS` (92, the
 * API's limit for `GET /v1/events`), so the widest view is 92 Dubai days ending today, and its first day starts at
 * most 91 whole days ago. The API refuses a wider list (422).
 */
export const MAX_LISTED_UNREAD_DAYS = MAX_RANGE_DAYS - 1;

/**
 * The view the bell opens when it shows an unread count (Q101, Ahmed 2026-12-08): unread only, over the bell's whole
 * unread window. The period is the narrowest fixed range that covers the window (`coversUnreadWindow`; "Last 30 days"
 * for the default 30), else custom Dubai days from the window's first day to today; never a range named in code.
 * A window longer than the list can show (over `MAX_LISTED_UNREAD_DAYS`; `events.unread_window_days` allows up to
 * 365) is clamped to the widest view the API accepts, the last `MAX_RANGE_DAYS` days, so the link always parses back
 * to itself and never falls back to the default period; the page then says so (`unreadWindowNote`).
 */
export function unreadWindowFilters(
  unreadWindowDays: number = DEFAULT_EVENTS_SETTINGS.unreadWindowDays,
  now: number = Date.now(),
): NotificationFilters {
  const base: NotificationFilters = { ...NO_FILTERS, unread: true };
  const hours = (filters: NotificationFilters) => {
    const window = toListFilters(filters).window;
    return 'hours' in window ? window.hours : Number.POSITIVE_INFINITY;
  };
  const fixed = RANGES.filter((range) => range !== 'custom')
    .map((range) => ({ ...base, range }))
    .filter((filters) => coversUnreadWindow(filters, unreadWindowDays, now))
    .sort((a, b) => hours(a) - hours(b))[0];
  if (fixed) return fixed;
  const listed = Math.min(unreadWindowDays, MAX_LISTED_UNREAD_DAYS);
  return {
    ...base,
    range: 'custom',
    from: dubaiToday(now - listed * 86_400_000),
    to: dubaiToday(now),
  };
}

/**
 * What the page says on the clamped view of an unread window longer than the list can show (rule 1: a shorter
 * period is never shown silently): the period on screen, and that older unread events are not listed and stay
 * unread ("Mark these read" is offered there, because the view does not cover the window, Q100). Null for every
 * other view, and for a window the list can show whole.
 */
export function unreadWindowNote(
  filters: NotificationFilters,
  unreadWindowDays: number = DEFAULT_EVENTS_SETTINGS.unreadWindowDays,
  now: number = Date.now(),
): string | null {
  if (!filters.unread || unreadWindowDays <= MAX_LISTED_UNREAD_DAYS) return null;
  const widest = unreadWindowFilters(unreadWindowDays, now);
  if (filters.range !== widest.range || filters.from !== widest.from || filters.to !== widest.to)
    return null;
  const first = widest.from ? formatDubaiDay(widest.from) : null;
  if (first === null) return null;
  return `Showing the last ${MAX_RANGE_DAYS} days, the longest period one list can show. Unread events reach back ${unreadWindowDays} days; those from before ${first} are not listed here and stay unread.`;
}

/**
 * The unread window to use: the `windowDays` of the bell's `GET /v1/events/unread-count` answer (Q113, answered
 * 2026-12-14: the window the badge counted, so the link and "Mark all read" match it), else the shared default
 * (`DEFAULT_EVENTS_SETTINGS.unreadWindowDays`) when the answer is not there yet or has none.
 */
export function unreadWindowDaysOf(windowDays: number | undefined): number {
  return windowDays ?? DEFAULT_EVENTS_SETTINGS.unreadWindowDays;
}

/**
 * Where the bell goes when it shows a count: `/notifications?range=30d&unread=1` for a 30-day window, custom dates for
 * a longer one (clamped to 92 days, `unreadWindowFilters`). `unreadWindowDays` is the count's `windowDays`.
 */
export function unreadNotificationsLink(
  now: number = Date.now(),
  unreadWindowDays?: number | undefined,
): string {
  const days = unreadWindowDaysOf(unreadWindowDays);
  return `/notifications?${toSearchParams(unreadWindowFilters(days, now)).toString()}`;
}

/** `/notifications?asset=...&project=...`: the "See all" link of a recent-events box. */
export function notificationsLink(filters: { project?: string | null; asset?: string | null }) {
  const params = toSearchParams({
    ...NO_FILTERS,
    project: filters.project ?? undefined,
    asset: filters.asset ?? undefined,
  });
  const query = params.toString();
  return query ? `/notifications?${query}` : '/notifications';
}
