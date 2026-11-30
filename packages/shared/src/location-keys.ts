/**
 * The bulk parameter keys that carry a position (ordinary parameters in the DATOMS rows; not assumed to
 * be "the" location, Q22). Shared so the worker redaction and the API read path use one list (Q55).
 * Matched case-insensitively.
 */
export const LOCATION_PARAMETER_KEYS: readonly string[] = [
  'lat',
  'long',
  'lng',
  'lon',
  'latitude',
  'longitude',
  'gps_lat',
  'gps_long',
  'gps_lon',
  'gps_lng',
];

/** Keys whose value is a position object (`{ lat, lng }`, a GeoJSON point ...) rather than one coordinate. */
const POSITION_OBJECT_KEYS: readonly string[] = ['location', 'position'];

function isPositionKey(key: string, value: unknown): boolean {
  const k = key.trim().toLowerCase();
  if (LOCATION_PARAMETER_KEYS.includes(k) || k.startsWith('gps_')) return true;
  return POSITION_OBJECT_KEYS.includes(k) && value !== null && typeof value === 'object';
}

/**
 * A copy of a nameplate or other source object without any position, at every depth (Q55): a key whose
 * lower-case, trimmed form is in LOCATION_PARAMETER_KEYS or starts with `gps_`, and `location` / `position`
 * objects. Used where positions must not leave the API (the equipment list always; the device card when the
 * asset's category is withheld).
 */
export function stripPositionKeys(value: Record<string, unknown>): Record<string, unknown> {
  const walk = (v: unknown, depth: number): unknown => {
    if (depth > 20) return null;
    if (Array.isArray(v)) return v.map((x) => walk(x, depth + 1));
    if (v === null || typeof v !== 'object') return v;
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
      if (!isPositionKey(k, x)) out[k] = walk(x, depth + 1);
    }
    return out;
  };
  return walk(value, 0) as Record<string, unknown>;
}
