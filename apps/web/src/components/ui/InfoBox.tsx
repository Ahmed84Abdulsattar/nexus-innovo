import { type ReactNode } from 'react';
import { ClockIcon } from '../data/ClockIcon';
import { FRESHNESS_LABELS } from '../data/labels';
import { cn } from './cn';

export type InfoBoxProps = {
  title: string;
  /** Freshness text from the API, already formatted (for example "14:32"). `null` = no data yet. */
  updated: string | null;
  /** From the API (`stale: true`). The frontend never works this out. */
  stale?: boolean;
  /** `undefined`/`null` renders "—", never 0. */
  children?: ReactNode;
  className?: string;
};

/** Live-data box. Always shows freshness; stale shows a clock icon, the word "Stale" and muted text. */
export function InfoBox({ title, updated, stale, children, className }: InfoBoxProps) {
  const empty = children === undefined || children === null || children === '';
  return (
    <section
      aria-label={title}
      data-stale={stale ? 'true' : undefined}
      className={cn(
        'rounded-lg border border-border border-t-4 border-t-accent bg-surface-raised p-4 shadow-card',
        stale ? 'text-fg-muted' : 'text-fg',
        className,
      )}
    >
      <h3 className="title-tick text-xs font-medium tracking-wide text-fg-muted uppercase">
        {title}
      </h3>
      <div className="my-2 text-2xl font-semibold tracking-tight">{empty ? '—' : children}</div>
      <p className="flex items-center gap-1 text-xs text-fg-muted">
        {stale && <ClockIcon />}
        {stale && <span className="font-medium">{FRESHNESS_LABELS.stale}.</span>}
        {updated === null ? 'no data yet' : `updated ${updated}`}
      </p>
    </section>
  );
}
