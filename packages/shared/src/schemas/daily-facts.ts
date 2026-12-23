import { z } from 'zod';
import { safeText } from '../safe-text.js';
import { valueOriginSchema, type ModuleKey } from './modules.js';
import { boundedText, count, day, orNull } from './phase2-common.js';

/**
 * Phase 2 daily facts contract: trips and manpower (05-architecture.md sections 7.3, 7.4 and 8.8, ADR 0020,
 * openapi-phase2.yaml tags `trips` and `manpower`). Request schemas are strict; answer schemas drop a key they do
 * not name.
 *
 * Counts only. No type in this file has a field that can hold a person: no name, id, plate, driver, punch or photo
 * (ADR 0020 decision 10). `sourceName` is the name of the source system. A test keeps it that way.
 *
 * A `day` is an Asia/Dubai calendar date, `YYYY-MM-DD`. A day that was never read is a gap: null and "—", never 0.
 */

// ---- The contract enums ----

/** The modules that hold daily facts (`DailyFactConnector.moduleKey`). */
export const DAILY_FACT_MODULE_KEYS = ['trips', 'manpower'] as const satisfies readonly ModuleKey[];
export type DailyFactModuleKey = (typeof DAILY_FACT_MODULE_KEYS)[number];

/** The dimensions a trip count may carry: the allow-list of `dims` keys and of `groupBy` (05 section 11.1). */
export const TRIP_DIMENSIONS = ['vehicleClass', 'direction', 'gate'] as const;
export const tripDimensionSchema = z.enum(TRIP_DIMENSIONS);
export type TripDimension = z.infer<typeof tripDimensionSchema>;

/** The dimensions a headcount may carry. */
export const MANPOWER_DIMENSIONS = ['company', 'trade'] as const;
export const manpowerDimensionSchema = z.enum(MANPOWER_DIMENSIONS);
export type ManpowerDimension = z.infer<typeof manpowerDimensionSchema>;

/** Any dimension of a daily fact, of either module. */
export const FACT_DIMENSIONS = [...TRIP_DIMENSIONS, ...MANPOWER_DIMENSIONS] as const;
export const factDimensionSchema = z.enum(FACT_DIMENSIONS);
export type FactDimension = z.infer<typeof factDimensionSchema>;

/** The allow-list of dimension keys per module. A key outside it is dropped and counted by the worker job. */
export const DAILY_FACT_DIMENSIONS = {
  trips: TRIP_DIMENSIONS,
  manpower: MANPOWER_DIMENSIONS,
} as const satisfies Record<DailyFactModuleKey, readonly string[]>;

/**
 * `manpower.daily_count.grain` (ADR 0020 decision 9). `total` is the day's distinct headcount, its own row. The API
 * never adds groups together: a person in two trades would count twice.
 */
export const MANPOWER_GRAINS = ['total', 'company', 'trade', 'company_trade'] as const;
export const manpowerGrainSchema = z.enum(MANPOWER_GRAINS);
export type ManpowerGrain = z.infer<typeof manpowerGrainSchema>;

/** What the manpower series can show. `manHours` only ever comes from the source's own report. */
export const MANPOWER_MEASURES = ['headcount', 'manHours'] as const;
export const manpowerMeasureSchema = z.enum(MANPOWER_MEASURES);
export type ManpowerMeasure = z.infer<typeof manpowerMeasureSchema>;

/** The bucket of a series. Weeks are Dubai weeks and start on Monday. */
export const FACT_BUCKETS = ['day', 'week', 'month'] as const;
export const factBucketSchema = z.enum(FACT_BUCKETS);
export type FactBucket = z.infer<typeof factBucketSchema>;

/** `partial` = some days of the bucket were never read. `no_data` = none were. */
export const FACT_POINT_STATES = ['ok', 'partial', 'no_data'] as const;
export const factPointStateSchema = z.enum(FACT_POINT_STATES);
export type FactPointState = z.infer<typeof factPointStateSchema>;

