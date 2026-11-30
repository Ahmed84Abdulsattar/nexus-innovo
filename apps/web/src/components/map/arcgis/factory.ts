// The ONLY file (with ArcgisMap.tsx) that imports @arcgis/core (CLAUDE.md hard rule 7, docs/09).
// It is loaded lazily, so no other route pays for the SDK.
import '@arcgis/core/assets/esri/themes/light/main.css';
import './map.css';
import esriConfig from '@arcgis/core/config';
import type EsriExtent from '@arcgis/core/geometry/Extent';
import type EsriFeatureLayer from '@arcgis/core/layers/FeatureLayer';
import type EsriMapView from '@arcgis/core/views/MapView';
import type EsriSceneView from '@arcgis/core/views/SceneView';
import { STATE_STATUS_TOKENS } from '../../../styles/tokens';
import { ASSET_ICON_KEYS } from '../icons';
import { PIN_SIZE, pinDataUri } from './pinSvg';
import { UAE_EXTENT, UAE_VIEW } from '../defaults';
import {
  UAE_FIT_EXTENT,
  countPins,
  fitPadding,
  formatCenter,
  type DrawnFeature,
  type MapReport,
} from './camera';
import { readTokenColor } from '../colors';
import type { MapExtent, MapFocus, MapLayerSpec, MapMarker } from '../types';
import { diffMarkers, toFeatureSpec } from './features';
import { isAbortError, basemapStatusFor, type BasemapStatus } from './basemapStatus';
import {
  BASEMAP_BY_MODE,
  BUILDINGS_3D_URL,
  CLUSTER_RADIUS,
  GROUND_3D,
  LABEL_HALO_SIZE,
  LABEL_MIN_SCALE,
  LABEL_HALO_TOKEN,
  TILT_3D,
  WIDGET_CORNER,
} from './settings';
import type { MapSurface, SurfaceFactory } from './viewManager';

type EsriMapViewClass = typeof EsriMapView;
type EsriSceneViewClass = typeof EsriSceneView;

/** Returned when a request went stale before anything was built. */
const noopSurface: MapSurface = {
  setLayers: () => undefined,
  setFocus: () => undefined,
  destroy: () => undefined,
};

export interface SurfaceHandlers {
  onMarkerClick?: ((marker: MapMarker) => void) | undefined;
  onViewChange?: ((extent: MapExtent) => void) | undefined;
  /** Whether the basemap tiles loaded. Reported once per view. */
  onBasemapStatus?: ((status: BasemapStatus) => void) | undefined;
  /** Camera centre and drawn pin count, for the e2e hooks. Each call carries one or both. */
  onReport?: ((report: MapReport) => void) | undefined;
}

/** Sets the browser key once. It is never logged, put in a URL by us, or stored. */
export function configureArcgis(apiKey: string): void {
  esriConfig.apiKey = apiKey;
}

const ignoreAbort = (error: unknown) => {
  if (isAbortError(error)) return;
  console.warn('Map navigation failed', error instanceof Error ? error.name : 'unknown error');
};

