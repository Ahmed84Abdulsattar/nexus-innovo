import { type ReactNode } from 'react';
import { formatDubai } from '../../lib/format-dubai';
import { InnovoLogo } from '../brand';
import { cn } from '../ui/cn';
import { Spinner } from '../ui/Spinner';
import { useLoadingCue } from './loadingCue';

/*
 * The loading pattern family (docs/11 "Loading"). Each says in words what is loading, and none shows for work
 * shorter than 300 ms: the visual part waits (`cue-delay` or `useLoadingCue`), the words for screen readers do not.
 */

/** A small spinner with words, inline in a line of text or a toolbar. */
export function InlineSpinner({ label, className }: { label: string; className?: string }) {
  return (
    <span
      role="status"
      className={cn('inline-flex items-center gap-2 text-sm text-fg-muted', className)}
    >
      <span className="cue-delay inline-flex">
        <Spinner />
      </span>
      <span>{label}</span>
    </span>
  );
}

function SyncIcon({ className }: { className?: string }) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={cn('size-4 shrink-0', className)}
    >
      <path d="M20 11a8 8 0 0 0-14.3-4.9L4 8" />
      <path d="M4 4v4h4" />
      <path d="M4 13a8 8 0 0 0 14.3 4.9L20 16" />
      <path d="M20 20v-4h-4" />
    </svg>
  );
}

/**
 * "Data updated 14:32" with a sync icon that turns while the background refresh runs (the 60 s poll, ADR 0017).
 * `updatedAt` is when Nexus last read the data (a query's `dataUpdatedAt`), not a reading's own time: that is
 * `Freshness`. Not a live region, so the minute refresh does not talk; `aria-busy` says it is refreshing.
 */
export function SyncIndicator({
  syncing,
  updatedAt,
  label = 'Data updated',
  className,
}: {
  syncing: boolean;
  /** ISO time or epoch milliseconds; nothing (or 0) before the first answer. */
  updatedAt: string | number | null | undefined;
  label?: string;
  className?: string;
}) {
  const iso =
    typeof updatedAt === 'number'
      ? updatedAt > 0
        ? new Date(updatedAt).toISOString()
        : null
      : (updatedAt ?? null);
  const time = formatDubai(iso);
  return (
    <span
      data-syncing={syncing || undefined}
      aria-busy={syncing || undefined}
      className={cn('inline-flex items-center gap-2 text-xs text-fg-muted', className)}
    >
      <SyncIcon className={syncing ? 'spin text-primary' : undefined} />
      {time ? (
        <span>
          {label} {time}
          {syncing ? <span className="sr-only">, updating now</span> : null}
        </span>
      ) : (
        <span>{syncing ? 'Updating…' : label}</span>
      )}
    </span>
  );
}

/**
 * Progress that is known: "Loading energy assets: 3 of 10" over a bar. The bar grows by transform (scaleX), never
 * by width. `value` and `max` are counts the app has, never a guess of time left.
 */
export function ProgressBar({
  value,
  max,
  label,
  className,
}: {
  value: number;
  max: number;
  /** What is loading, in words ("Loading energy assets"). The counts are added after it. */
  label: string;
  className?: string;
}) {
  const safeMax = max > 0 ? max : 1;
  const done = Math.min(Math.max(value, 0), safeMax);
  return (
    <div className={cn('space-y-1.5', className)}>
      <p className="text-sm text-fg-muted">
        {label}: {done} of {max}
      </p>
      <div
        role="progressbar"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={max}
        aria-valuenow={done}
        className="h-1.5 overflow-hidden rounded-full bg-border"
      >
        <div
          className="h-full w-full origin-left rounded-full bg-primary transition-transform duration-240 ease-out-quart"
          style={{ transform: `scaleX(${done / safeMax})` }}
        />
      </div>
    </div>
  );
}

/**
 * An indeterminate bar along the top edge of a box (the map while its layers load). Put it in a positioned
 * container. Shown only while `active`, and only after 300 ms.
 */
export function TopEdgeBar({ active, label }: { active: boolean; label: string }) {
  if (!active) return null;
  return (
    <div
      role="progressbar"
      aria-label={label}
      className="cue-delay pointer-events-none absolute inset-x-0 top-0 z-10 h-0.5 overflow-hidden"
    >
      <div className="progress-indeterminate h-full w-full origin-left bg-primary" />
    </div>
  );
}

/**
 * A chart that is being drawn again (a new range or series): the old chart stays, dimmed, with a spinner and the
 * words over it, so the reader keeps their place and never sees an empty box. `aria-busy` on the chart's box.
 */
export function ChartBusyOverlay({
  busy,
  label,
  children,
  className,
}: {
  busy: boolean;
  label: string;
  children: ReactNode;
  className?: string;
}) {
  return (
    <div className={cn('relative', className)} aria-busy={busy || undefined}>
      {children}
      {busy ? (
        <div className="cue-delay absolute inset-0 z-10 grid place-items-center rounded-md bg-surface/70">
          <InlineSpinner
            label={label}
            className="rounded-md bg-surface-raised px-3 py-2 shadow-pop"
          />
        </div>
      ) : null}
    </div>
  );
}

/**
 * The full screen while sign-in runs: the Innovo logo, a spinner and "Signing you in…". Nothing for the first
 * 300 ms; after 2 s it adds that it is taking longer than usual. It covers the page so nothing can be pressed twice.
 */
export function SigningInScreen({ active }: { active: boolean }) {
  const phase = useLoadingCue(active);
  if (phase === 'hidden') return null;
  return (
    <div
      role="status"
      aria-live="polite"
      data-state="signing-in"
      className="surface-slate fixed inset-0 z-[90] grid place-items-center p-6 motion-safe:animate-fade-in"
    >
      <div className="flex flex-col items-center gap-5 text-center">
        <InnovoLogo className="h-7 w-auto text-fg" />
        <span className="inline-flex items-center gap-3 text-lg font-medium">
          <Spinner className="size-5 text-primary" />
          Signing you in…
        </span>
        {phase === 'slow' ? (
          <p className="max-w-xs text-sm text-fg-muted">
            This is taking longer than usual. Keep this page open.
          </p>
        ) : null}
      </div>
    </div>
  );
}