/** The state of one day: read (`ok`), or never read (`no_data`). */
export const FACT_DAY_STATES = ['ok', 'no_data'] as const;
export const factDayStateSchema = z.enum(FACT_DAY_STATES);
export type FactDayState = z.infer<typeof factDayStateSchema>;

/** `integration.daily_fact_day.state`: a day that can still change, or a closed one. */
export const DAILY_FACT_LEDGER_STATES = ['open', 'final'] as const;
export type DailyFactLedgerState = (typeof DAILY_FACT_LEDGER_STATES)[number];

/** The longest range of a series: `to` is at most this many days after `from`. */
export const FACT_SERIES_MAX_RANGE_DAYS = 400;

/** The metric of a trips answer when the query names none (`trips.daily_count.metric` default). */
export const TRIPS_DEFAULT_METRIC = 'trips';
export const FACT_METRIC_MAX = 60;
/** Most values of one dimension the dimensions answer lists. */
export const FACT_DIMENSION_VALUES_MAX = 500;

// ---- Queries ----

const metricQuery = safeText(FACT_METRIC_MAX).default(TRIPS_DEFAULT_METRIC);

const DAY_MS = 86_400_000;
const rangeIssue = (range: { from: string; to: string }): string | null => {
  const days = (Date.parse(range.to) - Date.parse(range.from)) / DAY_MS;
  if (days < 0) return '`to` must not be before `from`.';
  if (days > FACT_SERIES_MAX_RANGE_DAYS) {
    return `\`to\` must be at most ${FACT_SERIES_MAX_RANGE_DAYS} days after \`from\`.`;
  }
  return null;
};
const checkRange = (range: { from: string; to: string }, ctx: z.RefinementCtx): void => {
  const message = rangeIssue(range);
  if (message !== null) ctx.addIssue({ code: 'custom', path: ['to'], message });
};

/** Query of GET …/trips/summary. `date` is a Dubai day; the default is today in Dubai (the API's clock). */
export const tripsSummaryQuerySchema = z.strictObject({
  date: day.optional(),
  metric: metricQuery,
});
export type TripsSummaryQuery = z.infer<typeof tripsSummaryQuerySchema>;

/**
 * Query of GET …/trips/series. `from` and `to` are Dubai days, both inclusive. `groupBy` takes only a dimension of
 * the allow-list.
 */
export const tripsSeriesQuerySchema = z
  .strictObject({
    from: day,
    to: day,
    bucket: factBucketSchema.default('day'),
    groupBy: tripDimensionSchema.optional(),
    metric: metricQuery,
  })
  .superRefine(checkRange);
export type TripsSeriesQuery = z.infer<typeof tripsSeriesQuerySchema>;

/** Query of GET …/manpower/summary. */
export const manpowerSummaryQuerySchema = z.strictObject({ date: day.optional() });
export type ManpowerSummaryQuery = z.infer<typeof manpowerSummaryQuerySchema>;

/**
 * Query of GET …/manpower/series. `measure=headcount` with a bucket other than `day` is the API's coded 422
 * `headcount_not_summable` (a sum of daily headcounts is not a headcount); that rule is not made here.
 */
export const manpowerSeriesQuerySchema = z
  .strictObject({
    from: day,
    to: day,
    bucket: factBucketSchema.default('day'),
    measure: manpowerMeasureSchema.default('headcount'),
    groupBy: manpowerDimensionSchema.optional(),
  })
  .superRefine(checkRange);
export type ManpowerSeriesQuery = z.infer<typeof manpowerSeriesQuerySchema>;

// ---- Trips answers ----

/** The counts of one dimension. A `value` is as reported; the empty string means the source gave none. */
export const dimensionSplitSchema = z.object({
  /** A trip dimension of the allow-list: nothing else can be split by. */
  dimension: tripDimensionSchema,
  values: z.array(z.object({ value: z.string(), count })),
});
export type DimensionSplit = z.infer<typeof dimensionSplitSchema>;

