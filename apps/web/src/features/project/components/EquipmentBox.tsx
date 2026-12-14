import type { EquipmentSummary, FreshnessCounts } from '@nexus/shared';
import { ErrorState, LoadingState } from '../../../components/feedback';
import { useEquipmentSummary } from '../../../api/queries';
import { FRESHNESS_LABELS, freshnessCountParts } from '../../../components/data/labels';
import { formatDubai } from '../format';
import { LiveBox } from './LiveBox';
import { StatusCounts, TypeBreakdown } from './TypeBreakdown';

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

function Loaded({ summary }: { summary: EquipmentSummary }) {
  return (
    <LiveBox
      title="Equipment"
      headline={
        <>
          {summary.total}
          <span className="ml-2 text-sm font-normal text-fg-muted">
            {summary.total === 1 ? 'asset' : 'assets'}
          </span>
        </>
      }
      footer={<FreshnessSummary freshness={summary.freshness} />}
    >
      {summary.total === 0 ? (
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
    </LiveBox>
  );
}

/**
 * Box 2 (R-24): equipment counts per asset type and DATOMS status, from GET .../equipment/summary.
 * Refreshed every 60 s while the tab is visible (ADR 0017); the last data time updates with it.
 */
export function EquipmentBox({ projectId }: { projectId: string }) {
  const query = useEquipmentSummary(projectId, { refresh: true });
  if (query.isPending) {
    return (
      <LiveBox title="Equipment" headline="—" footer="Loading">
        <LoadingState label="Loading equipment" />
      </LiveBox>
    );
  }
  if (query.isError) {
    return (
      <ErrorState
        error={query.error}
        retrying={query.isFetching}
        onRetry={() => void query.refetch()}
      />
    );
  }
  return <Loaded summary={query.data} />;
}
