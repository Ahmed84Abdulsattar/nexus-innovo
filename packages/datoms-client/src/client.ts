import type { DatomsConfig } from './config.js';
import { DatomsHttp, type DatomsResponse } from './http.js';
import {
  BULK_LATEST_PATH,
  EVENTS_PAGE_LIMIT,
  SITES_PAGE_LIMIT,
  assetListQuery,
  bulkFleetRequest,
  bulkIdRequest,
  eventsListQuery,
  sitesListQuery,
  type EventsWindow,
  type RawAssetList,
  type RawBulkResponse,
  type RawEventsList,
  type RawSitesList,
} from './mapping.js';

/**
 * Single-request calls, no retry, no budget. The product uses `DatomsApi` (api.ts), which wraps
 * these. The per-asset latest call and the per-asset, per-site and single-event events calls are
 * deliberately NOT here: they exist only in `scripts/` (ADR 0010, ADR 0015; a test enforces it).
 */
export class DatomsClient {
  private readonly http: DatomsHttp;

  constructor(config: DatomsConfig, fetchImpl?: typeof fetch, timeoutMs?: number) {
    this.http = new DatomsHttp(config, fetchImpl, timeoutMs);
  }

  /** Catalogue only (limit 1-1000; 60 requests per rolling minute per API key and organisation). */
  listAssets(page = 1, limit = 1000, signal?: AbortSignal): Promise<DatomsResponse<RawAssetList>> {
    return this.http.request('GET', assetListQuery(page, limit), undefined, signal);
  }

  /** Fleet mode (limit up to 500): every asset in scope, in a fixed order, with pagination. */
  bulkLatestFleet(
    page: number,
    limit: number,
    signal?: AbortSignal,
  ): Promise<DatomsResponse<RawBulkResponse>> {
    return this.http.request('POST', BULK_LATEST_PATH, bulkFleetRequest(page, limit), signal);
  }

  /** Id mode (1-500 unique ids), one row per id in request order, no pagination. */
  bulkLatestById(
    ids: readonly string[],
    signal?: AbortSignal,
  ): Promise<DatomsResponse<RawBulkResponse>> {
    return this.http.request('POST', BULK_LATEST_PATH, bulkIdRequest(ids), signal);
  }

  /**
   * One page of List Sites (`GET /sites`, D21-06): `page`, `limit` up to 1,000; 60 requests per rolling minute per API
   * key and organisation. Needs the sites read permission (403 otherwise).
   */
  listSitesPage(
    page = 1,
    limit: number = SITES_PAGE_LIMIT,
    signal?: AbortSignal,
  ): Promise<DatomsResponse<RawSitesList>> {
    return this.http.request('GET', sitesListQuery(page, limit), undefined, signal);
  }

  /**
   * One page of Customer Events, organisation-wide (`GET /events`, ADR 0015): an explicit UTC window, never a
   * category, `limit` 1,000. The window is checked before the request (`DatomsEventsWindowError`, no network call).
   * The per-asset, per-site and single-event paths are CLI only and are not here.
   */
  listEventsPage(
    window: EventsWindow,
    page: number,
    nowMs: number = Date.now(),
    limit: number = EVENTS_PAGE_LIMIT,
    signal?: AbortSignal,
  ): Promise<DatomsResponse<RawEventsList>> {
    return this.http.request('GET', eventsListQuery(window, page, nowMs, limit), undefined, signal);
  }
}
