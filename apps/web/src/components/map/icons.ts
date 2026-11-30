/**
 * The asset-type icon set of the site map (S4-05, docs/09 section 4). The map draws one icon per
 * asset type; this file maps the API's asset type code (`core.asset_type.code`, for example
 * `diesel_generator`) to an icon key. It lists icon keys, not asset names a screen shows: every
 * label on screen comes from the API. A code with no entry, and a missing type, use `generic`.
 *
 * There is deliberately no hoist icon: the DATOMS API has no hoist category (ADR 0014,
 * docs/scope/api-availability.md R-21), so a hoist type would be drawn as `generic`.
 */
export const ASSET_ICON_KEYS = [
  'tower-crane',
  'generator',
  'fuel-tank',
  'solar',
  'mains',
  'forklift',
  'boom-lift',
  'bus',
  'truck',
  'generic',
] as const;

export type AssetIconKey = (typeof ASSET_ICON_KEYS)[number];

/** Asset type code to icon key. The keys match `core.asset_type.icon` in db/schema.sql. */
const ICON_BY_TYPE_CODE: Readonly<Record<string, AssetIconKey>> = {
  tower_crane: 'tower-crane',
  diesel_generator: 'generator',
  fuel_tank: 'fuel-tank',
  solar: 'solar',
  mains: 'mains',
  forklift: 'forklift',
  boom_lift: 'boom-lift',
  bus: 'bus',
  truck: 'truck',
};

export function isAssetIconKey(key: string): key is AssetIconKey {
  return (ASSET_ICON_KEYS as readonly string[]).includes(key);
}

/** The icon for an asset type code (`GET /assets` `assetType`); `generic` when unknown or null. */
export function iconForAssetType(code: string | null | undefined): AssetIconKey {
  if (!code) return 'generic';
  return ICON_BY_TYPE_CODE[code] ?? 'generic';
}

/** Any icon string a marker carries, as a key the adapter can draw. */
export function normalizeIconKey(icon: string): AssetIconKey {
  return isAssetIconKey(icon) ? icon : 'generic';
}
