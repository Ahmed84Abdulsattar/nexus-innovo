import { describe, expect, it } from 'vitest';
import { diffMarkers, symbolKey, toFeatureSpec } from '../src/components/map/arcgis/features';
import { GLYPHS, pinDataUri, pinSvg } from '../src/components/map/arcgis/pinSvg';
import {
  ASSET_ICON_KEYS,
  iconForAssetType,
  isAssetIconKey,
  normalizeIconKey,
} from '../src/components/map/icons';
import type { MapMarker } from '../src/components/map/types';

const asset = (over: Partial<MapMarker> = {}): MapMarker => ({
  id: 'a1',
  kind: 'asset',
  lat: 25.2,
  lng: 55.3,
  icon: 'tower-crane',
  colorKey: 'running',
  label: 'Crane',
  ...over,
});

describe('asset type icons (S4-05)', () => {
  it.each([
    ['tower_crane', 'tower-crane'],
    ['diesel_generator', 'generator'],
    ['fuel_tank', 'fuel-tank'],
    ['solar', 'solar'],
    ['mains', 'mains'],
    ['forklift', 'forklift'],
    ['boom_lift', 'boom-lift'],
    ['bus', 'bus'],
    ['truck', 'truck'],
  ])('type code %s uses the %s icon', (code, icon) => {
    expect(iconForAssetType(code)).toBe(icon);
  });

  it('uses the generic icon for an unknown, a missing and an empty type, never a guess from the name', () => {
    expect(iconForAssetType('brand_new_type')).toBe('generic');
    expect(iconForAssetType('Tower crane')).toBe('generic'); // a display name is not a type code
    expect(iconForAssetType(null)).toBe('generic');
    expect(iconForAssetType(undefined)).toBe('generic');
    expect(iconForAssetType('')).toBe('generic');
  });

  it('has no hoist icon: the DATOMS API has no hoist category (ADR 0014)', () => {
    expect(ASSET_ICON_KEYS).not.toContain('hoist');
    expect(iconForAssetType('hoist')).toBe('generic');
    expect(normalizeIconKey('hoist')).toBe('generic');
  });

  it('every icon key has a glyph, and every glyph has an icon key', () => {
    expect(Object.keys(GLYPHS).sort()).toEqual([...ASSET_ICON_KEYS].sort());
    expect(isAssetIconKey('generic')).toBe(true);
    expect(isAssetIconKey('nope')).toBe(false);
  });
});

describe('pin symbols', () => {
  it('keys an asset symbol by status token, icon and selection; a project by state and selection', () => {
    expect(symbolKey(asset(), 'status-running')).toBe('status-running|tower-crane');
    expect(symbolKey(asset({ selected: true }), 'status-running')).toBe(
      'status-running|tower-crane|sel',
    );
    expect(symbolKey(asset({ icon: 'something-new' }), 'status-off')).toBe('status-off|generic');
    // A project has one site glyph whatever its icon, and a prefix so it never meets an asset key.
    expect(symbolKey(asset({ kind: 'project', icon: 'generic' }), 'state-active')).toBe(
      'project|state-active',
    );
    expect(symbolKey(asset({ kind: 'project', icon: 'bus', selected: true }), 'state-active')).toBe(
      'project|state-active|sel',
    );
  });

  it('puts the symbol key, the normalised icon and the status token on the feature', () => {
    const spec = toFeatureSpec(asset({ colorKey: 'idle', icon: 'generator' }));
    expect(spec.attributes).toMatchObject({
      icon: 'generator',
      token: 'status-idle',
      symbol: 'status-idle|generator',
    });
  });

  it('colours by status only: an unmapped status is the neutral token, never another colour', () => {
    expect(toFeatureSpec(asset({ colorKey: 'connected' })).attributes.token).toBe('status-unknown');
    expect(toFeatureSpec(asset({ colorKey: 'offline' })).attributes.token).toBe('status-unknown');
  });

  it('draws a filled badge in the status colour for a known status', () => {
    const svg = pinSvg({
      icon: 'generator',
      color: 'rgb(1, 2, 3)',
      contrast: 'rgb(250, 250, 250)',
      selectedColor: 'rgb(9, 9, 9)',
      hollow: false,
      selected: false,
    });
    expect(svg).toContain('fill="rgb(1, 2, 3)"');
    expect(svg).toContain(GLYPHS.generator);
    expect(svg).not.toContain('rgb(9, 9, 9)'); // no selection ring
  });

  it('draws unknown as a hollow badge: an outline in the colour, not a fill', () => {
    const svg = pinSvg({
      icon: 'generic',
      color: 'rgb(1, 2, 3)',
      contrast: 'rgb(250, 250, 250)',
      selectedColor: 'rgb(9, 9, 9)',
      hollow: true,
      selected: false,
    });
    expect(svg).toContain('stroke="rgb(1, 2, 3)" stroke-width="3"');
    expect(svg).not.toContain('fill="rgb(1, 2, 3)"');
  });

  it('adds a ring for the selected asset, in 2D and 3D alike (one symbol set)', () => {
    const svg = pinSvg({
      icon: 'bus',
      color: 'rgb(1, 2, 3)',
      contrast: 'rgb(250, 250, 250)',
      selectedColor: 'rgb(9, 9, 9)',
      hollow: false,
      selected: true,
    });
    expect(svg).toContain('stroke="rgb(9, 9, 9)"');
  });

  it('is a self-contained data URI (no network request for an icon)', () => {
    const uri = pinDataUri({
      icon: 'solar',
      color: 'red',
      contrast: 'white',
      selectedColor: 'black',
      hollow: false,
      selected: false,
    });
    expect(uri.startsWith('data:image/svg+xml')).toBe(true);
    expect(decodeURIComponent(uri.split(',')[1]!)).toContain('<svg');
  });
});

describe('diffMarkers with selection', () => {
  it('updates only the markers whose selection or status changed (applyEdits)', () => {
    const prev = new Map([asset({ id: 'a' }), asset({ id: 'b' })].map((m) => [m.id, m]));
    const diff = diffMarkers(prev, [
      asset({ id: 'a', selected: true }),
      asset({ id: 'b', colorKey: 'off' }),
    ]);
    expect(diff.update.map((m) => m.id)).toEqual(['a', 'b']);
    const same = diffMarkers(prev, [asset({ id: 'a' }), asset({ id: 'b' })]);
    expect(same.update).toEqual([]);
  });
});
