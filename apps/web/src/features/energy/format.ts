/**
 * Display helpers of the energy page. Time is always shown in Asia/Dubai (CLAUDE.md rule 9).
 * The same rules as the project page's helpers (features never import each other's internals).
 * Reported values are formatted by the shared `lib/format-reported` (never rounded to zero).
 */
export const DUBAI = 'Asia/Dubai';

const counts = new Intl.NumberFormat('en-AE');

/** "14:32" for today, "05 Oct 08:28" for another day (Dubai time), shared by every page. */
export { formatDubai } from '../../lib/format-dubai';

/** A count of records (assets, buckets), never a measured value. */
export const formatCount = (value: number): string => counts.format(value);

/** The label of a missing DATOMS status, shared by every page (`components/data/labels`). */
export { NO_STATUS_LABEL } from '../../components/data/labels';

/** The name of an asset type the catalogue has not mapped (`assetType` null). */
export const UNMAPPED_TYPE_LABEL = 'Unmapped type';
