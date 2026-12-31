/*
 * The Slate tint of the 2D basemap (docs/11 "Map basemap"). Esri's dark vector basemap (`arcgis/dark-gray`) is
 * loaded from the basemap styles service; at load, each style layer that can be classified by its type and its
 * category (the source layer of Esri's vector tile schema, else the first part of the layer id) gets one colour of
 * the `--map-*` tokens. A layer it cannot classify keeps Esri's own dark value. Pure functions only: the SDK calls
 * are in factory.ts.
 */

/** The colours of the tint, by role. An empty value (a theme without the token) leaves that role as Esri drew it. */
export interface BasemapPalette {
  sea: string;
  coast: string;
  land: string;
  landOther: string;
  road: string;
  roadMajor: string;
  emirate: string;
  border: string;
  label: string;
  seaLabel: string;
  halo: string;
}

/** The token of each role in tokens.css (dark block). */
export const BASEMAP_TINT_TOKENS: Record<keyof BasemapPalette, string> = {
  sea: 'map-sea',
  coast: 'map-coast',
  land: 'map-land',
  landOther: 'map-land-other',
  road: 'map-road',
  roadMajor: 'map-road-major',
  emirate: 'map-emirate',
  border: 'map-border',
  label: 'map-label',
  seaLabel: 'map-sea-label',
  halo: 'map-halo',
};

/** The parts of a MapLibre / Esri style layer the tint reads. */
export interface StyleLayerLike {
  id: string;
  type: string;
  'source-layer'?: string;
  paint?: Record<string, unknown>;
}

/** What a style layer draws, as far as the tint is concerned. */
export type BasemapRole = keyof BasemapPalette;

const WATER = /\b(water|marine|ocean|sea|bay|lake|river|stream|canal|reservoir|bathymetry)\b/i;
const ROAD =
  /\b(road|street|highway|freeway|motorway|ramp|ferry|rail|railroad|railway|trail|path|tunnel|bridge)\b/i;
const MAJOR_ROAD = /\b(freeway|motorway|highway|major|primary|trunk|expressway)\b/i;
const BOUNDARY = /\b(boundary|admin)\b/i;
const COUNTRY = /\badmin0\b|\bcountry\b|\bnational\b/i;
const LAND = /^land$/i;
const LAND_COVER =
  /\b(urban|park|openspace|forest|farm|farming|special area|airport|building|cemetery|golf|zoo|pedestrian|beach|sand|wetland|military|hospital|school|education|retail|industrial|grass|vegetation)\b/i;

/** The category of a layer: its source layer in Esri's vector tile schema, else the first part of its id. */
function categoryOf(layer: StyleLayerLike): string {
  return (layer['source-layer'] ?? layer.id.split('/')[0] ?? '').trim();
}

/**
 * The role of a fill, line or background layer, or null when it is something the tint does not know (it then
 * keeps Esri's colour). Labels are handled by `labelRoles`.
 */
export function roleOf(layer: StyleLayerLike): BasemapRole | null {
  const category = categoryOf(layer);
  const both = `${category} ${layer.id}`;
  switch (layer.type) {
    case 'background':
      // Esri's dark basemap paints the sea as the background; land is drawn over it.
      return 'sea';
    case 'fill':
      if (WATER.test(category)) return 'sea';
      if (LAND.test(category)) return 'land';
      if (LAND_COVER.test(category)) return 'landOther';
      return null;
    case 'line':
      if (WATER.test(category)) return 'coast';
      if (BOUNDARY.test(category)) return COUNTRY.test(both) ? 'border' : 'emirate';
      if (ROAD.test(category)) return MAJOR_ROAD.test(both) ? 'roadMajor' : 'road';
      return null;
    default:
      return null;
  }
}

/** The text and halo roles of a label (symbol) layer: water names get the sea label colour. */
export function labelRoles(layer: StyleLayerLike): { text: BasemapRole; halo: BasemapRole } | null {
  if (layer.type !== 'symbol') return null;
  return { text: WATER.test(categoryOf(layer)) ? 'seaLabel' : 'label', halo: 'halo' };
}

/** The paint properties that carry a layer's colour, by layer type. */
const COLOUR_PROPERTIES: Record<string, readonly string[]> = {
  background: ['background-color'],
  fill: ['fill-color', 'fill-outline-color'],
  line: ['line-color'],
};

/**
 * The new paint of one layer, or null when nothing changes: its colour properties set to the palette colour of
 * its role, every other paint property (opacity, width, patterns) as Esri wrote it. A fill drawn with a pattern
 * keeps it.
 */
export function tintedPaint(
  layer: StyleLayerLike,
  palette: BasemapPalette,
): Record<string, unknown> | null {
  const paint = layer.paint ?? {};
  const changes: Record<string, string> = {};
  const labels = labelRoles(layer);
  if (labels) {
    if ('text-color' in paint && palette[labels.text]) changes['text-color'] = palette[labels.text];
    if ('text-halo-color' in paint && palette[labels.halo]) {
      changes['text-halo-color'] = palette[labels.halo];
    }
  } else {
    if ('fill-pattern' in paint) return null;
    const role = roleOf(layer);
    const colour = role ? palette[role] : '';
    if (!colour) return null;
    const properties = COLOUR_PROPERTIES[layer.type] ?? [];
    for (const property of properties) {
      // The outline only where the style has one; the main colour always.
      if (property === properties[0] || property in paint) changes[property] = colour;
    }
  }
  return Object.keys(changes).length > 0 ? { ...paint, ...changes } : null;
}

/** Every change the tint makes to a style: the layer id and its new paint. */
export function tintStyleLayers(
  layers: readonly StyleLayerLike[],
  palette: BasemapPalette,
): { id: string; paint: Record<string, unknown> }[] {
  return layers.flatMap((layer) => {
    const paint = tintedPaint(layer, palette);
    return paint ? [{ id: layer.id, paint }] : [];
  });
}

/** The palette from the tokens; a role whose token is not set in this theme stays as Esri drew it. */
export function paletteFrom(read: (token: string) => string): BasemapPalette {
  return Object.fromEntries(
    Object.entries(BASEMAP_TINT_TOKENS).map(([role, token]) => [role, read(token).trim()]),
  ) as unknown as BasemapPalette;
}

/** True when at least one role has a colour (else the tint is off for this theme). */
export function hasTint(palette: BasemapPalette): boolean {
  return Object.values(palette).some((colour) => colour !== '');
}
