import type { ModuleKey } from '@nexus/shared';

/**
 * What the API says about each module key: its display name and its place in the tab list (05 section 7.1: "the
 * display name and the source name come from the API; the tab order is the order of the list the API returns").
 * The keys are Nexus's own short technical list (`MODULE_KEYS`, the CHECK of `core.project_module.module_key`), so
 * their names are Nexus's own words too, in one place. `satisfies Record<ModuleKey, string>` makes a new key fail
 * the type check until it has a name. A source name is never written here: it is `core.source_system.name`.
 */
export const MODULE_NAMES = {
  site_layout: 'Site layout',
  equipment: 'Equipment',
  energy: 'Energy',
  manpower: 'Manpower',
  trips: 'Trips',
  materials: 'Materials',
  cctv: 'CCTV',
} as const satisfies Record<ModuleKey, string>;

/** The tab order: the order of the keys of `MODULE_NAMES`. */
export const MODULE_TAB_ORDER: readonly ModuleKey[] = Object.keys(MODULE_NAMES) as ModuleKey[];
