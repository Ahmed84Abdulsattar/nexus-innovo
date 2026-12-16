import type { DeviceCard, DeviceValue } from '@nexus/shared';
import type { ReactNode } from 'react';
import { Link, useLocation, useParams, useSearchParams } from 'react-router';
import { describeError } from '../../api/errors';
import { useConfig, useDeviceCard, useProject } from '../../api/queries';
import { hasPermission, useAccess } from '../../auth';
import { ReportDataIssueButton, shownValuesTime } from '../data-issues';
import { AssetRecentEvents } from '../notifications';
import {
  ErrorState,
  FOCUS_RING,
  isRefreshFailure,
  LoadingState,
  NotFound,
  REFRESH_FOCUS_TARGET,
  RefreshFailedNote,
  showsErrorState,
} from '../../components/feedback';
import { Button, PageHeading } from '../../components/ui';
import { Freshness } from '../../components/data/Freshness';
import { FRESHNESS_LABELS } from '../../components/data/labels';
import { Missing } from '../../components/data/Missing';
import { StatusTag } from '../../components/data/StatusTag';
import { Field, InfoList, NameplateLabel, NumberOrDash, OrDash } from './components/display';
import { LatestValues } from './components/LatestValues';
import { StatusTimeline } from './components/StatusTimeline';
import { parseFilters, toSearchParams } from './filters';
import {
  formatDay,
  formatDubaiFull,
  formatSeconds,
  nameplateUnit,
  TYPED_NAMEPLATE_KEYS,
} from './format';
import { isUuid } from './ids';

/** The first day the API accepts for the timeline (docs/10). */
const FIRST_DAY = '2000-01-01';
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const DATE_PARAM = 'date';

function Panel({
  title,
  children,
  className = '',
  note,
}: {
  title: string;
  children: ReactNode;
  className?: string;
  note?: ReactNode;
}) {
  return (
    <section
      aria-label={title}
      className={`min-w-0 rounded-lg border border-border bg-surface-raised p-4 shadow-card ${className}`}
    >
      <div className="mb-2 flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <h2 className="text-lg font-semibold tracking-tight">{title}</h2>
        {note ? <p className="text-xs text-fg-muted">{note}</p> : null}
      </div>
      {children}
    </section>
  );
}

const time = (iso: string | null) => {
  const text = formatDubaiFull(iso);
  return text ? <time dateTime={iso ?? undefined}>{text}</time> : <Missing />;
};

function StatusPanel({ card }: { card: DeviceCard }) {
  const config = useConfig();
  const bucket = card.status.display;
  const bucketLabel =
    config.data?.enums.displayStatuses.find((entry) => entry.key === bucket)?.label ?? bucket;
  return (
    <Panel title="Status">
      <dl className="divide-y divide-border">
        <Field label="DATOMS status">
          <StatusTag sourceValue={card.status.sourceValue} display={bucket} />
        </Field>
        <Field label="Nexus display group">{bucketLabel}</Field>
        <Field label="Status since">
          {time(card.status.since)}
          {card.status.since ? (
            <span className="block text-xs text-fg-muted">observed by Nexus</span>
          ) : null}
        </Field>
        <Field label="Status last read">{time(card.status.observedAt)}</Field>
        <Field label="Last data">
          <Freshness
            lastPacketAt={card.latest.ts}
            stale={card.latest.stale}
            offline={card.latest.offline}
          />
        </Field>
        <Field label="Freshness labels">
          {`"${FRESHNESS_LABELS.stale}" after ${formatSeconds(card.thresholds.staleAfterSeconds)} without a packet, "${FRESHNESS_LABELS.offline}" after ${formatSeconds(card.thresholds.offlineAfterSeconds)}`}
        </Field>
      </dl>
      <h3 className="mt-3 mb-1 text-xs font-medium tracking-wide text-fg-muted uppercase">
        Status details as reported
      </h3>
      <InfoList
        info={card.status.details}
        truncated={card.status.detailsTruncated}
        label="Status details"
        emptyText="DATOMS sent no status details."
      />
    </Panel>
  );
}

