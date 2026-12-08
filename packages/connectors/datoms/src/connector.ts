import type {
  ListAssetsOptions,
  ListSitesOptions,
  ReadEventsOptions,
  ReadLatestOptions,
  ReadScope,
  SourceAsset,
  SourceCatalogue,
  SourceConnector,
  SourceEvent,
  SourceEventPage,
  SourceEventParam,
  SourceEventWindow,
  SourceReading,
  SourceReadingBatch,
  SourceSite,
  SourceSiteCatalogue,
} from '@nexus/connectors-core';
import type {
  DatomsApi,
  MappedAsset,
  MappedEvent,
  MappedEventParam,
  MappedReading,
  MappedSite,
  SitesCatalogue,
} from '@nexus/datoms-client';

// Compile-time guard: the datoms-client mapping output must stay assignable to the connector
// types. If mapping.ts drifts from SourceAsset / SourceReading, the build fails here.
type Assert<T extends true> = T;
export type MappedAssetMatchesSource = Assert<MappedAsset extends SourceAsset ? true : false>;
export type MappedReadingMatchesSource = Assert<MappedReading extends SourceReading ? true : false>;
export type MappedEventMatchesSource = Assert<MappedEvent extends SourceEvent ? true : false>;
export type MappedEventParamMatchesSource = Assert<
  MappedEventParam extends SourceEventParam ? true : false
>;
export type MappedSiteMatchesSource = Assert<MappedSite extends SourceSite ? true : false>;
export type SitesCatalogueMatchesSource = Assert<
  SitesCatalogue extends SourceSiteCatalogue ? true : false
>;

/** Page size of `GET /assets` (docs/07 section 2.1: limit up to 1000). */
const CATALOGUE_PAGE_LIMIT = 1000;
/** Ids per id-mode call (docs/07 section 2.3: at most 500). */
const ID_CHUNK = 500;

/**
 * DATOMS as a SourceConnector. No field names here: mapping is done in datoms-client
 * (`mapping.ts`), HTTP, paging, budget and retries in `DatomsApi`.
 *
 * Telemetry comes only from the bulk endpoint (ADR 0010). Events come only from the organisation-wide Customer Events
 * list (ADR 0015). Site records come from List Sites (D21-06).
 */
export class DatomsConnector implements SourceConnector {
  readonly sourceSystem = 'datoms';

  constructor(private readonly api: DatomsApi) {}

  async listAssets(options: ListAssetsOptions = {}): Promise<SourceCatalogue> {
    const { assets, total, complete, invalidRows, capped } = await this.api.collectAssets(
      CATALOGUE_PAGE_LIMIT,
      options.signal,
    );
    return { assets, total, complete, invalidRows, capped };
  }

  /**
   * One List Sites walk (`DatomsApi.listSites`: `GET /sites` only, limit 1,000, budget group `sites`, at most 2 tries a
   * page). Errors pass through unchanged (see `SourceConnector.listSites`): a 403 is endpoint-scoped.
   */
  async listSites(options: ListSitesOptions = {}): Promise<SourceSiteCatalogue> {
    const { sites, total, complete, invalidRows, capped, incompleteReason } =
      await this.api.listSites(options.signal ? { signal: options.signal } : {});
    const out: SourceSiteCatalogue = { sites, complete, invalidRows, capped };
    if (total !== undefined) out.total = total;
    if (incompleteReason !== undefined) out.incompleteReason = incompleteReason;
    return out;
  }

  async *readLatest(
    scope: ReadScope,
    options: ReadLatestOptions = {},
  ): AsyncGenerator<SourceReadingBatch> {
    const { signal } = options;
    if (scope.mode === 'fleet') {
      for await (const page of this.api.walkFleet(signal, scope.expectedCount)) {
        yield {
          readings: page.readings,
          noData: page.noData,
          invalid: page.invalid,
          rejectedRows: page.rejectedRows,
        };
      }
      return;
    }
    // One batch per call of up to 500 ids, so the caller writes and releases each.
    const ids = [...new Set(scope.externalIds)];
    for (let i = 0; i < ids.length; i += ID_CHUNK) {
      signal?.throwIfAborted();
      const part = await this.api.bulkByIds(ids.slice(i, i + ID_CHUNK), signal);
      yield part;
    }
  }

  /**
   * DATOMS Customer Events of one window (`DatomsApi.listEvents`: `GET /events` only, limit 1,000, one request at a
   * time, budget group `events`). One page per yield; errors pass through unchanged (see `SourceConnector`).
   */
  async *readEvents(
    window: SourceEventWindow,
    options: ReadEventsOptions = {},
  ): AsyncGenerator<SourceEventPage> {
    const { signal, maxPages, startPage } = options;
    const walk = this.api.listEvents(window, {
      ...(signal ? { signal } : {}),
      ...(maxPages !== undefined ? { maxPages } : {}),
      ...(startPage !== undefined ? { startPage } : {}),
    });
    for await (const page of walk) {
      yield {
        events: page.events,
        totalCapped: page.totalCapped,
        invalid: page.invalid,
        paramsDropped: page.paramsDropped,
        attempts: page.attempts,
        readTo: page.readTo,
        // Strictly true: anything else keeps the caller's per-tick call check (fail safe).
        last: page.last === true,
      };
      // `listEvents` checks the signal before every request, so a lost leader term stops the walk between pages.
    }
  }
}
