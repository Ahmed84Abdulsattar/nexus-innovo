import {
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
  keepPreviousData,
  type QueryClient,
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
import { ApiError, api } from '../client';
import { LIVE_REFRESH_MS, liveRefresh } from './refresh';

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

/** The longest wait a 429's `Retry-After` may ask of an event read before its one retry. */
const MAX_EVENT_RETRY_AFTER_MS = 30_000;

function isTooMany(error: unknown): error is ApiError {
  return error instanceof ApiError && error.status === 429;
}

/**
 * The retry policy of the event reads. The API runs at most 4 event reads of one user at a time per
 * replica and answers a fifth with 429 + `Retry-After` (docs/10 "Events"). The app's own reads stay
 * under that, but several tabs can meet it, so a 429 is retried once, after `Retry-After` (the app
 * default never retries a 4xx, api/errors.ts). Every other error keeps the query client's default.
 */
export function eventReadRetry(defaults: ReturnType<QueryClient['getDefaultOptions']>['queries']) {
  const retry = defaults?.retry;
  const retryDelay = defaults?.retryDelay;
  return {
    retry: (failureCount: number, error: Error): boolean => {
      if (isTooMany(error)) return failureCount < 1;
      if (typeof retry === 'function') return retry(failureCount, error);
      if (typeof retry === 'number') return failureCount < retry;
      return retry ?? failureCount < 3;
    },
    retryDelay: (failureCount: number, error: Error): number => {
      if (isTooMany(error)) {
        return Math.min((error.retryAfterSeconds ?? 1) * 1000, MAX_EVENT_RETRY_AFTER_MS);
      }
      if (typeof retryDelay === 'function') return retryDelay(failureCount, error);
      if (typeof retryDelay === 'number') return retryDelay;
      return Math.min(1000 * 2 ** failureCount, 30_000);
    },
  };
}

function useEventReadRetry() {
  return eventReadRetry(useQueryClient().getDefaultOptions().queries);
}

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
  const retry = useEventReadRetry();
  return useInfiniteQuery({
    ...retry,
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
  const retry = useEventReadRetry();
  return useQuery({
    ...retry,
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
  const retry = useEventReadRetry();
  return useQuery({
    ...retry,
    queryKey: [...eventsKey, 'asset', assetId, limit],
    enabled,
    queryFn: () => fetchAssetEvents(assetId, limit),
    refetchInterval: EVENTS_REFRESH_MS,
    refetchIntervalInBackground: false,
  });
}

/**
 * The bell's answer as the web reads it. The API always sends `windowDays`, the unread window it counted (Q113); a
 * missing or invalid value is dropped rather than failing the count, and the web then uses the shared default
 * (`unreadWindowDaysOf` in features/notifications/filters.ts).
 */
const bellCountSchema = unreadCountSchema.extend({
  windowDays: unreadCountSchema.shape.windowDays.optional().catch(undefined),
});
export type BellCount = Omit<UnreadCount, 'windowDays'> & { windowDays?: number | undefined };

/** GET /v1/events/unread-count: the bell. The API decides which categories count and over how many days. */
export async function fetchUnreadCount(): Promise<BellCount> {
  const { data } = await api.GET('/v1/events/unread-count');
  if (!data) throw new Error('GET /v1/events/unread-count returned no body.');
  return bellCountSchema.parse(data);
}

/**
 * Asked again when the window gets focus. `refresh`: also every 60 s while the tab is visible, for one observer only
 * (the header bell, which is on every page); the others read the same answer.
 */
export function useUnreadEventCount({ refresh = false }: { refresh?: boolean } = {}) {
  const retry = useEventReadRetry();
  return useQuery({
    ...retry,
    queryKey: [...eventsKey, 'unread-count'],
    queryFn: fetchUnreadCount,
    refetchOnWindowFocus: true,
    ...liveRefresh(refresh),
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

/** At most this many events per `POST /v1/events/read` with `items` (the API's limit). */
export const MARK_READ_BATCH = 200;

/** What "Mark all read" / "Mark these read" on the Notifications list sends. */
export interface MarkSeenInput {
  /**
   * Move the caller's marker first (an unfiltered list: global; a project-only list: that project), to `before` =
   * the list's `asOf`. Omitted for a list filtered by asset or category: a marker would cover far more than the
   * list shows (security review L3), so only the loaded events are marked.
   */
  marker?: { projectId?: string | undefined; before: string } | undefined;
  /** The loaded events. The unread ones a marker does not cover are marked one by one, 200 per request. */
  events: readonly EventItem[];
}

/**
 * "Mark all read" and "Mark these read" (D21-04h). With a marker, the API moves it to the list's `asOf`, which is
 * already 120 s before the list was read (Q89, security review L1), so events shown on screen but stored in those
 * last 120 s are not covered: they were seen, so they are marked one by one, like every loaded event without a marker.
 */
export async function markSeen(input: MarkSeenInput): Promise<void> {
  let readBefore: string | null = null;
  const marker = input.marker;
  if (marker) {
    const moved = await markEventsRead({
      all: true,
      ...(marker.projectId ? { projectId: marker.projectId } : {}),
      before: marker.before,
    });
    readBefore = moved.readBefore ?? null;
  }
  // Both times are UTC text with microseconds from the API, so they compare as text.
  const covered = (event: EventItem) =>
    readBefore !== null &&
    event.receivedAt <= readBefore &&
    (!marker?.projectId || event.project?.id === marker.projectId);
  const todo = input.events.filter((event) => !event.read && !covered(event));
  for (let start = 0; start < todo.length; start += MARK_READ_BATCH) {
    await markEventsRead({ items: todo.slice(start, start + MARK_READ_BATCH).map(readItem) });
  }
}

/** `markSeen`, then every events query is asked again (only the API knows the read state). */
export function useMarkSeen() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: markSeen,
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
