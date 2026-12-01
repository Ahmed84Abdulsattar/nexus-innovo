/** Display helpers of the project page. Time is always shown in Asia/Dubai (CLAUDE.md rule 9). */
const dubai = 'Asia/Dubai';
const dayKey = new Intl.DateTimeFormat('en-CA', { timeZone: dubai });
const dateTime = new Intl.DateTimeFormat('en-GB', {
  day: '2-digit',
  month: 'short',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
  timeZone: dubai,
});
const timeOnly = new Intl.DateTimeFormat('en-GB', {
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
  timeZone: dubai,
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

/**
 * A reported value as text: the shared rules of `lib/format-reported` (at most 2 decimals, a value
 * that is not zero never reads as zero, scientific from 1e15), text and booleans exactly as sent.
 */
export { formatReported } from '../../lib/format-reported';

/** The label of a missing DATOMS status (an asset with no stored status). */
export const NO_STATUS_LABEL = 'No status yet';
