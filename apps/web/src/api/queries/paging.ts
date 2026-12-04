/**
 * The most pages a hook loads on its own (`fetchNextPage` loops). At 500 rows a page this is 20,000
 * rows, the design target for a whole project. A refetch reloads only the pages already loaded, so this
 * also bounds what a poll asks for.
 */
export const MAX_AUTO_PAGES = 40;

/**
 * `getNextPageParam` for the keyset-paged lists: the next cursor, or none when the API has no more,
 * when MAX_AUTO_PAGES pages are loaded, or when the API repeats a cursor it already gave (a loop).
 */
export function nextCursor(
  last: { nextCursor: string | null },
  pages: readonly unknown[],
  _lastParam: string | undefined,
  params: readonly (string | undefined)[],
): string | undefined {
  const cursor = last.nextCursor;
  if (!cursor || pages.length >= MAX_AUTO_PAGES || params.includes(cursor)) return undefined;
  return cursor;
}

/** True when the API said more exist but the hook stopped (page cap or repeated cursor). */
export function stoppedEarly(
  data: { pages: readonly { nextCursor: string | null }[] } | undefined,
  hasNextPage: boolean,
): boolean {
  return !hasNextPage && (data?.pages.at(-1)?.nextCursor ?? null) !== null;
}