/** Builds MapView (2D, satellite) or SceneView (3D). `getHandlers` is read at event time. */
export function createArcgisFactory(getHandlers: () => SurfaceHandlers): SurfaceFactory {
  return {
    async create(mode, container, isStale) {
      const is3d = mode === '3d';
      const [
        { default: EsriMap },
        { default: FeatureLayer },
        { default: Graphic },
        { default: Extent },
        reactiveUtils,
        webMercatorUtils,
        viewModule,
        sceneLayerModule,
      ] = await Promise.all([
        import('@arcgis/core/Map'),
        import('@arcgis/core/layers/FeatureLayer'),
        import('@arcgis/core/Graphic'),
        import('@arcgis/core/geometry/Extent'),
        import('@arcgis/core/core/reactiveUtils'),
        import('@arcgis/core/geometry/support/webMercatorUtils'),
        is3d
          ? import('@arcgis/core/views/SceneView').then((m) => ({ SceneView: m.default }))
          : import('@arcgis/core/views/MapView').then((m) => ({ MapView: m.default })),
        is3d ? import('@arcgis/core/layers/SceneLayer') : Promise.resolve(undefined),
      ]);

      // A newer request (or an unmount, such as the StrictMode double mount) replaced this one while
      // the SDK was loading: build nothing, so no view is destroyed in the middle of its load.
      if (isStale?.()) return noopSurface;

      // A fresh element per view, so destroying a view leaves the container clean.
      const element = document.createElement('div');
      element.style.cssText = 'width:100%;height:100%';
      container.appendChild(element);

      let destroyed = false;
      const map = new EsriMap(
        is3d
          ? { basemap: BASEMAP_BY_MODE[mode], ground: GROUND_3D }
          : { basemap: BASEMAP_BY_MODE[mode] },
      );

      let view: EsriMapView | EsriSceneView;
      if (is3d) {
        const { SceneView } = viewModule as { SceneView: EsriSceneViewClass };
        const SceneLayer = sceneLayerModule!.default;
        view = new SceneView({
          container: element,
          map,
          center: [UAE_VIEW.lng, UAE_VIEW.lat],
          zoom: UAE_VIEW.zoom,
          padding: fitPadding(container.clientWidth),
          popupEnabled: false,
        });
        // Buildings are added once the globe is up, so a slow or refused 3D layer cannot hold back
        // the imagery, the elevation or the camera.
        void view
          .when(() => {
            if (!destroyed) map.add(new SceneLayer({ url: BUILDINGS_3D_URL, popupEnabled: false }));
          })
          .catch(ignoreAbort);
      } else {
        const { MapView } = viewModule as { MapView: EsriMapViewClass };
        view = new MapView({
          container: element,
          map,
          center: [UAE_VIEW.lng, UAE_VIEW.lat],
          zoom: UAE_VIEW.zoom,
          padding: fitPadding(container.clientWidth),
          popupEnabled: false,
          constraints: {
            geometry: new Extent({ ...UAE_EXTENT, spatialReference: { wkid: 4326 } }),
          },
        });
      }

      // goTo targets differ between MapView and SceneView (tilt); one loose signature covers both.
      const goTo = (target: unknown, options?: unknown) =>
        (view as unknown as { goTo(t: unknown, o?: unknown): Promise<unknown> }).goTo(
          target,
          options,
        );

      // Every mode opens on the whole UAE, kept clear of the overlays by the view padding; 3D also
      // takes the tilt from settings. Done after when(), so the view has its real size. A focus
      // from the page (setFocus) runs later and overrides it.
      const uaeExtent = new Extent({ ...UAE_FIT_EXTENT, spatialReference: { wkid: 4326 } });
      const fitUae = () =>
        goTo(is3d ? { target: uaeExtent, tilt: TILT_3D } : { target: uaeExtent }, {
          animate: false,
        });
      void view
        .when(async () => {
          if (destroyed || isStale?.()) return;
          await fitUae();
        })
        .catch(ignoreAbort);

      // Test hooks (data-camera-center, data-pin-count). Pins are counted from what the layer views
      // report once they stop updating, so it is what is drawn, not what was sent.
      const report = (r: MapReport) => {
        if (!destroyed) getHandlers().onReport?.(r);
      };
      const reportCenter = () => {
        const c = view.center;
        if (c?.longitude != null && c.latitude != null) {
          report({ center: formatCenter(c.longitude, c.latitude) });
        }
      };
      const layerViews = new Map<
        string,
        { updating: boolean; queryFeatures(): Promise<unknown> }
      >();
      const reportPins = async () => {
        const lvs = [...layerViews.values()];
        if (destroyed || lvs.length === 0 || lvs.some((lv) => lv.updating)) return;
        const results = (await Promise.all(lvs.map((lv) => lv.queryFeatures()))) as {
          features: DrawnFeature[];
        }[];
        report({ pins: countPins(results.flatMap((r) => r.features)) });
      };
      const handles: { remove(): void }[] = [];
      // A phone and a desktop need different padding; follow the container, not the first guess.
      handles.push(
        reactiveUtils.watch(
          () => view.width,
          (width) => {
            if (width > 0) view.padding = fitPadding(width);
          },
        ),
        reactiveUtils.watch(
          () => view.stationary,
          (stationary) => {
            if (!stationary) return;
            reportCenter();
            void reportPins().catch(ignoreAbort);
          },
        ),
      );

      // The mode switch sits top-left, so the zoom (and in 3D the navigation and compass widgets)
      // go to another corner. move() ignores components the view does not have.
      view.ui.move(['zoom', 'navigation-toggle', 'compass'], WIDGET_CORNER);

      // Report whether the basemap tiles loaded. A referrer-restricted or invalid key fails here.
      // An AbortError is our own destroy (mode switch or unmount), not a failure. Never log the
      // error: its message can carry the request URL with the token.
      const reportBasemap = (status: BasemapStatus) => {
        if (!destroyed) getHandlers().onBasemapStatus?.(status);
      };
      reportBasemap('loading');
      void map.basemap
        ?.load()
        .then(() => basemapStatusFor(undefined))
        .catch((error: unknown) => basemapStatusFor(error))
        .then((status) => {
          if (status) reportBasemap(status);
        });

      // Colours come from tokens.css at creation time (docs/09 section 2).
      const tok = (token: string) => readTokenColor(token);
      const ring = tok('bg');
      const stateSymbol = (token: string) => {
        const hollow = token === 'status-unknown';
        return {
          type: 'simple-marker' as const,
          // Shape also carries meaning, so colour is never the only cue: square = project state,
          // hollow = unknown (docs/11 rule 4). Asset pins are the round icon badges below.
          style: 'square' as const,
          size: 14,
          color: hollow ? [0, 0, 0, 0] : tok(token),
          outline: { color: hollow ? tok(token) : ring, width: hollow ? 3 : 2 },
        };
      };
      // Asset pin: the type icon in a badge coloured by the DATOMS status token (hollow = unknown).
      const pinSymbol = (
        token: string,
        icon: (typeof ASSET_ICON_KEYS)[number],
        selected: boolean,
      ) => ({
        type: 'picture-marker' as const,
        url: pinDataUri({
          icon,
          color: tok(token),
          contrast: ring,
          selectedColor: tok('fg'),
          hollow: token === 'status-unknown',
          selected,
        }),
        width: PIN_SIZE,
        height: PIN_SIZE,
      });
      const stateTokens = STATE_STATUS_TOKENS.filter((token) => token.startsWith('state-'));
      const statusTokens = STATE_STATUS_TOKENS.filter((token) => token.startsWith('status-'));
      const renderer = {
        type: 'unique-value' as const,
        field: 'symbol',
        defaultSymbol: pinSymbol('status-unknown', 'generic', false),
        uniqueValueInfos: [
          ...stateTokens.map((token) => ({ value: token, symbol: stateSymbol(token) })),
          ...statusTokens.flatMap((token) =>
            ASSET_ICON_KEYS.flatMap((icon) =>
              [false, true].map((selected) => ({
                value: `${token}|${icon}${selected ? '|sel' : ''}`,
                symbol: pinSymbol(token, icon, selected),
              })),
            ),
          ),
        ],
      };

      interface LayerState {
        layer: EsriFeatureLayer;
        markers: Map<string, MapMarker>;
        oids: Map<string, number>;
        nextOid: number;
        pending: Promise<unknown>;
      }
      const layers = new Map<string, LayerState>();
      const toGraphic = (marker: MapMarker, oid: number) => {
        const spec = toFeatureSpec(marker);
        return new Graphic({
          geometry: { type: 'point', latitude: spec.lat, longitude: spec.lng },
          attributes: { oid, ...spec.attributes },
        });
      };
      const featureReduction = (cluster: boolean) =>
        cluster && !is3d
          ? {
              type: 'cluster' as const,
              clusterRadius: CLUSTER_RADIUS,
              renderer: {
                type: 'simple' as const,
                symbol: {
                  type: 'simple-marker' as const,
                  color: tok('surface-raised'),
                  outline: { color: tok('border-strong'), width: 2 },
                },
                visualVariables: [
                  {
                    type: 'size' as const,
                    field: 'cluster_count',
                    stops: [
                      { value: 2, size: 22 },
                      { value: 100, size: 44 },
                    ],
                  },
                ],
              },
              labelingInfo: [
                {
                  deconflictionStrategy: 'none' as const,
                  labelExpressionInfo: { expression: "Text($feature.cluster_count, '#,###')" },
                  symbol: {
                    type: 'text' as const,
                    color: tok('fg'),
                    font: { size: 12, weight: 'bold' as const },
                  },
                  labelPlacement: 'center-center' as const,
                },
              ],
            }
          : null;

      const createLayer = (spec: MapLayerSpec): LayerState => {
        const layer = new FeatureLayer({
          id: spec.id,
          source: [],
          objectIdField: 'oid',
          geometryType: 'point',
          spatialReference: { wkid: 4326 },
          fields: [
            { name: 'oid', type: 'oid' },
            { name: 'id', type: 'string' },
            { name: 'kind', type: 'string' },
            { name: 'label', type: 'string' },
            { name: 'colorKey', type: 'string' },
            { name: 'icon', type: 'string' },
            { name: 'token', type: 'string' },
            { name: 'symbol', type: 'string' },
          ],
          renderer,
          // No callouts in 3D (ADR 0008); labels and clustering are 2D and satellite only.
          labelsVisible: !is3d,
          labelingInfo: is3d
            ? []
            : [
                {
                  labelExpressionInfo: { expression: '$feature.label' },
                  symbol: {
                    type: 'text',
                    color: tok('fg'),
                    haloColor: tok(LABEL_HALO_TOKEN),
                    haloSize: LABEL_HALO_SIZE,
                    font: { size: 11 },
                  },
                  labelPlacement: 'above-center',
                  // Names clash with basemap labels at country scale: show them from city scale.
                  minScale: LABEL_MIN_SCALE,
                  // Hide a label that would overlap another pin label instead of stacking them.
                  deconflictionStrategy: 'static' as const,
                },
              ],
          featureReduction: featureReduction(spec.cluster),
          popupEnabled: false,
        });
        map.add(layer);
        void view
          .whenLayerView(layer)
          .then((lv) => {
            if (destroyed) return;
            layerViews.set(spec.id, lv as never);
            handles.push(
              reactiveUtils.watch(
                () => lv.updating,
                (updating) => {
                  if (!updating) void reportPins().catch(ignoreAbort);
                },
                { initial: true },
              ),
            );
          })
          .catch(ignoreAbort);
        return {
          layer,
          markers: new Map(),
          oids: new Map(),
          nextOid: 1,
          pending: Promise.resolve(),
        };
      };

      const syncLayer = async (state: LayerState, spec: MapLayerSpec) => {
        const { add, update, remove } = diffMarkers(state.markers, spec.markers);
        const addFeatures = add.map((m) => {
          const oid = state.nextOid++;
          state.oids.set(m.id, oid);
          return toGraphic(m, oid);
        });
        const updateFeatures = update.flatMap((m) => {
          const oid = state.oids.get(m.id);
          return oid === undefined ? [] : [toGraphic(m, oid)];
        });
        const deleteFeatures = remove.flatMap((id) => {
          const oid = state.oids.get(id);
          state.oids.delete(id);
          return oid === undefined ? [] : [{ objectId: oid }];
        });
        state.markers = new Map(spec.markers.map((m) => [m.id, m]));
        if (addFeatures.length + updateFeatures.length + deleteFeatures.length === 0) return;
        await state.layer.applyEdits({ addFeatures, updateFeatures, deleteFeatures });
      };

      let allMarkers = new Map<string, MapMarker>();

      const fitToMarkers = async () => {
        const graphics = (
          await Promise.all([...layers.values()].map((s) => s.layer.queryFeatures()))
        ).flatMap((r) => r.features);
        if (graphics.length === 0) return;
        await goTo(is3d ? { target: graphics, tilt: TILT_3D } : graphics);
      };

      const clickHandle = view.on('click', (event) => {
        const include = [...layers.values()].map((s) => s.layer);
        void view
          .hitTest(event, { include })
          .then((response) => {
            const hit = response.results.find((r) => r.type === 'graphic');
            if (hit?.type !== 'graphic') return;
            const graphic = hit.graphic;
            if (graphic.isAggregate) {
              // A cluster: zoom in instead of opening anything.
              return goTo({ target: graphic.geometry, zoom: (view.zoom ?? UAE_VIEW.zoom) + 2 });
            }
            const marker = allMarkers.get(String(graphic.attributes.id));
            if (marker) getHandlers().onMarkerClick?.(marker);
            return undefined;
          })
          .catch(ignoreAbort);
      });

      const watchHandle = reactiveUtils.watch(
        () => view.stationary,
        (stationary) => {
          const handler = getHandlers().onViewChange;
          const extent = view.extent;
          if (!stationary || !handler || !extent) return;
          const geographic = webMercatorUtils.webMercatorToGeographic(extent) as EsriExtent;
          handler({
            xmin: geographic.xmin,
            ymin: geographic.ymin,
            xmax: geographic.xmax,
            ymax: geographic.ymax,
            zoom: view.zoom,
          });
        },
      );

      const surface: MapSurface = {
        setLayers(specs) {
          allMarkers = new Map(specs.flatMap((s) => s.markers).map((m) => [m.id, m]));
          const wanted = new Set(specs.map((s) => s.id));
          for (const [id, state] of layers) {
            if (!wanted.has(id)) {
              layerViews.delete(id);
              map.remove(state.layer);
              state.layer.destroy();
              layers.delete(id);
            }
          }
          for (const spec of specs) {
            let state = layers.get(spec.id);
            if (!state) {
              state = createLayer(spec);
              layers.set(spec.id, state);
            }
            state.layer.featureReduction = featureReduction(spec.cluster) as never;
            state.pending = syncLayer(state, spec).catch(ignoreAbort);
          }
        },
        setFocus(focus: MapFocus | undefined) {
          if (!focus) return;
          const run = async () => {
            await view.when();
            if (destroyed) return;
            if ('fitTo' in focus) {
              await syncPending();
              await fitToMarkers();
            } else {
              await goTo({ center: [focus.lng, focus.lat], zoom: focus.zoom });
            }
          };
          void run().catch(ignoreAbort);
        },
        destroy() {
          destroyed = true;
          clickHandle.remove();
          watchHandle.remove();
          for (const handle of handles) handle.remove();
          view.destroy();
          element.remove();
        },
      };
      // fitTo needs the latest edits applied before querying features.
      const syncPending = async () => {
        await Promise.all([...layers.values()].map((state) => state.pending));
      };
      return surface;
    },
  };
}
