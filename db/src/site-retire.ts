import { sql } from 'kysely';
import type { Database } from './kysely.js';

/**
 * The miss rule of a site record (docs/07 section 6, D21-06e; Q131), in one place for its two users: the worker, which
 * retires a site by itself, and the admin action "retire this site" (D21-06j). Both must mean the same by "due".
 *
 * The start of the oldest of the last `count` catalogue runs with a complete, non-empty site walk. A site whose
 * `last_seen_at` is before it was missing from all of them. Undefined when fewer are on record: then nothing is due.
 *
 * - An empty list counts for nothing (Q131): that run is skipped, so it is no miss and does not reset the count.
 * - The worker passes `catalogue.retire_after_misses - 1`, because its own walk is the last miss and is not on record
 *   yet; a reader after the run passes `catalogue.retire_after_misses`.
 */
export async function loadSiteRetireBaseline(
  db: Database,
  sourceSystem: string,
  count: number,
): Promise<Date | undefined> {
  if (count < 1) return undefined;
  const rows = await db
    .selectFrom('integration.sync_run')
    .select('started_at')
    .where('source_system', '=', sourceSystem)
    .where('job', '=', 'catalogue_sync')
    .where('status', 'in', ['ok', 'partial'])
    .where(sql<boolean>`details->'sites'->>'complete' = 'true'`)
    .where(sql<boolean>`details->'sites'->>'listed' <> '0'`)
    .orderBy('started_at', 'desc')
    .orderBy('id', 'desc')
    .limit(count)
    .execute();
  return rows.length < count ? undefined : rows[rows.length - 1]!.started_at;
}
