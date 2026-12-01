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
  /**
   * Renderer key: `project|token` for a project, `token|icon` for an asset, plus `|sel` when
   * selected (`projectKey` and `pinKey` in symbols.ts).
   */
  symbol: string;
}

/** The `icon` attribute of a project feature: every project draws the same site glyph. */
export const PROJECT_ICON = 'site';

/**
 * The unique-value key of a marker's symbol: what colour, whether it is ringed and, for an asset,
 * which icon. A project's key has no icon (one site glyph for all) and a `project|` prefix.
 */
export function symbolKey(
  marker: Pick<MapMarker, 'kind' | 'icon' | 'selected'>,
  token: string,
): string {
  const sel = marker.selected ? '|sel' : '';
  if (marker.kind === 'project') return `project|${token}${sel}`;
  return `${token}|${normalizeIconKey(marker.icon)}${sel}`;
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
      icon: marker.kind === 'project' ? PROJECT_ICON : normalizeIconKey(marker.icon),
      token,
      symbol: symbolKey(marker, token),
    },
    lat: marker.lat,
    lng: marker.lng,
  };
}

/** A drawn or hit feature, as far as finding its marker goes. */
export interface FeatureRef {
  attributes?: Record<string, unknown> | null | undefined;
  getObjectId?: (() => unknown) | undefined;
}

/**
 * The marker id of a feature the layer drew or a click hit, found through its object id (`oid`),
 * which every feature carries. A client-side layer hands back only the fields it draws with (the
 * symbol key, the label), not `id`, so reading `attributes.id` alone found no marker and a click on
 * a marker did nothing. `ids` maps the layer's object ids to marker ids.
 */
export function markerIdOf(
  feature: FeatureRef,
  ids: ReadonlyMap<number, string>,
): string | undefined {
  const raw = feature.getObjectId?.() ?? feature.attributes?.['oid'];
  const byOid = raw == null ? undefined : ids.get(Number(raw));
  if (byOid) return byOid;
  const id = feature.attributes?.['id'];
  return typeof id === 'string' && id !== '' ? id : undefined;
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
