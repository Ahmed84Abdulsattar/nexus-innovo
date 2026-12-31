// The ONLY file (with ArcgisMap.tsx) that imports @arcgis/core (CLAUDE.md hard rule 7, docs/09).
// It is loaded lazily, so no other route pays for the SDK.
import '@arcgis/core/assets/esri/themes/dark/main.css';
import './map.css';
import esriConfig from '@arcgis/core/config';
import type EsriExtent from '@arcgis/core/geometry/Extent';
import type EsriFeatureLayer from '@arcgis/core/layers/FeatureLayer';
import type EsriVectorTileLayer from '@arcgis/core/layers/VectorTileLayer';
import type EsriMapView from '@arcgis/core/views/MapView';
import type EsriSceneView from '@arcgis/core/views/SceneView';
import { UAE_EXTENT, UAE_VIEW } from '../defaults';
import {
  UAE_FIT_EXTENT,
  countPins,
  fitCamera,
  fitPadding,
  formatCenter,
  formatClusterPoints,
  formatPinPoints,
  nextScaleOut,
  pointsInside,
  scaleForZoom,
  selectScale,
  shouldAnimate,
  snapScaleOut,
  zoomForScale,
  type DrawnFeature,
  type MapReport,
} from './camera';
import { PIN_SIZE } from './pinSvg';
import { clusterReduction, markerRenderer } from './symbols';
import { readTokenColor } from '../colors';
import type { MapExtent, MapFocus, MapLayerSpec, MapMarker } from '../types';
import { diffMarkers, markerIdOf, toFeatureSpec, type FeatureRef } from './features';
import { isAbortError, basemapStatusFor, type BasemapStatus } from './basemapStatus';
import { hasTint, paletteFrom, tintStyleLayers, type StyleLayerLike } from './basemapTint';
import {
  BASEMAP_BY_MODE,
  BASEMAP_TINT,
  BUILDINGS_3D_URL,
  FIT_MIN_SCALE,
  GROUND_3D,
  LABEL_HALO_SIZE,
  LABEL_MIN_SCALE,
  LABEL_HALO_TOKEN,
  SELECT_CLOSEST_SCALE,
  SELECT_FURTHEST_SCALE,
  TILT_3D,
  WIDGET_CORNER,
} from './settings';
import type { MapSurface, SurfaceFactory } from './viewManager';

type EsriMapViewClass = typeof EsriMapView;
/** Report where each pin is on screen (`data-pin-points`) in dev and e2e runs only. */
const REPORT_PIN_POINTS = import.meta.env.DEV;
type EsriSceneViewClass = typeof EsriSceneView;
/** How many levels a 2D fit may step out when the drawn pins do not all fit (see fitToMarkers). */
const FIT_CHECK_STEPS = 4;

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
/**
 * Gives Esri's dark vector basemap the Slate colours of the `--map-*` tokens (docs/11 "Map basemap"): each style
 * layer that `basemapTint.ts` can classify gets its role's colour; everything else stays as Esri drew it. Raster
 * layers (the imagery, the e2e stand-in) are left alone. A failure only means the map keeps Esri's colours.
 */
async function tintBasemap(layers: readonly unknown[]): Promise<void> {
  const palette = paletteFrom((token) => readTokenColor(token));
  if (!hasTint(palette)) return;
  for (const candidate of layers) {
    const layer = candidate as EsriVectorTileLayer;
    if (layer.type !== 'vector-tile') continue;
    try {
      await layer.load();
      const style = layer.currentStyleInfo?.style as { layers?: StyleLayerLike[] } | undefined;
      for (const { id, paint } of tintStyleLayers(style?.layers ?? [], palette)) {
        layer.setPaintProperties(id, paint);
      }
    } catch (error) {
      if (!isAbortError(error))
        console.warn('Basemap tint skipped', error instanceof Error ? error.name : 'error');
    }
  }
}

