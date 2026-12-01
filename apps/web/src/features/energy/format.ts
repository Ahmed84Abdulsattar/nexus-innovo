/**
 * Display helpers of the energy page. Time is always shown in Asia/Dubai (CLAUDE.md rule 9).
 * The same rules as the project page's helpers (features never import each other's internals).
 * Reported values are formatted by the shared `lib/format-reported` (never rounded to zero).
 */
export const DUBAI = 'Asia/Dubai';

const dayKey = new Intl.DateTimeFormat('en-CA', { timeZone: DUBAI });
const dateTime = new Intl.DateTimeFormat('en-GB', {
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
const counts = new Intl.NumberFormat('en-AE');

/** "14:32" for today, "05 Oct 08:28" for another day (Dubai time). `null` or an invalid date is `null`. */
export function formatDubai(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const when = new Date(iso);
  if (Number.isNaN(when.getTime())) return null;
  return dayKey.format(when) === dayKey.format(new Date())
    ? timeOnly.format(when)
    : dateTime.format(when);
}

/** A count of records (assets, buckets), never a measured value. */
export const formatCount = (value: number): string => counts.format(value);

/** The label of a missing DATOMS status (an asset with no stored status). */
export const NO_STATUS_LABEL = 'No status yet';

/** The name of an asset type the catalogue has not mapped (`assetType` null). */
export const UNMAPPED_TYPE_LABEL = 'Unmapped type';
