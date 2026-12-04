import { z } from 'zod';

// ---- Parameter display metadata held as data in telemetry.parameter (docs/06, docs/10) ----
// These are hints for how a client SHOWS a value; the value itself is always returned exactly as stored
// (CLAUDE.md hard rule 1). Which parameter has which hint is data (migration 0017), never a key list in code.

/**
 * `telemetry.parameter.display_format` (Q84, Ahmed 2026-12-04):
 * - `unix_seconds`: an integer count of seconds since 1970-01-01 UTC; shown as an Asia/Dubai date-time.
 * - `duration_seconds`: an integer number of seconds; shown as hours and minutes.
 * `0` stays `0` in both (never 1970-01-01). Null (or absent): show the value as it is.
 */
export const PARAMETER_DISPLAY_FORMATS = ['unix_seconds', 'duration_seconds'] as const;
export const parameterDisplayFormatSchema = z.enum(PARAMETER_DISPLAY_FORMATS);
export type ParameterDisplayFormat = z.infer<typeof parameterDisplayFormatSchema>;

/** The display hint of a response, from a stored value: anything that is not a known hint is null. */
export function asDisplayFormat(v: unknown): ParameterDisplayFormat | null {
  return (PARAMETER_DISPLAY_FORMATS as readonly unknown[]).includes(v)
    ? (v as ParameterDisplayFormat)
    : null;
}

/**
 * The `displayFormat` property of a response. Always sent by the API (null = no hint); optional in the schema only
 * so older clients and fixtures stay valid (additive).
 */
export const displayFormatField = z
  .union([parameterDisplayFormatSchema, z.null()])
  .optional()
  .describe(
    'How to show the value (telemetry.parameter.display_format, Q84): unix_seconds = a Unix time in seconds, shown as an Asia/Dubai date-time; duration_seconds = seconds, shown as hours and minutes; 0 stays 0. Null = show as reported. The value itself is never changed.',
  );
