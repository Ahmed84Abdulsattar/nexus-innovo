import type { EquipmentSummary, FreshnessCounts } from '@nexus/shared';
import { ErrorState, LoadingState } from '../../../components/feedback';
import { useEquipmentSummary } from '../../../api/queries';
import { formatDubai } from '../format';
import { LiveBox } from './LiveBox';
import { StatusCounts, TypeBreakdown } from './TypeBreakdown';

/** "Newest data 14:02 · 2 stale · 1 offline · 3 no data yet": only the counts above zero. */
export function FreshnessSummary({ freshness }: { freshness: FreshnessCounts }) {
  const newest = formatDubai(freshness.newestPacketAt);
  const parts = [
    freshness.stale - freshness.offline > 0 ? `${freshness.stale - freshness.offline} stale` : null,
    freshness.offline > 0 ? `${freshness.offline} offline` : null,
    freshness.noData > 0 ? `${freshness.noData} no data yet` : null,
  ].filter((part): part is string => part !== null);
  return (
    <>
      {newest === null ? 'No data yet' : `Newest data ${newest}`}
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

/** Box 2 (R-24): equipment counts per asset type and DATOMS status, from GET .../equipment/summary. */
export function EquipmentBox({ projectId }: { projectId: string }) {
  const query = useEquipmentSummary(projectId);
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
