import type { ReactNode } from 'react';
import { useProjectsSummary } from '../../../api/queries';
import { ErrorState } from '../../../components/feedback';
import { StateTag } from './StateTag';

function Tile({
  title,
  value,
  note,
  children,
  className = '',
}: {
  title: string;
  /** `undefined` while unknown: shown as "—", never 0. */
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
          {value === undefined ? (
            <>
              <span aria-hidden="true">—</span>
              <span className="sr-only">No data yet</span>
            </>
          ) : (
            value
          )}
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
  const summary = useProjectsSummary();
  const data = summary.data;

  if (summary.isError) {
    return (
      <ErrorState
        error={summary.error}
        retrying={summary.isFetching}
        onRetry={() => void summary.refetch()}
      />
    );
  }
  return (
    <div
      aria-label="Portfolio summary"
      aria-busy={summary.isPending}
      role="group"
      className="grid grid-cols-2 gap-2 sm:grid-cols-4"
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
        {data ? (
          data.byState.length === 0 ? (
            <p className="mt-1 text-2xl font-semibold">—</p>
          ) : (
            <ul className="mt-2 flex flex-col gap-1">
              {data.byState.map((entry) => (
                <li key={entry.state} className="flex items-center justify-between gap-2 text-sm">
                  <StateTag state={entry.state} label={stateLabel(entry.state)} />
                  <span className="font-semibold">{entry.count}</span>
                </li>
              ))}
            </ul>
          )
        ) : (
          <p className="mt-1 text-2xl font-semibold">
            <span aria-hidden="true">—</span>
            <span className="sr-only">No data yet</span>
          </p>
        )}
      </Tile>
    </div>
  );
}
