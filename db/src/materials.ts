import type { Insertable, Updateable } from 'kysely';
import type { MaterialsImport, MaterialsMaterialPackage, MaterialsPackageHistory, MaterialsStatusLabel } from './types.js';

/**
 * What the API may write to the schema materials (migration 0029, ADR 0021; docs/06 section 3 item 21). The column
 * grants refuse anything else at run time (42501); these types make a wrong insert or update fail at compile time
 * first. Nobody deletes: a material is retired (`retired_at`), never removed. The worker has no right on the schema.
 */

/** An applied import. Never `imported_at` (no backdating). There is no update type: an import record never changes. */
export type MaterialsImportApiInsert = Omit<Insertable<MaterialsImport>, 'imported_at'>;

/** The columns an uploaded list fills. */
type SheetColumn =
  | 'serial_no'
  | 'package'
  | 'description'
  | 'supplier'
  | 'lpo_number'
  | 'order_date'
  | 'required_on_site_date'
  | 'expected_delivery_date'
  | 'source_state'
  | 'source_updated_at'
  | 'remarks';

/**
 * A new material: its identity, the sheet columns and the import that created it. Never `retired_at` (a new row is
 * live), `created_at`, `updated_at` or the spatial links (not set by the sheet in step 1).
 */
export type MaterialPackageApiInsert = Pick<
  Insertable<MaterialsMaterialPackage>,
  'id' | 'project_id' | 'source_system' | 'external_id' | SheetColumn | 'last_import_id'
>;

/**
 * A change by a later import: the sheet columns, the import, and `retired_at` (set when the file no longer has the
 * row, cleared when the row comes back). Never the identity of the row (`id`, `project_id`, `source_system`,
 * `external_id`) or `created_at`; `updated_at` is stamped by the touch trigger.
 */
export type MaterialPackageApiUpdate = Pick<Updateable<MaterialsMaterialPackage>, SheetColumn | 'last_import_id' | 'retired_at'>;

/** One timeline entry. Never `id` or `at`. There is no update type: the timeline is append-only. */
export type MaterialsPackageHistoryApiInsert = Omit<Insertable<MaterialsPackageHistory>, 'id' | 'at' | 'change'> & {
  change: 'created' | 'changed' | 'retired' | 'restored';
};

/** The tones an admin can pick (CHECK status_label_tone_chk; MATERIAL_LABEL_TONES in @nexus/shared). */
type LabelTone = 'positive' | 'caution' | 'negative' | 'neutral';

/** A tone for a status word. Never `updated_at`. */
export type MaterialsStatusLabelApiInsert = Omit<Insertable<MaterialsStatusLabel>, 'updated_at' | 'display_tone'> & {
  display_tone: LabelTone;
};

/** A changed tone: never the word itself (`source_system`, `source_value`); `updated_at` is the touch trigger's. */
export type MaterialsStatusLabelApiUpdate = Pick<Updateable<MaterialsStatusLabel>, 'sort_order' | 'updated_by'> & {
  display_tone?: LabelTone;
};
