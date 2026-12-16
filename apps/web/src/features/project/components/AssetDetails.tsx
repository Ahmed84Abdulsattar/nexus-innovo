import type { ProjectAssetItem } from '@nexus/shared';
import type { ReactNode } from 'react';
import { Link } from 'react-router';
import { useDeviceCard } from '../../../api/queries';
import { hasPermission, useAccess } from '../../../auth';
import { Freshness } from '../../../components/data/Freshness';
import { Missing } from '../../../components/data/Missing';
import { StatusTag } from '../../../components/data/StatusTag';
import {
  ErrorState,
  FOCUS_RING,
  isRefreshFailure,
  LoadingState,
  REFRESH_FOCUS_TARGET,
  RefreshFailedNote,
  showsErrorState,
} from '../../../components/feedback';
import { ReportDataIssueButton, shownValuesTime } from '../../data-issues';
import { LatestValues } from '../../equipment/components/LatestValues';
import { StatusTimeline } from '../../equipment/components/StatusTimeline';
import { formatDay } from '../../equipment/format';
import { AssetRecentEvents } from '../../notifications';
import { formatDubai } from '../format';
import { useAssetAccess } from '../useAssetAccess';
import type { ProjectRef } from './EquipmentBox';

const dash = (value: string | null | undefined) =>
  value && value.trim() !== '' ? value : <Missing />;

function SectionTitle({ children }: { children: ReactNode }) {
  return (
    <h3 className="mb-2 text-xs font-medium tracking-wide text-fg-muted uppercase">{children}</h3>
  );
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid grid-cols-[7.5rem_minmax(0,1fr)] gap-x-3 py-1.5 text-sm sm:grid-cols-[9rem_minmax(0,1fr)]">
      <dt className="text-fg-muted">{label}</dt>
      <dd className="min-w-0 [overflow-wrap:anywhere]">{children}</dd>
    </div>
  );
}

/**
 * The asset's current values and today's status timeline, from the same read and through the same
 * components as the device card (`GET /v1/assets/{id}`), for every kind of asset. Nothing is worked
 * out here. The query belongs to one asset, so the answer of another one is never drawn.
 */
function LiveReadings({
  asset,
  card,
}: {
  asset: ProjectAssetItem;
  card: ReturnType<typeof useDeviceCard>;
}) {
  if (card.isPending) return <LoadingState label="Loading latest values" />;
  // The first read failed, or access ended (403/404): no cached value is drawn any more.
  if (card.data === undefined || showsErrorState(card)) {
    return (
      <ErrorState
        error={card.error}
        retrying={card.isFetching}
        onRetry={() => void card.refetch()}
      />
    );
  }
  const { latest, timeline } = card.data;
  return (
    <div
      {...REFRESH_FOCUS_TARGET}
      className={`flex min-w-0 flex-col gap-4 rounded-md ${FOCUS_RING}`}
    >
      {isRefreshFailure(card) ? (
        <RefreshFailedNote query={card} label={`${asset.name} values`} />
      ) : null}
      <section aria-label="Latest values">
        <SectionTitle>Latest values</SectionTitle>
        {/* A generator reports dozens of values: they scroll here, so the boxes below stay in reach
            (on a phone the sheet itself scrolls). */}
        <div
          role="region"
          aria-label={`${asset.name} latest values`}
          // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- a scrolling region must be reachable by keyboard
          tabIndex={0}
          className={`rounded-md md:max-h-96 md:overflow-y-auto md:pr-2 ${FOCUS_RING}`}
        >
          <LatestValues latest={latest} assetName={asset.name} compact />
        </div>
      </section>
      <section aria-label="Status timeline">
        <SectionTitle>Status timeline</SectionTitle>
        <p className="mb-2 text-xs text-fg-muted">
          {formatDay(timeline.date)} · DATOMS status changes observed by Nexus · Asia/Dubai
        </p>
        {/* A status still in force is drawn up to the last good read, never beyond it. */}
        <StatusTimeline timeline={timeline} now={card.dataUpdatedAt} />
      </section>
    </div>
  );
}

/**
 * The asset side panel (R-23, S4-07): type, DATOMS status and since when and the position from the
 * asset list item, so they stay in step with the pin and the row; then the last packet with the stale
 * and offline labels, the current values and today's timeline from the asset's own read, refreshed
 * every 60 s while the tab is visible (ADR 0017). Until that read answers, the last packet is the
 * list item's.
 */
export function AssetDetails({ asset, project }: { asset: ProjectAssetItem; project: ProjectRef }) {
  const projectId = project.id;
  const access = useAssetAccess();
  const card = useDeviceCard(asset.id, undefined, { refresh: true });
  const latest = showsErrorState(card) ? undefined : card.data?.latest;
  const canReadEvents = hasPermission(useAccess(), 'events.read');
  const since = formatDubai(asset.statusSince);
  const located = formatDubai(asset.locationAt);
  return (
    <div className="flex flex-col gap-4">
      <dl className="divide-y divide-border">
        <Row label="Type">{dash(asset.assetTypeName)}</Row>
        <Row label="Make and model">
          {asset.make || asset.model
            ? [asset.make, asset.model].filter(Boolean).join(' ')
            : dash(null)}
        </Row>
        <Row label="DATOMS status">
          <StatusTag sourceValue={asset.statusSourceValue} display={asset.statusDisplay} />
        </Row>
        <Row label="Status since">
          {since ? (
            <>
              <time dateTime={asset.statusSince ?? undefined}>{since}</time>
              <span className="block text-xs text-fg-muted">observed by Nexus</span>
            </>
          ) : (
            dash(null)
          )}
        </Row>
        <Row label="Last packet">
          <Freshness
            lastPacketAt={latest ? latest.ts : asset.lastPacketAt}
            stale={(latest ?? asset).stale}
            offline={(latest ?? asset).offline}
            className="text-sm"
          />
        </Row>
        <Row label="Position">
          {asset.latitude !== null && asset.longitude !== null ? (
            <>
              {asset.latitude}, {asset.longitude}
              <span className="block text-xs text-fg-muted">
                {located ? (
                  <>
                    Location time <time dateTime={asset.locationAt ?? undefined}>{located}</time>
                  </>
                ) : (
                  'Location time not reported'
                )}
              </span>
            </>
          ) : (
            <>
              No position
              <span className="block text-xs text-fg-muted">Not shown on the map</span>
            </>
          )}
        </Row>
      </dl>
      <LiveReadings key={asset.id} asset={asset} card={card} />
      {canReadEvents ? (
        <section aria-label="Recent DATOMS events">
          <SectionTitle>Recent DATOMS events</SectionTitle>
          <AssetRecentEvents assetId={asset.id} limit={5} />
        </section>
      ) : null}
      {access.allowed ? (
        <div className="flex flex-wrap gap-x-4">
          <Link
            to={`/assets/${encodeURIComponent(asset.id)}`}
            state={{ projectId }}
            className="inline-flex min-h-11 items-center font-semibold underline underline-offset-2"
          >
            Open device card
          </Link>
          <Link
            to={`/projects/${projectId}/equipment`}
            className="inline-flex min-h-11 items-center font-semibold underline underline-offset-2"
          >
            Open the equipment page
          </Link>
        </div>
      ) : null}
      <ReportDataIssueButton
        variant="secondary"
        className="self-start"
        about={asset.name}
        target={{
          context: 'asset_panel',
          project,
          asset: { id: asset.id, name: asset.name },
          dataFrom: latest ? shownValuesTime(latest) : asset.lastPacketAt,
        }}
      />
    </div>
  );
}
