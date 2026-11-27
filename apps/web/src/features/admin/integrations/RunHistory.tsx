import { useId, useMemo, useState } from 'react';
import { SYNC_RUN_STATUSES, type IntegrationRun, type SyncRunJob } from '@nexus/shared';
import {
  RUN_RANGES,
  useIntegrationRuns,
  type RunFilters,
  type RunRange,
} from '../../../api/queries';
import { EmptyState, ErrorState, LoadingState } from '../../../components/feedback';
import { Button, Table, TBody, Td, Th, THead, Tag, Tr } from '../../../components/ui';
import { Dash, When, durationText, jobLabel, secondsText, statusTag, words } from './format';
import { RunDrawer } from './RunDrawer';

const selectClass =
  'block min-h-11 w-full rounded-md border border-border-strong bg-surface-raised px-3 text-sm text-fg';

function RunStatus({ run }: { run: IntegrationRun }) {
  const tag = statusTag(run.status);
  return <Tag label={tag.label} token={tag.token} />;
}

/**
 * The run history of one job: filters (status, time range), a table from `md` up and cards on phones,
 * "Load more", and a drawer with the typed details of a run. Fetched only while it is open.
 */
export function RunHistory({ job }: { job: SyncRunJob }) {
  const [open, setOpen] = useState(false);
  const [filters, setFilters] = useState<RunFilters>({ status: '', range: '7d' });
  const [selected, setSelected] = useState<IntegrationRun | undefined>(undefined);
  const id = useId();
  const query = useIntegrationRuns(job, filters, open);
  const runs = useMemo(() => query.data?.pages.flatMap((p) => p.items) ?? [], [query.data]);
  const label = jobLabel(job);

  return (
    <details
      className="mt-4 rounded-md border border-border"
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary className="flex min-h-11 cursor-pointer items-center px-3 text-sm font-medium">
        Run history: {label.toLowerCase()}
      </summary>
      {open ? (
        <div className="flex flex-col gap-3 border-t border-border p-3">
          <div className="grid gap-3 sm:grid-cols-2">
            <div>
              <label htmlFor={`${id}-status`} className="mb-1 block text-sm font-medium">
                Status
              </label>
              <select
                id={`${id}-status`}
                value={filters.status}
                onChange={(e) =>
                  setFilters((f) => ({ ...f, status: e.target.value as RunFilters['status'] }))
                }
                className={selectClass}
              >
                <option value="">Any status</option>
                {SYNC_RUN_STATUSES.map((s) => (
                  <option key={s} value={s}>
                    {words(s)}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label htmlFor={`${id}-range`} className="mb-1 block text-sm font-medium">
                Time range
              </label>
              <select
                id={`${id}-range`}
                value={filters.range}
                onChange={(e) => setFilters((f) => ({ ...f, range: e.target.value as RunRange }))}
                className={selectClass}
              >
                {RUN_RANGES.map((r) => (
                  <option key={r.value} value={r.value}>
                    {r.label}
                  </option>
                ))}
              </select>
            </div>
          </div>

          {query.isPending ? <LoadingState label={`Loading ${label.toLowerCase()} runs…`} /> : null}
          {query.isError ? (
            <ErrorState
              error={query.error}
              retrying={query.isFetching}
              onRetry={() => void query.refetch()}
            />
          ) : null}
          {query.isSuccess && runs.length === 0 ? (
            <EmptyState
              title="No runs in this range"
              message="Change the status or the time range. Runs older than 90 days are removed."
            />
          ) : null}
          {runs.length > 0 ? (
            <>
              <p className="text-sm text-fg-muted" aria-live="polite">
                {runs.length} {runs.length === 1 ? 'run' : 'runs'} shown
                {query.hasNextPage ? ', more available' : ''}
              </p>
              <div className="hidden md:block">
                <Table label={`${label} runs`}>
                  <THead>
                    <Tr>
                      <Th>Started</Th>
                      <Th>Status</Th>
                      <Th>Duration</Th>
                      <Th>Lag</Th>
                      <Th>Read / written</Th>
                      <Th>
                        <span className="sr-only">Details</span>
                      </Th>
                    </Tr>
                  </THead>
                  <TBody>
                    {runs.map((run) => (
                      <Tr key={run.id}>
                        <Td>
                          <When iso={run.startedAt} />
                        </Td>
                        <Td>
                          <RunStatus run={run} />
                        </Td>
                        <Td>{durationText(run.durationMs) ?? <Dash why="No duration" />}</Td>
                        <Td>
                          {run.lagSeconds === null ? (
                            <Dash why="No lag stored" />
                          ) : (
                            secondsText(run.lagSeconds)
                          )}
                        </Td>
                        <Td>
                          {run.itemsRead} / {run.itemsWritten}
                        </Td>
                        <Td>
                          <Button
                            variant="secondary"
                            aria-label={`Details of run ${run.id}`}
                            onClick={() => setSelected(run)}
                          >
                            Details
                          </Button>
                        </Td>
                      </Tr>
                    ))}
                  </TBody>
                </Table>
              </div>
              <ul aria-label={`${label} runs`} className="flex flex-col gap-2 md:hidden">
                {runs.map((run) => (
                  <li key={run.id}>
                    <button
                      type="button"
                      onClick={() => setSelected(run)}
                      aria-label={`Details of run ${run.id}`}
                      className="flex min-h-14 w-full flex-col gap-1 rounded-lg border border-border bg-surface-raised px-3 py-2 text-left text-sm text-fg shadow-card"
                    >
                      <span className="flex flex-wrap items-center justify-between gap-2">
                        <RunStatus run={run} />
                        <span className="text-xs text-fg-muted">
                          {durationText(run.durationMs) ?? 'no duration'}
                        </span>
                      </span>
                      <When iso={run.startedAt} />
                    </button>
                  </li>
                ))}
              </ul>
              {query.hasNextPage ? (
                <div>
                  <Button
                    variant="secondary"
                    disabled={query.isFetchingNextPage}
                    onClick={() => void query.fetchNextPage()}
                  >
                    {query.isFetchingNextPage ? 'Loading…' : 'Load more runs'}
                  </Button>
                </div>
              ) : null}
            </>
          ) : null}
          <RunDrawer run={selected} onClose={() => setSelected(undefined)} />
        </div>
      ) : null}
    </details>
  );
}
