import type {
  ReadScope,
  SourceCatalogue,
  SourceEventPage,
  SourceEventWindow,
  SourceReadingBatch,
  SourceSite,
} from './types.js';

/**
 * A data source. The worker runs each registered connector on its own schedule and uses only this
 * interface (docs/03 section 5). All source-specific knowledge stays inside the implementation.
 */
/** `signal` aborts the walk between pages (the leader lock was lost, or shutdown). */
export interface ListAssetsOptions {
  signal?: AbortSignal;
}

/** `signal` aborts the read between and during calls (the leader lock was lost, or shutdown). */
export interface ReadLatestOptions {
  signal?: AbortSignal;
}

/** `signal` aborts the read between and during pages (the leader lock was lost, or shutdown). */
export interface ReadEventsOptions {
  signal?: AbortSignal;
  /**
   * Read at most this many pages (DATOMS: 1 to 100, the default 100). A window with more pages ends with
   * `DatomsEventsWalkIncompleteError` (`reason: 'page_cap'`) after the last allowed page: not complete.
   */
  maxPages?: number;
  /**
   * Start at this page (1 to 100, default 1): resumes a walk of the SAME window cut short by the caller's per-tick
   * call budget (D21-03f security re-check 3 M1). `maxPages` counts the pages of this call. The source sorts newest
   * first with offset paging, so a resumed walk may repeat a row inserted in between, never skip one.
   */
  startPage?: number;
}

export interface SourceConnector {
  /** `core.source_system.code`, for example 'datoms'. */
  readonly sourceSystem: string;

  /** The complete catalogue walk: names and nameplate. Spends no telemetry credits. */
  listAssets(options?: ListAssetsOptions): Promise<SourceCatalogue>;

  /**
   * Latest readings, one batch per page or chunk, so the caller can process and release each.
   * For DATOMS this is the bulk endpoint only (ADR 0010).
   */
  readLatest(scope: ReadScope, options?: ReadLatestOptions): AsyncIterable<SourceReadingBatch>;

  /**
   * Only for sources with a separate site list. DATOMS has one since the 21 Oct 2026 reference (List Sites), but the
   * DATOMS connector does not read it yet (D21-06): today an asset's site comes from the Asset List
   * (`SourceAsset.siteExternalId`, `sourceSite`).
   */
  listSites?(): Promise<SourceSite[]>;

  /**
   * The source's events in one window, one page at a time (ADR 0015), so the caller stores and releases each page.
   * Optional: a source without events does not implement it. The DATOMS connector reads Customer Events (the
   * organisation-wide list only); when DATOMS ships its events feed, only the connector changes.
   *
   * - The window is read as given (the caller fixes `to` when it starts). A window the source cannot serve throws
   *   before any request.
   * - **Complete** means the iteration ended normally AND no page had `totalCapped`. A page with `totalCapped` is
   *   the last one yielded (the window is too big: split it). Any thrown error means the window is NOT complete:
   *   never move a read-through mark past it.
   * - Every page reports `attempts` (HTTP requests, retries included); count those against a per-tick call budget.
   * - Every page reports `readTo` (how far the source says it read). After a complete walk the read mark moves to the
   *   smallest `readTo` of the walk, never to the requested `to`: the source may clamp a `to` that is later than its
   *   own now (security re-check N1).
   * - Errors pass through unchanged, carry `attempts`, and are recognised by `name` (the worker never imports a client
   *   package): `DatomsWindowTooSlowError` (a 504 or the 30 s timeout: halve the window), `DatomsEventsWalkIncompleteError`
   *   (the page cap, a page or page size that is not the one asked for, an empty page before the last one, rows past
   *   the last page, an event outside the window, or a window echo that does not match: read the window again later), `DatomsApiError` with `kind: 'auth'` and
   *   `authScope: 'endpoint'` (the key lacks the events permission: only the events job stops), `BudgetSkippedError`
   *   (the events budget or a Retry-After pause: skip this tick), `DatomsEventsWindowError` (a bad window).
   * - `signal` is honoured between pages and during calls.
   */
  readEvents?(
    window: SourceEventWindow,
    options?: ReadEventsOptions,
  ): AsyncIterable<SourceEventPage>;
}
