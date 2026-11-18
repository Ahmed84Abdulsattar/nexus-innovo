import { Link } from 'react-router';
import { PageLayout } from '../../app/layout';
import { ADMIN_DESTINATIONS, visible } from '../../app/navigation';
import { ComingSoon } from '../../components/feedback';
import { PageHeading } from '../../components/ui';
import { useAccess } from '../../auth';

export function AdminPage() {
  const sections = visible(useAccess(), ADMIN_DESTINATIONS);
  return (
    <PageLayout
      listLabel="Admin sections"
      list={
        <ul className="space-y-1">
          {sections.map((item) => (
            <li key={item.to}>
              <Link
                to={item.to}
                className="flex min-h-11 items-center rounded-md px-3 text-sm font-medium hover:bg-surface"
              >
                {item.label}
              </Link>
            </li>
          ))}
        </ul>
      }
    >
      <PageHeading
        eyebrow="Administration"
        title="Admin"
        description="Admin placeholder. Admin screens arrive in S8."
      />
      <div className="mt-6">
        <ComingSoon title="Admin screens" />
      </div>
    </PageLayout>
  );
}
