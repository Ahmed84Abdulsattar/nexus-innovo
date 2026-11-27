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
