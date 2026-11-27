import type { IntegrationRun } from '@nexus/shared';
import { SidePanel, Tag } from '../../../components/ui';
import {
  Dash,
  Row,
  When,
  dubaiText,
  durationText,
  jobLabel,
  secondsText,
  statusTag,
  words,
} from './format';

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;

/** One value of the typed details, as the worker stored it. A time is shown in Dubai; nothing is rounded or renamed. */
function Scalar({ value }: { value: unknown }) {
  if (value === null || value === undefined) return <Dash why="Not reported" />;
  if (typeof value === 'string' && ISO.test(value)) return <When iso={value} />;
  if (typeof value === 'boolean') return <>{value ? 'yes' : 'no'}</>;
  return <>{String(value)}</>;
}

/** The typed details as a nested list: keys become words, values are shown exactly as stored. */
function Details({ value, label }: { value: unknown; label: string }) {
  if (Array.isArray(value)) {
    if (value.length === 0) return <p className="text-sm text-fg-muted">None.</p>;
    return (
      <ul aria-label={label} className="flex flex-col gap-1">
        {value.map((item, index) => (
          <li key={index} className="rounded-md border border-border p-2">
            {typeof item === 'object' && item !== null ? (
              <Details value={item} label={`${label} ${index + 1}`} />
            ) : (
              <Scalar value={item} />
            )}
          </li>
        ))}
      </ul>
    );
  }
  if (typeof value === 'object' && value !== null) {
    return (
      <dl aria-label={label}>
        {Object.entries(value).map(([key, inner]) => (
          <Row key={key} label={words(key)}>
            {typeof inner === 'object' && inner !== null ? (
              <Details value={inner} label={words(key)} />
            ) : (
              <Scalar value={inner} />
            )}
          </Row>
        ))}
      </dl>
    );
  }
  return <Scalar value={value} />;
}

const DETAILS_NOTE: Record<IntegrationRun['detailsState'], string> = {
  ok: '',
  none: 'This run has no typed details (older runs, or a run that failed before it counted anything).',
  unreadable: 'The stored details do not match the expected shape, so they are not shown.',
  too_large: 'The stored details are too large to show.',
};

/** One run in full: the stored columns, the sanitised error, and the typed details. */
export function RunDrawer({
  run,
  onClose,
}: {
  run: IntegrationRun | undefined;
  onClose: () => void;
}) {
  const tag = run ? statusTag(run.status) : undefined;
  return (
    <SidePanel
      open={run !== undefined}
      onOpenChange={(open) => (open ? undefined : onClose())}
      title={run ? `${jobLabel(run.job)} run ${run.id}` : 'Run'}
      description="One run as Nexus stored it."
    >
      {run && tag ? (
        <div className="flex flex-col gap-3">
          <dl>
            <Row label="Status">
              <Tag label={tag.label} token={tag.token} />
            </Row>
            <Row label="Started">
              <When iso={run.startedAt} />
            </Row>
            <Row label="Finished">
              {run.finishedAt ? (
                <When iso={run.finishedAt} />
              ) : (
                <Dash why="Not finished" note="not finished" />
              )}
            </Row>
            <Row label="Duration">{durationText(run.durationMs) ?? <Dash why="No duration" />}</Row>
            <Row label="Items read">{run.itemsRead}</Row>
            <Row label="Items written">{run.itemsWritten}</Row>
            <Row label="API calls">{run.apiCalls}</Row>
            <Row label="Credits used">{run.creditsUsed}</Row>
            <Row label="Lag">
              {run.lagSeconds === null ? <Dash why="No lag stored" /> : secondsText(run.lagSeconds)}
            </Row>
          </dl>
          {run.error ? (
            <div
              role="group"
              aria-label="Error"
              className="rounded-md border border-l-4 border-border border-l-error bg-surface p-3 text-sm"
            >
              <p className="font-semibold">Error stored by the worker</p>
              <p className="mt-1 [overflow-wrap:anywhere]">
                {run.error.message ?? 'No message was stored.'}
              </p>
            </div>
          ) : null}
          <section aria-label="Typed details">
            <h3 className="mb-1 text-sm font-semibold">Details</h3>
            {run.detailsState === 'ok' ? (
              <Details value={run.details} label="Details" />
            ) : (
              <p className="text-sm text-fg-muted">{DETAILS_NOTE[run.detailsState]}</p>
            )}
          </section>
          {dubaiText(run.startedAt) === null ? null : (
            <p className="text-xs text-fg-muted">Times are Asia/Dubai.</p>
          )}
        </div>
      ) : null}
    </SidePanel>
  );
}
