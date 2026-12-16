import * as Menu from '@radix-ui/react-dropdown-menu';
import { NavLink, useLocation, useMatch } from 'react-router';
import { useAccess } from '../../auth';
import {
  ADMIN_DESTINATIONS,
  EXPLORER,
  NOTIFICATIONS,
  PORTFOLIO,
  canOpenAdmin,
  firstTab,
  projectDestinations,
  visible,
  type NavDestination,
} from '../navigation';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const linkClass =
  'inline-flex min-h-11 shrink-0 items-center rounded-md px-2 text-sm md:px-3 font-medium whitespace-nowrap text-fg hover:bg-surface aria-[current=page]:font-semibold aria-[current=page]:underline aria-[current=page]:decoration-2 aria-[current=page]:underline-offset-8';

type NavItem = Pick<NavDestination, 'to' | 'label'> & {
  /** Also the current item on the routes below `to` (the tabs of one screen). */
  withTabs?: boolean;
};

function Link({ item }: { item: NavItem }) {
  return (
    <NavLink to={item.to} end={!item.withTabs} className={linkClass}>
      {item.label}
    </NavLink>
  );
}

/**
 * Destinations the signed-in user may open, from their permission keys.
 * Loading: nothing (no admin link can appear before `/v1/me` answers).
 * Signed out: only Portfolio. Phones scroll the row sideways; every target is 44 px high.
 * The current page is marked with `aria-current` and an underline, not by colour alone.
 */
export function MainNav() {
  const access = useAccess();
  const { pathname, state } = useLocation();
  const project = useMatch('/projects/:projectId/*');
  // A device card opened from a project page keeps that project's items (the link puts its id in
  // the router state). Only a UUID is used; anything else in the state is ignored.
  const cardProject =
    pathname.startsWith('/assets/') && typeof state === 'object' && state !== null
      ? (state as { projectId?: unknown }).projectId
      : undefined;
  const projectId =
    project?.params.projectId ??
    (typeof cardProject === 'string' && UUID.test(cardProject) ? cardProject : undefined);
  if (access.status === 'loading') return null;

  const notifications = firstTab(access, NOTIFICATIONS);
  const main: NavItem[] =
    access.status === 'signed-out'
      ? [PORTFOLIO]
      : [
          ...visible(access, [PORTFOLIO]),
          ...(notifications
            ? [{ to: notifications.to, label: NOTIFICATIONS.label, withTabs: true }]
            : []),
          ...visible(access, [EXPLORER]),
        ];
  const projectItems = projectId ? visible(access, projectDestinations(projectId)) : [];
  const admin = visible(access, ADMIN_DESTINATIONS);
  const inAdmin = pathname === '/admin' || pathname.startsWith('/admin/');
  if (main.length + projectItems.length + admin.length === 0) return null;

  return (
    <nav
      aria-label="Main"
      className="scroll-fade-x flex min-h-12 items-center gap-0 overflow-x-auto border-b border-border bg-surface-raised px-2 md:gap-1 md:px-6"
    >
      {main.slice(0, 1).map((item) => (
        <Link key={item.to} item={item} />
      ))}
      {projectItems.map((item) => (
        <Link key={item.to} item={item} />
      ))}
      {main.slice(1).map((item) => (
        <Link key={item.to} item={item} />
      ))}
      {canOpenAdmin(access) && (
        <Menu.Root>
          <Menu.Trigger
            className={`${linkClass} gap-1`}
            aria-current={inAdmin ? 'page' : undefined}
          >
            Admin
            <svg
              aria-hidden="true"
              viewBox="0 0 24 24"
              className="size-4"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
            >
              <path d="m6 9 6 6 6-6" />
            </svg>
          </Menu.Trigger>
          <Menu.Portal>
            <Menu.Content
              align="start"
              sideOffset={4}
              className="z-50 min-w-48 rounded-lg border border-border bg-surface-raised p-1 text-fg shadow-pop"
            >
              {admin.map((item) => (
                <Menu.Item
                  key={item.to}
                  asChild
                  className="flex min-h-11 cursor-default items-center rounded-sm px-3 text-sm outline-none data-[highlighted]:bg-selected"
                >
                  <NavLink to={item.to}>{item.label}</NavLink>
                </Menu.Item>
              ))}
            </Menu.Content>
          </Menu.Portal>
        </Menu.Root>
      )}
    </nav>
  );
}
