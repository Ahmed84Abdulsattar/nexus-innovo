import { describe, expect, it } from 'vitest';
import {
  PIN_FIT_MARGIN,
  SCALE_PER_RESOLUTION,
  fitCamera,
  fitPadding,
  formatClusterPoints,
  formatPinPoints,
  nextScaleOut,
  pointsInside,
  resolutionOf,
  scaleForZoom,
  selectScale,
  shouldAnimate,
  snapScaleOut,
  toMercator,
  zoomForScale,
  type Camera,
  type LngLat,
  type ViewPadding,
  type ViewSize,
} from '../src/components/map/arcgis/camera';
import {
  FIT_MIN_SCALE,
  SELECT_CLOSEST_SCALE,
  SELECT_FURTHEST_SCALE,
} from '../src/components/map/arcgis/settings';

// The six positioned mock assets of sample project 01 (src/test/projectLive.ts): a site about
// 190 m wide and 270 m tall in Abu Dhabi.
const SITE: LngLat[] = [
  [24.4506, 54.3796],
  [24.4495, 54.3807],
  [24.4502, 54.3811],
  [24.4491, 54.3794],
  [24.4489, 54.3803],
  [24.4513, 54.3805],
].map(([lat, lng]) => ({ lat: lat!, lng: lng! }));

// The site map sizes the real-key run reported: 1440 x 900 and 390 x 844 pages.
const XL: ViewSize = { width: 887, height: 674 };
const SM: ViewSize = { width: 356, height: 504 };

// Two real tiling schemes. Esri's vector basemaps (2D) use 512 px tiles: their level n is level
// n + 1 of the 256 px raster scheme (imagery). The same zoom number is a different scale.
const RASTER_256 = Array.from({ length: 24 }, (_, z) => 591657527.591555 / 2 ** z);
const VECTOR_512 = Array.from({ length: 23 }, (_, z) => 295828763.7957775 / 2 ** z);

/** Where a point lands in the view (pixels from the top-left) for a camera, as MapView draws it. */
function project(p: LngLat, cam: Camera, size: ViewSize, pad: ViewPadding) {
  const res = resolutionOf(cam.scale);
  const c = toMercator(cam);
  const m = toMercator(p);
  // The view centre is the middle of the padded area.
  const cx = pad.left + (size.width - pad.left - pad.right) / 2;
  const cy = pad.top + (size.height - pad.top - pad.bottom) / 2;
  return { x: cx + (m.x - c.x) / res, y: cy - (m.y - c.y) / res };
}

