import type { UseQueryResult } from '@tanstack/react-query';
import { Link } from 'react-router';
import { useAssetEvents, useProjectEvents, type EventPage } from '../../../api/queries';
import { hasPermission, useAccess } from '../../../auth';
import { ErrorState, LoadingState } from '../../../components/feedback';
import { notificationsLink } from '../filters';
import { EventItem } from './EventItem';

/** True only for a signed-in user holding `events.read`; nobody else asks for events. */
export function useEventsAllowed(): boolean {
  return hasPermission(useAccess(), 'events.read');
}

function List({
  query,
  empty,
  seeAll,
  hideAsset,
  label,
}: {
  query: UseQueryResult<EventPage>;
  empty: string;
  seeAll: string;
  hideAsset: boolean;
  label: string;
}) {
  const link = (
    <Link
      to={seeAll}
      className="inline-flex min-h-11 items-center font-semibold underline underline-offset-2"
    >
      See all in Notifications
    </Link>
  );
  if (query.isPending) return <LoadingState label="Loading events" />;
  // A failed request shows the error, never rows loaded before (they may no longer be allowed).
  if (query.isError) {
    return (
      <ErrorState
        error={query.error}
        retrying={query.isFetching}
        onRetry={() => void query.refetch()}
      />
    );
  }
  const items = query.data.items;
  return (
    <div className="flex flex-col gap-2">
      {items.length === 0 ? (
        <p className="text-sm text-fg-muted">{empty}</p>
      ) : (
        <ul aria-label={label} className="flex flex-col gap-2">
          {items.map((event) => (
            <li key={event.id}>
              <EventItem event={event} compact hideAsset={hideAsset} />
            </li>
          ))}
        </ul>
      )}
      <p className="text-xs text-fg-muted">
        Events as DATOMS records them, read every minute. Times in Dubai.
      </p>
      <div>{link}</div>
    </div>
  );
}

/**
 * The newest DATOMS events of one asset (D21-04e): `GET /v1/assets/{id}/events`, the asset's in-scope
 * periods only, the last 7 days. Shown on the device card (10) and the asset side panel (5). Asked
 * again every 60 s while open. The caller renders it only with `events.read`, so nobody else asks;
 * `enabled` is checked here as well. "See all" filters by the asset only (Q90, Ahmed 2026-12-07), so
 * the list shows the same events as this box, from every project the user can see (a moved asset
 * keeps its events from its earlier projects).
 */
export function AssetRecentEvents({ assetId, limit }: { assetId: string; limit: number }) {
  const allowed = useEventsAllowed();
  const query = useAssetEvents(assetId, limit, allowed);
  if (!allowed) return null;
  return (
    <List
      query={query}
      empty="No events recorded for this asset in the last 7 days."
      seeAll={notificationsLink({ asset: assetId })}
      hideAsset
      label="Recent DATOMS events of this asset"
    />
  );
}

/** The newest DATOMS events of one project (D21-04e): `GET /v1/events?projectId=&limit=`. */
export function ProjectRecentEvents({ projectId, limit }: { projectId: string; limit: number }) {
  const allowed = useEventsAllowed();
  const query = useProjectEvents(projectId, limit, allowed);
  if (!allowed) return null;
  return (
    <List
      query={query}
      empty="No events recorded for this project in the last 7 days."
      seeAll={notificationsLink({ project: projectId })}
      hideAsset={false}
      label="Recent DATOMS events of this project"
    />
  );
}
