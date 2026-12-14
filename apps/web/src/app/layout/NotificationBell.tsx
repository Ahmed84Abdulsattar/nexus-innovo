import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef } from 'react';
import { Link } from 'react-router';
import { eventsKey, useUnreadEventCount } from '../../api/queries';
import { hasPermission, useAccess } from '../../auth';
import { unreadNotificationsLink } from '../../features/notifications';
import { NOTIFICATIONS } from '../navigation';

/** The badge text: none at 0, the count up to 99, "99+" when the API says the count is capped. */
export function badgeText(count: number, capped: boolean): string | null {
  if (count <= 0 && !capped) return null;
  return capped || count > 99 ? '99+' : String(count);
}

/** "Notifications, 3 unread"; "Notifications" at 0 or when the count is not known. */
export function bellLabel(count: number | undefined, capped: boolean): string {
  if (count === undefined || (count <= 0 && !capped)) return 'Notifications';
  return capped || count > 99
    ? 'Notifications, more than 99 unread'
    : `Notifications, ${count} unread`;
}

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
 * The bell with the unread count from `GET /v1/events/unread-count` (D21-04c). Which categories count
 * is the API's setting (`events.bell_categories`); the bell shows the number it gets and nothing else.
 * The count is asked again every 60 s while the tab is visible. A failed request leaves the bell with
 * no badge (a count is never guessed). A link, because it opens the Notifications page: with a count, on the unread
 * events of the whole unread window ("Last 30 days" for the default 30, unread only; Q101, Ahmed 2026-12-08), so every
 * event the badge counts is listed and "Mark all read" is offered; with no count (none, or not known), on the default
 * view. The window is the `windowDays` the count came with (Q113); a window over 91 days opens the widest list, 92 days.
 */
function Bell() {
  const unread = useUnreadEventCount(true);
  const count = unread.isSuccess ? unread.data.count : undefined;
  const capped = unread.isSuccess && unread.data.capped;
  const badge = count === undefined ? null : badgeText(count, capped);
  // The window the badge counted (Q113): the link lists the same days.
  const windowDays = unread.isSuccess ? unread.data.windowDays : undefined;
  return (
    <Link
      to={badge ? unreadNotificationsLink(Date.now(), windowDays) : NOTIFICATIONS.to}
      aria-label={bellLabel(count, capped)}
      className="relative inline-flex size-11 shrink-0 items-center justify-center rounded-md text-fg hover:bg-surface"
    >
      <BellIcon />
      {badge ? (
        <span
          aria-hidden="true"
          className="absolute top-0.5 right-0 min-w-5 rounded-full border-2 border-bg bg-primary px-1 text-center text-[0.6875rem] leading-4 font-semibold text-primary-fg"
        >
          {badge}
        </span>
      ) : null}
    </Link>
  );
}

/**
 * Cached events must not outlive the access that fetched them (docs/11; security review D21-04 L2):
 * - when `events.read` goes, every events query is dropped;
 * - when the project scope of `/v1/me` changes (a project granted or revoked), every events query is
 *   dropped too: unused ones are removed and the ones on screen are reset, so they show nothing old
 *   and ask the API again under the new scope.
 */
function useEventsCacheGuard(allowed: boolean, scopeKey: string | undefined) {
  const client = useQueryClient();
  const previous = useRef(scopeKey);
  useEffect(() => {
    if (!allowed) client.removeQueries({ queryKey: eventsKey });
  }, [allowed, client]);
  useEffect(() => {
    if (previous.current === scopeKey) return;
    previous.current = scopeKey;
    client.removeQueries({ queryKey: eventsKey, type: 'inactive' });
    void client.resetQueries({ queryKey: eventsKey, type: 'active' });
  }, [scopeKey, client]);
}

function SignedInBell({ allowed, scopeKey }: { allowed: boolean; scopeKey: string | undefined }) {
  useEventsCacheGuard(allowed, scopeKey);
  return allowed ? <Bell /> : null;
}

/**
 * Shown only with `events.read` (docs/08 section 3): no bell and no request otherwise. It also guards
 * the events cache for the whole app, because the header is on every page.
 */
export function NotificationBell() {
  const access = useAccess();
  if (access.status !== 'signed-in') return null;
  return <SignedInBell allowed={hasPermission(access, 'events.read')} scopeKey={access.scopeKey} />;
}