describe('fitCamera (S4-05 fix: frame every pin on any basemap)', () => {
  for (const [name, size] of [
    ['1440', XL],
    ['390', SM],
  ] as const) {
    for (const [scheme, lods] of [
      ['512 px vector levels', VECTOR_512],
      ['256 px raster levels', RASTER_256],
      ['no levels', []],
    ] as const) {
      it(`puts every pin, its badge and its label inside the padded view at ${name} with ${scheme}`, () => {
        const pad = fitPadding(size.width);
        const cam = fitCamera(SITE, size, pad, { minScale: FIT_MIN_SCALE, lodScales: lods })!;
        if (lods.length > 0) expect(lods).toContain(cam.scale); // a basemap level: sharp tiles
        for (const p of SITE) {
          const { x, y } = project(p, cam, size, pad);
          expect(x).toBeGreaterThanOrEqual(pad.left + PIN_FIT_MARGIN.left - 0.5);
          expect(x).toBeLessThanOrEqual(size.width - pad.right - PIN_FIT_MARGIN.right + 0.5);
          expect(y).toBeGreaterThanOrEqual(pad.top + PIN_FIT_MARGIN.top - 0.5);
          expect(y).toBeLessThanOrEqual(size.height - pad.bottom - PIN_FIT_MARGIN.bottom + 0.5);
        }
      });
    }

    it(`picks the same scale at ${name} whichever numbering the levels use`, () => {
      const pad = fitPadding(size.width);
      const vector = fitCamera(SITE, size, pad, { minScale: 1, lodScales: VECTOR_512 })!;
      const raster = fitCamera(SITE, size, pad, { minScale: 1, lodScales: RASTER_256 })!;
      expect(vector.scale).toBeCloseTo(raster.scale, 3);
    });

    it(`uses the closest level that fits at ${name}: one level closer would not`, () => {
      const pad = fitPadding(size.width);
      const cam = fitCamera(SITE, size, pad, { minScale: 1, lodScales: VECTOR_512 })!;
      const closer = { ...cam, scale: cam.scale / 2 };
      const xs = SITE.map((p) => project(p, closer, size, pad).x);
      const ys = SITE.map((p) => project(p, closer, size, pad).y);
      const roomX = size.width - pad.left - pad.right - PIN_FIT_MARGIN.left - PIN_FIT_MARGIN.right;
      const roomY = size.height - pad.top - pad.bottom - PIN_FIT_MARGIN.top - PIN_FIT_MARGIN.bottom;
      const tooBig =
        Math.max(...xs) - Math.min(...xs) > roomX || Math.max(...ys) - Math.min(...ys) > roomY;
      expect(tooBig).toBe(true);
    });
  }

  it('centres the pins in the room left by an uneven margin', () => {
    const pad = { top: 0, right: 0, bottom: 0, left: 0 };
    const margin = { top: 100, right: 0, bottom: 0, left: 0 };
    const cam = fitCamera(SITE, XL, pad, { minScale: FIT_MIN_SCALE, margin })!;
    const ys = SITE.map((p) => project(p, cam, XL, pad).y);
    const mid = (Math.min(...ys) + Math.max(...ys)) / 2;
    expect(mid).toBeCloseTo(100 + (XL.height - 100) / 2, 0);
  });

  it('never goes closer than the minimum scale: one pin keeps its streets', () => {
    const one = fitCamera([SITE[0]!], XL, fitPadding(XL.width), {
      minScale: FIT_MIN_SCALE,
      lodScales: VECTOR_512,
    })!;
    expect(one.scale).toBeGreaterThanOrEqual(FIT_MIN_SCALE * 0.999);
    expect(one.lng).toBeCloseTo(SITE[0]!.lng, 6);
  });

  it('is undefined with no pins or before the view has a size', () => {
    expect(fitCamera([], XL, fitPadding(XL.width), { minScale: 1 })).toBeUndefined();
    expect(
      fitCamera(SITE, { width: 0, height: 0 }, fitPadding(0), { minScale: 1 }),
    ).toBeUndefined();
  });

  it('falls back to the furthest level when the padding leaves no room', () => {
    const cam = fitCamera(SITE, { width: 50, height: 50 }, fitPadding(50), {
      minScale: 1,
      lodScales: VECTOR_512,
    })!;
    expect(cam.scale).toBe(VECTOR_512[0]);
  });

  it('converts scale and resolution with 96 dpi', () => {
    expect(resolutionOf(4513.988705)).toBeCloseTo(1.194, 3);
    expect(SCALE_PER_RESOLUTION).toBeCloseTo(3779.52, 2);
  });
});

describe('basemap levels', () => {
  it('snaps out to the closest level that is not closer, never in', () => {
    expect(snapScaleOut(3000, VECTOR_512)).toBeCloseTo(4513.99, 1);
    expect(snapScaleOut(4513.988705, VECTOR_512)).toBeCloseTo(4513.99, 1);
    expect(snapScaleOut(1e12, VECTOR_512)).toBe(VECTOR_512[0]);
    expect(snapScaleOut(3000, [])).toBe(3000);
  });

  it('steps out one level at a time (doubling with no levels)', () => {
    expect(nextScaleOut(VECTOR_512[17]!, VECTOR_512)).toBe(VECTOR_512[16]);
    expect(nextScaleOut(1000, [])).toBe(2000);
  });

  it('checks drawn points against the padded view with an inset', () => {
    const pad = { top: 10, right: 10, bottom: 10, left: 10 };
    expect(pointsInside([{ x: 30, y: 30 }], { width: 100, height: 100 }, pad, 16)).toBe(true);
    expect(pointsInside([{ x: 20, y: 30 }], { width: 100, height: 100 }, pad, 16)).toBe(false);
    expect(pointsInside([{ x: 50, y: 99 }], { width: 100, height: 100 }, pad, 16)).toBe(false);
  });
});