function IdentityPanel({ card }: { card: DeviceCard }) {
  const { nameplate } = card;
  return (
    <Panel title="Identity and nameplate">
      <dl className="divide-y divide-border">
        <Field label="DATOMS ID">{card.externalId}</Field>
        <Field label="Type">
          <OrDash value={card.assetTypeName ?? card.assetType} />
        </Field>
        <Field label="Category">
          <OrDash value={card.category} />
        </Field>
        <Field label="DATOMS category">
          <OrDash value={card.categoryName} />
        </Field>
        {card.siteName !== null ? <Field label="DATOMS site">{card.siteName}</Field> : null}
        <Field label="Lifecycle status">
          <OrDash value={card.lifecycleStatus} />
        </Field>
        <Field label="In DATOMS since">{time(card.createdAt)}</Field>
        <Field label="Make">
          <OrDash value={nameplate.make} />
        </Field>
        <Field label="Model">
          <OrDash value={nameplate.model} />
        </Field>
        <Field label="Serial number">
          <OrDash value={nameplate.serialNo} />
        </Field>
        <Field
          label={
            <NameplateLabel
              labels={nameplate.labels}
              keyName={TYPED_NAMEPLATE_KEYS.ratedKva}
              fallback="Rated kVA"
            />
          }
        >
          <NumberOrDash
            value={nameplate.ratedKva}
            unit={nameplateUnit(nameplate, TYPED_NAMEPLATE_KEYS.ratedKva)}
          />
        </Field>
        <Field
          label={
            <NameplateLabel
              labels={nameplate.labels}
              keyName={TYPED_NAMEPLATE_KEYS.capacity}
              fallback="Capacity"
            />
          }
        >
          <OrDash
            value={nameplate.capacity}
            unit={nameplateUnit(nameplate, TYPED_NAMEPLATE_KEYS.capacity)}
          />
        </Field>
      </dl>
      <h3 className="mt-3 mb-1 text-xs font-medium tracking-wide text-fg-muted uppercase">
        Nameplate as reported by DATOMS
      </h3>
      <InfoList
        info={nameplate.info}
        truncated={nameplate.infoTruncated}
        units={nameplate.units}
        labels={nameplate.labels}
        label="Nameplate fields"
        emptyText="DATOMS sent no nameplate fields for this asset."
      />
    </Panel>
  );
}

/** Shown only when the API returns a position (it withholds some categories, Q55). */
function LocationPanel({ location }: { location: NonNullable<DeviceCard['location']> }) {
  return (
    <Panel title="Location">
      <dl className="divide-y divide-border">
        <Field label="Latitude">{location.latitude}</Field>
        <Field label="Longitude">{location.longitude}</Field>
        {location.altitudeM !== null ? (
          <Field label="Altitude">
            <NumberOrDash value={location.altitudeM} unit="m" />
          </Field>
        ) : null}
        {location.headingDeg !== null ? (
          <Field label="Heading">
            <NumberOrDash value={location.headingDeg} unit="°" />
          </Field>
        ) : null}
        <Field label="Read at">{time(location.observedAt)}</Field>
      </dl>
    </Panel>
  );
}

/** Said when another day's timeline is not available: no `telemetry.history`, or the API's 403. */
function EarlierDaysDenied({ onToday }: { onToday: () => void }) {
  return (
    <div role="alert" className="rounded-md border border-border bg-surface p-3 text-sm">
      <p className="font-semibold">Earlier days are not available to your role</p>
      <p className="mt-1">
        You can see today's status timeline only. Ask an administrator for telemetry history if you
        need earlier days.
      </p>
      <Button variant="secondary" className="mt-2" onClick={onToday}>
        Show today
      </Button>
    </div>
  );
}

/**
 * The status timeline panel. Today's timeline comes with the card. Another day is a second request
 * (`?date=`), made only when the URL asks for one AND the user holds `telemetry.history` (docs/10,
 * Q68); the date picker is offered only then. Without the key no request is made and the panel says
 * so; cached data of another day is never drawn without it. The API's own 403 (a key revoked since
 * `/v1/me` was read) shows the same notice. Today's timeline refreshes with the card; another day is
 * read once.
 */
