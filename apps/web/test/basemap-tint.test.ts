import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  BASEMAP_TINT_TOKENS,
  hasTint,
  labelRoles,
  paletteFrom,
  roleOf,
  tintStyleLayers,
  type BasemapPalette,
  type StyleLayerLike,
} from '../src/components/map/arcgis/basemapTint';
import { BASEMAP_BY_MODE, BASEMAP_TINT } from '../src/components/map/arcgis/settings';

/*
 * The Slate tint of the 2D basemap (UI-01, docs/11 "Map basemap"), on a synthetic style shaped like Esri's Dark Gray
 * Canvas (base and reference styles of `arcgis/dark-gray`: layer ids "Category/sub", `source-layer` names of Esri's
 * vector tile schema). The colours are Esri's, as its style has them.
 */
const ESRI_STYLE: StyleLayerLike[] = [
  { id: 'background', type: 'background', paint: { 'background-color': '#1d2224' } },
  {
    id: 'Marine area/1',
    type: 'fill',
    'source-layer': 'Marine area',
    paint: { 'fill-color': '#1d2224' },
  },
  {
    id: 'Land/Not ice',
    type: 'fill',
    'source-layer': 'Land',
    paint: {
      'fill-color': {
        stops: [
          [0, '#3b3c3c'],
          [15, '#323333'],
        ],
      },
      'fill-opacity': 1,
    },
  },
  {
    id: 'Urban area',
    type: 'fill',
    'source-layer': 'Urban area',
    paint: { 'fill-color': '#2f3030' },
  },
  {
    id: 'Building',
    type: 'fill',
    'source-layer': 'Building',
    paint: { 'fill-color': '#383939', 'fill-outline-color': '#2e2f2f' },
  },
  {
    id: 'Special area of interest/Garden path',
    type: 'fill',
    'source-layer': 'Special area of interest',
    paint: { 'fill-pattern': 'Garden path', 'fill-outline-color': '#ebe8e8' },
  },
  {
    id: 'Water line/Stream',
    type: 'line',
    'source-layer': 'Water line',
    paint: { 'line-color': '#2b2e2f' },
  },
  {
    id: 'Road/Local/0',
    type: 'line',
    'source-layer': 'Road',
    paint: { 'line-color': '#414242', 'line-width': 1 },
  },
  {
    id: 'Road/Freeway Motorway/1',
    type: 'line',
    'source-layer': 'Road',
    paint: { 'line-color': '#4a4b4b' },
  },
  {
    id: 'Boundary line/Admin0/0',
    type: 'line',
    'source-layer': 'Boundary line',
    paint: { 'line-color': '#4a4c4c' },
  },
  {
    id: 'Boundary line/Admin1/0',
    type: 'line',
    'source-layer': 'Boundary line',
    paint: { 'line-color': '#3f4040' },
  },
  {
    id: 'City large scale/medium',
    type: 'symbol',
    'source-layer': 'City large scale',
    paint: { 'text-color': '#e1e3de', 'text-halo-color': '#212121' },
  },
  {
    id: 'Water point/Sea or ocean',
    type: 'symbol',
    'source-layer': 'Water point',
    paint: { 'text-color': '#707374', 'text-halo-color': '#1d2224' },
  },
  // Things the tint does not know keep Esri's colours.
  {
    id: 'Contour/Index',
    type: 'line',
    'source-layer': 'Contour',
    paint: { 'line-color': '#333333' },
  },
  { id: 'Hillshade', type: 'raster' },
];

const PALETTE: BasemapPalette = {
  sea: 'sea',
  coast: 'coast',
  land: 'land',
  landOther: 'landOther',
  road: 'road',
  roadMajor: 'roadMajor',
  emirate: 'emirate',
  border: 'border',
  label: 'label',
  seaLabel: 'seaLabel',
  halo: 'halo',
};

const changes = Object.fromEntries(
  tintStyleLayers(ESRI_STYLE, PALETTE).map((c) => [c.id, c.paint]),
);

