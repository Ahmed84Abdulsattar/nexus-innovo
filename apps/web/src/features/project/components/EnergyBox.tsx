import type { EnergySummary, EnergyValues } from '@nexus/shared';
import { Link } from 'react-router';
import { useEnergySummary } from '../../../api/queries';
import { Crossfade, LiveText } from '../../../components/motion';
import type { ReactNode } from 'react';
import { ValuesAsOf } from '../../../components/data/ValuesAsOf';
import {
  ErrorState,
  isRefreshFailure,
  LoadingState,
  RefreshFailedNote,
  showsErrorState,
  Skeleton,
} from '../../../components/feedback';
import { formatDubai } from '../format';
import { useAssetAccess } from '../useAssetAccess';
import { Freshness } from '../../../components/data/Freshness';
import { shownValuesTime, ReportDataIssueButton } from '../../data-issues';
import { FreshnessSummary, type ProjectRef } from './EquipmentBox';
import { LiveBox } from './LiveBox';
import { ReportedValues } from './ReportedValues';
import { StatusTag } from '../../../components/data/StatusTag';
import { StatusCounts, TypeBreakdown } from './TypeBreakdown';

/** One energy asset (or site-level record) with its status, freshness and the values as reported. */
function EnergyRow({ item, project }: { item: EnergyValues; project: ProjectRef }) {
  return (
    <li className="min-w-0 rounded-md border border-border bg-surface p-3">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <p className="min-w-0 text-sm font-semibold [overflow-wrap:anywhere]">{item.name}</p>
        <StatusTag sourceValue={item.statusSourceValue} display={item.statusDisplay} />
      </div>
      <Freshness lastPacketAt={item.ts} stale={item.stale} offline={item.offline} />
      <ValuesAsOf ts={item.ts} valuesTs={item.valuesTs} format={formatDubai} className="block" />
      {item.ts === null ? null : (
        <div className="mt-2">
          {/* The values keep their own time when newer readings carried none (Q93). */}
          <ReportedValues
            values={item.values}
            ts={item.valuesTs ?? item.ts}
            label={`${item.name} latest values`}
            action={(entry) => (
              <ReportDataIssueButton
                label="icon"
                about={`${entry.displayName ?? entry.key}, ${item.name}`}
                target={{
                  context: 'energy',
                  project,
                  asset: { id: item.assetId, name: item.name },
                  parameter: { key: entry.key, displayName: entry.displayName },
                  dataFrom: shownValuesTime(item),
                  shown: {
                    value: entry.value,
                    unit: entry.unit,
                    displayFormat: entry.displayFormat,
                    at: shownValuesTime(item),
                  },
                }}
              />
            )}
          />
        </div>
      )}
    </li>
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
  summary: EnergySummary | undefined;
  project: ProjectRef;
  notice: ReactNode;
}) {
  const access = useAssetAccess();
  // One LiveBox for loading and loaded, so the skeleton crossfades into the numbers (docs/11 "Loading").
  return (
    <LiveBox
      title="Energy"
      notice={summary ? notice : null}
      action={
        summary ? (
          <ReportDataIssueButton
            target={{ context: 'energy_box', project }}
            about="Energy"
            label="icon-on-phone"
          />
        ) : undefined
      }
      headline={
        <Crossfade loading={!summary} skeleton={<Skeleton className="h-8 w-16" />}>
          {summary ? (
            <>
              <LiveText>{summary.equipment.total}</LiveText>
              <span className="ml-2 text-sm font-normal text-fg-muted">
                {summary.equipment.total === 1 ? 'energy asset' : 'energy assets'}
              </span>
            </>
          ) : null}
        </Crossfade>
      }
      footer={summary ? <FreshnessSummary freshness={summary.equipment.freshness} /> : 'Loading'}
    >
      <Crossfade loading={!summary} skeleton={<LoadingState label="Loading energy" />}>
        {summary ? (
          <EnergyBody summary={summary} project={project} allowed={access.allowed} />
        ) : null}
      </Crossfade>
    </LiveBox>
  );
}

/** The loaded body of the energy box. */
function EnergyBody({
  summary,
  project,
  allowed,
}: {
  summary: EnergySummary;
  project: ProjectRef;
  allowed: boolean;
}) {
  return summary.equipment.total === 0 && summary.siteMetrics.length === 0 ? (
    <p className="text-sm text-fg-muted">No energy assets are assigned to this project yet.</p>
  ) : (
    <div className="flex flex-col gap-4">
      <TypeBreakdown types={summary.equipment.byType} />
      <div>
        <h3 className="mb-1 text-xs font-medium text-fg-muted">
          All energy assets, by DATOMS status
        </h3>
        <StatusCounts items={summary.equipment.byStatus} label="Energy assets by status" />
      </div>
      {summary.assets.length > 0 ? (
        <div>
          <h3 className="mb-2 text-xs font-medium text-fg-muted">
            Latest values, as reported per asset
          </h3>
          <ul
            aria-label="Energy assets"
            // A scrolling region must be reachable by keyboard.
            // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex
            tabIndex={0}
            className="flex max-h-96 flex-col gap-2 overflow-y-auto"
          >
            {summary.assets.map((item) => (
              <EnergyRow key={item.assetId} item={item} project={project} />
            ))}
          </ul>
        </div>
      ) : null}
      {summary.assetsTruncated ? (
        <p className="text-sm">
          This list shows the first {summary.assets.length} energy assets.{' '}
          {allowed ? (
            <Link
              to={`/projects/${project.id}/energy`}
              className="inline-flex min-h-11 items-center font-semibold underline underline-offset-2"
            >
              See all energy assets
            </Link>
          ) : null}
        </p>
      ) : null}
      {summary.siteMetrics.length > 0 ? (
        <div>
          <h3 className="mb-2 text-xs font-medium text-fg-muted">Site-level records</h3>
          <ul aria-label="Site-level records" className="flex flex-col gap-2">
            {summary.siteMetrics.map((item) => (
              <EnergyRow key={item.assetId} item={item} project={project} />
            ))}
          </ul>
          {summary.siteMetricsTruncated ? (
            <p className="mt-2 text-sm text-fg-muted">More site-level records exist.</p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

/**
 * Box 3 (R-25): energy assets and the values DATOMS reported for them, from GET .../energy/summary.
 * Refreshed every 60 s while the tab is visible (ADR 0017).
 */
export function EnergyBox({ project }: { project: ProjectRef }) {
  const query = useEnergySummary(project.id, { refresh: true });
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
      notice={isRefreshFailure(query) ? <RefreshFailedNote query={query} label="Energy" /> : null}
    />
  );
}