export function createArcgisFactory(getHandlers: () => SurfaceHandlers): SurfaceFactory {
  return {
    async create(mode, container, isStale) {
      const is3d = mode === '3d';
      const [
        { default: EsriMap },
        { default: FeatureLayer },
        { default: Graphic },
        { default: Extent },
        { default: Point },
        reactiveUtils,
        webMercatorUtils,
        viewModule,
        sceneLayerModule,
      ] = await Promise.all([
        import('@arcgis/core/Map'),
        import('@arcgis/core/layers/FeatureLayer'),
        import('@arcgis/core/Graphic'),
        import('@arcgis/core/geometry/Extent'),
        import('@arcgis/core/geometry/Point'),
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
          scale: scaleForZoom(UAE_VIEW.zoom),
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
          scale: scaleForZoom(UAE_VIEW.zoom),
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
      // takes the tilt from settings. Done after when(), so the view has its real size. Skipped
      // when the page already asked for a focus, so the two camera moves never race.
      let focusRequested = false;
      const uaeExtent = new Extent({ ...UAE_FIT_EXTENT, spatialReference: { wkid: 4326 } });
      const fitUae = () =>
        goTo(is3d ? { target: uaeExtent, tilt: TILT_3D } : { target: uaeExtent }, {
          animate: false,
        });
      void view
        .when(async () => {
          if (destroyed || isStale?.() || focusRequested) return;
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
        {
          updating: boolean;
          queryFeatures(): Promise<unknown>;
          queryAggregates?(): Promise<{ features: (FeatureRef & { geometry?: unknown })[] }>;
          queryObjectIds(query: { aggregateIds: unknown[] }): Promise<unknown[]>;
        }
      >();
      // Markers the layer views draw as themselves (not inside a cluster), and the drawn clusters
      // of two or more (where, and how many), from the last report.
      let singles: ReadonlySet<string> | undefined;
      let clusterShapes: { geometry: unknown; count: number }[] = [];
      // Test hook only: a marker is alone unless a drawn cluster of two or more holds it. The
      // layer view's features are the markers themselves (clusters or not), so the clusters come
      // from queryAggregates and their members from queryObjectIds.
      const findSingles = async () => {
        const alone = new Set<string>();
        const clusters: { geometry: unknown; count: number }[] = [];
        for (const [specId, lv] of layerViews) {
          const state = layers.get(specId);
          if (!state) continue;
          const clustered = new Set<number>();
          if (state.cluster && !is3d && lv.queryAggregates) {
            const { features } = await lv.queryAggregates();
            for (const cluster of features) {
              const count = Number(cluster.attributes?.['cluster_count']);
              if (!(count >= 2)) continue;
              if (cluster.geometry) clusters.push({ geometry: cluster.geometry, count });
              const members = await lv.queryObjectIds({ aggregateIds: [cluster.getObjectId?.()] });
              for (const oid of members) clustered.add(Number(oid));
            }
          }
          for (const [oid, id] of state.ids) if (!clustered.has(oid)) alone.add(id);
        }
        return { alone, clusters };
      };
      const reportPins = async () => {
        const lvs = [...layerViews.values()];
        if (destroyed || lvs.length === 0 || lvs.some((lv) => lv.updating)) return;
        const results = (await Promise.all(lvs.map((lv) => lv.queryFeatures()))) as {
          features: DrawnFeature[];
        }[];
        if (destroyed) return;
        report({ pins: countPins(results.flatMap((r) => r.features)) });
        if (REPORT_PIN_POINTS) {
          const found = await findSingles();
          singles = found.alone;
          clusterShapes = found.clusters;
          reportPinPoints();
        }
      };
      // Test hook: where each marker is on screen, and whether it is drawn alone, so an e2e can
      // check it is inside the map and read the pixels drawn there. Dev builds only.
      const reportPinPoints = () => {
        if (!REPORT_PIN_POINTS || destroyed || !view.ready) return;
        const points = [...allMarkers.values()].flatMap((m) => {
          const screen = view.toScreen(
            new Point({ longitude: m.lng, latitude: m.lat, spatialReference: { wkid: 4326 } }),
          );
          return screen
            ? [
                {
                  id: m.id,
                  x: screen.x,
                  y: screen.y,
                  selected: !!m.selected,
                  single: singles?.has(m.id),
                },
              ]
            : [];
        });
        // The drawn cluster bubbles, so an e2e can skip a marker that a bubble overlaps.
        const clusters = clusterShapes.flatMap(({ geometry, count }) => {
          const screen = view.toScreen(geometry as InstanceType<typeof Point>);
          return screen ? [{ x: screen.x, y: screen.y, count }] : [];
        });
        report({ points: formatPinPoints(points), clusters: formatClusterPoints(clusters) });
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
            reportPinPoints();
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
      const basemap = map.basemap;
      void basemap
        ?.load()
        .then(() => {
          // A basemap's reference layers (the place labels of the imagery style) are drawn above
          // every operational layer, so a city label covered the project or asset marker on it
          // (the real-key "Al Ain" failure). Move them to the top of the base layers: labels stay
          // over the imagery, markers stay over the labels.
          if (!destroyed && basemap.referenceLayers.length > 0) {
            basemap.baseLayers.addMany(basemap.referenceLayers.removeAll());
          }
          if (!destroyed && BASEMAP_TINT) void tintBasemap(basemap.baseLayers.toArray());
          return basemapStatusFor(undefined);
        })
        .catch((error: unknown) => basemapStatusFor(error))
        .then((status) => {
          if (status) reportBasemap(status);
        });

      // Colours come from tokens.css at creation time (docs/09 section 2).
      const tok = (token: string) => readTokenColor(token);
      const renderer = markerRenderer(tok);

      interface LayerState {
        layer: EsriFeatureLayer;
        markers: Map<string, MapMarker>;
        /** Marker id to object id, and back (a hit or drawn feature carries only its oid). */
        oids: Map<string, number>;
        ids: Map<number, string>;
        nextOid: number;
        pending: Promise<unknown>;
        /** The clustering the layer has now; featureReduction is set only when it changes. */
        cluster: boolean;
      }
      const layers = new Map<string, LayerState>();
      const toGraphic = (marker: MapMarker, oid: number) => {
        const spec = toFeatureSpec(marker);
        return new Graphic({
          geometry: { type: 'point', latitude: spec.lat, longitude: spec.lng },
          attributes: { oid, ...spec.attributes },
        });
      };
      // No clustering in 3D (ADR 0008).
      const featureReduction = (cluster: boolean) =>
        cluster && !is3d ? clusterReduction(tok) : null;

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
                  if (updating) return;
                  reportPinPoints();
                  void reportPins().catch(ignoreAbort);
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
          ids: new Map(),
          nextOid: 1,
          pending: Promise.resolve(),
          cluster: spec.cluster,
        };
      };

      const syncLayer = async (state: LayerState, spec: MapLayerSpec) => {
        const { add, update, remove } = diffMarkers(state.markers, spec.markers);
        const addFeatures = add.map((m) => {
          const oid = state.nextOid++;
          state.oids.set(m.id, oid);
          state.ids.set(oid, m.id);
          return toGraphic(m, oid);
        });
        const updateFeatures = update.flatMap((m) => {
          const oid = state.oids.get(m.id);
          return oid === undefined ? [] : [toGraphic(m, oid)];
        });
        const deleteFeatures = remove.flatMap((id) => {
          const oid = state.oids.get(id);
          state.oids.delete(id);
          if (oid !== undefined) state.ids.delete(oid);
          return oid === undefined ? [] : [{ objectId: oid }];
        });
        state.markers = new Map(spec.markers.map((m) => [m.id, m]));
        if (addFeatures.length + updateFeatures.length + deleteFeatures.length === 0) return;
        await state.layer.applyEdits({ addFeatures, updateFeatures, deleteFeatures });
      };

      let allMarkers = new Map<string, MapMarker>();

      // The view's own levels as scales (2D). Never zoom numbers: they mean a different scale on
      // each basemap. SceneView has none.
      const lodScales = (): number[] =>
        (
          (view as { constraints?: { effectiveLODs?: { scale: number }[] | null } }).constraints
            ?.effectiveLODs ?? []
        ).map((lod) => lod.scale);
      const viewPadding = () => {
        const p = view.padding;
        return { top: p.top ?? 0, right: p.right ?? 0, bottom: p.bottom ?? 0, left: p.left ?? 0 };
      };
      const markerScreenPoints = () =>
        [...allMarkers.values()].flatMap((m) => {
          const screen = view.toScreen(
            new Point({ longitude: m.lng, latitude: m.lat, spatialReference: { wkid: 4326 } }),
          );
          return screen ? [screen] : [];
        });

      // 2D and satellite: centre and scale from fitCamera (every pin, its badge and its label inside
      // the padded view), moved out to one of the basemap's levels. Then check what the view really
      // shows with toScreen and step out a level until every pin is inside: the fit holds on any
      // basemap, tiling scheme or snapping. 3D: the SDK fits the tilted camera to the features.
      const fitToMarkers = async (first: boolean) => {
        if (is3d) {
          const graphics = (
            await Promise.all([...layers.values()].map((s) => s.layer.queryFeatures()))
          ).flatMap((r) => r.features);
          if (graphics.length === 0) return;
          await goTo({ target: graphics, tilt: TILT_3D }, { animate: !first });
          return;
        }
        const camera = fitCamera(
          [...allMarkers.values()],
          { width: view.width, height: view.height },
          viewPadding(),
          { minScale: FIT_MIN_SCALE, lodScales: lodScales() },
        );
        if (!camera) return;
        await goTo(
          { center: [camera.lng, camera.lat], scale: camera.scale },
          { animate: shouldAnimate(first, view.scale, camera.scale) },
        );
        for (let step = 0; step < FIT_CHECK_STEPS && !destroyed; step++) {
          const size = { width: view.width, height: view.height };
          if (pointsInside(markerScreenPoints(), size, viewPadding(), PIN_SIZE / 2)) return;
          await goTo(
            { center: view.center, scale: nextScaleOut(view.scale, lodScales()) },
            { animate: false },
          );
        }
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
              // A cluster: zoom in two levels instead of opening anything.
              return goTo({ target: graphic.geometry, scale: view.scale / 4 });
            }
            // The hit graphic carries its object id, not the marker id (see markerIdOf).
            const state = [...layers.values()].find((s) => s.layer === hit.layer);
            const id = markerIdOf(graphic as FeatureRef, state?.ids ?? new Map());
            const marker = id === undefined ? undefined : allMarkers.get(id);
            if (marker) getHandlers().onMarkerClick?.(marker);
            return undefined;
          })
          .catch(ignoreAbort);
      });

      // While the camera moves, glass panels over the map drop their blur (`data-map-moving`, tailwind.css `glass`):
      // a moving blur costs frames and smears the text under it.
      const movingHandle = reactiveUtils.watch(
        () => view.stationary,
        (stationary) => {
          if (stationary) delete element.dataset['mapMoving'];
          else element.dataset['mapMoving'] = '';
        },
      );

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
            // The standard web-map zoom, the same on every basemap (not the view's own level).
            zoom: zoomForScale(view.scale),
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
            // Only when clustering changes: re-setting featureReduction rebuilds the layer's
            // drawing, which a selection or a live status change does not need.
            if (state.cluster !== spec.cluster) {
              state.cluster = spec.cluster;
              state.layer.featureReduction = featureReduction(spec.cluster) as never;
            }
            state.pending = syncLayer(state, spec).catch(ignoreAbort);
          }
        },
        setFocus(focus: MapFocus | undefined) {
          if (!focus) return;
          // The first camera move of this view jumps (and takes the 3D tilt); later short ones (a
          // selection, a filter) animate. See shouldAnimate for why long moves never animate.
          const first = !focusRequested;
          focusRequested = true;
          // A camera target with the 3D tilt on a fresh 3D view.
          const at = (lng: number, lat: number, where: { scale: number }) =>
            is3d && first
              ? { center: [lng, lat], ...where, tilt: TILT_3D }
              : { center: [lng, lat], ...where };
          const run = async () => {
            await view.when();
            if (destroyed) return;
            if ('fitTo' in focus) {
              await syncPending();
              await fitToMarkers(first);
            } else if ('centerOn' in focus) {
              // Keep the current scale inside the site range; a fresh view (a mode switch) opens
              // at the closest. Moved out to a basemap level, never in past the range.
              const scale = snapScaleOut(
                selectScale(
                  first ? undefined : view.scale,
                  SELECT_CLOSEST_SCALE,
                  SELECT_FURTHEST_SCALE,
                ),
                lodScales(),
              );
              await goTo(at(focus.centerOn.lng, focus.centerOn.lat, { scale }), {
                animate: shouldAnimate(first, view.scale, scale),
              });
            } else {
              // A page-chosen zoom is a standard web-map zoom: turn it into its scale, so it shows
              // the same area on every basemap (the 2D vector basemap numbers its levels one
              // higher), then move out to one of the view's levels, never in.
              const scale = snapScaleOut(scaleForZoom(focus.zoom), lodScales());
              await goTo(at(focus.lng, focus.lat, { scale }), {
                animate: shouldAnimate(first, view.scale, scale),
              });
            }
          };
          void run().catch(ignoreAbort);
        },
        destroy() {
          destroyed = true;
          clickHandle.remove();
          watchHandle.remove();
          movingHandle.remove();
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
