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
 * The attribute that marks where focus goes when "Try again" succeeds and the note goes away: the
 * box, list or header the note belongs to. Put it on that element together with `tabIndex={-1}`
 * (`REFRESH_FOCUS_TARGET` spreads both).
 */
export const REFRESH_FOCUS_ATTRIBUTE = 'data-refresh-focus';
export const REFRESH_FOCUS_TARGET = { [REFRESH_FOCUS_ATTRIBUTE]: '', tabIndex: -1 } as const;

/** The focus ring of such a target (an outline, so nothing moves when it shows). */
export const FOCUS_RING =
  'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring';

/**
 * The note under data whose last refresh failed: "Could not refresh; showing data as of 14:04."
 * (Dubai), then "Last try 14:05", then "Try again". One component, so every box, list and header
 * behaves the same.
 *
 * Accessibility:
 * - Polite (`role="status"`), never an alert: the data on screen is still what the API last
 *   returned, and the next refresh tries again by itself. Only the stable sentence is in the status
 *   element, so a screen reader hears it once per outage (again only when "as of" changes); the time
 *   of the last try is shown next to it, outside the live region.
 * - The button is never `disabled` (a disabled button loses focus): while a request runs it is
 *   `aria-disabled` and clicks are ignored. Its name says which data it retries ("Try again:
 *   Equipment").
 * - Before retrying, focus moves to the note's owner (`REFRESH_FOCUS_TARGET`, no scroll), because a
 *   successful retry removes the note with its button. If the retry fails again, focus goes back to
 *   the button.
 */
export function RefreshFailedNote({
  query,
  label,
  className,
}: {
  query: {
    errorUpdatedAt: number;
    dataUpdatedAt: number;
    isFetching: boolean;
    refetch: () => Promise<{ isError: boolean }>;
  };
  /** What the note is about, for the button's name: "Equipment", "Assets", "Projects", ... */
  label: string;
  className?: string;
}) {
  const failedAt = dubaiTime(query.errorUpdatedAt);
  const asOf = dubaiTime(query.dataUpdatedAt);
  const retry = (button: HTMLButtonElement) => {
    // aria-disabled, not disabled: the button keeps focus, and a click while fetching does nothing.
    if (query.isFetching) return;
    const owner = button.closest<HTMLElement>(`[${REFRESH_FOCUS_ATTRIBUTE}]`);
    if (owner && button === document.activeElement) owner.focus({ preventScroll: true });
    const moved = owner !== null && document.activeElement === owner;
    void query.refetch().then((result) => {
      // Failed again: the note stays, so give focus back to its button (if nothing else took it).
      if (result.isError && moved && document.activeElement === owner && button.isConnected) {
        button.focus({ preventScroll: true });
      }
    });
  };
  return (
    <div
      data-state="refresh-failed"
      className={cn(
        'flex flex-wrap items-center gap-x-3 gap-y-1 rounded-md border border-border bg-surface px-3 py-1 text-xs text-fg-muted',
        className,
      )}
    >
      <p role="status" className="min-w-0 flex-1">
        Could not refresh; showing data as of {asOf ?? 'the last refresh'}
        {asOf ? ' (Dubai)' : ''}.
      </p>
      {failedAt ? <span>Last try {failedAt}</span> : null}
      <Button
        variant="ghost"
        className="px-2 text-xs aria-disabled:cursor-wait aria-disabled:opacity-60"
        aria-disabled={query.isFetching || undefined}
        aria-label={`Try again: ${label}`}
        onClick={(event) => retry(event.currentTarget)}
      >
        Try again
      </Button>
    </div>
  );
}
