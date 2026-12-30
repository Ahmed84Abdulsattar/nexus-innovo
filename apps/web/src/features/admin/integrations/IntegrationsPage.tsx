import { Link } from 'react-router';
import { useQueryClient } from '@tanstack/react-query';
import { PageLayout } from '../../../app/layout';
import { ADMIN_DESTINATIONS, visible } from '../../../app/navigation';
import { useAccess } from '../../../auth';
import { INTEGRATION_REFRESH_MS, integrationKey, useIntegrationHealth } from '../../../api/queries';
import { ErrorState, LoadingState } from '../../../components/feedback';
import { Button, PageHeading } from '../../../components/ui';
import { BudgetPanel } from './BudgetPanel';
import { JobCard, POLL_STALE_SECONDS, pollStopped } from './JobCard';
import { LinkTodoPanel } from './LinkTodoPanel';
import { When, agoText, jobLabel } from './format';

/**
 * Integration health (S3-06, R-61, docs/10 `admin.integrations`): whether data from the source is
 * flowing. Everything is read from Nexus's own API (which reads Nexus's database), refreshed every
 * minute; opening the page, or any number of admins, never changes the source's call volume.
 */
export function IntegrationsPage() {
  const sections = visible(useAccess(), ADMIN_DESTINATIONS);
  const query = useIntegrationHealth();
  const queryClient = useQueryClient();
  const health = query.data;
  const stopped = health ? health.jobs.filter((j) => pollStopped(j, health.generatedAt)) : [];

  return (
    <PageLayout
      listLabel="Admin sections"
      list={
        <ul className="space-y-1">
          {sections.map((item) => (
            <li key={item.to}>
              <Link
                to={item.to}
                aria-current={item.to === '/admin/integrations' ? 'page' : undefined}
                className="flex min-h-11 items-center rounded-md px-3 text-sm font-medium hover:bg-surface aria-[current=page]:bg-selected"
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
        title="Integration health"
        description="Whether data from the source is flowing: the last runs, errors, delay and call budget, as Nexus recorded them."
      />

      <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
        <p className="text-sm text-fg-muted" aria-live="polite">
          {health ? (
            <>
              As of <When iso={health.generatedAt} />. Refreshes every{' '}
              {INTEGRATION_REFRESH_MS / 1000} seconds.
            </>
          ) : (
            'Loading…'
          )}
        </p>
        <Button
          variant="secondary"
          disabled={query.isFetching}
          onClick={() => void queryClient.invalidateQueries({ queryKey: integrationKey })}
        >
          {query.isFetching ? 'Refreshing…' : 'Refresh now'}
        </Button>
      </div>

      {query.isPending ? (
        <div className="mt-4">
          <LoadingState label="Loading integration health…" />
        </div>
      ) : null}
      {query.isError ? (
        <div className="mt-4">
          <ErrorState
            error={query.error}
            retrying={query.isFetching}
            onRetry={() => void query.refetch()}
          />
        </div>
      ) : null}

      {health ? (
        <div className="mt-4 flex flex-col gap-4">
          {stopped.map((job) => (
            <div
              key={job.job}
              role="alert"
              className="rounded-lg border border-l-4 border-border border-l-error bg-surface-raised p-4 shadow-card"
            >
              <p className="font-semibold">
                {jobLabel(job.job)} has not completed in the last {POLL_STALE_SECONDS / 60} minutes
              </p>
              <p className="mt-1 text-sm">
                {job.lastCompletedAt ? (
                  <>
                    The last run that finished (ok or partial) was{' '}
                    {agoText(job.lastCompletedAt, health.generatedAt) ?? 'some time ago'} at{' '}
                    <When iso={job.lastCompletedAt} />. Live values on the site pages may be out of
                    date.
                  </>
                ) : (
                  'No finished run is recorded. Live values may be missing.'
                )}
              </p>
            </div>
          ))}
          <div className="grid gap-4 xl:grid-cols-2">
            {health.jobs.map((job) => (
              <JobCard key={job.job} job={job} generatedAt={health.generatedAt} />
            ))}
          </div>
          <div className="grid gap-4 xl:grid-cols-2">
            {/* null for a source that records no calls (P2-50b, Q676); this page reads DATOMS, which always has it. */}
            {health.budget === null ? null : <BudgetPanel budget={health.budget} />}
            <LinkTodoPanel items={health.linkTodos} />
          </div>
        </div>
      ) : null}
    </PageLayout>
  );
}
