import type { Insertable, Updateable } from 'kysely';
import type { EventsDataIssue } from './types.js';

/**
 * What the API may write to events.data_issue (migration 0021, ADR 0016; DI-02 security review I3). The column grants
 * refuse anything else at run time (42501); these types make a wrong insert or update fail at compile time first.
 *
 * Insert: the report columns only. Never `id`, `reported_at` (no backdating), `status` or the resolution (no
 * pre-resolved report), nor `updated_at`. `reported_by` is the caller from the token, never the request body.
 */
export type DataIssueApiInsert = Omit<
  Insertable<EventsDataIssue>,
  'id' | 'reported_at' | 'status' | 'resolved_at' | 'resolved_by' | 'resolution_note' | 'updated_at'
>;

/**
 * Update: the status and the resolution the API chooses. `resolved_at` is stamped by the trigger
 * data_issue_resolution_guard (which also clears the resolution on reopen), `updated_at` by the touch trigger.
 */
export type DataIssueApiUpdate = Pick<
  Updateable<EventsDataIssue>,
  'status' | 'resolved_by' | 'resolution_note'
>;
