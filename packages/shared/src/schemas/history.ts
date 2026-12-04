import { z } from 'zod';
import { hasNoControlCharacters } from '../safe-text.js';
import { displayFormatField } from './parameter-meta.js';

// ---- History reads: trends (S5-03) and the data explorer (S7-01), docs/10 ----
// Everything here is a Nexus summary of numbers DATOMS reported (CLAUDE.md hard rule 1): per bucket the
// min / avg / max / last / count as stored in telemetry.rollup_5m / rollup_1h / rollup_1d. A bucket with
// no data is absent, never filled with zero; `bucketSeconds` and `resolution` tell the client how wide a
// gap is. Nothing is summed across assets or series (ADR 0014).

const orNull = <T extends z.ZodType>(schema: T) => z.union([schema, z.null()]);
const text = z.string().max(500);

/** `packet` is the raw reading and is allowed only for ranges up to 6 hours (docs/10 Time ranges). */
export const HISTORY_RESOLUTIONS = ['packet', '5m', '1h', '1d'] as const;
export const historyResolutionSchema = z.enum(HISTORY_RESOLUTIONS);
export type HistoryResolution = z.infer<typeof historyResolutionSchema>;

/** Bucket width of each resolution. `packet` has no bucket (0). Daily buckets are Asia/Dubai days. */
export const BUCKET_SECONDS: Record<HistoryResolution, number> = {
  packet: 0,
  '5m': 300,
  '1h': 3_600,
  '1d': 86_400,
};

/** The longest time range each resolution may be asked for (422 above). */
export const MAX_RANGE_SECONDS: Record<HistoryResolution, number> = {
  packet: 6 * 3_600,
  '5m': 7 * 86_400,
  '1h': 90 * 86_400,
  '1d': 1_830 * 86_400,
};

/** Explorer limits: series per request, expected points per response, rows of one CSV export. */
export const EXPLORER_MAX_SERIES = 8;
export const EXPLORER_MAX_POINTS = 30_000;
export const EXPLORER_MAX_SERIES_POINTS = 2_200;
export const EXPLORER_MAX_EXPORT_ROWS = 50_000;

/** Times a history request may name: 2000-01-01 through 2100-12-31 (like the device card). */
export const HISTORY_MIN_TIME = Date.UTC(2000, 0, 1);
export const HISTORY_MAX_TIME = Date.UTC(2101, 0, 1) - 1;
export const historyTimeSchema = z.iso
  .datetime({ offset: true })
  .refine((v) => Date.parse(v) >= HISTORY_MIN_TIME && Date.parse(v) <= HISTORY_MAX_TIME, {
    message: 'Must be between 2000-01-01 and 2100-12-31.',
  });

/** The timezone daily buckets and the CSV's local time column use (CLAUDE.md hard rule 9). */
export const HISTORY_TIMEZONE = 'Asia/Dubai';

/** A parameter key exactly as the source names it (no trimming: the key is matched as stored). */
export const parameterKeySchema = z
  .string()
  .min(1)
  .max(200)
  .refine(hasNoControlCharacters, { message: 'Must not contain control characters.' });

/** One bucket (or one raw reading, resolution `packet`) of one parameter of one asset. */
export const historyPointSchema = z.object({
  /** Start of the bucket (UTC). Daily buckets start at Asia/Dubai midnight. */
  t: z.iso.datetime(),
  min: z.number(),
  avg: z.number(),
  max: z.number(),
  last: z.number(),
  /** Readings of this parameter in the bucket (`n` of the rollup); 0 .. 2^53-1, else the bucket is absent. */
  count: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  /** Packets Nexus stored in the bucket (coverage, ADR 0007); a row with a negative count is dropped. */
  packets: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  /** Bucket width x `telemetry.expected_packets_per_minute`; null for raw readings. */
  expectedPackets: orNull(z.number().min(0)),
});
export type HistoryPoint = z.infer<typeof historyPointSchema>;

// ---- GET /v1/assets/{assetId}/trend ----

export const TREND_RANGES = ['day', 'week', 'month', 'year'] as const;
export const trendRangeSchema = z.enum(TREND_RANGES);
export type TrendRange = z.infer<typeof trendRangeSchema>;

export const trendQuerySchema = z.object({
  parameter: parameterKeySchema.describe('Parameter key exactly as reported.'),
  range: trendRangeSchema.describe(
    'day: the 24 h before `end` (5-minute buckets); week: 7 days (hourly); month: 30 Dubai days and year: 365 Dubai days (daily buckets).',
  ),
  end: historyTimeSchema.optional().describe('End of the window (exclusive). Default: now.'),
});
export type TrendQuery = z.infer<typeof trendQuerySchema>;

export const trendResponseSchema = z.object({
  assetId: z.uuid(),
  parameter: z.string().max(200),
  /** From telemetry.parameter of the asset's own source type; null = no entry (show the raw key). */
  displayName: orNull(text),
  unit: orNull(text),
  displayFormat: displayFormatField,
  range: trendRangeSchema,
  from: z.iso.datetime(),
  to: z.iso.datetime(),
  /** The resolution actually used (5m falls back to 1h outside `retention.rollup_5m_days`). */
  resolution: historyResolutionSchema,
  bucketSeconds: z.number().int().min(0),
  timezone: z.literal(HISTORY_TIMEZONE),
  /** True when the asset's category has its position withheld (Q55) and `parameter` is a position key: no points. */
  withheld: z.boolean(),
  /** Only buckets with data; a missing bucket is a gap. Oldest first. */
  points: z.array(historyPointSchema),
});
export type TrendResponse = z.infer<typeof trendResponseSchema>;
