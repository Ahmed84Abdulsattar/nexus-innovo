import type { DeviceCard } from '@nexus/shared';
import type { ReactNode } from 'react';
import { Link, useLocation, useParams, useSearchParams } from 'react-router';
import { describeError } from '../../api/errors';
import { useConfig, useDeviceCard, useProject } from '../../api/queries';
import { hasPermission, useAccess } from '../../auth';
import { ErrorState, LoadingState, NotFound } from '../../components/feedback';
import { Button, PageHeading } from '../../components/ui';
import { Field, Freshness, InfoList, Missing, OrDash, StatusTag } from './components/display';
import { LatestValues } from './components/LatestValues';
import { StatusTimeline } from './components/StatusTimeline';
import { formatDay, formatDubaiFull, formatNumber, formatSeconds } from './format';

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
          Stale after {formatSeconds(card.thresholds.staleAfterSeconds)} without a packet, offline
          after {formatSeconds(card.thresholds.offlineAfterSeconds)}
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
        <Field label="Rated kVA">
          <OrDash value={formatNumber(nameplate.ratedKva)} />
        </Field>
        <Field label="Capacity">
          <OrDash value={nameplate.capacity} />
        </Field>
      </dl>
      <h3 className="mt-3 mb-1 text-xs font-medium tracking-wide text-fg-muted uppercase">
        Nameplate as reported by DATOMS
      </h3>
      <InfoList
        info={nameplate.info}
        truncated={nameplate.infoTruncated}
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
          <Field label="Altitude">{formatNumber(location.altitudeM)} m</Field>
        ) : null}
        {location.headingDeg !== null ? (
          <Field label="Heading">{formatNumber(location.headingDeg)}°</Field>
        ) : null}
        <Field label="Read at">{time(location.observedAt)}</Field>
      </dl>
    </Panel>
  );
}

/**
 * The status timeline panel. Today's timeline comes with the card. Another day is a second request
 * (`?date=`), made only when the URL asks for one; the date picker is offered only with
 * `telemetry.history` (docs/10, Q68). Without it the API answers 403 for any other day, and the
 * panel says so instead of drawing anything.
 */
function TimelinePanel({ card, date }: { card: DeviceCard; date: string | undefined }) {
  const access = useAccess();
  const [, setParams] = useSearchParams();
  const history = hasPermission(access, 'telemetry.history');
  const today = card.timeline.date;
  const otherDay = date !== undefined && date !== today ? date : undefined;
  const dated = useDeviceCard(card.id, otherDay, otherDay !== undefined);

  const setDate = (next: string) =>
    setParams(
      (current) => {
        const params = new URLSearchParams(current);
        if (!DAY.test(next) || next === today) params.delete(DATE_PARAM);
        else params.set(DATE_PARAM, next);
        return params;
      },
      { replace: true },
    );

  let body: ReactNode;
  if (otherDay === undefined) {
    body = <StatusTimeline timeline={card.timeline} now={Date.now()} />;
  } else if (dated.isPending) {
    body = <LoadingState label="Loading the timeline" />;
  } else if (dated.isError) {
    const view = describeError(dated.error);
    body =
      view.kind === 'forbidden' ? (
        <div role="alert" className="rounded-md border border-border bg-surface p-3 text-sm">
          <p className="font-semibold">Earlier days are not available to your role</p>
          <p className="mt-1">
            You can see today's status timeline only. Ask an administrator for telemetry history if
            you need earlier days.
          </p>
          <Button variant="secondary" className="mt-2" onClick={() => setDate(today)}>
            Show today
          </Button>
        </div>
      ) : (
        <ErrorState
          error={dated.error}
          retrying={dated.isFetching}
          onRetry={() => void dated.refetch()}
        />
      );
  } else {
    body = <StatusTimeline timeline={dated.data.timeline} now={Date.now()} />;
  }

  const shownDay = otherDay ?? today;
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

function CardView({ card, date }: { card: DeviceCard; date: string | undefined }) {
  const location = useLocation();
  const from = (location.state as { from?: unknown } | null)?.from;
  const project = card.projectId === null ? null : encodeURIComponent(card.projectId);
  // The equipment table passes its own query string, so "Back" returns to the same filters.
  const query = typeof from === 'string' && from !== '' ? `?${from}` : '';

  return (
    <main className="mx-auto w-full max-w-[110rem] min-w-0 p-4 md:p-6">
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
          project ? (
            <>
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
      <div className="mt-4 grid items-start gap-4 lg:grid-cols-2">
        <StatusPanel card={card} />
        <IdentityPanel card={card} />
        <TimelinePanel card={card} date={date} />
        {card.location ? <LocationPanel location={card.location} /> : null}
        <Panel title="Latest values" className={card.location ? '' : 'lg:col-span-2'}>
          <LatestValues latest={card.latest} assetName={card.name} wide={!card.location} />
        </Panel>
      </div>
    </main>
  );
}

/**
 * The device card (R-23, R-33, S6-07) at `/assets/:assetId`, opened from an equipment row or from
 * the project page's asset panel. One request (`GET /v1/assets/{id}`) serves it: identity and the
 * whole nameplate, the DATOMS status with its details and freshness, every latest value, the
 * position when the API returns one, and today's status timeline. An asset out of scope, retired or
 * unknown answers 404 and shows the not-found page. No recent alerts: DATOMS sends none (ADR 0014).
 */
export function DeviceCardPage() {
  const { assetId = '' } = useParams();
  const [params] = useSearchParams();
  const raw = params.get(DATE_PARAM);
  const date = raw && DAY.test(raw) ? raw : undefined;
  const card = useDeviceCard(assetId);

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
  if (card.isError) {
    if (describeError(card.error).kind === 'not-found') {
      return (
        <NotFound
          title="Asset not found"
          message="This asset does not exist, or it is not available to you."
        />
      );
    }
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
  return <CardView card={card.data} date={date} />;
}
