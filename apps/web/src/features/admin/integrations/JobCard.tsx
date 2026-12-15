import type { JobHealth } from '@nexus/shared';
import { Card, CardTitle, Tag } from '../../../components/ui';
import {
  Dash,
  Row,
  When,
  agoText,
  dubaiText,
  durationText,
  jobLabel,
  secondsText,
  statusTag,
  words,
} from './format';
import {
  CatalogueSyncRows,
  catalogueDetails,
  catalogueWarningHelp,
  sitesOff,
} from './CatalogueSync';
import { EVENTS_OFF_TEXT, EventsSyncRows, eventsDetails, eventsOffCode } from './EventsSync';
import { OffNotice } from './OffNotice';
import { RunHistory } from './RunHistory';

/**
 * R-61 / S3-06: the live poll has not completed (ok or partial) for this long, by the database clock
 * that stamped the response. The same number as the requirement text ("red if no successful poll in 5 min").
 */
export const POLL_STALE_SECONDS = 300;

/** True when the live poll has no completed run, or its newest one is older than POLL_STALE_SECONDS. */
export function pollStopped(job: JobHealth, generatedAt: string): boolean {
  if (job.job !== 'live_poll') return false;
  if (job.lastCompletedAt === null) return true;
  const age = (new Date(generatedAt).getTime() - new Date(job.lastCompletedAt).getTime()) / 1000;
  return !Number.isFinite(age) || age > POLL_STALE_SECONDS;
}

function SinceRow({
  label,
  iso,
  generatedAt,
}: {
  label: string;
  iso: string | null;
  generatedAt: string;
}) {
  const ago = iso ? agoText(iso, generatedAt) : null;
  return (
    <Row label={label}>
      {iso && dubaiText(iso) ? (
        <>
          {ago ? <span className="font-medium">{ago}</span> : null}
          <span className="block text-xs text-fg-muted">
            <When iso={iso} />
          </span>
        </>
      ) : (
        <Dash why="Never recorded" note="no run recorded" />
      )}
    </Row>
  );
}

