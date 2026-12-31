import type { EquipmentSummary, FreshnessCounts } from '@nexus/shared';
import type { ReactNode } from 'react';
import {
  ErrorState,
  isRefreshFailure,
  LoadingState,
  RefreshFailedNote,
  showsErrorState,
  Skeleton,
} from '../../../components/feedback';
import { useEquipmentSummary } from '../../../api/queries';
import { Crossfade, LiveText } from '../../../components/motion';
import { FRESHNESS_LABELS, freshnessCountParts } from '../../../components/data/labels';
import { formatDubai } from '../format';
import { ReportDataIssueButton } from '../../data-issues';
import { LiveBox } from './LiveBox';
import { StatusCounts, TypeBreakdown } from './TypeBreakdown';

/** The open project, as the boxes name it in a data issue report. */
export type ProjectRef = { id: string; name: string };

/**
 * "Newest data 14:02 · 2 stale · 1 no data for 24 h · 3 no data yet": only the counts above zero, with the
 * shared freshness labels (`components/data/labels`, ADR 0013).
 */
export function FreshnessSummary({ freshness }: { freshness: FreshnessCounts }) {
  const newest = formatDubai(freshness.newestPacketAt);
  const parts = freshnessCountParts(freshness).map((part) => `${part.count} ${part.label}`);
  return (
    <>
      {newest === null ? FRESHNESS_LABELS.noData : `Newest data ${newest}`}
      {parts.map((part) => ` · ${part}`).join('')}
    </>
  );
}

/**
 * The box while loading (`summary` undefined) and once loaded. One component for both, so the
 * phone's "Details" state survives the first answer (a tap while loading is kept).
 */
function Box({
  summary,
  project,
  notice,
}: {
  summary: EquipmentSummary | undefined;
  project: ProjectRef;
  notice: ReactNode;
}) {
  // One LiveBox for loading and loaded, so the skeleton crossfades into the numbers (docs/11 "Loading").
  return (
    <LiveBox
      title="Equipment"
      notice={summary ? notice : null}
      action={
        summary ? (
          <ReportDataIssueButton
            target={{ context: 'equipment_box', project }}
            about="Equipment"
            label="icon-on-phone"
          />
        ) : undefined
      }
      headline={
        <Crossfade loading={!summary} skeleton={<Skeleton className="h-8 w-16" />}>
          {summary ? (
            <>
              <LiveText>{summary.total}</LiveText>
              <span className="ml-2 text-sm font-normal text-fg-muted">
                {summary.total === 1 ? 'asset' : 'assets'}
              </span>
            </>
          ) : null}
        </Crossfade>
      }
      footer={summary ? <FreshnessSummary freshness={summary.freshness} /> : 'Loading'}
    >
      <Crossfade loading={!summary} skeleton={<LoadingState label="Loading equipment" />}>
        {!summary ? null : summary.total === 0 ? (
          <p className="text-sm text-fg-muted">No equipment is assigned to this project yet.</p>
        ) : (
          <div className="flex flex-col gap-4">
            <TypeBreakdown types={summary.byType} />
            <div>
              <h3 className="mb-1 text-xs font-medium text-fg-muted">
                All equipment, by DATOMS status
              </h3>
              <StatusCounts items={summary.byStatus} label="By status" />
            </div>
          </div>
        )}
      </Crossfade>
    </LiveBox>
  );
}

/**
 * Box 2 (R-24): equipment counts per asset type and DATOMS status, from GET .../equipment/summary.
 * Refreshed every 60 s while the tab is visible (ADR 0017); the last data time updates with it.
 */
export function EquipmentBox({ project }: { project: ProjectRef }) {
  const query = useEquipmentSummary(project.id, { refresh: true });
  if (query.isPending) return <Box summary={undefined} project={project} notice={null} />;
  // A failed first load, or access ended (403/404). A failed refresh keeps the last data instead.
  if (query.data === undefined || showsErrorState(query)) {
    return (
      <ErrorState
        error={query.error}
        retrying={query.isFetching}
        onRetry={() => void query.refetch()}
      />
    );
  }
  return (
    <Box
      summary={query.data}
      project={project}
      notice={
        isRefreshFailure(query) ? <RefreshFailedNote query={query} label="Equipment" /> : null
      }
    />
  );
}
