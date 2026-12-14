import type { Nameplate } from '@nexus/shared';
import { formatReported, formatReportedNumber } from '../../lib/format-reported';

export { formatReported };

/**
 * Display helpers of the equipment table and the device card. Time is always shown in Asia/Dubai
 * (CLAUDE.md rule 9); numbers through `lib/format-reported` (docs/11 rule 5: at most 2 decimals, and
 * a value that is not zero never reads as zero). Nothing here works out a status, a threshold or a
 * value: it only turns what the API sent into text.
 */
const DUBAI = 'Asia/Dubai';
const dayKey = new Intl.DateTimeFormat('en-CA', { timeZone: DUBAI });
const dateTime = new Intl.DateTimeFormat('en-GB', {
  day: '2-digit',
  month: 'short',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
  timeZone: DUBAI,
});
const shortDateTime = new Intl.DateTimeFormat('en-GB', {
  day: '2-digit',
  month: 'short',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
  timeZone: DUBAI,
});
const timeOnly = new Intl.DateTimeFormat('en-GB', {
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
  timeZone: DUBAI,
});
const longDate = new Intl.DateTimeFormat('en-GB', {
  weekday: 'short',
  day: '2-digit',
  month: 'short',
  year: 'numeric',
  timeZone: 'UTC',
});

const parse = (iso: string | null | undefined): Date | null => {
  if (!iso) return null;
  const when = new Date(iso);
  return Number.isNaN(when.getTime()) ? null : when;
};

/** "14:32" for today, "05 Oct 08:28" for another day (Dubai). `null` or an invalid date is `null`. */
export function formatDubai(iso: string | null | undefined): string | null {
  const when = parse(iso);
  if (!when) return null;
  return dayKey.format(when) === dayKey.format(new Date())
    ? timeOnly.format(when)
    : shortDateTime.format(when);
}

/** Always with the date and year: "05 Oct 2026, 08:28" (Dubai). For identity fields such as "In DATOMS since". */
export function formatDubaiFull(iso: string | null | undefined): string | null {
  const when = parse(iso);
  return when ? dateTime.format(when) : null;
}

/** Always with the day: "05 Oct 08:28" (Dubai), also when the instant is today. */
export function formatDubaiDayTime(iso: string | Date): string {
  return shortDateTime.format(typeof iso === 'string' ? new Date(iso) : iso);
}

/** "08:28" (Dubai), for the timeline of one day. */
export function formatDubaiTime(iso: string | Date): string {
  return timeOnly.format(typeof iso === 'string' ? new Date(iso) : iso);
}

/** "Mon, 30 Nov 2026" for a calendar day `YYYY-MM-DD` (the day itself, not an instant). */
export function formatDay(day: string): string {
  const when = new Date(`${day}T00:00:00Z`);
  return Number.isNaN(when.getTime()) ? day : longDate.format(when);
}

/** A number as reported (kVA, coordinates); `null` stays `null` so the caller shows "—". */
export function formatNumber(value: number | null): string | null {
  return value === null ? null : formatReportedNumber(value);
}

/**
 * One `asset_info` or status-detail value as text. Null, blank text and an empty object are missing
 * (`null`: the caller shows "—"); a reported 0 or false stays. Objects and arrays are shown as
 * compact JSON, because their keys differ per DATOMS category and nothing here knows them.
 */
export function formatInfoValue(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') return value.trim() === '' ? null : value;
  if (typeof value === 'number' || typeof value === 'boolean') return formatReported(value);
  const json = JSON.stringify(value);
  return json === '{}' || json === '[]' ? null : json;
}

/** "300 s" as "5 min", "86400 s" as "24 h": only exact conversions, otherwise seconds. */
export function formatSeconds(seconds: number): string {
  if (seconds % 3600 === 0) return `${formatReportedNumber(seconds / 3600)} h`;
  if (seconds % 60 === 0) return `${formatReportedNumber(seconds / 60)} min`;
  return `${formatReportedNumber(seconds)} s`;
}

/**
 * The `asset_info` keys of the typed nameplate fields, as the API defines them (docs/10, equipment
 * list): `nameplate.units` and `nameplate.labels` are keyed by `asset_info` key, and `ratedKva` is the
 * key `kva`, `capacity` the key `capacity`. Nothing else names a nameplate key.
 */
export const TYPED_NAMEPLATE_KEYS = { ratedKva: 'kva', capacity: 'capacity' } as const;

const nonBlank = (text: string | undefined) =>
  text !== undefined && text.trim() !== '' ? text : null;

/**
 * The unit the API sent for one nameplate key (Q85, `nameplate.units`), shown after the value as
 * plain text; `null` when the API sent none (no unit is ever guessed).
 */
export function nameplateUnit(nameplate: Pick<Nameplate, 'units'>, key: string): string | null {
  return Object.hasOwn(nameplate.units ?? {}, key) ? nonBlank(nameplate.units?.[key]) : null;
}

/** The label the API sent for one nameplate key (Q85, `nameplate.labels`); `null` = show the key. */
export function nameplateLabel(nameplate: Pick<Nameplate, 'labels'>, key: string): string | null {
  return Object.hasOwn(nameplate.labels ?? {}, key) ? nonBlank(nameplate.labels?.[key]) : null;
}

/** The label of a missing DATOMS status, shared by every page (`components/data/labels`). */
export { NO_STATUS_LABEL } from '../../components/data/labels';
