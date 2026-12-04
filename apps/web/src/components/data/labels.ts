/**
 * The words Nexus uses about the age of an asset's data and about a missing status (ADR 0013,
 * docs/11 rule 3). One place for every screen, so the labels read the same everywhere and a rename
 * is one edit here plus the docs.
 *
 * These are data-freshness labels, never statuses: they never change a colour, a count or a filter.
 * The DATOMS status value `offline` is a different thing and is always shown as DATOMS reported it
 * (`StatusTag`); the Nexus label for "no packet for `display.offline_after_seconds`" is `offline` below.
 */
export const FRESHNESS_LABELS = {
  /** The newest packet is older than `display.stale_after_seconds` (the API's `stale: true`). */
  stale: 'Stale',
  /**
   * No packet for `display.offline_after_seconds`, 24 h by default (the API's `offline: true`).
   * Not "Offline": that word is a DATOMS status value with another meaning (no reading for 300 s),
   * so the Nexus label says what it measures (Q78 (b), Ahmed 2026-12-04).
   */
  offline: 'No data for 24 h',
  /** The asset has no packet at all (ADR 0010). */
  noData: 'No data yet',
  /** Before the time of a fresh packet. */
  updated: 'Updated',
  /** Before the time of the last packet when a label is shown. */
  lastData: 'last data',
} as const;

/** The label of a missing DATOMS status (an asset with no stored status, or a blank one). */
export const NO_STATUS_LABEL = 'No status yet';

/**
 * The freshness label of an asset from the API's two flags, or `null` when the data is fresh.
 * Offline wins over stale (an offline asset is also stale, ADR 0013). Nothing is worked out here.
 */
export function freshnessLabel(flags: { stale: boolean; offline: boolean }): string | null {
  if (flags.offline) return FRESHNESS_LABELS.offline;
  if (flags.stale) return FRESHNESS_LABELS.stale;
  return null;
}

/**
 * The freshness counts of a summary as text parts, only those above zero: "2 stale" (stale but not
 * offline: the API's `stale` includes `offline`), the offline count and "3 no data yet". Counting
 * records is allowed (ADR 0014); the labels are the ones above, in lower case inside a sentence.
 */
export function freshnessCountParts(counts: {
  stale: number;
  offline: number;
  noData: number;
}): { key: 'stale' | 'offline' | 'noData'; count: number; label: string }[] {
  return [
    {
      key: 'stale' as const,
      count: counts.stale - counts.offline,
      label: lowerFirst(FRESHNESS_LABELS.stale),
    },
    { key: 'offline' as const, count: counts.offline, label: lowerFirst(FRESHNESS_LABELS.offline) },
    { key: 'noData' as const, count: counts.noData, label: lowerFirst(FRESHNESS_LABELS.noData) },
  ].filter((part) => part.count > 0);
}

/** "No data for 24 h" reads "no data for 24 h" inside a sentence; the rest of the text is kept. */
function lowerFirst(text: string): string {
  return text.charAt(0).toLowerCase() + text.slice(1);
}
