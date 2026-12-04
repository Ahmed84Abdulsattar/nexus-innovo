import type { ReactNode } from 'react';
import { formatDubai } from '../../lib/format-dubai';
import { cn } from '../ui/cn';
import { FRESHNESS_LABELS } from './labels';

/**
 * A missing value (docs/11 rule 3, hard rule 1): "—", never 0, with "No data yet" for screen readers.
 * When the screen knows when the value was last seen (or the time of the packet that did not carry
 * it), pass `at` and the time follows the dash ("— last seen 14:32", Asia/Dubai).
 */
export function Missing({
  at,
  atLabel = 'last seen',
  srLabel = FRESHNESS_LABELS.noData,
  className,
  children,
}: {
  /** The last time the value was seen, or the time of the packet that did not carry it. */
  at?: string | null;
  /** The words before the time. */
  atLabel?: string;
  /** What screen readers hear for the dash. */
  srLabel?: string;
  className?: string;
  children?: ReactNode;
}) {
  const when = formatDubai(at);
  return (
    <span className={cn('text-fg-muted', className)} data-missing="">
      <span aria-hidden="true">—</span>
      <span className="sr-only">{srLabel}</span>
      {when ? (
        <span className="ml-1 text-xs font-normal">
          {atLabel} <time dateTime={new Date(at as string).toISOString()}>{when}</time>
        </span>
      ) : null}
      {children}
    </span>
  );
}
