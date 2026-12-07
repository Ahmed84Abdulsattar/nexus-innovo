import type { EventListFilters } from '../../api/queries';
import { customWindow } from './time';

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
