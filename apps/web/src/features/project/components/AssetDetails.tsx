import type { ProjectAssetItem } from '@nexus/shared';
import type { ReactNode } from 'react';
import { Link } from 'react-router';
import { useEnergySummary } from '../../../api/queries';
import { hasPermission, useAccess } from '../../../auth';
import { ErrorState, LoadingState, showsErrorState } from '../../../components/feedback';
import { ReportDataIssueButton } from '../../data-issues';
import { AssetRecentEvents } from '../../notifications';
import { formatDubai } from '../format';
import { useAssetAccess } from '../useAssetAccess';
import { Freshness } from '../../../components/data/Freshness';
import { Missing } from '../../../components/data/Missing';
import type { ProjectRef } from './EquipmentBox';
import { ReportedValues } from './ReportedValues';
import { StatusTag } from '../../../components/data/StatusTag';

const dash = (value: string | null | undefined) =>
  value && value.trim() !== '' ? value : <Missing />;

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid grid-cols-[7.5rem_minmax(0,1fr)] gap-x-3 py-1.5 text-sm sm:grid-cols-[9rem_minmax(0,1fr)]">
      <dt className="text-fg-muted">{label}</dt>
      <dd className="min-w-0 [overflow-wrap:anywhere]">{children}</dd>
    </div>
  );
}

/**
 * The latest values of the selected asset. No endpoint returns them for every asset yet:
 * `GET /v1/assets/{id}` (the device card API, S6-02) is not built. Until then the only source is the
 * energy summary, which carries the approved energy values of the project's energy assets. An asset
 * that is not in that list is told so; no value is invented and no extra call is made.
 * No refresh timer here: the Energy box (always mounted on the project page) refreshes this query
 * every 60 s, and this reader gets the new values through the shared cache (ADR 0017).
 */
function LatestValues({ asset, projectId }: { asset: ProjectAssetItem; projectId: string }) {
  const energy = useEnergySummary(projectId);
  if (energy.isPending) return <LoadingState label="Loading latest values" />;
  // A failed refresh keeps the last values (the Energy box shows the "could not refresh" note).
  if (energy.data === undefined || showsErrorState(energy)) {
    return (
      <ErrorState
        error={energy.error}
        retrying={energy.isFetching}
        onRetry={() => void energy.refetch()}
      />
    );
  }
  const item = energy.data.assets.find((entry) => entry.assetId === asset.id);
  if (!item) {
    return (
      <p className="text-sm text-fg-muted">
        Latest values for this asset are not available here yet. Open the device card to see them.
      </p>
    );
  }
  // The values keep their own time when newer readings carried none (Q93).
  const valuesTs = item.valuesTs ?? item.ts;
  return (
    <>
      <ReportedValues values={item.values} ts={valuesTs} label={`${asset.name} latest values`} />
      {valuesTs ? (
        <p className="mt-2 text-xs text-fg-muted">
          Values from the packet of <time dateTime={valuesTs}>{formatDubai(valuesTs)}</time>
        </p>
      ) : null}
    </>
  );
}

/**
 * The asset side panel (R-23, S4-07): type, DATOMS status and since when, the last packet with the
 * stale and offline labels, the location time, and the latest values as reported. All of it is read
 * from the asset list item; nothing is worked out here.
 */
export function AssetDetails({ asset, project }: { asset: ProjectAssetItem; project: ProjectRef }) {
  const projectId = project.id;
  const access = useAssetAccess();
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
            lastPacketAt={asset.lastPacketAt}
            stale={asset.stale}
            offline={asset.offline}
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
      <section aria-label="Latest values">
        <h3 className="mb-2 text-xs font-medium tracking-wide text-fg-muted uppercase">
          Latest values
        </h3>
        <LatestValues asset={asset} projectId={projectId} />
      </section>
      {canReadEvents ? (
        <section aria-label="Recent DATOMS events">
          <h3 className="mb-2 text-xs font-medium tracking-wide text-fg-muted uppercase">
            Recent DATOMS events
          </h3>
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
          dataFrom: asset.lastPacketAt,
        }}
      />
    </div>
  );
}
