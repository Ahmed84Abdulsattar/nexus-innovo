import {
  eventsSyncDetailsSchema,
  type EventsSyncDetails,
  type EventsSyncWarning,
  type IntegrationRun,
} from '@nexus/shared';
import { Dash, Row, When, words } from './format';

/**
 * The events-sync card (D21-03g, ADR 0015): what the last run of the DATOMS Customer Events job
 * stored, read from its typed `details` and nothing else. No state is derived here: the "switched
 * off" note appears only when the run itself recorded `events_forbidden` or `events_disabled`.
 */

type OffCode = Extract<EventsSyncWarning['code'], 'events_forbidden' | 'events_disabled'>;

/**
 * Fixed UI wording for the two "off" codes of the worker (docs/sprints/D21-events.md D21-03g). The
 * codes come from the shared schema, so a renamed code fails the type check here.
 */
export const EVENTS_OFF_TEXT: Record<OffCode, { title: string; body: string }> = {
  events_forbidden: {
    title: 'DATOMS events are switched off',
    body: 'The DATOMS key lacks the events permission (events_read). Ask DATOMS to add it (Q77). The worker tries one call again every events.forbidden_retry_minutes.',
  },
  events_disabled: {
    title: 'DATOMS events are turned off',
    body: 'Turned off by the setting events.enabled. Outside production the worker also reads events only when it was started with DATOMS_EVENTS_NONPROD=true.',
  },
};

const OFF_CODES = Object.keys(EVENTS_OFF_TEXT) as OffCode[];
const isOffCode = (code: string): code is OffCode => (OFF_CODES as string[]).includes(code);

/** The typed details of an events run, or null when the API sent none it could check. */
export function eventsDetails(run: IntegrationRun | null): EventsSyncDetails | null {
  if (!run || run.detailsState !== 'ok' || run.details === null) return null;
  const parsed = eventsSyncDetailsSchema.safeParse(run.details);
  return parsed.success ? parsed.data : null;
}

/** The "off" code the last run recorded (its warnings, else its `state`), or null. */
export function eventsOffCode(details: EventsSyncDetails | null): OffCode | null {
  if (!details) return null;
  const fromWarnings = details.warnings.find((w) => isOffCode(w.code));
  if (fromWarnings && isOffCode(fromWarnings.code)) return fromWarnings.code;
  if (details.state === 'forbidden') return 'events_forbidden';
  if (details.state === 'disabled') return 'events_disabled';
  return null;
}

/** The plain-words note for a switched-off events job, with the time the run recorded it. */
export function EventsOffNotice({ code, run }: { code: OffCode; run: IntegrationRun }) {
  const text = EVENTS_OFF_TEXT[code];
  return (
    <div
      role="group"
      aria-label={text.title}
      data-code={code}
      className="mb-3 rounded-md border border-l-4 border-border border-l-status-off bg-surface p-3 text-sm"
    >
      <p className="font-semibold">{text.title}</p>
      <p className="mt-1 [overflow-wrap:anywhere]">{text.body}</p>
      <p className="mt-1 text-xs text-fg-muted">
        Recorded as <code>{code}</code> by the run at <When iso={run.startedAt} />.
      </p>
    </div>
  );
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

function windowText(w: EventsSyncDetails['windows'][number]) {
  return (
    <>
      {words(w.kind)}: <When iso={w.from} /> to <When iso={w.to} />, {plural(w.pages, 'page')},{' '}
      {w.complete ? 'complete' : 'not complete'}
    </>
  );
}

function warningText(w: EventsSyncWarning): string {
  return 'count' in w ? `${words(w.code)} (${w.count})` : words(w.code);
}

const DETAILS_MISSING: Record<IntegrationRun['detailsState'], string> = {
  ok: 'details not readable',
  none: 'no details stored',
  unreadable: 'details not readable',
  too_large: 'details too large to show',
};

/** The events rows of the card: read-through mark, the windows, counts and warnings of the last run. */
export function EventsSyncRows({ run }: { run: IntegrationRun | null }) {
  if (!run) {
    return (
      <Row label="Events read through">
        <Dash why="No events run recorded" note="no run recorded" />
      </Row>
    );
  }
  const details = eventsDetails(run);
  if (!details) {
    return (
      <Row label="Events, last run">
        <Dash why="The last run has no readable details" note={DETAILS_MISSING[run.detailsState]} />
      </Row>
    );
  }
  return (
    <>
      <Row label="Events read through">
        {details.readThrough ? (
          <>
            <When iso={details.readThrough} />
            <span className="block text-xs text-fg-muted">
              as stored by the run at <When iso={run.startedAt} />
            </span>
          </>
        ) : (
          <Dash why="No window has been read completely" note="no window read completely yet" />
        )}
      </Row>
      <Row label="Windows, last run">
        {details.windows.length === 0 ? (
          'None read'
        ) : (
          <ul className="flex flex-col gap-0.5">
            {details.windows.map((w, i) => (
              <li key={`${w.kind}-${w.from}-${i}`}>{windowText(w)}</li>
            ))}
          </ul>
        )}
      </Row>
      <Row label="Events, last run">
        {details.received} received, {details.inserted} new, {details.alreadyStored} already stored,{' '}
        {details.linked} linked, {details.unresolved} unresolved
        <span className="block text-xs text-fg-muted">
          {plural(details.calls, 'DATOMS call')}, {details.mode} mode
        </span>
      </Row>
      <Row label="Warnings, last run">
        {details.warnings.length === 0
          ? 'None recorded'
          : details.warnings.map(warningText).join(', ')}
      </Row>
    </>
  );
}
