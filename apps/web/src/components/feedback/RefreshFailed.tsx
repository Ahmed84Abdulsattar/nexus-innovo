import { describeError } from '../../api/errors';
import { formatDubai } from '../../lib/format-dubai';
import { cn } from '../ui/cn';
import { Button } from '../ui';

/** True for a 403 or 404: access ended (or the item left the caller's scope), so data must go. */
export function isAccessError(error: unknown): boolean {
  if (!error) return false;
  const kind = describeError(error).kind;
  return kind === 'forbidden' || kind === 'not-found';
}

/** What the refresh rules read from a TanStack Query result. */
export interface RefreshableQuery {
  isError: boolean;
  error: unknown;
  data: unknown;
}

/**
 * A failed background refresh of data already on screen (ADR 0017): any error but 403/404 while the
 * query still holds data. The screen keeps the data, with its own "as of" times, and shows
 * `RefreshFailedNote`; the next good refresh clears it.
 */
export function isRefreshFailure(query: RefreshableQuery): boolean {
  return query.isError && query.data !== undefined && !isAccessError(query.error);
}

/** Show `ErrorState` instead of the data: the first load failed, or access ended (403/404). */
export function showsErrorState(query: RefreshableQuery): boolean {
  return query.isError && !isRefreshFailure(query);
}

const dubaiTime = (ms: number) => (ms > 0 ? formatDubai(new Date(ms).toISOString()) : null);

/**
 * The note under data whose last refresh failed: "Could not refresh at 14:05 (Dubai); showing data
 * as of 14:04." with a retry. Polite (`role="status"`), never an alert: the data on screen is still
 * what the API last returned, and the next refresh tries again by itself. One component, so every
 * box, list and header behaves the same.
 */
export function RefreshFailedNote({
  query,
  className,
}: {
  query: {
    errorUpdatedAt: number;
    dataUpdatedAt: number;
    isFetching: boolean;
    refetch: () => unknown;
  };
  className?: string;
}) {
  const failedAt = dubaiTime(query.errorUpdatedAt);
  const asOf = dubaiTime(query.dataUpdatedAt);
  return (
    <div
      data-state="refresh-failed"
      className={cn(
        'flex flex-wrap items-center gap-x-3 gap-y-1 rounded-md border border-border bg-surface px-3 py-1 text-xs text-fg-muted',
        className,
      )}
    >
      <p role="status" className="min-w-0 flex-1">
        Could not refresh{failedAt ? ` at ${failedAt} (Dubai)` : ''}; showing data as of{' '}
        {asOf ?? 'the last refresh'}.
      </p>
      <Button
        variant="ghost"
        className="px-2 text-xs"
        disabled={query.isFetching}
        onClick={() => void query.refetch()}
      >
        {query.isFetching ? 'Retrying…' : 'Try again'}
      </Button>
    </div>
  );
}
