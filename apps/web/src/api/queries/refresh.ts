/**
 * How often an open screen asks the API again (ADR 0017: phase 1 refreshes every 60 s; Web PubSub
 * push is deferred). Every page's refresh constant is this one. The reads come from Nexus's
 * database only, so an open screen never changes the DATOMS call volume (CLAUDE.md hard rule 4).
 */
export const LIVE_REFRESH_MS = 60_000;

/**
 * Query options for a read that refreshes while its screen is open: every `LIVE_REFRESH_MS`, and
 * never while the tab is hidden (TanStack Query checks `document.visibilityState` before each tick).
 * Give these to one observer per query only (each observer runs its own timer).
 */
export const LIVE_REFRESH = {
  refetchInterval: LIVE_REFRESH_MS,
  refetchIntervalInBackground: false,
} as const;

/** The options of a hook's `refresh` flag: the refresh, or nothing (the query is read once). */
export const liveRefresh = (refresh: boolean | undefined) => (refresh ? LIVE_REFRESH : {});
