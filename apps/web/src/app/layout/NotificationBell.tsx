import { Link } from 'react-router';
import {
  eventsKey,
  useAccessCacheGuard,
  useUnreadDataIssueCount,
  useUnreadEventCount,
} from '../../api/queries';
import { hasPermission, useAccess, type Access } from '../../auth';
import { badgeText, countWords } from '../../components/data/unreadCount';
import { NoteIcon, UNREAD_REPORTS_LINK } from '../../features/data-issues';
import { unreadNotificationsLink } from '../../features/notifications';
import { firstTab, NOTIFICATIONS } from '../navigation';

/** One of the two counts as the API last gave it. A failed or missing one is never 0. */
export type BellCount = { count: number; capped: boolean } | 'loading' | 'failed';

/** "3 unread DATOMS events", or why there is no number. */
function countPart(count: BellCount, one: string, many: string): string {
  if (count === 'loading') return `${many} not counted yet`;
  if (count === 'failed') return `${many} count not available`;
  const only = count.count === 1 && !count.capped;
  return `${countWords(count.count, count.capped)} unread ${only ? one : many}`;
}

/**
 * The bell's accessible name. `null`: the user does not hold that count's key. With the DATOMS events only:
 * "Notifications, 3 unread" ("Notifications" at 0 or when the count is not known). With the reports too, both numbers
 * in words, never one sum: "Notifications, 3 unread DATOMS events, 1 unread data issue report" (Q95).
 */
export function bellLabel(events: BellCount | null, reports: BellCount | null): string {
  if (reports === null) {
    if (events === null || typeof events === 'string') return 'Notifications';
    return badgeText(events.count, events.capped) === null
      ? 'Notifications'
      : `Notifications, ${countWords(events.count, events.capped)} unread`;
  }
  return [
    'Notifications',
    ...(events === null ? [] : [countPart(events, 'DATOMS event', 'DATOMS events')]),
    countPart(reports, 'data issue report', 'data issue reports'),
  ].join(', ');
}

const badgeOf = (count: BellCount | null): string | null =>
  count === null || typeof count === 'string' ? null : badgeText(count.count, count.capped);

const stateOf = (query: {
  isSuccess: boolean;
  isError: boolean;
  data?: { count: number; capped: boolean } | undefined;
}): BellCount =>
  query.isSuccess && query.data ? query.data : query.isError ? 'failed' : 'loading';

function BellIcon() {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      className="size-6"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M6 8a6 6 0 1 1 12 0c0 7 3 9 3 9H3s3-2 3-9" />
      <path d="M10.3 21a1.94 1.94 0 0 0 3.4 0" />
    </svg>
  );
}

/**
 * The bell with two separate counts, each from the API, each asked only with its key, again every 60 s while the tab
 * is visible, and shown exactly as it comes. They are never added (Q88, Q95):
 * - unread DATOMS events (`GET /v1/events/unread-count`, D21-04c), on the bell. Which categories count is the API's
 *   setting (`events.bell_categories`);
 * - unread data issue reports (`GET /v1/data-issues/unread-count`, DI-07), beside it: a neutral badge with the speech
 *   bubble of the reports, and the word "reports" where there is room.
 * A failed request leaves its badge out (a count is never guessed) and, with the reports, the name says so.
 *
 * A link, because it opens the Notifications page: on the unread DATOMS events when there are any counted, over the
 * whole unread window (Q101; the `windowDays` the count came with, Q113; a window over 91 days opens the widest list,
 * 92 days); else on the unread reports when there are any; else on the first tab the user holds.
 */
function BellLink({
  events,
  windowDays,
  reports,
}: {
  events: BellCount | null;
  /** The unread window the events count came with. */
  windowDays?: number | undefined;
  reports: BellCount | null;
}) {
  const home = firstTab(useAccess(), NOTIFICATIONS);
  if (!home) return null;
  const eventsBadge = badgeOf(events);
  const reportsBadge = badgeOf(reports);
  return (
    <Link
      to={
        eventsBadge
          ? unreadNotificationsLink(Date.now(), windowDays)
          : reportsBadge
            ? UNREAD_REPORTS_LINK
            : home.to
      }
      aria-label={bellLabel(events, reports)}
      className="inline-flex h-11 min-w-11 shrink-0 items-center rounded-md text-fg hover:bg-surface"
    >
      <span className="relative inline-flex size-11 shrink-0 items-center justify-center">
        <BellIcon />
        {eventsBadge ? (
          <span
            aria-hidden="true"
            data-badge="events"
            className="absolute top-0.5 right-0 min-w-5 rounded-full border-2 border-bg bg-primary px-1 text-center text-[0.6875rem] leading-4 font-semibold text-primary-fg"
          >
            {eventsBadge}
          </span>
        ) : null}
      </span>
      {reportsBadge ? (
        <span
          aria-hidden="true"
          data-badge="reports"
          className="mr-1 ml-0.5 inline-flex items-center gap-1 rounded-full border border-border-strong px-1.5 text-xs leading-5 font-semibold text-fg"
        >
          <NoteIcon className="size-3.5" />
          {reportsBadge}
          <span className="hidden font-medium lg:inline">
            {reportsBadge === '1' ? 'report' : 'reports'}
          </span>
        </span>
      ) : null}
    </Link>
  );
}

// One bell per set of keys, so that a count's query exists only while its key is held.
function EventsBell() {
  const events = useUnreadEventCount({ refresh: true });
  return <BellLink events={stateOf(events)} windowDays={events.data?.windowDays} reports={null} />;
}

function ReportsBell() {
  return <BellLink events={null} reports={stateOf(useUnreadDataIssueCount({ refresh: true }))} />;
}

function EventsAndReportsBell() {
  const events = useUnreadEventCount({ refresh: true });
  const reports = useUnreadDataIssueCount({ refresh: true });
  return (
    <BellLink
      events={stateOf(events)}
      windowDays={events.data?.windowDays}
      reports={stateOf(reports)}
    />
  );
}

function SignedInBell({ access }: { access: Access }) {
  const events = hasPermission(access, 'events.read');
  const reports = hasPermission(access, 'data_issue.read');
  // The header is on every page, so this guards the events cache for the whole app.
  useAccessCacheGuard(eventsKey, events, access.scopeKey);
  if (events) return reports ? <EventsAndReportsBell /> : <EventsBell />;
  return reports ? <ReportsBell /> : null;
}

/** Shown with the key of any tab of Notifications; without one there is no bell and no request. */
export function NotificationBell() {
  const access = useAccess();
  return access.status === 'signed-in' ? <SignedInBell access={access} /> : null;
}
