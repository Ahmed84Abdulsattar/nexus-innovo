import { expect, type Locator } from '@playwright/test';

/** The message a failed basemap gives the developer. It names the port, never the key or a URL. */
export function basemapFailureMessage(port: number | string): string {
  return `ArcGIS refused the basemap. If your key has a referrer restriction, add http://localhost:${port} to it, or run with E2E_PORT=5173.`;
}

/** The UAE bounds the camera centre must fall in (lon 51-57, lat 22-26.6). */
export const UAE_BOUNDS = { lonMin: 51, lonMax: 57, latMin: 22, latMax: 26.6 } as const;

/** Waits for `data-camera-center` (lng,lat) and checks it is inside the UAE. */
export async function expectCameraInUae(container: Locator): Promise<void> {
  const el = container.locator('[data-camera-center]');
  await expect(el).toHaveAttribute('data-camera-center', /^-?\d/, { timeout: 30_000 });
  const [lng = NaN, lat = NaN] = (await el.getAttribute('data-camera-center'))!
    .split(',')
    .map(Number);
  const where = `camera centre ${lng},${lat} is outside the UAE`;
  expect(lng, where).toBeGreaterThanOrEqual(UAE_BOUNDS.lonMin);
  expect(lng, where).toBeLessThanOrEqual(UAE_BOUNDS.lonMax);
  expect(lat, where).toBeGreaterThanOrEqual(UAE_BOUNDS.latMin);
  expect(lat, where).toBeLessThanOrEqual(UAE_BOUNDS.latMax);
}

/** Waits for `data-pin-count` to equal `expected` (clusters add up to it). */
export async function expectPinCount(container: Locator, expected: number): Promise<void> {
  await expect(container.locator('[data-pin-count]')).toHaveAttribute(
    'data-pin-count',
    String(expected),
    { timeout: 30_000 },
  );
}

/**
 * Waits until the map container reports `data-basemap-status` loaded or failed, and fails the test
 * with a clear message on `failed`. A blank map must never pass.
 */
export async function expectBasemapLoaded(
  container: Locator,
  port: number | string = process.env['E2E_PORT'] ?? 5173,
): Promise<void> {
  const status = container.locator('[data-basemap-status]');
  await expect(status).toHaveAttribute('data-basemap-status', /^(loaded|failed)$/, {
    timeout: 30_000,
  });
  const value = await status.getAttribute('data-basemap-status');
  expect(value, basemapFailureMessage(port)).toBe('loaded');
}
