import type { Insertable, Updateable } from 'kysely';
import type { CoreProjectModule } from './types.js';

/**
 * What the API may write to core.project_module (migration 0026; docs/06 section 3 item 20). The column grants and the
 * trigger project_module_api_guard refuse anything else at run time (42501); these types make a wrong insert or update
 * fail at compile time first. The worker writes the whole row and uses the table type.
 *
 * Insert: a `static` row of the two modules the API feeds itself, `materials` (an applied import) and `site_layout` (a
 * published model version). Never `connected_at` (no backdating), the poll interval, `last_checked_at` or
 * `updated_at`.
 */
export type ProjectModuleApiInsert = Pick<Insertable<CoreProjectModule>, 'project_id' | 'source_system' | 'last_data_at'> & {
  module_key: 'materials' | 'site_layout';
  feed_kind: 'static';
};

/**
 * Update: the last data time, which only moves forward (write `GREATEST(old, new)`; the trigger refuses a time that is
 * cleared, moved back or set more than 5 minutes in the future), and `retired_at`. `updated_at` is stamped by the touch trigger.
 */
export type ProjectModuleApiUpdate = Pick<Updateable<CoreProjectModule>, 'last_data_at' | 'retired_at'>;
