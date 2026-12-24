import { describe, expect, it } from 'vitest';
import type {
  MaterialPackageApiInsert,
  MaterialPackageApiUpdate,
  MaterialsImportApiInsert,
  MaterialsPackageHistoryApiInsert,
  MaterialsStatusLabelApiInsert,
  MaterialsStatusLabelApiUpdate,
} from '../src/index.js';

/**
 * The API's insert and update types for the schema materials follow the column grants of migration 0029, so a wrong
 * write fails at compile time (`pnpm typecheck` checks the @ts-expect-error lines).
 */
describe('materials API write types (compile-time)', () => {
  const ID = '00000000-0000-4000-8000-000000000001';

  it('allow the granted columns only', () => {
    const anImport: MaterialsImportApiInsert = {
      project_id: ID,
      source_system: 'materials_sheet',
      file_name: 'store list.xlsx',
      file_sha256: 'a'.repeat(64),
      file_bytes: 1024,
      column_map_version: 1,
      counts: { rows: 1, created: 1, changed: 0, retired: 0, restored: 0, unchanged: 0 },
      imported_by: ID,
    };
    const created: MaterialPackageApiInsert = {
      project_id: ID,
      source_system: 'materials_sheet',
      external_id: 'CH-001',
      serial_no: ' CH-001',
      package: 'Chillers',
      source_state: 'Ordered',
      required_on_site_date: '2027-02-01',
      last_import_id: ID,
    };
    const retired: MaterialPackageApiUpdate = { retired_at: new Date(), last_import_id: ID };
    const restored: MaterialPackageApiUpdate = { retired_at: null, source_state: 'Delivered', last_import_id: ID };
    const entry: MaterialsPackageHistoryApiInsert = {
      package_id: ID,
      project_id: ID,
      import_id: ID,
      change: 'changed',
      source_state: 'Delivered',
      changed_fields: { status: { before: 'Ordered', after: 'Delivered' } },
    };
    const label: MaterialsStatusLabelApiInsert = {
      source_system: 'materials_sheet',
      source_value: 'Delivered',
      display_tone: 'positive',
      updated_by: ID,
    };
    const tone: MaterialsStatusLabelApiUpdate = { display_tone: 'neutral', sort_order: 2, updated_by: ID };

    // @ts-expect-error an import is never backdated
    const backdated: MaterialsImportApiInsert = { ...anImport, imported_at: new Date() };
    // @ts-expect-error a new material is live
    const bornRetired: MaterialPackageApiInsert = { ...created, retired_at: new Date() };
    // @ts-expect-error the sheet does not place a material (step 1)
    const placed: MaterialPackageApiInsert = { ...created, zone_id: ID };
    // @ts-expect-error a material never moves to another project
    const moved: MaterialPackageApiUpdate = { project_id: ID };
    // @ts-expect-error the identity of a row never changes
    const renamed: MaterialPackageApiUpdate = { external_id: 'CH-002' };
    // @ts-expect-error created_at is the database's
    const aged: MaterialPackageApiUpdate = { created_at: new Date() };
    // @ts-expect-error the timeline keeps the database's own time
    const rewritten: MaterialsPackageHistoryApiInsert = { ...entry, at: new Date() };
    // @ts-expect-error a change is one of the four words of the contract
    const deleted: MaterialsPackageHistoryApiInsert = { ...entry, change: 'deleted' };
    // @ts-expect-error `unknown` cannot be picked: it means "no admin has mapped the word"
    const unknown: MaterialsStatusLabelApiInsert = { ...label, display_tone: 'unknown' };
    // @ts-expect-error the word itself is never changed
    const reworded: MaterialsStatusLabelApiUpdate = { source_value: 'Other' };
    expect([
      anImport,
      created,
      retired,
      restored,
      entry,
      label,
      tone,
      backdated,
      bornRetired,
      placed,
      moved,
      renamed,
      aged,
      rewritten,
      deleted,
      unknown,
      reworded,
    ]).toHaveLength(17);
  });
});
