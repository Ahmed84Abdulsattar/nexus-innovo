import type { ReactNode } from 'react';
import { Link } from 'react-router';
import type { EventItem } from '../../../api/queries';
import { hasPermission, useAccess } from '../../../auth';
import { formatEventTime, recordedNote } from '../time';

/**
 * The small pieces every event view shares. Everything is text from the API, rendered as React text
 * (never HTML). No colour, severity or state of Nexus's own (ADR 0015 section 6): categories and
 * trigger types are neutral tags with their raw value, whatever DATOMS sends.
 */

export function Missing({ label = 'not reported' }: { label?: string }) {
  return (
    <>
      <span aria-hidden="true">—</span>
      <span className="sr-only">{label}</span>
    </>
  );
}

/** A neutral tag: an outline pill with the value as received. The hidden prefix names the field. */
export function ValueTag({ name, value }: { name: string; value: string | null }) {
  return (
    <span className="inline-flex max-w-full items-center rounded-full border border-border-strong px-2.5 py-0.5 text-xs font-medium [overflow-wrap:anywhere] text-fg">
      <span className="sr-only">{name}: </span>
      {value === null || value === '' ? <Missing /> : value}
    </span>
  );
}

export function EventTags({ event }: { event: EventItem }) {
  return (
    <span className="flex flex-wrap gap-1.5">
      <ValueTag name="Category" value={event.category} />
      <ValueTag name="Trigger" value={event.triggerType} />
    </span>
  );
}

/** Unread is told by text and a dot, never by colour alone. */
export function ReadMark({ read }: { read: boolean }) {
  return read ? (
    <span className="text-xs text-fg-muted">Read</span>
  ) : (
    <span className="inline-flex items-center gap-1.5 text-xs font-semibold">
      <span aria-hidden="true" className="size-2.5 rounded-full border-2 border-fg bg-accent" />
      Unread
    </span>
  );
}

export function EventTime({ event }: { event: EventItem }) {
  const when = formatEventTime(event.occurredAt);
  const recorded = recordedNote(event.occurredAt, event.recordedAt);
  return (
    <span className="flex flex-col">
      {when ? <time dateTime={event.occurredAt}>{when}</time> : <Missing />}
      {recorded ? <span className="text-xs text-fg-muted">{recorded}</span> : null}
    </span>
  );
}

/** Rule names and messages removed for privacy say so (Ahmed 2026-12-04), never a blank. */
export function HiddenForPrivacy() {
  return <span className="text-fg-muted italic">Hidden for privacy</span>;
}

/**
 * The rule name: "Hidden for privacy" only when the API says it was withheld (`ruleNameWithheld`, security review
 * L3), "—" when DATOMS sent none.
 */
export function RuleName({ event }: { event: EventItem }) {
  if (event.ruleTemplateName !== null && event.ruleTemplateName !== '')
    return <>{event.ruleTemplateName}</>;
  return event.ruleTemplateName === null && event.ruleNameWithheld ? (
    <HiddenForPrivacy />
  ) : (
    <Missing />
  );
}

/**
 * The message: "No message" for an empty one, "Hidden for privacy" only when the API says it was withheld
 * (`messageWithheld`), "—" when DATOMS sent none.
 */
export function EventMessage({ event }: { event: EventItem }) {
  if (event.message === '') return <span className="text-fg-muted">No message</span>;
  if (event.message !== null) return <>{event.message}</>;
  return event.messageWithheld ? <HiddenForPrivacy /> : <Missing />;
}

export function PositionWithheld() {
  return <p className="text-xs text-fg-muted">Position details withheld</p>;
}

/**
 * The asset (a link to its device card with `asset.read`) or "Site" for a site event. An event the
 * API links to neither shows its entity type as received.
 */
export function EventSource({ event }: { event: EventItem }) {
  const access = useAccess();
  if (event.asset) {
    const name = event.asset.name;
    return hasPermission(access, 'asset.read') ? (
      <Link
        to={`/assets/${encodeURIComponent(event.asset.id)}`}
        state={event.project ? { projectId: event.project.id } : undefined}
        className="inline-flex min-h-11 items-center font-medium [overflow-wrap:anywhere] underline underline-offset-2"
      >
        {name}
      </Link>
    ) : (
      <span className="font-medium [overflow-wrap:anywhere]">{name}</span>
    );
  }
  if (event.entityType === 'site') return <span className="font-medium">Site</span>;
  return event.entityType ? <span>{event.entityType}</span> : <Missing />;
}

export function EventProject({ event }: { event: EventItem }) {
  return event.project ? (
    <span className="[overflow-wrap:anywhere]">{event.project.name}</span>
  ) : (
    <span className="text-fg-muted">Not assigned to a project</span>
  );
}

/** A label and value pair for the card views. */
export function Pair({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid grid-cols-[6.5rem_minmax(0,1fr)] items-baseline gap-x-3 py-1 text-sm">
      <dt className="text-fg-muted">{label}</dt>
      <dd className="min-w-0 [overflow-wrap:anywhere]">{children}</dd>
    </div>
  );
}