/**
 * Trips of one period. `total` is a sum of stored days and null when no day of the period was read. `missingDays`
 * lists the days that were never read: gaps, not zeros.
 */
export const tripsPeriodSchema = z.object({
  from: day,
  to: day,
  total: orNull(count),
  isFinal: z.boolean(),
  missingDays: z.array(day),
  byDimension: z.array(dimensionSplitSchema),
});
export type TripsPeriod = z.infer<typeof tripsPeriodSchema>;

/** GET …/trips/summary: one day, its week and its month. */
export const tripsSummarySchema = z.object({
  projectId: z.uuid(),
  sourceSystem: z.string().max(100),
  sourceName: z.string(),
  /** As the source names it. */
  metric: z.string(),
  valueOrigin: valueOriginSchema,
  asOf: orNull(z.iso.datetime()),
  stale: z.boolean(),
  day: tripsPeriodSchema,
  week: tripsPeriodSchema,
  month: tripsPeriodSchema,
});
export type TripsSummary = z.infer<typeof tripsSummarySchema>;

// ---- Series and dimensions (trips and manpower) ----

/** One point per bucket and group value. A bucket with no read day has `value: null` and `state: no_data`. */
export const factSeriesPointSchema = z.object({
  bucketStart: day,
  group: orNull(boundedText),
  value: orNull(z.number()),
  state: factPointStateSchema,
  isFinal: z.boolean(),
});
export type FactSeriesPoint = z.infer<typeof factSeriesPointSchema>;

export const factSeriesSchema = z.object({
  projectId: z.uuid(),
  sourceName: z.string(),
  bucket: factBucketSchema,
  /**
   * The dimension the points are grouped by. This shape serves both modules, so it takes a dimension of either;
   * the API checks `groupBy` per module (a trips series never groups by `company`), as the query schemas do.
   */
  groupBy: orNull(factDimensionSchema).optional(),
  valueOrigin: valueOriginSchema,
  points: z.array(factSeriesPointSchema),
});
export type FactSeries = z.infer<typeof factSeriesSchema>;

/** The dimensions and values the source reported for a project. Filters are built from this, never from a list in code. */
export const factDimensionsSchema = z.object({
  metrics: z.array(z.string()).optional(),
  dimensions: z.array(
    z.object({
      key: factDimensionSchema,
      values: z.array(z.string()).max(FACT_DIMENSION_VALUES_MAX),
    }),
  ),
  firstDay: orNull(day).optional(),
});
export type FactDimensions = z.infer<typeof factDimensionsSchema>;

// ---- Manpower answers ----

/** The headcount of one company or one trade, as the source side counted or reported it. */
export const manpowerSplitSchema = z.object({ value: z.string(), headcount: count });
export type ManpowerSplit = z.infer<typeof manpowerSplitSchema>;

/**
 * GET …/manpower/summary: one day. `headcount` is the day's distinct total (grain `total`), null when the source
 * gave none; it is never the sum of `byCompany` or `byTrade`. `manHours` is null unless the source's own report gave
 * it. `previousDay` is there for the side-by-side figure, with no change, arrow or percentage.
 */
export const manpowerSummarySchema = z.object({
  projectId: z.uuid(),
  sourceSystem: z.string().max(100),
  sourceName: z.string(),
  valueOrigin: valueOriginSchema,
  asOf: orNull(z.iso.datetime()),
  stale: z.boolean(),
  day,
  state: factDayStateSchema,
  isFinal: z.boolean().optional(),
  headcount: orNull(count),
  manHours: orNull(z.number().min(0)),
  previousDay: z
    .object({
      day,
      state: factDayStateSchema,
      headcount: orNull(count),
      manHours: orNull(z.number().min(0)),
    })
    .partial()
    .optional(),
  byCompany: z.array(manpowerSplitSchema).optional(),
  byTrade: z.array(manpowerSplitSchema).optional(),
});
export type ManpowerSummary = z.infer<typeof manpowerSummarySchema>;
