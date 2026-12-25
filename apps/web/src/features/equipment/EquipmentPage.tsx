import { useMemo } from 'react';
import { Link, useParams } from 'react-router';
import { describeError } from '../../api/errors';
import { useEquipmentList, useProject } from '../../api/queries';
import { useLayoutMode } from '../../app/layout';
import {
  EmptyState,
  ErrorState,
  FOCUS_RING,
  isRefreshFailure,
  LoadingState,
  NotFound,
  REFRESH_FOCUS_TARGET,
  RefreshFailedNote,
  showsErrorState,
} from '../../components/feedback';
import { Button, PageHeading } from '../../components/ui';
import { EquipmentCards, EquipmentTable } from './components/EquipmentRows';
import { FilterBar } from './components/FilterBar';
import { hasActiveFilters, useEquipmentFilters } from './filters';
import { isUuid } from './ids';
import { useFilterOptions } from './options';

const projectNotFound = (
  <NotFound
    title="Project not found"
    message="This project does not exist, or it is not available to you."
  />
);

/**
 * The equipment table of one project (R-30, S6-06): every physical asset the API returns, with the
 * nameplate fields, the DATOMS category, the DATOMS status as reported and the freshness labels
 * (docs/10 `GET /projects/{id}/equipment`). Filters and the sort live in the URL; "Load more"
 * follows the API's keyset cursor. A table from `md` up, cards on phones. Rows open the device card.
 * The loaded pages refresh every 60 s while the tab is visible (ADR 0017).
 * No owned/hired column, no idle count, no alert: DATOMS sends none of them (ADR 0014).
 */
export function EquipmentPage() {
  const { projectId } = useParams();
  // Not a UUID: not-found at once, with no request (the API would answer 404 anyway).
  return isUuid(projectId) ? (
    <EquipmentView key={projectId} projectId={projectId} />
  ) : (
    projectNotFound
  );
}

function EquipmentView({ projectId }: { projectId: string }) {
  const project = useProject(projectId);
  const { filters, search, update, clear } = useEquipmentFilters();
  const list = useEquipmentList(projectId, filters, { refresh: true });
  const options = useFilterOptions(projectId);
  const phone = useLayoutMode() === 'mobile';

  const items = useMemo(() => list.data?.pages.flatMap((page) => page.items) ?? [], [list.data]);
  const showSite = items.some((item) => item.siteName !== null);

  const notFound =
    (project.isError && describeError(project.error).kind === 'not-found') ||
    (list.isError && describeError(list.error).kind === 'not-found');
  if (notFound) return projectNotFound;

  const filtered = hasActiveFilters(filters);
  let body;
  if (list.isPending) {
    body = <LoadingState label="Loading equipment" />;
  } else if (list.data === undefined || showsErrorState(list)) {
    // A failed first load, or access ended (403). A failed refresh or "Load more" keeps the rows.
    body = (
      <ErrorState
        error={list.error}
        retrying={list.isFetching}
        onRetry={() => void list.refetch()}
      />
    );
  } else if (items.length === 0) {
    body = filtered ? (
      <EmptyState
        title="No equipment matches"
        message="No asset of this project matches the search and filters."
        action={
          <Button variant="secondary" onClick={clear}>
            Clear filters
          </Button>
        }
      />
    ) : (
      <EmptyState
        title="No equipment yet"
        message="No equipment is assigned to this project yet."
      />
    );
  } else {
    const reportProject = { id: projectId, name: project.data?.name ?? null };
    body = (
      <>
        {phone ? (
          <EquipmentCards
            items={items}
            showSite={showSite}
            search={search}
            project={reportProject}
          />
        ) : (
          <EquipmentTable
            items={items}
            sort={filters.sort}
            onSort={(sort) => update({ sort })}
            showSite={showSite}
            search={search}
            project={reportProject}
          />
        )}
        <div className="mt-3 flex flex-wrap items-center gap-3">
          <p className="text-sm text-fg-muted" aria-live="polite">
            {items.length === 1 ? '1 asset shown' : `${items.length} assets shown`}
            {list.hasNextPage ? ', more available' : ''}
          </p>
          {list.hasNextPage ? (
            <Button
              variant="secondary"
              onClick={() => void list.fetchNextPage()}
              disabled={list.isFetchingNextPage}
            >
              {list.isFetchingNextPage ? 'Loading…' : 'Load more'}
            </Button>
          ) : null}
        </div>
        {list.isFetchNextPageError ? (
          <div className="mt-3">
            <ErrorState
              error={list.error}
              retrying={list.isFetchingNextPage}
              onRetry={() => void list.fetchNextPage()}
            />
          </div>
        ) : null}
      </>
    );
  }

  return (
    <main className="mx-auto w-full max-w-[110rem] min-w-0 p-4 md:p-6">
      <PageHeading
        eyebrow={project.data?.name ?? 'Project'}
        title="Equipment"
        description="Every asset of this project as DATOMS reports it. Status since is when Nexus observed the status change."
        actions={
          <Button asChild variant="secondary">
            <Link to={`/projects/${encodeURIComponent(projectId)}`}>Back to project</Link>
          </Button>
        }
      />
      <section aria-label="Equipment filters" className="mt-4">
        <FilterBar filters={filters} options={options} onChange={update} onClear={clear} />
      </section>
      <div {...REFRESH_FOCUS_TARGET} className={`mt-4 min-w-0 rounded-lg ${FOCUS_RING}`}>
        {isRefreshFailure(list) && !list.isFetchNextPageError ? (
          <RefreshFailedNote query={list} label="Equipment" className="mb-3" />
        ) : null}
        {body}
      </div>
    </main>
  );
}
