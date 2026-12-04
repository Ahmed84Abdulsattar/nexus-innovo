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
   * - Every page reports `totalCapped`; on `true` the caller splits the window and may stop iterating at once.
   * - Errors pass through unchanged and are recognised by `name` (the worker never imports a client package):
   *   `DatomsWindowTooSlowError` (the window took too long: halve it), `DatomsApiError` with `kind: 'auth'` and
   *   `authScope: 'endpoint'` (the key lacks the events permission: only the events job stops), `BudgetSkippedError`
   *   (the events budget or a Retry-After pause: skip this tick), `DatomsEventsWindowError` (a bad window).
   * - `signal` is honoured between pages and during calls.
   */
  readEvents?(
    window: SourceEventWindow,
    options?: ReadEventsOptions,
  ): AsyncIterable<SourceEventPage>;
}
