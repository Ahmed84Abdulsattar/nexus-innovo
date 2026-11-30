import { markerToken } from '../colors';
import { normalizeIconKey } from '../icons';
import type { MapMarker } from '../types';

/**
 * Pure marker-to-feature mapping used by the ArcGIS layer. It imports nothing from @arcgis, so it is
 * unit-tested without the SDK (docs/09 section 7).
 */
export interface FeatureAttributes {
  id: string;
  kind: MapMarker['kind'];
  label: string;
  colorKey: string;
  icon: string;
  /** The state or status token (`state-active`, `status-running`, ...) that colours the symbol. */
  token: string;
  /** Renderer key: the token for a project, `token|icon` (plus `|sel` when selected) for an asset. */
  symbol: string;
}

/** The unique-value key of a marker's symbol: what colour, and for an asset which icon and ring. */
export function symbolKey(
  marker: Pick<MapMarker, 'kind' | 'icon' | 'selected'>,
  token: string,
): string {
  if (marker.kind === 'project') return token;
  return `${token}|${normalizeIconKey(marker.icon)}${marker.selected ? '|sel' : ''}`;
}

export interface FeatureSpec {
  attributes: FeatureAttributes;
  lat: number;
  lng: number;
}

export function toFeatureSpec(marker: MapMarker): FeatureSpec {
  const token = markerToken(marker);
  return {
    attributes: {
      id: marker.id,
      kind: marker.kind,
      label: marker.label,
      colorKey: marker.colorKey,
      icon: normalizeIconKey(marker.icon),
      token,
      symbol: symbolKey(marker, token),
    },
    lat: marker.lat,
    lng: marker.lng,
  };
}

export interface MarkerDiff {
  add: MapMarker[];
  update: MapMarker[];
  /** Marker ids that are no longer present. */
  remove: string[];
}

const changed = (a: MapMarker, b: MapMarker) =>
  a.lat !== b.lat ||
  a.lng !== b.lng ||
  a.colorKey !== b.colorKey ||
  a.label !== b.label ||
  a.icon !== b.icon ||
  Boolean(a.selected) !== Boolean(b.selected) ||
  a.kind !== b.kind;

/** What `applyEdits` must do to turn the layer holding `prev` into one holding `next`. */
export function diffMarkers(prev: ReadonlyMap<string, MapMarker>, next: MapMarker[]): MarkerDiff {
  const seen = new Set<string>();
  const add: MapMarker[] = [];
  const update: MapMarker[] = [];
  for (const marker of next) {
    seen.add(marker.id);
    const old = prev.get(marker.id);
    if (!old) add.push(marker);
    else if (changed(old, marker)) update.push(marker);
  }
  const remove = [...prev.keys()].filter((id) => !seen.has(id));
  return { add, update, remove };
}
