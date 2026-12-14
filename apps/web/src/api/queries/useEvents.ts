import {
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
  keepPreviousData,
} from '@tanstack/react-query';
import {
  eventPageSchema,
  markEventsReadResponseSchema,
  unreadCountSchema,
  type EventItem,
  type EventPage,
  type MarkEventsReadBody,
  type UnreadCount,
} from '@nexus/shared';
import { api } from '../client';
import { LIVE_REFRESH_MS } from './refresh';

/**
 * DATOMS Customer Events as Nexus stores them (ADR 0015; D21-04a/04b). Every call reads Nexus's own
 * database through the API, so an open bell, list or device card never changes the DATOMS call volume
 * (CLAUDE.md hard rule 4). Every hook takes `enabled`: a caller without `events.read` passes false, so
 * no request is made, and every key starts with `eventsKey`, so the whole cache can be dropped at once
 * when the permission goes (app/layout/NotificationBell.tsx).
 */
export const eventsKey = ['events'] as const;

/** The bell, open lists and recent-events boxes ask again every 60 s while the tab is visible (ADR 0015 section 9). */
export const EVENTS_REFRESH_MS = LIVE_REFRESH_MS;

/** Rows per page of the Notifications list (the API's default; the maximum is 200). */
export const EVENT_PAGE_SIZE = 50;

/** A window the list asks for: hours back from now, or fixed UTC instants. */
export type EventWindow = { hours: number } | { from: string; to: string };

/** The filters of GET /v1/events. Empty means "not set". */
export interface EventListFilters {
  projectId?: string | undefined;
  assetId?: string | undefined;
  category?: string | undefined;
  unread?: boolean | undefined;
  window: EventWindow;
}

type PageParam = { cursor: string; from: string; to: string } | undefined;

function resolveWindow(window: EventWindow, now = Date.now()): { from: string; to: string } {
  if ('from' in window) return window;
  return {
    from: new Date(now - window.hours * 3_600_000).toISOString(),
    to: new Date(now).toISOString(),
  };
}

/** One page of GET /v1/events (`events.read`, scoped; an out-of-scope `projectId` or `assetId` is 404). */
export async function fetchEvents(
  filters: EventListFilters,
  page: PageParam,
  limit: number = EVENT_PAGE_SIZE,
): Promise<EventPage> {
  // The cursor is bound to the filters and the window, so a later page repeats the first page's window.
  const { from, to } = page ?? resolveWindow(filters.window);
  const { data } = await api.GET('/v1/events', {
    params: {
      query: {
        from,
        to,
        limit,
        ...(filters.projectId ? { projectId: filters.projectId } : {}),
        ...(filters.assetId ? { assetId: filters.assetId } : {}),
        ...(filters.category ? { category: filters.category } : {}),
        ...(filters.unread ? { unread: 'true' as const } : {}),
        ...(page ? { cursor: page.cursor } : {}),
      },
    },
  });
  if (!data) throw new Error('GET /v1/events returned no body.');
  return eventPageSchema.parse(data);
}

/**
 * The Notifications list: the first page, then one more each time `fetchNextPage` is called ("Load
 * more"). It asks again every 60 s while the tab is visible. While new filters load the previous rows
 * stay on screen.
 */
export function useEventList(filters: EventListFilters, enabled: boolean) {
  return useInfiniteQuery({
    queryKey: [...eventsKey, 'list', filters],
    enabled,
    initialPageParam: undefined as PageParam,
    queryFn: ({ pageParam }) => fetchEvents(filters, pageParam),
    getNextPageParam: (last, _pages, _param, params): PageParam => {
      const cursor = last.nextCursor;
      // Never a cursor the API already gave (a loop).
      if (!cursor || params.some((p) => p?.cursor === cursor)) return undefined;
      return { cursor, from: last.window.from, to: last.window.to };
    },
    placeholderData: keepPreviousData,
    refetchInterval: EVENTS_REFRESH_MS,
    refetchIntervalInBackground: false,
  });
}

/** The newest events of one project (the project page's "Recent events" box). */
export function useProjectEvents(projectId: string, limit: number, enabled: boolean) {
  return useQuery({
    queryKey: [...eventsKey, 'project', projectId, limit],
    enabled,
    queryFn: () => fetchEvents({ projectId, window: { hours: 7 * 24 } }, undefined, limit),
    refetchInterval: EVENTS_REFRESH_MS,
    refetchIntervalInBackground: false,
  });
}

/**
 * GET /v1/assets/{assetId}/events (`events.read`, the asset's in-scope periods only): the newest
 * events of one asset for the device card and the asset side panel. Default window: the last 7 days.
 */
export async function fetchAssetEvents(assetId: string, limit: number): Promise<EventPage> {
  // Only `limit` (and the default window): the asset route refuses `projectId` and `assetId` (422).
  const { data } = await api.GET('/v1/assets/{assetId}/events', {
    params: { path: { assetId }, query: { limit } },
  });
  if (!data) throw new Error('GET /v1/assets/{assetId}/events returned no body.');
  return eventPageSchema.parse(data);
}

export function useAssetEvents(assetId: string, limit: number, enabled: boolean) {
  return useQuery({
    queryKey: [...eventsKey, 'asset', assetId, limit],
    enabled,
    queryFn: () => fetchAssetEvents(assetId, limit),
    refetchInterval: EVENTS_REFRESH_MS,
    refetchIntervalInBackground: false,
  });
}

/** GET /v1/events/unread-count: the bell. The API decides which categories count. */
export async function fetchUnreadCount(): Promise<UnreadCount> {
  const { data } = await api.GET('/v1/events/unread-count');
  if (!data) throw new Error('GET /v1/events/unread-count returned no body.');
  return unreadCountSchema.parse(data);
}

/** Polled every 60 s while the tab is visible, and again when the window gets focus. */
export function useUnreadEventCount(enabled: boolean) {
  return useQuery({
    queryKey: [...eventsKey, 'unread-count'],
    enabled,
    queryFn: fetchUnreadCount,
    refetchInterval: EVENTS_REFRESH_MS,
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: true,
  });
}

/** POST /v1/events/read: mark some events read, or all (optionally of one project) up to now. */
export async function markEventsRead(body: MarkEventsReadBody) {
  const { data } = await api.POST('/v1/events/read', { body });
  if (!data) throw new Error('POST /v1/events/read returned no body.');
  return markEventsReadResponseSchema.parse(data);
}

/**
 * Marks events read, then asks the API again for every events query (the list, the bell, the boxes):
 * only the API knows the read state, so nothing is patched here.
 */
export function useMarkEventsRead() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: markEventsRead,
    onSettled: () => client.invalidateQueries({ queryKey: eventsKey }),
  });
}

/** The read-state pair the API checks for one event. */
export const readItem = (event: Pick<EventItem, 'id' | 'occurredAt'>) => ({
  eventId: event.id,
  occurredAt: event.occurredAt,
});

export type { EventItem, EventPage, UnreadCount };
export type { EventRuleParamItem as EventRuleParam } from '@nexus/shared';
