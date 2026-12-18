import { useQuery } from '@tanstack/react-query';
import { deviceCardSchema } from '@nexus/shared';
import { api } from '../client';
import { liveRefresh } from './refresh';

/** Every query of one asset starts with this key, so a `values.updated` refetch can reach them all. */
export const assetQueryKey = (assetId: string) => ['assets', assetId] as const;

/**
 * GET /v1/assets/{assetId} (`asset.read`, S6-02): identity, nameplate, status, latest values,
 * location and the status timeline of one Dubai day. `date` (YYYY-MM-DD) asks for another day's
 * timeline; without it the API uses today in Dubai. A past day needs `telemetry.history` (else 403).
 */
export async function fetchDeviceCard(assetId: string, date?: string) {
  const { data } = await api.GET('/v1/assets/{assetId}', {
    params: { path: { assetId }, query: date ? { date } : {} },
  });
  if (!data) throw new Error('GET /v1/assets/{assetId} returned no body.');
  return deviceCardSchema.parse(data);
}

/**
 * The device card. `date` undefined is today's card (the one the page always shows); a date gives a
 * second query used only for that day's timeline. `enabled: false` makes no request. `refresh: true`
 * asks again every 60 s while the tab is visible (ADR 0017): the device card page and the project
 * page's asset panel, which are never open together, so each query has one timer.
 */
export function useDeviceCard(
  assetId: string,
  date?: string,
  { enabled = true, refresh }: { enabled?: boolean; refresh?: boolean } = {},
) {
  return useQuery({
    queryKey: [...assetQueryKey(assetId), 'card', date ?? 'today'],
    queryFn: () => fetchDeviceCard(assetId, date),
    enabled,
    ...liveRefresh(refresh),
  });
}