describe('basemap tint (UI-01)', () => {
  it('2D is the dark vector basemap, tinted; satellite and 3D stay imagery', () => {
    expect(BASEMAP_BY_MODE['2d']).toBe('arcgis/dark-gray');
    expect(BASEMAP_BY_MODE.satellite).toBe('arcgis/imagery');
    expect(BASEMAP_BY_MODE['3d']).toBe('arcgis/imagery');
    expect(BASEMAP_TINT).toBe(true);
  });

  it('classifies by layer type and category, not by a list of names', () => {
    expect(roleOf({ id: 'anything', type: 'background' })).toBe('sea');
    expect(roleOf({ id: 'x', type: 'fill', 'source-layer': 'Water area' })).toBe('sea');
    expect(roleOf({ id: 'Land/Ice', type: 'fill' })).toBe('land');
    expect(roleOf({ id: 'x', type: 'fill', 'source-layer': 'Park or farming' })).toBe('landOther');
    expect(roleOf({ id: 'Road/Major, ramp or traffic circle/0', type: 'line' })).toBe('roadMajor');
    expect(roleOf({ id: 'Trail or path/1', type: 'line' })).toBe('road');
    expect(roleOf({ id: 'Boundary line/Disputed admin0/0', type: 'line' })).toBe('border');
    expect(roleOf({ id: 'Boundary line/Admin2/0', type: 'line' })).toBe('emirate');
    expect(roleOf({ id: 'Something new', type: 'fill' })).toBeNull();
    expect(labelRoles({ id: 'Marine waterbody/label', type: 'symbol' })?.text).toBe('seaLabel');
    expect(labelRoles({ id: 'Road/label/Local', type: 'symbol' })?.text).toBe('label');
  });

  it('sets sea, land, roads, boundaries, labels and halos to their palette colours', () => {
    expect(changes['background']).toEqual({ 'background-color': 'sea' });
    expect(changes['Marine area/1']).toEqual({ 'fill-color': 'sea' });
    expect(changes['Land/Not ice']).toEqual({ 'fill-color': 'land', 'fill-opacity': 1 });
    expect(changes['Urban area']).toEqual({ 'fill-color': 'landOther' });
    expect(changes['Building']).toEqual({
      'fill-color': 'landOther',
      'fill-outline-color': 'landOther',
    });
    expect(changes['Water line/Stream']).toEqual({ 'line-color': 'coast' });
    expect(changes['Road/Local/0']).toEqual({ 'line-color': 'road', 'line-width': 1 });
    expect(changes['Road/Freeway Motorway/1']).toEqual({ 'line-color': 'roadMajor' });
    expect(changes['Boundary line/Admin0/0']).toEqual({ 'line-color': 'border' });
    expect(changes['Boundary line/Admin1/0']).toEqual({ 'line-color': 'emirate' });
    expect(changes['City large scale/medium']).toEqual({
      'text-color': 'label',
      'text-halo-color': 'halo',
    });
    expect(changes['Water point/Sea or ocean']).toEqual({
      'text-color': 'seaLabel',
      'text-halo-color': 'halo',
    });
  });

  it('leaves what it cannot classify, and patterned fills, as Esri drew them', () => {
    expect(changes['Contour/Index']).toBeUndefined();
    expect(changes['Hillshade']).toBeUndefined();
    expect(changes['Special area of interest/Garden path']).toBeUndefined();
  });

  it('a role without a token colour is left alone; no tokens at all means no tint', () => {
    const partial = { ...PALETTE, road: '', roadMajor: '' };
    const ids = tintStyleLayers(ESRI_STYLE, partial).map((c) => c.id);
    expect(ids).not.toContain('Road/Local/0');
    expect(ids).toContain('Land/Not ice');
    expect(hasTint(paletteFrom(() => ''))).toBe(false);
  });

  it('reads every role from a --map-* token that tokens.css defines in dark', () => {
    const css = readFileSync(resolve(process.cwd(), 'src/styles/tokens.css'), 'utf8');
    const dark = css.slice(css.indexOf("[data-theme='dark']"));
    for (const token of Object.values(BASEMAP_TINT_TOKENS)) {
      expect(dark, token).toMatch(new RegExp(`--${token}:\\s*#[0-9a-f]{6};`));
    }
    const palette = paletteFrom((token) => `var(--${token})`);
    expect(palette.label).toBe('var(--map-label)');
  });
});
