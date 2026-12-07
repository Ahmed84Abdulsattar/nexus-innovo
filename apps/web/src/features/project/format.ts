/** Display helpers of the project page. Time is always shown in Asia/Dubai (CLAUDE.md rule 9). */

/** "14:32" for today, "05 Oct 08:28" for another day (Dubai time), shared by every page. */
export { formatDubai } from '../../lib/format-dubai';

/**
 * A reported value as text: the shared rules of `lib/format-reported` (at most 2 decimals, a value
 * that is not zero never reads as zero, scientific from 1e15), text and booleans exactly as sent.
 */
export { formatReported } from '../../lib/format-reported';

/** The label of a missing DATOMS status, shared by every page (`components/data/labels`). */
export { NO_STATUS_LABEL } from '../../components/data/labels';