/** One job: its last run, last success, 24 h counts, lag or progress, warnings and run history. */
export function JobCard({ job, generatedAt }: { job: JobHealth; generatedAt: string }) {
  const label = jobLabel(job.job);
  const last = job.lastRun;
  const tag = last ? statusTag(last.status) : undefined;
  const headingId = `job-${job.job}`;
  // The events job and the catalogue's sites step have an "off" state, only when the last run recorded one.
  const eventsCode = job.job === 'events_sync' ? eventsOffCode(eventsDetails(last)) : null;
  const off =
    job.job === 'catalogue_sync'
      ? sitesOff(catalogueDetails(last))
      : eventsCode && { code: eventsCode, ...EVENTS_OFF_TEXT[eventsCode] };
  return (
    <Card aria-labelledby={headingId} data-job={job.job} className="min-w-0">
      <div className="mb-3 flex flex-wrap items-start justify-between gap-2">
        <CardTitle id={headingId} className="mb-0">
          {label}
        </CardTitle>
        {tag ? (
          <span className="flex items-center gap-2 text-sm">
            <span className="text-fg-muted">Last run</span>
            <Tag label={tag.label} token={tag.token} />
          </span>
        ) : (
          <Tag label="never ran" hollow />
        )}
      </div>

      {off && last ? <OffNotice {...off} run={last} /> : null}

      <dl>
        <Row label="Last run started">
          {last ? <When iso={last.startedAt} /> : <Dash why="No run recorded" />}
          {last ? (
            <span className="block text-xs text-fg-muted">
              {last.finishedAt ? <>took {durationText(last.durationMs) ?? '—'}</> : 'not finished'}
            </span>
          ) : null}
        </Row>
        <SinceRow label="Last success" iso={job.lastSuccessAt} generatedAt={generatedAt} />
        {job.lastCompletedAt !== job.lastSuccessAt ? (
          <SinceRow
            label="Last completed (ok or partial)"
            iso={job.lastCompletedAt}
            generatedAt={generatedAt}
          />
        ) : null}
        <Row label="Last 24 hours">
          {job.runs24h} runs, {job.failed24h} failed, {job.partial24h} partial, {job.skipped24h}{' '}
          skipped
        </Row>

        {job.job === 'live_poll' ? (
          <>
            <Row label="Lag">
              {job.lag && job.lag.lagSeconds !== null ? (
                <>
                  {secondsText(job.lag.lagSeconds)}
                  <span className="block text-xs text-fg-muted">
                    as stored by the run at <When iso={job.lag.measuredAt} />
                  </span>
                </>
              ) : (
                <Dash why="No run has stored a lag" note="no lag stored yet" />
              )}
            </Row>
            <Row label="Oldest packet written">
              {job.lag?.oldestTsWritten ? (
                <When iso={job.lag.oldestTsWritten} />
              ) : (
                <Dash why="Not reported by the last run with a lag" />
              )}
            </Row>
          </>
        ) : null}

        {job.job === 'rollup' ? (
          job.rollup ? (
            <>
              <Row label="Done through">
                <span className="block">
                  5 minutes: <When iso={job.rollup.doneThroughFiveMin} why="Not done yet" />
                </span>
                <span className="block">
                  1 hour: <When iso={job.rollup.doneThroughHour} why="Not done yet" />
                </span>
                <span className="block">
                  1 day: <When iso={job.rollup.doneThroughDay} why="Not done yet" />
                </span>
                <span className="block text-xs text-fg-muted">
                  as of the run at <When iso={job.rollup.measuredAt} />
                </span>
              </Row>
              <Row label="Waiting">
                {job.rollup.pendingLate} late buckets, {job.rollup.retrying} units retrying
                {job.rollup.backlogBuckets === null
                  ? ''
                  : `, backlog ${job.rollup.backlogBuckets} buckets`}
                {job.rollup.budgetReached ? ', time budget reached' : ''}
              </Row>
            </>
          ) : (
            <Row label="Done through">
              <Dash why="No rollup run with details yet" note="no rollup run yet" />
            </Row>
          )
        ) : null}

        {job.job === 'catalogue_sync' ? <CatalogueSyncRows run={last} /> : null}
        {job.job === 'events_sync' ? <EventsSyncRows run={last} /> : null}
      </dl>

      {last?.error ? (
        <div
          role="group"
          aria-label={`${label} last error`}
          className="mt-3 rounded-md border border-l-4 border-border border-l-error bg-surface p-3 text-sm"
        >
          <p className="font-semibold">Last run error (as the worker stored it)</p>
          <p className="mt-1 [overflow-wrap:anywhere]">
            {last.error.message ?? 'No message was stored.'}
          </p>
        </div>
      ) : null}

      <section aria-label={`${label} warnings`} className="mt-3">
        <h3 className="text-sm font-semibold">Warnings, last 24 hours</h3>
        {job.warnings24h.length === 0 ? (
          <p className="mt-1 text-sm text-fg-muted">None recorded.</p>
        ) : (
          <ul className="mt-1 flex flex-col gap-1 text-sm">
            {job.warnings24h.map((w) => {
              const help = job.job === 'catalogue_sync' ? catalogueWarningHelp(w.code) : undefined;
              return (
                <li key={w.code} className="flex flex-wrap items-baseline gap-x-2">
                  <Tag label={words(w.code)} token="status-idle" />
                  <span>
                    in {w.runs} {w.runs === 1 ? 'run' : 'runs'}, last <When iso={w.lastSeenAt} />
                  </span>
                  {help ? <p className="mt-1 mb-2 basis-full text-fg-muted">{help}</p> : null}
                </li>
              );
            })}
          </ul>
        )}
      </section>

      <RunHistory job={job.job} />
    </Card>
  );
}
