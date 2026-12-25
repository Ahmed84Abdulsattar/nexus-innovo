import { Link } from 'react-router';
import { PageLayout } from '../../app/layout';
import { ADMIN_DESTINATIONS, visible } from '../../app/navigation';
import { useAccess } from '../../auth';
import { PageHeading } from '../../components/ui';

/** `/admin` (S3-07b): one entry per admin screen this person may open, from the table the nav uses. */
export function AdminPage() {
  const screens = visible(useAccess(), ADMIN_DESTINATIONS);
  return (
    <PageLayout>
      <PageHeading
        eyebrow="Administration"
        title="Admin"
        description="The admin screens your role can open."
      />
      <ul aria-label="Admin screens" className="mt-6 grid gap-4 md:grid-cols-2">
        {screens.map((item) => (
          <li key={item.to}>
            <Link
              to={item.to}
              className="block h-full rounded-lg border border-border bg-surface-raised p-4 text-fg shadow-card hover:bg-surface md:p-6"
            >
              <span className="block text-lg font-semibold tracking-tight underline underline-offset-4">
                {item.label}
              </span>
              <span className="mt-1 block text-sm text-fg-muted">{item.description}</span>
            </Link>
          </li>
        ))}
      </ul>
    </PageLayout>
  );
}
