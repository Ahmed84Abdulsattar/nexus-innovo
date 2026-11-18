import { PageLayout } from '../../app/layout';
import { ComingSoon } from '../../components/feedback';
import { PageHeading } from '../../components/ui';

/** Placeholder for a screen a later task builds. The route exists so the guard and the nav are real. */
export function ComingLaterPage({ title, eyebrow }: { title: string; eyebrow: string }) {
  return (
    <PageLayout>
      <PageHeading
        eyebrow={eyebrow}
        title={title}
        description="This screen arrives in a later task."
      />
      <div className="mt-6">
        <ComingSoon title={title} />
      </div>
    </PageLayout>
  );
}
