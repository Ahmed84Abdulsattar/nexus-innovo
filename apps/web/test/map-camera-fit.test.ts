import { describe, expect, it } from 'vitest';
import {
  MAX_ANIMATED_ZOOM_STEP,
  PIN_FIT_MARGIN,
  fitCamera,
  fitPadding,
  formatPinPoints,
  resolutionAt,
  selectZoom,
  shouldAnimate,
  toMercator,
  type LngLat,
  type ViewPadding,
  type ViewSize,
} from '../src/components/map/arcgis/camera';
import {
  FIT_MAX_ZOOM,
  SELECT_MAX_ZOOM,
  SELECT_MIN_ZOOM,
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

/** Where a point lands in the view (pixels from the top-left) for a camera, as MapView draws it. */
function project(
  p: LngLat,
  cam: { lng: number; lat: number; zoom: number },
  size: ViewSize,
  pad: ViewPadding,
) {
  const res = resolutionAt(cam.zoom);
  const c = toMercator(cam);
  const m = toMercator(p);
  // The view centre is the middle of the padded area.
  const cx = pad.left + (size.width - pad.left - pad.right) / 2;
  const cy = pad.top + (size.height - pad.top - pad.bottom) / 2;
  return { x: cx + (m.x - c.x) / res, y: cy - (m.y - c.y) / res };
}

describe('fitCamera (S4-05 fix: frame every pin)', () => {
  for (const [name, size] of [
    ['1440', XL],
    ['390', SM],
  ] as const) {
    it(`puts every pin, its badge and its label inside the padded view at ${name}`, () => {
      const pad = fitPadding(size.width);
      const cam = fitCamera(SITE, size, pad, { maxZoom: FIT_MAX_ZOOM })!;
      expect(Number.isInteger(cam.zoom)).toBe(true);
      for (const p of SITE) {
        const { x, y } = project(p, cam, size, pad);
        expect(x).toBeGreaterThanOrEqual(pad.left + PIN_FIT_MARGIN.left - 0.5);
        expect(x).toBeLessThanOrEqual(size.width - pad.right - PIN_FIT_MARGIN.right + 0.5);
        expect(y).toBeGreaterThanOrEqual(pad.top + PIN_FIT_MARGIN.top - 0.5);
        expect(y).toBeLessThanOrEqual(size.height - pad.bottom - PIN_FIT_MARGIN.bottom + 0.5);
      }
    });

    it(`uses the closest zoom that fits at ${name}: one level closer would not`, () => {
      const pad = fitPadding(size.width);
      const cam = fitCamera(SITE, size, pad, { maxZoom: 30 })!;
      const closer = { ...cam, zoom: cam.zoom + 1 };
      const xs = SITE.map((p) => project(p, closer, size, pad).x);
      const ys = SITE.map((p) => project(p, closer, size, pad).y);
      const spanX = Math.max(...xs) - Math.min(...xs);
      const spanY = Math.max(...ys) - Math.min(...ys);
      const room = (a: number, b: number, c: number, d: number) => a - b - c - d;
      const tooWide =
        spanX > room(size.width, pad.left + pad.right, PIN_FIT_MARGIN.left, PIN_FIT_MARGIN.right);
      const tooTall =
        spanY > room(size.height, pad.top + pad.bottom, PIN_FIT_MARGIN.top, PIN_FIT_MARGIN.bottom);
      expect(tooWide || tooTall).toBe(true);
    });
  }

  it('centres the pins in the room left by an uneven margin', () => {
    const pad = { top: 0, right: 0, bottom: 0, left: 0 };
    const margin = { top: 100, right: 0, bottom: 0, left: 0 };
    const cam = fitCamera(SITE, XL, pad, { maxZoom: FIT_MAX_ZOOM, margin })!;
    const ys = SITE.map((p) => project(p, cam, XL, pad).y);
    const mid = (Math.min(...ys) + Math.max(...ys)) / 2;
    expect(mid).toBeCloseTo(100 + (XL.height - 100) / 2, 0);
  });

  it('never zooms closer than the cap: one pin or pins on one spot keep their streets', () => {
    const one = fitCamera([SITE[0]!], XL, fitPadding(XL.width), { maxZoom: FIT_MAX_ZOOM })!;
    expect(one.zoom).toBe(FIT_MAX_ZOOM);
    expect(one.lng).toBeCloseTo(SITE[0]!.lng, 6);
  });

  it('is undefined with no pins or before the view has a size', () => {
    expect(fitCamera([], XL, fitPadding(XL.width), { maxZoom: 18 })).toBeUndefined();
    expect(
      fitCamera(SITE, { width: 0, height: 0 }, fitPadding(0), { maxZoom: 18 }),
    ).toBeUndefined();
  });

  it('falls back to the furthest zoom when the padding leaves no room', () => {
    const cam = fitCamera(SITE, { width: 50, height: 50 }, fitPadding(50), {
      maxZoom: 18,
      minZoom: 5,
    })!;
    expect(cam.zoom).toBe(5);
  });
});

describe('selection and animation', () => {
  it('keeps the current zoom on selection inside the site range', () => {
    expect(selectZoom(17, SELECT_MIN_ZOOM, SELECT_MAX_ZOOM)).toBe(17);
    expect(selectZoom(7, SELECT_MIN_ZOOM, SELECT_MAX_ZOOM)).toBe(SELECT_MIN_ZOOM);
    expect(selectZoom(21, SELECT_MIN_ZOOM, SELECT_MAX_ZOOM)).toBe(SELECT_MAX_ZOOM);
    expect(selectZoom(undefined, SELECT_MIN_ZOOM, SELECT_MAX_ZOOM)).toBe(SELECT_MIN_ZOOM);
  });

  it('jumps on the first move and on long zooms (the flight that left 2D blank), animates short ones', () => {
    expect(shouldAnimate(true, 18, 18)).toBe(false);
    expect(shouldAnimate(false, 7, 18)).toBe(false);
    expect(shouldAnimate(false, 18, 18)).toBe(true);
    expect(shouldAnimate(false, 16, 16 + MAX_ANIMATED_ZOOM_STEP)).toBe(true);
    expect(shouldAnimate(false, undefined, 18)).toBe(false);
  });
});

describe('formatPinPoints', () => {
  it('reports whole pixels as JSON for the e2e hook', () => {
    expect(formatPinPoints([{ id: 'a', x: 10.4, y: 20.6, selected: true }])).toBe(
      '[{"id":"a","x":10,"y":21,"selected":true}]',
    );
  });
});
