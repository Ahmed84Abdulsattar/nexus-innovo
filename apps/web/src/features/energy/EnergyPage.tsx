import type { ProjectDetail } from '@nexus/shared';
import { type ReactNode } from 'react';
import { Link, useParams } from 'react-router';
import { describeError } from '../../api/errors';
import { ENERGY_REFRESH_MS, useEnergySummary, useProject } from '../../api/queries';
import { ErrorState, LoadingState, NotFound } from '../../components/feedback';
import { Button, PageHeading } from '../../components/ui';
import { EnergyRibbon } from './components/EnergyRibbon';
import { EnergyTable } from './table/EnergyTable';

function Shell({ title, children }: { title: string; children: ReactNode }) {
  return (
    <main className="mx-auto w-full max-w-[110rem] min-w-0 p-4 md:p-6">
      <PageHeading eyebrow="Energy" title={title} />
      <div className="mt-6">{children}</div>
    </main>
  );
}

function EnergyView({ project }: { project: ProjectDetail }) {
  const summary = useEnergySummary(project.id, { refetchInterval: ENERGY_REFRESH_MS });
  return (
    <main className="mx-auto flex w-full max-w-[110rem] min-w-0 flex-col gap-6 p-4 md:p-6">
      <PageHeading
        eyebrow="Energy"
        title={project.name}
        description="Energy assets as DATOMS reports them. Nothing is added up across assets."
        actions={
          <Button asChild variant="secondary">
            <Link to={`/projects/${encodeURIComponent(project.id)}`}>Back to project</Link>
          </Button>
        }
      />
      <section aria-labelledby="energy-summary-heading" className="min-w-0">
        <h2 id="energy-summary-heading" className="sr-only">
          Summary
        </h2>
        {summary.isPending ? (
          <LoadingState label="Loading the energy summary" />
        ) : summary.isError ? (
          <ErrorState
            error={summary.error}
            retrying={summary.isFetching}
            onRetry={() => void summary.refetch()}
          />
        ) : (
          <EnergyRibbon summary={summary.data} />
        )}
      </section>
      <section
        aria-labelledby="energy-table-heading"
        className="min-w-0 rounded-lg border border-border bg-surface p-4 md:p-6"
      >
        <h2 id="energy-table-heading" className="mb-4 text-lg font-semibold tracking-tight">
          Energy equipment
        </h2>
        <EnergyTable projectId={project.id} summary={summary.data} />
      </section>
    </main>
  );
}

/**
 * Energy page (S5-06 to S5-08, R-31, R-32): the ribbon of reported counts, the energy equipment table
 * and the per-asset trends, all read from the Nexus API. A project outside the user's scope answers
 * 404 and shows the not-found page.
 */
export function EnergyPage() {
  const { projectId = '' } = useParams();
  const project = useProject(projectId);

  if (project.isPending) {
    return (
      <Shell title="Energy">
        <LoadingState label="Loading project" />
      </Shell>
    );
  }
  if (project.isError) {
    if (describeError(project.error).kind === 'not-found') {
      return (
        <NotFound
          title="Project not found"
          message="This project does not exist, or it is not available to you."
        />
      );
    }
    return (
      <Shell title="Energy">
        <ErrorState
          error={project.error}
          retrying={project.isFetching}
          onRetry={() => void project.refetch()}
        />
      </Shell>
    );
  }
  return <EnergyView key={project.data.id} project={project.data} />;
}
