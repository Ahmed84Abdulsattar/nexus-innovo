import { render, screen, waitFor } from '@testing-library/react';
import { StrictMode } from 'react';
import { describe, expect, it, vi } from 'vitest';
import type { MapSurface, SurfaceFactory } from '../src/components/map/arcgis/viewManager';
import ArcgisMap from '../src/components/map/arcgis/ArcgisMap';
import type { MapLayerSpec, MapMode } from '../src/components/map/types';

// The SDK-facing factory is replaced; the real ViewManager and React component run.
const sdk = vi.hoisted(() => ({
  alive: new Set<string>(),
  created: [] as string[],
  destroyed: [] as string[],
  apiKeys: [] as string[],
  basemap: 'loaded' as 'loaded' | 'failed',
  layerCalls: [] as { view: string; layers: MapLayerSpec[] }[],
}));
vi.mock('../src/components/map/arcgis/factory', () => ({
  configureArcgis: (key: string) => sdk.apiKeys.push(key),
  createArcgisFactory: (
    getHandlers: () => {
      onBasemapStatus?: ((s: 'loading' | 'loaded' | 'failed') => void) | undefined;
    },
  ): SurfaceFactory => ({
    create: async (mode: MapMode): Promise<MapSurface> => {
      const id = `${mode}#${sdk.created.length + 1}`;
      sdk.created.push(id);
      sdk.alive.add(id);
      getHandlers().onBasemapStatus?.(sdk.basemap);
      return {
        setLayers: (next: MapLayerSpec[]) => sdk.layerCalls.push({ view: id, layers: next }),
        setFocus: () => undefined,
        destroy: () => {
          sdk.alive.delete(id);
          sdk.destroyed.push(id);
        },
      };
    },
  }),
}));

const layers: MapLayerSpec[] = [{ id: 'markers', markers: [], cluster: false }];
const base = {
  apiKey: 'test-key',
  layers,
  focus: undefined,
  onMarkerClick: undefined,
  onViewChange: undefined,
};

function reset() {
  sdk.alive.clear();
  sdk.created.length = 0;
  sdk.destroyed.length = 0;
  sdk.apiKeys.length = 0;
  sdk.basemap = 'loaded';
  sdk.layerCalls.length = 0;
}

describe('<ArcgisMap> adapter component', () => {
  it('2D -> satellite -> 3D leaves exactly one view, and unmount leaves none', async () => {
    reset();
    const view = render(<ArcgisMap {...base} mode="2d" />);
    await waitFor(() => expect([...sdk.alive]).toEqual(['2d#1']));

    view.rerender(<ArcgisMap {...base} mode="satellite" />);
    await waitFor(() => expect([...sdk.alive]).toEqual(['satellite#2']));

    view.rerender(<ArcgisMap {...base} mode="3d" />);
    await waitFor(() => expect([...sdk.alive]).toEqual(['3d#3']));
    expect(sdk.destroyed).toEqual(['2d#1', 'satellite#2']);

    view.unmount();
    expect(sdk.alive.size).toBe(0);
  });

  it('sets the key once through the adapter, and re-rendering does not re-create the view', async () => {
    reset();
    const view = render(<ArcgisMap {...base} mode="2d" />);
    await waitFor(() => expect(sdk.alive.size).toBe(1));
    view.rerender(<ArcgisMap {...base} mode="2d" layers={[...layers]} />);
    view.rerender(<ArcgisMap {...base} mode="2d" layers={[...layers]} />);
    expect(sdk.created).toHaveLength(1);
    expect(sdk.apiKeys).toEqual(['test-key']);
    view.unmount();
  });

  it('hands refreshed pins to the same view: a status change never re-creates it (S4-06)', async () => {
    reset();
    const marker = {
      id: 'a1',
      kind: 'asset' as const,
      lat: 25.1,
      lng: 55.2,
      icon: 'generic',
      colorKey: 'running',
      label: 'Crane',
      selected: true,
    };
    const at = (colorKey: string): MapLayerSpec[] => [
      { id: 'markers', markers: [{ ...marker, colorKey }], cluster: true },
    ];
    const view = render(<ArcgisMap {...base} mode="satellite" layers={at('running')} />);
    await waitFor(() => expect(sdk.alive.size).toBe(1));
    view.rerender(<ArcgisMap {...base} mode="satellite" layers={at('off')} />);
    await waitFor(() => expect(sdk.layerCalls.at(-1)?.layers[0]?.markers[0]?.colorKey).toBe('off'));
    expect(sdk.created).toEqual(['satellite#1']);
    expect(sdk.destroyed).toEqual([]);
    // Every layer update went to the one view; the factory's surface diffs them by marker id.
    expect(new Set(sdk.layerCalls.map((call) => call.view))).toEqual(new Set(['satellite#1']));
    view.unmount();
  });

  it('exposes data-basemap-status=loaded and shows no notice when tiles load', async () => {
    reset();
    const view = render(<ArcgisMap {...base} mode="2d" />);
    await waitFor(() =>
      expect(view.container.querySelector('[data-basemap-status]')).toHaveAttribute(
        'data-basemap-status',
        'loaded',
      ),
    );
    expect(screen.queryByText('Map tiles could not be loaded')).toBeNull();
    view.unmount();
  });

  it('exposes data-basemap-status=failed and a quiet notice when tiles fail', async () => {
    reset();
    sdk.basemap = 'failed';
    const view = render(<ArcgisMap {...base} mode="2d" />);
    await waitFor(() =>
      expect(view.container.querySelector('[data-basemap-status]')).toHaveAttribute(
        'data-basemap-status',
        'failed',
      ),
    );
    expect(screen.getByText('Map tiles could not be loaded')).toBeInTheDocument();
    view.unmount();
  });

  it('survives React StrictMode double mounting with a single live view', async () => {
    reset();
    const view = render(
      <StrictMode>
        <ArcgisMap {...base} mode="3d" />
      </StrictMode>,
    );
    await waitFor(() => expect(sdk.alive.size).toBe(1));
    view.unmount();
    expect(sdk.alive.size).toBe(0);
  });
});
