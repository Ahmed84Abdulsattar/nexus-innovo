import { describe, expect, it } from 'vitest';
import type { ProjectModuleApiInsert, ProjectModuleApiUpdate } from '../src/index.js';

/**
 * The API's insert and update types for core.project_module follow the column grants and the guard of migration 0026,
 * so a wrong write fails at compile time (`pnpm typecheck` checks the @ts-expect-error lines).
 */
describe('ProjectModuleApiInsert / ProjectModuleApiUpdate (compile-time)', () => {
  it('allow the granted columns and the two static modules only', () => {
    const insert: ProjectModuleApiInsert = {
      project_id: '00000000-0000-4000-8000-000000000001',
      module_key: 'materials',
      source_system: 'materials_sheet',
      feed_kind: 'static',
      last_data_at: new Date(),
    };
    const layout: ProjectModuleApiInsert = { ...insert, module_key: 'site_layout', source_system: 'bim', last_data_at: null };
    const update: ProjectModuleApiUpdate = { last_data_at: new Date(), retired_at: null };
    // @ts-expect-error equipment rows are the worker's
    const equipment: ProjectModuleApiInsert = { ...insert, module_key: 'equipment' };
    // @ts-expect-error the API never writes a live feed (only a live feed can make a pin blink)
    const live: ProjectModuleApiInsert = { ...insert, feed_kind: 'live' };
    // @ts-expect-error connected_at is never chosen by the API (no backdating)
    const backdated: ProjectModuleApiInsert = { ...insert, connected_at: new Date() };
    // @ts-expect-error the poll interval is written by the worker
    const interval: ProjectModuleApiUpdate = { poll_interval_seconds: 60 };
    // @ts-expect-error the key of a row never changes
    const moved: ProjectModuleApiUpdate = { module_key: 'equipment' };
    expect([insert, layout, update, equipment, live, backdated, interval, moved]).toHaveLength(8);
  });
});