describe('page zoom numbers (portfolio pick, a project with one pin or none)', () => {
  it('turns a standard zoom into its scale and back', () => {
    expect(scaleForZoom(17)).toBeCloseTo(4513.99, 1);
    expect(scaleForZoom(12)).toBeCloseTo(144447.64, 1);
    expect(zoomForScale(scaleForZoom(7))).toBeCloseTo(7, 9);
  });

  it('shows the same scale on the 2D vector basemap and the imagery, not one level closer in 2D', () => {
    for (const zoom of [7, 12, 15, 17]) {
      const vector = snapScaleOut(scaleForZoom(zoom), VECTOR_512);
      const imagery = snapScaleOut(scaleForZoom(zoom), RASTER_256);
      expect(vector).toBeCloseTo(imagery, 3);
      expect(vector).toBeCloseTo(scaleForZoom(zoom), 3);
      // The bug this guards: the vector basemap's level 17 is the imagery's level 18.
      expect(vector).toBeCloseTo(VECTOR_512[zoom - 1]!, 3);
    }
  });
});

describe('selection and animation', () => {
  it('keeps the current scale on selection inside the site range', () => {
    expect(selectScale(4000, SELECT_CLOSEST_SCALE, SELECT_FURTHEST_SCALE)).toBe(4000);
    expect(selectScale(500_000, SELECT_CLOSEST_SCALE, SELECT_FURTHEST_SCALE)).toBe(
      SELECT_FURTHEST_SCALE,
    );
    expect(selectScale(500, SELECT_CLOSEST_SCALE, SELECT_FURTHEST_SCALE)).toBe(
      SELECT_CLOSEST_SCALE,
    );
    expect(selectScale(undefined, SELECT_CLOSEST_SCALE, SELECT_FURTHEST_SCALE)).toBe(
      SELECT_CLOSEST_SCALE,
    );
  });

  it('jumps on the first move and on long moves (the flight that left 2D blank), animates short ones', () => {
    expect(shouldAnimate(true, 2257, 2257)).toBe(false);
    expect(shouldAnimate(false, 2_311_162, 2257)).toBe(false); // the UAE to a street
    expect(shouldAnimate(false, 2257, 2257)).toBe(true);
    expect(shouldAnimate(false, 2257, 2257 * 4)).toBe(true); // two levels
    expect(shouldAnimate(false, 2257, 2257 * 8)).toBe(false); // three levels
    expect(shouldAnimate(false, undefined, 2257)).toBe(false);
  });
});

describe('formatPinPoints', () => {
  it('reports whole pixels as JSON for the e2e hook', () => {
    expect(formatPinPoints([{ id: 'a', x: 10.4, y: 20.6, selected: true }])).toBe(
      '[{"id":"a","x":10,"y":21,"selected":true}]',
    );
  });

  it('reports drawn cluster bubbles in whole pixels with their counts', () => {
    expect(formatClusterPoints([{ x: 612.6, y: 471.2, count: 3 }])).toBe(
      '[{"x":613,"y":471,"count":3}]',
    );
    expect(formatClusterPoints([])).toBe('[]');
  });

  it('adds whether the marker is drawn alone once that is known', () => {
    expect(
      formatPinPoints([
        { id: 'a', x: 1, y: 2, selected: false, single: true },
        { id: 'b', x: 3, y: 4, selected: false, single: false },
      ]),
    ).toBe(
      '[{"id":"a","x":1,"y":2,"selected":false,"single":true},{"id":"b","x":3,"y":4,"selected":false,"single":false}]',
    );
  });
});
