import type { UseInfiniteQueryResult } from '@tanstack/react-query';
import {
  EmptyState,
  ErrorState,
  isRefreshFailure,
  LoadingState,
  RefreshFailedNote,
  showsErrorState,
} from '../../../components/feedback';
import { Button } from '../../../components/ui';
import { ProjectRow, type ProjectItem } from './ProjectRow';

type ListQuery = Pick<
  UseInfiniteQueryResult<unknown, Error>,
  | 'status'
  | 'error'
  | 'refetch'
  | 'isFetching'
  | 'hasNextPage'
  | 'isFetchingNextPage'
  | 'fetchNextPage'
  | 'isError'
  | 'data'
  | 'errorUpdatedAt'
  | 'dataUpdatedAt'
> & { isFetchNextPageError: boolean };

/**
 * The project list of the side panel: loading, error (retry), empty, and the rows. The pages are
 * keyset-paged (`nextCursor`); the page keeps loading them so the map shows every project, and
 * "Load more projects" appears only if loading a further page failed. Two empty states: the caller
 * has no projects at all, or the search and filters match none (with a way back).
 */
export function ProjectList({
  query,
  items,
  onMapCount,
  filtered,
  onClear,
  selectedId,
  onSelect,
  stateLabel,
}: {
  query: ListQuery;
  items: readonly ProjectItem[];
  /** How many of the items have coordinates, i.e. are pins on the map. */
  onMapCount: number;
  /** True when a search or filter is set. */
  filtered: boolean;
  onClear: () => void;
  selectedId: string | undefined;
  onSelect: (id: string) => void;
  stateLabel: (state: string) => string | undefined;
}) {
  if (query.status === 'pending') return <LoadingState label="Loading projects" />;
  // A failure while loading a further page keeps the rows already loaded (handled below), and so
  // does a failed refresh (the note below); a failed first load or a 403/404 shows the error.
  if (query.status === 'error' && !query.isFetchNextPageError && showsErrorState(query)) {
    return (
      <ErrorState
        error={query.error}
        retrying={query.isFetching}
        onRetry={() => void query.refetch()}
      />
    );
  }
  const note =
    isRefreshFailure(query) && !query.isFetchNextPageError ? (
      <RefreshFailedNote query={query} label="Projects" className="mb-2" />
    ) : null;
  if (items.length === 0) {
    const empty = filtered ? (
      <EmptyState
        title="No projects match"
        message="Nothing matches this search and these filters."
        action={
          <Button variant="secondary" onClick={onClear}>
            Clear filters
          </Button>
        }
      />
    ) : (
      <EmptyState
        title="No projects assigned to you"
        message="Projects you can see will appear here."
      />
    );
    return (
      <>
        {note}
        {empty}
      </>
    );
  }
  return (
    <div>
      {note}
      <p className="text-sm text-fg-muted" aria-live="polite">
        {items.length} {items.length === 1 ? 'project' : 'projects'}, {onMapCount} on the map
        {query.hasNextPage && !query.isFetchNextPageError ? ', loading more…' : ''}
      </p>
      <ul
        aria-label="Projects"
        className="mt-2 flex max-h-[55vh] flex-col gap-2 overflow-auto p-1 lg:max-h-[calc(100dvh-30rem)] lg:min-h-48"
      >
        {items.map((project) => (
          <li key={project.id}>
            <ProjectRow
              project={project}
              stateLabel={stateLabel(project.state)}
              selected={project.id === selectedId}
              onSelect={onSelect}
            />
          </li>
        ))}
      </ul>
      {query.hasNextPage && query.isFetchNextPageError ? (
        <div className="mt-2">
          <ErrorState error={query.error} />
          <Button
            variant="secondary"
            className="mt-2"
            disabled={query.isFetchingNextPage}
            onClick={() => void query.fetchNextPage()}
          >
            Load more projects
          </Button>
        </div>
      ) : null}
    </div>
  );
}
