import { type ReactNode } from 'react';
import type { IntegrationRun, SyncRunJob, SyncRunStatus } from '@nexus/shared';
import type { TokenName } from '../../../components/ui';

const dubai = new Intl.DateTimeFormat('en-GB', {
  day: '2-digit',
  month: 'short',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false,
  timeZone: 'Asia/Dubai',
});

/** A timestamp in Asia/Dubai, or null when there is none or it is not a date (never a guess). */
export function dubaiText(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const when = new Date(iso);
  return Number.isNaN(when.getTime()) ? null : `${dubai.format(when)} (Dubai)`;
}

/** "—" for a missing value, with a plain-words reason for screen readers and, when given, a visible note. */
export function Dash({ why, note }: { why: string; note?: string }) {
  return (
    <span>
      <span aria-hidden="true">—</span>
      <span className="sr-only">{why}</span>
      {note ? <span className="ml-2 text-xs text-fg-muted">{note}</span> : null}
    </span>
  );
}

/** A Dubai time as an element, or "—". */
export function When({ iso, why = 'No time recorded' }: { iso: string | null; why?: string }) {
  const text = dubaiText(iso);
  if (text === null || iso === null) return <Dash why={why} />;
  return <time dateTime={new Date(iso).toISOString()}>{text}</time>;
}

/** "3 min ago" between two stored instants (`generatedAt` is the database clock, not the browser's). */
export function agoText(iso: string, reference: string): string | null {
  const then = new Date(iso).getTime();
  const now = new Date(reference).getTime();
  if (!Number.isFinite(then) || !Number.isFinite(now)) return null;
  const s = Math.max(0, Math.round((now - then) / 1000));
  if (s < 60) return `${s} s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h} h ${m % 60} min ago`;
  return `${Math.floor(h / 24)} d ago`;
}

/** Seconds as "12 s", "3 min 5 s" or "2 h 10 min". */
export function secondsText(total: number): string {
  if (total < 60) return `${total} s`;
  const m = Math.floor(total / 60);
  if (m < 60) return `${m} min ${total % 60} s`;
  return `${Math.floor(m / 60)} h ${m % 60} min`;
}

export function durationText(ms: number | null): string | null {
  if (ms === null) return null;
  if (ms < 1000) return `${ms} ms`;
  return secondsText(Math.round(ms / 1000));
}

/** Words from a code such as `live_poll` or `oldestTsWritten`. Labels name things; they never decide anything. */
export function words(code: string): string {
  const text = code
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/_/g, ' ')
    .toLowerCase();
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** "1 page", "2 pages". */
export const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** Why a run has no typed details to show, by its `detailsState`. */
export const DETAILS_MISSING: Record<IntegrationRun['detailsState'], string> = {
  ok: 'details not readable',
  none: 'no details stored',
  unreadable: 'details not readable',
  too_large: 'details too large to show',
};

export const jobLabel = (job: SyncRunJob): string => words(job);

/**
 * The stored run status, with the existing status colours (docs/11 tokens). The text is the stored
 * status itself; no extra health state is derived from it.
 */
export function statusTag(status: SyncRunStatus): { label: string; token: TokenName } {
  switch (status) {
    case 'ok':
      return { label: 'ok', token: 'status-running' };
    case 'partial':
      return { label: 'partial', token: 'status-idle' };
    case 'failed':
      return { label: 'failed', token: 'status-maintenance' };
    case 'skipped':
      return { label: 'skipped', token: 'status-off' };
    case 'running':
      return { label: 'running', token: 'status-unknown' };
  }
}

/** A label and its value as one row of a description list. */
export function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid grid-cols-[minmax(0,9rem)_minmax(0,1fr)] gap-x-3 gap-y-0.5 py-1 text-sm sm:grid-cols-[minmax(0,11rem)_minmax(0,1fr)]">
      <dt className="text-fg-muted">{label}</dt>
      <dd className="min-w-0 [overflow-wrap:anywhere]">{children}</dd>
    </div>
  );
}