function TimelinePanel({
  card,
  readAt,
  date,
}: {
  card: DeviceCard;
  /** When the card was last read: a status still in force is drawn up to then, never beyond it. */
  readAt: number;
  date: string | undefined;
}) {
  const access = useAccess();
  const [, setParams] = useSearchParams();
  // The router state (the table's filters, the project for the nav) survives a change of day.
  const { state: routerState } = useLocation();
  const history = hasPermission(access, 'telemetry.history');
  const today = card.timeline.date;
  const otherDay = history && date !== undefined && date !== today ? date : undefined;
  const deniedDay = !history && date !== undefined && date !== today;
  const dated = useDeviceCard(card.id, otherDay, { enabled: otherDay !== undefined });

  const setDate = (next: string) =>
    setParams(
      (current) => {
        const params = new URLSearchParams(current);
        if (!DAY.test(next) || next === today) params.delete(DATE_PARAM);
        else params.set(DATE_PARAM, next);
        return params;
      },
      { replace: true, state: routerState },
    );

  let body: ReactNode;
  if (deniedDay) {
    body = <EarlierDaysDenied onToday={() => setDate(today)} />;
  } else if (otherDay === undefined) {
    body = <StatusTimeline timeline={card.timeline} now={readAt} />;
  } else if (dated.isPending) {
    body = <LoadingState label="Loading the timeline" />;
  } else if (dated.isError) {
    body =
      describeError(dated.error).kind === 'forbidden' ? (
        <EarlierDaysDenied onToday={() => setDate(today)} />
      ) : (
        <ErrorState
          error={dated.error}
          retrying={dated.isFetching}
          onRetry={() => void dated.refetch()}
        />
      );
  } else {
    body = <StatusTimeline timeline={dated.data.timeline} now={dated.dataUpdatedAt} />;
  }

  // The heading names the day the URL asks for, also when it is denied, so the notice reads right.
  const shownDay = otherDay ?? (deniedDay && date !== undefined ? date : today);
  return (
    <Panel
      title="Status timeline"
      className="lg:col-span-2"
      note={<>DATOMS status changes observed by Nexus · Asia/Dubai</>}
    >
      <div className="mb-3 flex flex-wrap items-end gap-3">
        <p className="text-sm font-medium">{formatDay(shownDay)}</p>
        {history ? (
          <>
            <label className="text-xs font-medium text-fg-muted">
              Day
              <input
                type="date"
                min={FIRST_DAY}
                max={today}
                value={shownDay}
                onChange={(event) => setDate(event.target.value)}
                className="mt-1 block min-h-11 rounded-md border border-border-strong bg-surface-raised px-2 text-sm text-fg"
              />
            </label>
            {shownDay !== today ? (
              <Button variant="secondary" onClick={() => setDate(today)}>
                Today
              </Button>
            ) : null}
          </>
        ) : null}
      </div>
      {body}
    </Panel>
  );
}

/** The project's name, read from `GET /projects/{id}` (usually cached by the project page). */
function ProjectName({ projectId }: { projectId: string }) {
  const project = useProject(projectId);
  return <>{project.data?.name ?? 'Project'}</>;
}

/**
 * "Report a data issue" for the card (the time of the values shown, Q151) or for one value (that value's own time). Only for an
 * asset in a project: a report is always about a project.
 */
function ReportFromCard({
  card,
  projectId,
  entry,
}: {
  card: DeviceCard;
  projectId: string;
  entry?: DeviceValue;
}) {
  const project = useProject(projectId);
  const target = {
    context: 'device_card' as const,
    project: { id: projectId, name: project.data?.name ?? null },
    asset: { id: card.id, name: card.name },
  };
  if (!entry) {
    return (
      <ReportDataIssueButton
        variant="secondary"
        about={card.name}
        target={{ ...target, dataFrom: shownValuesTime(card.latest) }}
      />
    );
  }
  return (
    <ReportDataIssueButton
      label="icon"
      about={entry.displayName ?? entry.key}
      target={{
        ...target,
        parameter: { key: entry.key, displayName: entry.displayName },
        dataFrom: entry.ts,
        shown: {
          value: entry.value,
          unit: entry.unit,
          displayFormat: entry.displayFormat,
          at: entry.ts,
        },
      }}
    />
  );
}

