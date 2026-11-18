/** Pure camera helpers: the UAE fit padding and the e2e reports. No @arcgis import, so unit-tested. */

/** The UAE itself (no margin), in WGS84 degrees. Every mode opens on this extent. */
export const UAE_FIT_EXTENT = { xmin: 51.4, ymin: 22.5, xmax: 56.6, ymax: 26.3 } as const;

export interface ViewPadding {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

/** Container widths below this get the phone padding (matches Tailwind `sm`). */
export const NARROW_MAX_WIDTH = 640;

/**
 * Padding that keeps the fitted UAE clear of the overlays: the mode switch (top-left, about 56 px
 * tall) and the widget column (top-right, 44 px buttons plus margins). A phone is narrow, so the
 * switch sits over the map and needs top space; a wide view has room beside it.
 */
export function fitPadding(width: number): ViewPadding {
  return width < NARROW_MAX_WIDTH
    ? { top: 72, right: 64, bottom: 24, left: 12 }
    : { top: 24, right: 80, bottom: 24, left: 24 };
}

/** `lng,lat` with 4 decimals: the value of `data-camera-center`. */
export function formatCenter(lng: number, lat: number): string {
  return `${lng.toFixed(4)},${lat.toFixed(4)}`;
}

/** The part of a drawn graphic the pin count needs. */
export interface DrawnFeature {
  isAggregate?: boolean | undefined;
  attributes?: { cluster_count?: unknown } | null | undefined;
}

/** Pins drawn: a cluster counts as the number of pins it holds, any other feature as one. */
export function countPins(features: readonly DrawnFeature[]): number {
  let total = 0;
  for (const f of features) {
    if (f.isAggregate) {
      const n = Number(f.attributes?.cluster_count);
      total += Number.isFinite(n) && n > 0 ? n : 1;
    } else {
      total += 1;
    }
  }
  return total;
}

export interface MapReport {
  /** `lng,lat`, or undefined before the first camera report. */
  center?: string | undefined;
  /** Features drawn after the layer views stopped updating, or undefined before that. */
  pins?: number | undefined;
}
