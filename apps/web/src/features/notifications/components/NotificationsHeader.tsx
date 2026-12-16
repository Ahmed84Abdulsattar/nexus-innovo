import { useLayoutEffect, useRef, type ReactNode } from 'react';
import { Link, useLocation, useNavigationType } from 'react-router';
import { useUnreadDataIssueCount } from '../../../api/queries';
import {
  DATA_ISSUES_TAB,
  NOTIFICATIONS,
  visible,
  type NavDestination,
} from '../../../app/navigation';
import { useAccess } from '../../../auth';
import { badgeText, countWords } from '../../../components/data/unreadCount';
import { PageHeading } from '../../../components/ui';

/** Router state of a tab link: the page it opens gives the keyboard back to the tab. */
const FROM_TAB = { notificationsTab: true };

function TabLink({
  tab,
  badge = null,
  countText,
}: {
  tab: NavDestination;
  badge?: string | null;
  /** The count in words, for screen readers. */
  countText?: string | undefined;
}) {
  const { pathname, state } = useLocation();
  const current = pathname === tab.to;
  const link = useRef<HTMLAnchorElement>(null);
  // Each tab is its own page (its own route and key), so the pressed link went away with the old page. Only after a
  // press (PUSH), not on a reload or "Back", and never when something else has the focus.
  const pressed =
    useNavigationType() === 'PUSH' && (state as typeof FROM_TAB | null)?.notificationsTab === true;
  useLayoutEffect(() => {
    if (current && pressed && (document.activeElement ?? document.body) === document.body)
      link.current?.focus({ preventScroll: true });
  }, [current, pressed]);
  return (
    <Link
      ref={link}
      to={tab.to}
      state={FROM_TAB}
      aria-current={current ? 'page' : undefined}
      aria-label={countText ? `${tab.label}, ${countText}` : undefined}
      className="inline-flex min-h-11 items-center gap-2 border-b-2 border-transparent px-3 text-sm font-medium text-fg-muted transition-colors hover:text-fg focus-visible:-outline-offset-2 aria-[current=page]:border-primary aria-[current=page]:font-semibold aria-[current=page]:text-fg md:px-4"
    >
      {tab.label}
      {badge === null ? null : (
        <span className="min-w-5 rounded-full border border-border-strong bg-surface-raised px-1.5 text-center text-xs leading-5 font-semibold text-fg">
          {badge}
        </span>
      )}
    </Link>
  );
}

/** The reports tab with its own count, as the API gives it: no number at 0, "—" when it could not be read. */
function ReportsTabLink() {
  const unread = useUnreadDataIssueCount({ refresh: true });
  if (unread.isError)
    return <TabLink tab={DATA_ISSUES_TAB} badge="—" countText="unread count not available" />;
  if (!unread.isSuccess) return <TabLink tab={DATA_ISSUES_TAB} />;
  const { count, capped } = unread.data;
  return (
    <TabLink
      tab={DATA_ISSUES_TAB}
      badge={badgeText(count, capped)}
      countText={`${countWords(count, capped)} unread`}
    />
  );
}

/**
 * The top of the Notifications screen: the title, then one tab per list the user may open (DI-06), then what the list
 * holds. DATOMS events and people's reports are two lists with two counts; nothing here adds them.
 */
export function NotificationsHeader({
  description,
  actions,
}: {
  description: string;
  actions: ReactNode;
}) {
  const tabs = visible(useAccess(), NOTIFICATIONS.tabs);
  return (
    <>
      <PageHeading eyebrow="Innovo Nexus" title={NOTIFICATIONS.label} actions={actions} />
      <nav aria-label="Notification lists" className="mt-4 border-b border-border">
        <ul className="flex gap-1 overflow-x-auto">
          {tabs.map((tab) => (
            <li key={tab.to} className="shrink-0">
              {tab === DATA_ISSUES_TAB ? <ReportsTabLink /> : <TabLink tab={tab} />}
            </li>
          ))}
        </ul>
      </nav>
      <p className="mt-3 max-w-prose text-sm text-fg-muted">{description}</p>
    </>
  );
}
