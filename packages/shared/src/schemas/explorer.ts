import { z } from 'zod';
import {
  EXPLORER_MAX_SERIES,
  HISTORY_TIMEZONE,
  historyPointSchema,
  historyResolutionSchema,
  historyTimeSchema,
  parameterKeySchema,
} from './history.js';
import { displayFormatField } from './parameter-meta.js';

// ---- Data explorer (S7-01, docs/10): same rules as the trends in history.ts ----
// Nothing is summed across series or assets (ADR 0014); a missing bucket is absent, never 0.

const orNull = <T extends z.ZodType>(schema: T) => z.union([schema, z.null()]);
const text = z.string().max(500);

// ---- POST /v1/explorer/query and /v1/explorer/export ----

export const explorerSeriesRefSchema = z.object({
  assetId: z.uuid(),
  parameter: parameterKeySchema,
});
export type ExplorerSeriesRef = z.infer<typeof explorerSeriesRefSchema>;

export const EXPLORER_COMPARE_MODES = ['previous_period'] as const;

export const explorerQuerySchema = z
  .object({
    series: z
      .array(explorerSeriesRefSchema)
      .min(1)
      .max(EXPLORER_MAX_SERIES)
      .describe('Up to 8 (asset, parameter) pairs. Nothing is summed across series.'),
    from: historyTimeSchema,
    to: historyTimeSchema,
    resolution: historyResolutionSchema
      .optional()
      .describe(
        'Default from the range: up to 6 h raw, up to 7 d (and within the 5-minute retention) 5m, up to 90 d 1h, else 1d.',
      ),
    compare: z
      .enum(EXPLORER_COMPARE_MODES)
      .optional()
      .describe(
        'previous_period: the same series over the equal-length range before `from` (a whole number of buckets), returned beside the main points.',
      ),
  })
  .refine((q) => Date.parse(q.from) < Date.parse(q.to), {
    message: '`from` must be before `to`.',
    path: ['to'],
  })
  .refine(
    (q) =>
      new Set(q.series.map((s) => `${s.assetId}\u0000${s.parameter}`)).size === q.series.length,
    { message: 'Each series must be a different asset and parameter.', path: ['series'] },
  );
export type ExplorerQuery = z.infer<typeof explorerQuerySchema>;

export const explorerCompareSchema = z.object({
  from: z.iso.datetime(),
  to: z.iso.datetime(),
  /** Add this to a compare point's `t` to line it up with the main range. */
  shiftSeconds: z.number().int().min(0),
  points: z.array(historyPointSchema),
});

export const explorerSeriesSchema = z.object({
  assetId: z.uuid(),
  assetName: text,
  parameter: z.string().max(200),
  displayName: orNull(text),
  unit: orNull(text),
  displayFormat: displayFormatField,
  /** True for a position key of a withheld category (Q55): no points. */
  withheld: z.boolean(),
  points: z.array(historyPointSchema),
  /** Present only when the request asked for `compare`. */
  compare: orNull(explorerCompareSchema),
});
export type ExplorerSeries = z.infer<typeof explorerSeriesSchema>;

export const explorerResponseSchema = z.object({
  resolution: historyResolutionSchema,
  bucketSeconds: z.number().int().min(0),
  timezone: z.literal(HISTORY_TIMEZONE),
  from: z.iso.datetime(),
  to: z.iso.datetime(),
  series: z.array(explorerSeriesSchema),
});
export type ExplorerResponse = z.infer<typeof explorerResponseSchema>;

// ---- GET /v1/assets/{assetId}/parameters ----

export const assetParameterSchema = z.object({
  key: z.string().max(200),
  displayName: orNull(text),
  unit: orNull(text),
  displayFormat: displayFormatField,
  dataType: z.enum(['number', 'text', 'boolean', 'json']),
  /** Parameter group as reported (not the asset category). */
  category: orNull(text),
  /**
   * When the key was last reported, only when that time lies in one of the caller's periods (or always for an
   * all-projects admin); null when the newest sighting is outside them (never the end of a period, L1).
   */
  lastSeenAt: orNull(z.iso.datetime()),
});

export const assetParametersResponseSchema = z.object({
  assetId: z.uuid(),
  items: z.array(assetParameterSchema),
});
export type AssetParametersResponse = z.infer<typeof assetParametersResponseSchema>;
