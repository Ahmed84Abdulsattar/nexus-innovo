/**
 * The short Dubai time every freshness line uses (CLAUDE.md rule 9: store UTC, show Asia/Dubai):
 * "14:32" for today, "05 Oct 08:28" for another day. One place, so the project page, the equipment
 * table, the device card, the energy page and the explorer read the same.
 */
const DUBAI = 'Asia/Dubai';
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

/** "14:32" for today, "05 Oct 08:28" for another day (Dubai time). `null` or an invalid date is `null`. */
export function formatDubai(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const when = new Date(iso);
  if (Number.isNaN(when.getTime())) return null;
  return dayKey.format(when) === dayKey.format(new Date())
    ? timeOnly.format(when)
    : dateTime.format(when);
}

const fullDateTime = new Intl.DateTimeFormat('en-GB', {
  day: '2-digit',
  month: 'short',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
  timeZone: DUBAI,
});

/** Always with the date and year: "05 Oct 2026, 08:28" (Dubai time). `null` or an invalid date is `null`. */
export function formatDubaiFull(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const when = new Date(iso);
  return Number.isNaN(when.getTime()) ? null : fullDateTime.format(when);
}
