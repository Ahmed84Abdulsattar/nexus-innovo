import { act, render } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import {
  NARROW_MAX_WIDTH,
  UAE_FIT_EXTENT,
  countPins,
  fitPadding,
  formatCenter,
  type MapReport,
} from '../src/components/map/arcgis/camera';
import ArcgisMap from '../src/components/map/arcgis/ArcgisMap';
import { UAE_EXTENT } from '../src/components/map/defaults';

const hooks = vi.hoisted(() => ({ report: undefined as ((r: MapReport) => void) | undefined }));
vi.mock('../src/components/map/arcgis/factory', () => ({
  configureArcgis: () => undefined,
  createArcgisFactory: (
    getHandlers: () => {
      onBasemapStatus?: (s: 'loading' | 'loaded' | 'failed') => void;
      onReport?: (r: MapReport) => void;
    },
  ) => ({
    create: async () => {
      getHandlers().onBasemapStatus?.('loading');
      hooks.report = (r) => getHandlers().onReport?.(r);
      return { setLayers: () => undefined, setFocus: () => undefined, destroy: () => undefined };
    },
  }),
}));

describe('fitPadding', () => {
  it('clears the top-left mode switch on a phone and the widget column everywhere', () => {
    const phone = fitPadding(390);
    const desktop = fitPadding(1440);
    expect(phone.top).toBeGreaterThanOrEqual(56);
    expect(phone.right).toBeGreaterThanOrEqual(44);
    expect(desktop.right).toBeGreaterThanOrEqual(44);
    expect(desktop.top).toBeLessThan(phone.top);
  });
  it('switches at the sm breakpoint', () => {
    expect(fitPadding(NARROW_MAX_WIDTH - 1)).toEqual(fitPadding(320));
    expect(fitPadding(NARROW_MAX_WIDTH)).toEqual(fitPadding(1440));
  });
  it('fits an extent inside the panning limit', () => {
    expect(UAE_FIT_EXTENT.xmin).toBeGreaterThanOrEqual(UAE_EXTENT.xmin);
    expect(UAE_FIT_EXTENT.xmax).toBeLessThanOrEqual(UAE_EXTENT.xmax);
    expect(UAE_FIT_EXTENT.ymin).toBeGreaterThanOrEqual(UAE_EXTENT.ymin);
    expect(UAE_FIT_EXTENT.ymax).toBeLessThanOrEqual(UAE_EXTENT.ymax);
  });
});

describe('reports', () => {
  it('formats the centre as lng,lat', () => {
    expect(formatCenter(54.37, 24.45)).toBe('54.3700,24.4500');
  });
  it('counts clusters by their members and plain features as one', () => {
    expect(
      countPins([
        { isAggregate: true, attributes: { cluster_count: 6 } },
        { isAggregate: true, attributes: { cluster_count: 2 } },
        { attributes: {} },
        {},
      ]),
    ).toBe(10);
    expect(countPins([])).toBe(0);
    expect(countPins([{ isAggregate: true, attributes: null }])).toBe(1);
  });
});

describe('<ArcgisMap> test hooks', () => {
  const props = {
    apiKey: 'k',
    layers: [],
    focus: undefined,
    onMarkerClick: undefined,
    onViewChange: undefined,
  };
  it('exposes the camera centre and pin count, and clears them on a new view', async () => {
    const view = render(<ArcgisMap {...props} mode="2d" />);
    const root = view.container.querySelector('[data-basemap-status]')!;
    await vi.waitFor(() => expect(hooks.report).toBeDefined());
    expect(root.hasAttribute('data-pin-count')).toBe(false);
    act(() => hooks.report?.({ center: '54.4000,24.4000' }));
    act(() => hooks.report?.({ pins: 10 }));
    expect(root.getAttribute('data-camera-center')).toBe('54.4000,24.4000');
    expect(root.getAttribute('data-pin-count')).toBe('10');
    view.rerender(<ArcgisMap {...props} mode="3d" />);
    await vi.waitFor(() => expect(root.hasAttribute('data-pin-count')).toBe(false));
  });
});
