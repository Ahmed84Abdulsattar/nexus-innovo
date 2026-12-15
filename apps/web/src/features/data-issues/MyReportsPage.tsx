import type { ReactNode } from 'react';
import { useMyDataIssues, type MyDataIssueItem } from '../../api/queries';
import { Missing } from '../../components/data/Missing';
import {
  EmptyState,
  ErrorState,
  FOCUS_RING,
  isRefreshFailure,
  LOAD_MORE_ITEM,
  LoadingState,
  REFRESH_FOCUS_TARGET,
  RefreshFailedNote,
  showsErrorState,
  useLoadMoreFocus,
} from '../../components/feedback';
import { Button, PageHeading, Tag } from '../../components/ui';
import { formatDubaiFull } from '../../lib/format-dubai';
import { UserText } from './components/UserText';
import { contextLabel, STATUS_LABELS } from './labels';

const when = (iso: string | null) => {
  const text = formatDubaiFull(iso);
  return text === null || iso === null ? (
    <Missing srLabel="Not recorded" />
  ) : (
    <time dateTime={iso}>{text}</time>
  );
};

function Pair({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-xs text-fg-muted">{label}</dt>
      <dd className="text-sm [overflow-wrap:anywhere]">{children}</dd>
    </div>
  );
}

/** One report exactly as stored. Neutral tags only: the status is of the report, never of the data. */
function Report({ item }: { item: MyDataIssueItem }) {
  const resolved = item.status === 'resolved';
  return (
    <article
      aria-label={`Report of ${formatDubaiFull(item.reportedAt) ?? item.reportedAt}`}
      {...LOAD_MORE_ITEM}
      className={`min-w-0 overflow-hidden rounded-lg border border-border bg-surface-raised p-4 shadow-card ${FOCUS_RING}`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm font-medium">Reported {when(item.reportedAt)}</p>
        <Tag label={STATUS_LABELS[item.status]} hollow={!resolved} />
      </div>
      <dl className="mt-3 grid gap-x-4 gap-y-2 sm:grid-cols-2 lg:grid-cols-5">
        <Pair label="Project">
          <bdi>{item.project.name}</bdi>
        </Pair>
        <Pair label="Asset">
          {item.asset ? <bdi>{item.asset.name}</bdi> : <Missing srLabel="None named" />}
        </Pair>
        <Pair label="Parameter">
          {item.parameter ? (
            <bdi>
              {item.parameter.displayName ?? (
                <code className="font-mono text-xs">{item.parameter.key}</code>
              )}
            </bdi>
          ) : (
            <Missing srLabel="None named" />
          )}
        </Pair>
        <Pair label="Time of the data">
          {item.dataFrom ? (
            <>
              {when(item.dataFrom)}
              {item.dataTo ? <> to {when(item.dataTo)}</> : null}
            </>
          ) : (
            <Missing srLabel="None named" />
          )}
        </Pair>
        <Pair label="Sent from">{contextLabel(item.context)}</Pair>
      </dl>
      <p className="mt-3 text-xs text-fg-muted">Your description</p>
      <UserText text={item.description} className="text-sm" />
      {resolved ? (
        <div className="mt-3 border-l-4 border-border pl-3">
          <p className="text-sm font-medium">Resolved {when(item.resolvedAt)}</p>
          <p className="mt-1 text-xs text-fg-muted">Note</p>
          {item.resolutionNote ? (
            <UserText text={item.resolutionNote} className="text-sm" />
          ) : (
            <Missing srLabel="No note" className="text-sm" />
          )}
        </div>
      ) : null}
    </article>
  );
}

/**
 * "My reports" (DI-05; ADR 0016): the caller's own data issue reports, newest first, with their status and the
 * resolution note, from `GET /v1/data-issues/mine`. Opened from the report dialog; there is no nav item. Who resolved
 * a report is never shown (the API does not send it). Read again every 60 s while the tab is visible, so a report
 * resolved meanwhile shows it.
 */
export function MyReportsPage() {
  const list = useMyDataIssues();
  const items = list.data?.pages.flatMap((page) => page.items) ?? [];
  const loadMore = useLoadMoreFocus<HTMLUListElement>(items.length, list.hasNextPage);
  const since = formatDubaiFull(list.data?.pages[0]?.window.from);
  const sinceText = since ? `Reports sent since ${since} (Dubai time).` : undefined;

  let body: ReactNode;
  if (list.isPending) {
    body = <LoadingState label="Loading your reports" />;
  } else if (!list.isFetchNextPageError && showsErrorState(list)) {
    body = (
      <ErrorState
        error={list.error}
        retrying={list.isFetching}
        onRetry={() => void list.refetch()}
      />
    );
  } else {
    body = (
      <>
        {isRefreshFailure(list) && !list.isFetchNextPageError ? (
          <RefreshFailedNote query={list} label="My reports" className="mb-3" />
        ) : null}
        {items.length === 0 ? (
          <EmptyState title="You have not reported any data issues." message={sinceText} />
        ) : (
          <>
            <p className="mb-3 text-sm text-fg-muted" aria-live="polite">
              {items.length === 1 ? '1 report shown' : `${items.length} reports shown`}, newest
              first
              {list.hasNextPage ? '; more are available' : ''}. {sinceText}
            </p>
            <ul
              ref={loadMore.list}
              tabIndex={-1}
              aria-label="Your reports"
              className={`flex flex-col gap-3 ${FOCUS_RING}`}
            >
              {items.map((item) => (
                <li key={item.id} className="min-w-0">
                  <Report item={item} />
                </li>
              ))}
            </ul>
            {list.isFetchNextPageError ? (
              <div className="mt-3">
                <ErrorState error={list.error} />
              </div>
            ) : null}
            {list.hasNextPage ? (
              <div className="mt-3">
                <Button
                  variant="secondary"
                  // aria-disabled, not disabled: a disabled button would drop the keyboard focus.
                  aria-disabled={list.isFetchingNextPage || undefined}
                  className="aria-disabled:cursor-wait aria-disabled:opacity-60"
                  onClick={(event) => {
                    if (list.isFetchingNextPage) return;
                    loadMore.pressed(event.currentTarget);
                    void list.fetchNextPage();
                  }}
                >
                  {list.isFetchingNextPage ? 'Loading more reports…' : 'Load more'}
                </Button>
              </div>
            ) : null}
          </>
        )}
      </>
    );
  }

  return (
    <main className="mx-auto w-full max-w-[110rem] min-w-0 p-4 md:p-6">
      <PageHeading
        eyebrow="Data issues"
        title="My reports"
        description="Notes you sent about data that looked wrong. They go to the admins, leadership and the project's managers. They are not DATOMS events and do not change any data."
      />
      <section
        aria-label="Reports"
        {...REFRESH_FOCUS_TARGET}
        className={`mt-4 rounded-lg ${FOCUS_RING}`}
      >
        {body}
      </section>
    </main>
  );
}
