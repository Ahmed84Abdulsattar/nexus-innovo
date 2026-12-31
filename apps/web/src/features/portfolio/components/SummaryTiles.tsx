import { useState, type ReactNode } from 'react';
import { useProjectsSummary } from '../../../api/queries';
import {
  ErrorState,
  FOCUS_RING,
  isRefreshFailure,
  REFRESH_FOCUS_TARGET,
  RefreshFailedNote,
  showsErrorState,
  Skeleton,
} from '../../../components/feedback';
import { Crossfade, LiveText } from '../../../components/motion';
import { StateTag } from './StateTag';

function Tile({
  title,
  value,
  note,
  children,
  className = '',
}: {
  title: string;
  /** `undefined` while the summary loads: a skeleton, never 0 and never "—" (which means missing data). */
  value?: number | undefined;
  note?: string | undefined;
  children?: ReactNode;
  className?: string;
}) {
  return (
    <section
      aria-label={title}
      className={`min-w-0 rounded-lg border border-border border-t-4 border-t-accent bg-surface-raised p-3 shadow-card ${className}`}
    >
      <h2 className="text-xs font-medium tracking-wide text-fg-muted uppercase">{title}</h2>
      {value !== undefined || children === undefined ? (
        <p className="mt-1 text-2xl font-semibold tracking-tight">
          <Crossfade
            as="span"
            loading={value === undefined}
            skeleton={
              <>
                <Skeleton inline className="h-7 w-12" />
                <span className="sr-only">Loading</span>
              </>
            }
          >
            {value === undefined ? null : <LiveText>{value}</LiveText>}
          </Crossfade>
        </p>
      ) : null}
      {children}
      {note ? <p className="mt-1 text-xs text-fg-muted">{note}</p> : null}
    </section>
  );
}

/**
 * Summary tiles from `GET /v1/projects/summary` (R-13): projects, districts and types over every
 * project the user can see (so they do not change with the search or the filters), and the count by
 * state. Projects with no district or type are counted as "without", never hidden or turned into 0.
 */
export function SummaryTiles({
  stateLabel,
}: {
  stateLabel: (state: string) => string | undefined;
}) {
  // The tiles own the 60 s refresh of the summary (ADR 0017); the filter lists read the same query.
  const summary = useProjectsSummary({ refresh: true });
  const data = summary.data;
  // Phones: one compact row that expands on tap, so the Map/List tabs and the map stay near the top.
  const [expanded, setExpanded] = useState(false);
  // While the summary loads: a skeleton in place of the number (audit item 8: "—" means missing data only).
  const count = (value: number | undefined) =>
    value === undefined ? (
      <>
        <Skeleton inline className="w-6" />
        <span className="sr-only">Loading</span>
      </>
    ) : (
      String(value)
    );

  // A failed first load or a 403/404 shows the error; a failed refresh keeps the tiles with a note.
  if (showsErrorState(summary)) {
    return (
      <ErrorState
        error={summary.error}
        retrying={summary.isFetching}
        onRetry={() => void summary.refetch()}
      />
    );
  }
  return (
    // Focus lands here when "Try again" of a failed summary refresh succeeds.
    <div {...REFRESH_FOCUS_TARGET} className={`rounded-lg ${FOCUS_RING}`}>
      <button
        type="button"
        aria-expanded={expanded}
        aria-controls="portfolio-summary-tiles"
        onClick={() => setExpanded((open) => !open)}
        className="flex min-h-11 w-full items-center justify-between gap-2 rounded-lg border border-border border-t-4 border-t-accent bg-surface-raised px-3 py-2 text-left text-sm shadow-card md:hidden"
      >
        <span>
          <span className="font-semibold">{count(data?.total)}</span> projects
          <span aria-hidden="true"> · </span>
          <span className="font-semibold">{count(data?.byDistrict.length)}</span> districts
          <span aria-hidden="true"> · </span>
          <span className="font-semibold">{count(data?.byType.length)}</span> types
        </span>
        <span className="shrink-0 text-xs font-medium text-fg-muted">
          {expanded ? 'Hide details' : 'Details'}
        </span>
      </button>
      <div
        id="portfolio-summary-tiles"
        aria-label="Portfolio summary"
        aria-busy={summary.isPending}
        role="group"
        className={`mt-2 grid grid-cols-2 gap-2 sm:grid-cols-4 md:mt-0 ${expanded ? '' : 'max-md:hidden'}`}
      >
        <Tile title="Projects" value={data?.total} />
        <Tile
          title="Districts"
          value={data?.byDistrict.length}
          note={data ? `${data.withoutDistrict} without district` : undefined}
        />
        <Tile
          title="Types"
          value={data?.byType.length}
          note={data ? `${data.withoutType} without type` : undefined}
        />
        <Tile title="By state" className="col-span-2 sm:col-span-1">
          <Crossfade
            loading={!data}
            skeleton={
              <div className="mt-2 space-y-2">
                <Skeleton className="h-5 w-3/4" />
                <Skeleton className="h-5 w-1/2" />
                <span className="sr-only">Loading</span>
              </div>
            }
          >
            {!data ? null : data.byState.length === 0 ? (
              <p className="mt-1 text-2xl font-semibold">—</p>
            ) : (
              <ul className="mt-2 flex flex-col gap-1">
                {data.byState.map((entry) => (
                  <li key={entry.state} className="flex items-center justify-between gap-2 text-sm">
                    <StateTag state={entry.state} label={stateLabel(entry.state)} />
                    <span className="font-semibold">
                      <LiveText>{entry.count}</LiveText>
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </Crossfade>
        </Tile>
      </div>
      {isRefreshFailure(summary) ? (
        <RefreshFailedNote query={summary} label="Portfolio summary" className="mt-2" />
      ) : null}
    </div>
  );
}