function CardView({
  card,
  readAt,
  date,
  refreshNote,
}: {
  card: DeviceCard;
  readAt: number;
  date: string | undefined;
  /** The "could not refresh" note, if the card's last refresh failed. */
  refreshNote: ReactNode;
}) {
  const location = useLocation();
  // D21-04e: DATOMS events only with events.read; without it no panel and no request.
  const canReadEvents = hasPermission(useAccess(), 'events.read');
  const from = (location.state as { from?: unknown } | null)?.from;
  const project = card.projectId === null ? null : encodeURIComponent(card.projectId);
  // The equipment table passes its own query string, so "Back" returns to the same filters. It is
  // history state anyone can set, so it is parsed again and only the known filter keys survive.
  const kept =
    typeof from === 'string'
      ? toSearchParams(parseFilters(new URLSearchParams(from))).toString()
      : '';
  const query = kept === '' ? '' : `?${kept}`;

  return (
    <main className="mx-auto w-full max-w-[110rem] min-w-0 p-4 md:p-6">
      <div {...REFRESH_FOCUS_TARGET} className={`rounded-lg ${FOCUS_RING}`}>
        <PageHeading
          eyebrow="Device card"
          title={card.name}
          description={
            <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
              <StatusTag sourceValue={card.status.sourceValue} display={card.status.display} />
              <span>
                <OrDash value={card.assetTypeName ?? card.assetType} />
              </span>
              <span>
                {card.projectId === null ? (
                  'Not assigned to a project'
                ) : (
                  <ProjectName projectId={card.projectId} />
                )}
              </span>
            </span>
          }
          actions={
            project && card.projectId !== null ? (
              <>
                <ReportFromCard card={card} projectId={card.projectId} />
                <Button asChild variant="secondary">
                  <Link to={`/projects/${project}/equipment${query}`}>Back to equipment</Link>
                </Button>
                <Button asChild variant="secondary">
                  <Link to={`/projects/${project}?asset=${encodeURIComponent(card.id)}`}>
                    Show on project page
                  </Link>
                </Button>
              </>
            ) : undefined
          }
        />
        {refreshNote}
      </div>
      <div className="mt-4 grid items-start gap-4 lg:grid-cols-2">
        <StatusPanel card={card} />
        <IdentityPanel card={card} />
        <TimelinePanel card={card} readAt={readAt} date={date} />
        {card.location ? <LocationPanel location={card.location} /> : null}
        <Panel title="Latest values" className={card.location ? '' : 'lg:col-span-2'}>
          <LatestValues
            latest={card.latest}
            assetName={card.name}
            wide={!card.location}
            action={(entry) =>
              card.projectId === null ? null : (
                <ReportFromCard card={card} projectId={card.projectId} entry={entry} />
              )
            }
          />
        </Panel>
        {canReadEvents ? (
          <Panel title="Recent DATOMS events" className="lg:col-span-2">
            <AssetRecentEvents assetId={card.id} limit={10} />
          </Panel>
        ) : null}
      </div>
    </main>
  );
}

/**
 * The device card (R-23, R-33, S6-07) at `/assets/:assetId`, opened from an equipment row or from
 * the project page's asset panel. One request (`GET /v1/assets/{id}`), made again every 60 s while the
 * tab is visible (ADR 0017), serves it: identity and the
 * whole nameplate, the DATOMS status with its details and freshness, every latest value, the
 * position when the API returns one, and today's status timeline. An asset out of scope, retired or
 * unknown answers 404 and shows the not-found page. With `events.read` a "Recent DATOMS events" panel
 * lists the asset's newest events as reported (ADR 0015, D21-04e).
 */
const assetNotFound = (
  <NotFound
    title="Asset not found"
    message="This asset does not exist, or it is not available to you."
  />
);

export function DeviceCardPage() {
  const { assetId } = useParams();
  // Not a UUID: not-found at once, with no request (the API would answer 404 anyway).
  return isUuid(assetId) ? <DeviceCardLoader key={assetId} assetId={assetId} /> : assetNotFound;
}

function DeviceCardLoader({ assetId }: { assetId: string }) {
  const [params] = useSearchParams();
  const raw = params.get(DATE_PARAM);
  const date = raw && DAY.test(raw) ? raw : undefined;
  const card = useDeviceCard(assetId, undefined, { refresh: true });

  if (card.isPending) {
    return (
      <main className="mx-auto w-full max-w-[110rem] p-4 md:p-6">
        <PageHeading eyebrow="Device card" title="Asset" />
        <div className="mt-6">
          <LoadingState label="Loading the device card" />
        </div>
      </main>
    );
  }
  // A failed first load, or access ended (403/404). A failed refresh keeps the card (below).
  if (card.data === undefined || showsErrorState(card)) {
    if (describeError(card.error).kind === 'not-found') return assetNotFound;
    return (
      <main className="mx-auto w-full max-w-[110rem] p-4 md:p-6">
        <PageHeading eyebrow="Device card" title="Asset" />
        <div className="mt-6">
          <ErrorState
            error={card.error}
            retrying={card.isFetching}
            onRetry={() => void card.refetch()}
          />
        </div>
      </main>
    );
  }
  return (
    <CardView
      card={card.data}
      readAt={card.dataUpdatedAt}
      date={date}
      refreshNote={
        isRefreshFailure(card) ? (
          <RefreshFailedNote query={card} label="Device card" className="mt-3" />
        ) : null
      }
    />
  );
}
