import type {
  DailyFactModuleKey,
  ManpowerDimension,
  TripDimension,
  ValueOrigin,
} from '@nexus/shared';
import type { ConnectorCallOptions, ConnectorHealth } from './connector-health.js';
import type { ListSitesOptions } from './connector.js';
import type { SourceSiteCatalogue } from './types.js';

/**
 * A source of counts per day with dimensions: trips by vehicle class, direction and gate; headcount by company and
 * trade (ADR 0020). It stands beside `SourceConnector`, which is shaped for assets and packets.
 *
 * COUNTS ONLY (ADR 0020 decision 10). Nothing in this file can carry a person or a vehicle: no id, name, punch,
 * photo, template, plate or driver. A connector that has to count people or trips does it inside its own package,
 * in memory, and returns the counts. `test/daily-fact-page.guard.test.ts` fails when a field is added here, so a
 * new field is always a reviewed decision.
 */

/** Every dimension key a daily fact may carry, over all modules. The allow-list per module is
 * `DAILY_FACT_DIMENSIONS` in `@nexus/shared`; the contract tests of the kit check each connector against it. */
export type DailyFactDimensionKey = TripDimension | ManpowerDimension;

/**
 * The dimension values of one count, in the source's own words (a company, a gate), never translated. A dimension
 * the source does not have is ABSENT here; the worker stores the empty string for it (ADR 0020 decision 1).
 * A closed type on purpose: there is no index signature, so no other key fits.
 */
export type SourceDailyFactDims = { readonly [K in DailyFactDimensionKey]?: string };

/**
 * One count of one day.
 *
 * - `day` is a calendar date `YYYY-MM-DD` in the page's `timeZone`.
 * - `metric` is the source's own name of the figure (trips: `trips` when the source reports one figure only;
 *   manpower: `headcount`).
 * - `grain` says which dimensions the count is split by. Manpower: `total`, `company`, `trade` or `company_trade`
 *   (ADR 0020 decision 9). **The day's distinct total is its own row with grain `total`**, counted or reported on
 *   the source side; nobody adds groups together. Trips: `total` when `dims` is empty, otherwise the keys of `dims`
 *   as they are written here (camelCase), in the order of the allow-list (`vehicleClass`, `direction`, `gate`),
 *   joined with `_`: `vehicleClass_direction_gate`, `direction_gate`, `gate`. The grain always matches `dims`.
 * - `value` is a whole number, 0 or more.
 * - `manHours` is set only when the source's own report gives it. Nexus never works it out (decision 8).
 * - `valueOrigin`: `source` = the source reported this figure; `counted` = the connector counted rows the source
 *   reported, because the source has no daily total.
 * - `sourceUpdatedAt` is the source's own update time, absent when it gives none. Only with it does the module
 *   count toward a project's blink (decision 12). Never the time Nexus read the source.
 */
export interface SourceDailyFact {
  siteExternalId: string;
  day: string;
  metric: string;
  grain: string;
  dims: SourceDailyFactDims;
  value: number;
  manHours?: number;
  valueOrigin: ValueOrigin;
  sourceUpdatedAt?: Date;
}

/**
 * "The read of this site and day is complete": every fact of the pair was yielded on this page or an earlier one of
 * the same call. Only then may the worker replace the stored day (ADR 0020 decision 4). A pair with a marker and no
 * facts is an EMPTY DAY THE SOURCE REPORTED (stored as 0 rows in the ledger); a pair with no marker was not read and
 * changes nothing.
 */
export interface SourceDailyFactDay {
  siteExternalId: string;
  day: string;
  /**
   * Set only when the source itself says whether the day is closed. Absent means the source does not say: the
   * worker's close time (`<module>.close_time_local`) decides.
   */
  final?: boolean;
  /** The source's own update time of the day, when it has one. */
  sourceUpdatedAt?: Date;
}

/** One page of a daily facts read. */
export interface SourceDailyFactPage {
  /**
   * The IANA time zone the `day` values are in, as the source states it or as the connector is set up. Stated
   * honestly, never re-labelled. Nexus stores Dubai days only (Q395): a page whose zone is not `Asia/Dubai` is
   * refused by the job with the code `time_zone_mismatch`. Nothing of it is stored and the run is partial.
   */
  timeZone: string;
  facts: SourceDailyFact[];
  /** The site and day pairs whose read became complete with this page. */
  completedDays: SourceDailyFactDay[];
  /** Source rows dropped as unusable on this page (count only). */
  invalidRows: number;
  /** HTTP requests this page took, retries included: count these against a per-run call budget. */
  attempts: number;
}

/**
 * The days to read, both ends inclusive, as calendar dates `YYYY-MM-DD`. They are DUBAI calendar days
 * (Asia/Dubai), whatever zone the source works in (Q395). With `siteExternalId`: that site only.
 */
export interface DailyFactWindow {
  fromDay: string;
  toDay: string;
  siteExternalId?: string;
}

export type ReadDailyFactsOptions = ConnectorCallOptions;

export interface DailyFactConnector {
  /** `core.source_system.code`. */
  readonly sourceSystem: string;
  /** The module this connector feeds. One connector instance feeds one module. */
  readonly moduleKey: DailyFactModuleKey;

  /**
   * The source's own site list, when it has one. Source sites are linked to Nexus projects by data
   * (`core.project_source`, ADR 0012); an unknown site becomes a linking to-do item. Same rules as
   * `SourceConnector.listSites`.
   */
  listSites?(options?: ListSitesOptions): Promise<SourceSiteCatalogue>;

  /**
   * The counts of a window of days, one page at a time.
   *
   * - A site and day pair is complete only when a page lists it in `completedDays`. An error thrown later does not
   *   take that back; pairs not yet listed stay as they were stored.
   * - Labels pass through unchanged. A person, a plate or a driver never leaves the connector.
   * - Errors pass through and are recognised by `name` (the worker never imports a connector package by name).
   * - `signal` is honoured between pages and during calls.
   */
  readDailyFacts(
    window: DailyFactWindow,
    options?: ReadDailyFactsOptions,
  ): AsyncIterable<SourceDailyFactPage>;

  health(options?: ConnectorCallOptions): Promise<ConnectorHealth>;
}
