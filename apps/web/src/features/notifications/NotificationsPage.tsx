import { PageHeading } from '../../components/ui';

/** Where the events come from and what may be missing (ADR 0015 section 6). Fixed copy. */
export const COMPLETENESS_NOTE =
  'Events as DATOMS records them, read every minute. An event DATOMS records more than a day late may be missing.';

/** The Notifications page (R-40, R-41). The list itself is D21-04d. */
export function NotificationsPage() {
  return (
    <main className="mx-auto w-full max-w-[110rem] min-w-0 p-4 md:p-6">
      <PageHeading eyebrow="Innovo Nexus" title="Notifications" description={COMPLETENESS_NOTE} />
    </main>
  );
}
