import type { ReactNode } from 'react';
import type { EventItem as EventData } from '../../../api/queries';
import { ReadMark } from '../../../components/data/ReadMark';
import { formatEventTime, formatEventTimeExact } from '../time';
import {
  EventMessage,
  EventProject,
  EventSource,
  EventTags,
  EventTime,
  Missing,
  Pair,
  PositionWithheld,
  RuleName,
} from './EventParts';
import { RuleParamsTable } from './RuleParamsTable';

const exact = (iso: string | null) => {
  const text = formatEventTimeExact(iso);
  return text ? <time dateTime={iso ?? undefined}>{text}</time> : <Missing />;
};

/** The identifiers and times behind one event, shown when its details are opened. */
export function EventDetails({ event }: { event: EventData }) {
  return (
    <dl className="divide-y divide-border">
      <Pair label="DATOMS event ID">{event.externalId}</Pair>
      <Pair label="Happened">{exact(event.occurredAt)}</Pair>
      <Pair label="Recorded by DATOMS">{exact(event.recordedAt)}</Pair>
      <Pair label="Stored by Nexus">{exact(event.receivedAt)}</Pair>
      <Pair label="Entity type">{event.entityType ?? <Missing />}</Pair>
      {event.asset ? <Pair label="Asset DATOMS ID">{event.asset.externalId}</Pair> : null}
      <Pair label="Source">{event.sourceSystem}</Pair>
    </dl>
  );
}

/**
 * One event as a card (phones and the recent-events boxes; D21-04d, D21-04e): the time in Dubai,
 * the category and trigger type as received, the asset or site and the project, the rule name and
 * the message, and every rule parameter. `compact` leaves out what the box around it already says
 * (`hideAsset` on a device card) and the read mark's actions.
 */
export function EventItem({
  event,
  compact = false,
  hideAsset = false,
  actions,
  children,
}: {
  event: EventData;
  compact?: boolean;
  hideAsset?: boolean;
  /** Buttons for the full list (mark read, details). */
  actions?: ReactNode;
  /** The details, when open. */
  children?: ReactNode;
}) {
  const heading = event.ruleTemplateName || event.category || 'Event';
  return (
    <article
      aria-label={`${heading}, ${formatEventTime(event.occurredAt) ?? 'time not reported'}`}
      className="min-w-0 rounded-md border border-border bg-surface-raised p-3"
    >
      <div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-1 text-sm">
        <EventTime event={event} />
        <ReadMark read={event.read} />
      </div>
      <div className="mt-2">
        <EventTags event={event} />
      </div>
      <dl className="mt-2">
        {hideAsset ? null : (
          <Pair label={event.asset ? 'Asset' : 'Source'}>
            <EventSource event={event} />
          </Pair>
        )}
        {compact ? null : (
          <Pair label="Project">
            <EventProject event={event} />
          </Pair>
        )}
        <Pair label="Rule">
          <RuleName event={event} />
        </Pair>
        <Pair label="Message">
          <EventMessage event={event} />
        </Pair>
      </dl>
      {event.positionWithheld ? <PositionWithheld /> : null}
      {event.ruleParams.length > 0 ? (
        <div className="mt-2">
          <RuleParamsTable params={event.ruleParams} label="Rule parameters" list />
        </div>
      ) : null}
      {actions ? <div className="mt-2 flex flex-wrap gap-2">{actions}</div> : null}
      {children ? <div className="mt-2 border-t border-border pt-2">{children}</div> : null}
    </article>
  );
}
