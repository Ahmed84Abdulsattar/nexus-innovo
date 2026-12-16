import {
  DATA_ISSUE_LIST_DEFAULT_RANGE_DAYS,
  DATA_ISSUE_MAX_RANGE_DAYS,
  type DataIssueListQuery,
} from '@nexus/shared';
import type { DataIssueFilters, DataIssueItem } from '../../api/queries';
import { DATA_ISSUES_TAB } from '../../app/navigation';
import { DAY_MS, dubaiDaysWindow } from '../../lib/dubai-days';

/**
 * The filters of the data issue reports tab, kept in the URL
 * (`?project=&status=&range=&from=&to=&unread=1`). A malformed value is ignored, never sent.
 */
type Status = DataIssueListQuery['status'];
const STATUSES: readonly Status[] = ['open', 'resolved', 'all'];

/**
 * The periods besides the API's default one. `null` is that default: the last 30 days, or, with "Unread only", the
 * whole unread window (Q121), which only the API knows.
 */
export const RANGE_DAYS = { '7d': 7, '90d': 90 } as const;
export type Range = keyof typeof RANGE_DAYS | 'custom' | null;

export interface ReportFilters {
  project: string | undefined;
  status: Status;
  range: Range;
  /** Dubai days (YYYY-MM-DD); only with `range: 'custom'`. */
  from: string | undefined;
  to: string | undefined;
  unread: boolean;
}

export const NO_FILTERS: ReportFilters = {
  project: undefined,
  status: 'open',
  range: null,
  from: undefined,
  to: undefined,
  unread: false,
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const customOf = (from: string | undefined, to: string | undefined) =>
  from && to ? dubaiDaysWindow(from, to, DATA_ISSUE_MAX_RANGE_DAYS) : null;

export function parseFilters(params: URLSearchParams): ReportFilters {
  const project = params.get('project') ?? '';
  const status = params.get('status') as Status;
  const range = params.get('range') ?? '';
  const from = params.get('from') ?? undefined;
  const to = params.get('to') ?? undefined;
  const custom = range === 'custom' && customOf(from, to) !== null;
  return {
    project: UUID.test(project) ? project.toLowerCase() : undefined,
    status: STATUSES.includes(status) ? status : NO_FILTERS.status,
    range: custom ? 'custom' : Object.hasOwn(RANGE_DAYS, range) ? (range as Range) : null,
    from: custom ? from : undefined,
    to: custom ? to : undefined,
    unread: params.get('unread') === '1',
  };
}

/** Only what differs from the defaults, so the URL stays short. */
export function toSearchParams(filters: ReportFilters): URLSearchParams {
  const params = new URLSearchParams();
  if (filters.project) params.set('project', filters.project);
  if (filters.status !== NO_FILTERS.status) params.set('status', filters.status);
  if (filters.range) params.set('range', filters.range);
  if (filters.range === 'custom' && filters.from && filters.to) {
    params.set('from', filters.from);
    params.set('to', filters.to);
  }
  if (filters.unread) params.set('unread', '1');
  return params;
}

export const hasFilters = (filters: ReportFilters): boolean =>
  toSearchParams(filters).toString() !== '';

/** What the list asks the API for. */
export function toListFilters(filters: ReportFilters): DataIssueFilters {
  const custom = filters.range === 'custom' ? customOf(filters.from, filters.to) : null;
  return {
    projectId: filters.project,
    status: filters.status,
    unread: filters.unread,
    window:
      custom ??
      (filters.range === null || filters.range === 'custom'
        ? undefined
        : { days: RANGE_DAYS[filters.range] }),
  };
}

/**
 * Whether the list holds every report that "mark all" of the API would mark: open, and back to the start of the
 * unread window. Only then is "Mark all read" offered; any other view is "Mark these read" and marks the loaded
 * reports only, so no report outside it is marked unseen (the rule of the DATOMS events, Q100).
 * `windowDays` is the API's (`GET /v1/data-issues/unread-count`); without it the answer is no.
 */
export function coversUnread(
  filters: ReportFilters,
  windowDays: number | undefined,
  now: number = Date.now(),
): boolean {
  if (filters.status !== 'open' || windowDays === undefined) return false;
  const { window } = toListFilters(filters);
  if (window === undefined)
    return filters.unread || DATA_ISSUE_LIST_DEFAULT_RANGE_DAYS >= windowDays;
  if ('days' in window) return window.days >= windowDays;
  return Date.parse(window.from) <= now - windowDays * DAY_MS && Date.parse(window.to) >= now;
}

/**
 * Whether "mark all" of the API marks this report: open, unread and sent within the unread window (docs/10). Not a
 * resolved one, and not an older one, which a longer period may list too.
 */
export const markAllTakes = (
  item: Pick<DataIssueItem, 'status' | 'read' | 'reportedAt'>,
  windowDays: number,
  now: number = Date.now(),
): boolean => item.status === 'open' && !item.read && inUnreadWindow(item, windowDays, now);

export const inUnreadWindow = (
  item: Pick<DataIssueItem, 'reportedAt'>,
  windowDays: number,
  now: number = Date.now(),
): boolean => Date.parse(item.reportedAt) >= now - windowDays * DAY_MS;

/**
 * Whether the status or "Unread only" filter is why a report, as the API last answered it, is not in the list. Any
 * other absence means that the API no longer gives it.
 */
export const filteredOut = (
  item: Pick<DataIssueItem, 'status' | 'read'>,
  filters: Pick<ReportFilters, 'status' | 'unread'>,
): boolean =>
  (filters.status !== 'all' && item.status !== filters.status) || (filters.unread && item.read);

/** The view the header bell opens when it counts unread reports: the same reports, over the API's own window. */
export const UNREAD_REPORTS_LINK = `${DATA_ISSUES_TAB.to}?${toSearchParams({
  ...NO_FILTERS,
  unread: true,
}).toString()}`;
