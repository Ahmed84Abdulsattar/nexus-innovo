import { planCut, type BenchStorey } from './cut';
import {
  displayValue,
  easeOut,
  fetchJson,
  frames,
  measureFrames,
  type BenchViewer,
  type OrbitStats,
  type PickedElement,
  type PropertyGroup,
  type ViewerHost,
} from './viewer-api';

/**
 * ROUTE A: the Autodesk viewer (APS Viewer version 7, loaded from Autodesk's address) streams the SVF2 that
 * Autodesk made from the model.
 *
 * - The URN comes from `aps:prepare` (the bench uploaded the same IFC and Autodesk converted it) or from the
 *   address (`&urn=`, a model that already exists, such as a Forma file version).
 * - The token comes from the bench's own server (`/api/aps/token`, scope `viewables:read`).
 * - The floor list is the same `storeys.json` as route B when the model was converted from an IFC by the bench.
 *   A conversion from an IFC has no Autodesk level data, so `Autodesk.AEC.LevelsExtension` finds no levels in it:
 *   the cut is a cut plane at the same height as in route B. For a URN without `storeys.json` (a Revit model),
 *   the levels come from `Autodesk.AEC.LevelsExtension`, and the cut is made the same way.
 * - The lift moves the fragments of the storeys above (the storey nodes of the model tree, or by height when the
 *   tree has no node with the storey's name). The Autodesk viewer has no opacity for single elements, so they are
 *   lifted and then hidden, not faded.
 *
 * NOT RUN AGAINST AUTODESK YET (P2-60): no APS application existed when this was written. It uses only documented
 * calls of viewer 7, and every optional step falls back to the plain cut. The first real run is the check.
 */

/* eslint-disable @typescript-eslint/no-explicit-any -- the Autodesk viewer is a script without types */
type Av = any;

interface ApsEntry {
  urn: string;
  /** `US` or `EMEA`: where Autodesk keeps the converted model. */
  region?: string;
  /** `svf2` (the default, what Forma makes) or `svf`. */
  format?: string;
}

interface TokenAnswer {
  access_token: string;
  expires_in: number;
}

interface Level {
  storey: BenchStorey;
  /** The storey's height in the viewer's own coordinates and units. */
  viewerZ: number | null;
}

const VIEWER_VERSION = '7.*';
const VIEWER_BASE = `https://developer.api.autodesk.com/modelderivative/v2/viewers/${VIEWER_VERSION}`;
const LOAD_TIMEOUT_MS = 300_000;

function loadViewerScript(): Promise<void> {
  return new Promise((resolve, reject) => {
    const style = document.createElement('link');
    style.rel = 'stylesheet';
    style.href = `${VIEWER_BASE}/style.min.css`;
    document.head.append(style);
    const script = document.createElement('script');
    script.src = `${VIEWER_BASE}/viewer3D.min.js`;
    script.onload = () => resolve();
    script.onerror = () => reject(new Error('The Autodesk viewer script could not be loaded.'));
    document.head.append(script);
  });
}

export async function createRouteA(
  host: ViewerHost,
  urnFromAddress: string | null,
): Promise<BenchViewer> {
  const base = `/models/${encodeURIComponent(host.modelId)}`;
  let entry: ApsEntry;
  let indexed: BenchStorey[] | null = null;
  if (urnFromAddress) {
    entry = { urn: urnFromAddress };
  } else {
    entry = await fetchJson<ApsEntry>(`/api/models/${encodeURIComponent(host.modelId)}/aps`);
  }
  try {
    indexed = (
      await fetchJson<{ storeys: BenchStorey[] }>(
        `${base}/storeys.json${host.version ? `?v=${encodeURIComponent(host.version)}` : ''}`,
      )
    ).storeys;
  } catch {
    indexed = null; // No IFC of this model was converted by the bench: the levels come from the viewer.
  }

  await loadViewerScript();
  const Autodesk: Av = (window as any).Autodesk;
  const THREE: Av = (window as any).THREE;
  const AV: Av = Autodesk.Viewing;

  let viewer: Av;
  let model: Av;
  let levels: Level[] = [];
  let unitScale = 1; // metres per model unit
  let offsetUp = 0; // what the viewer subtracted from the model's heights
  let upAxis: 'x' | 'y' | 'z' = 'z';
  let modelTopZM: number | null = null;
  let cutViewerZ: number | null = null;
  let hiddenDbIds: number[] = [];
  let home: { position: Av; target: Av } | null = null;
  let treeReady: Promise<Av> | null = null;

  const emea = (entry.region ?? 'US').toUpperCase() !== 'US';
  const svf2 = (entry.format ?? 'svf2').toLowerCase() !== 'svf';
  const initOptions = {
    env: svf2 ? 'AutodeskProduction2' : 'AutodeskProduction',
    api: (svf2 ? 'streamingV2' : 'derivativeV2') + (emea ? '_EU' : ''),
    getAccessToken: (done: (token: string, seconds: number) => void) => {
      fetchJson<TokenAnswer>('/api/aps/token')
        .then((token) => done(token.access_token, token.expires_in))
        .catch((error: unknown) => host.log(`token: ${String(error)}`));
    },
  };

  const once = (event: string): Promise<Av> =>
    new Promise((resolve) => {
      const handler = (payload: Av) => {
        viewer.removeEventListener(event, handler);
        resolve(payload);
      };
      viewer.addEventListener(event, handler);
    });

  /** Resolves when the viewer has drawn a complete frame, or after two frames when it has no such signal. */
  async function drawn(): Promise<void> {
    viewer.impl.invalidate(true, true, true);
    const event: string | undefined = AV.FINAL_FRAME_RENDERED_CHANGED_EVENT;
    if (!event) return frames(2);
    await Promise.race([
      new Promise<void>((resolve) => {
        const handler = (payload: Av) => {
          if (payload?.value?.finalFrame === false) return;
          viewer.removeEventListener(event, handler);
          resolve();
        };
        viewer.addEventListener(event, handler);
      }),
      new Promise<void>((resolve) => setTimeout(resolve, 10_000)),
    ]);
    await frames(1);
  }

  const toViewerZ = (zM: number) => zM / unitScale - offsetUp;
  const toMetres = (viewerZ: number) => (viewerZ + offsetUp) * unitScale;

  async function load(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      AV.Initializer(initOptions, () => {
        viewer = new AV.Viewer3D(host.container, {});
        const code = viewer.start();
        if (code > 0)
          reject(new Error(`The Autodesk viewer could not start (code ${code}): no WebGL?`));
        else resolve();
      });
    });
    viewer.setGhosting?.(false);

    // The first of these signals is "first geometry visible". Which one fired is kept with the result.
    let firstSeen = false;
    const first = (detail: string) => {
      if (firstSeen) return;
      firstSeen = true;
      void frames(2).then(() => host.mark('geometry-first-visible', detail));
    };
    if (AV.RENDER_FIRST_PIXEL)
      void once(AV.RENDER_FIRST_PIXEL).then(() => first('RENDER_FIRST_PIXEL'));
    const onProgress = (payload: Av) => {
      const loading = AV.ProgressState ? payload?.state === AV.ProgressState.LOADING : true;
      if (loading && payload?.percent > 0) {
        viewer.removeEventListener(AV.PROGRESS_UPDATE_EVENT, onProgress);
        first('PROGRESS_UPDATE_EVENT, first geometry');
      }
    };
    viewer.addEventListener(AV.PROGRESS_UPDATE_EVENT, onProgress);

    const geometryLoaded = once(AV.GEOMETRY_LOADED_EVENT);
    treeReady = once(AV.OBJECT_TREE_CREATED_EVENT).then(() => model.getInstanceTree());

    const doc: Av = await new Promise((resolve, reject) => {
      AV.Document.load(`urn:${entry.urn}`, resolve, (code: number, message: string) =>
        reject(new Error(`Autodesk could not open the model (${code}): ${message}`)),
      );
    });
    const viewable = doc.getRoot().getDefaultGeometry();
    if (!viewable) throw new Error('The model has no 3D view to show.');
    model = await viewer.loadDocumentNode(doc, viewable, { skipHiddenFragments: false });

    await Promise.race([
      geometryLoaded,
      new Promise((_, reject) =>
        setTimeout(
          () => reject(new Error('Autodesk did not finish loading in time.')),
          LOAD_TIMEOUT_MS,
        ),
      ),
    ]);
    first('GEOMETRY_LOADED_EVENT');
    await drawn();
    host.mark('model-loaded', 'GEOMETRY_LOADED_EVENT and a complete frame');

    readCoordinates();
    await readLevels(doc);
    frameWholeModel();
    home = {
      position: viewer.navigation.getPosition().clone(),
      target: viewer.navigation.getTarget().clone(),
    };
    host.mark('floors-ready', indexed ? 'storeys.json, cut plane' : 'Autodesk.AEC.LevelsExtension');
  }

  function readCoordinates(): void {
    unitScale = Number(model.getUnitScale?.()) || 1;
    const up = viewer.navigation.getWorldUpVector();
    upAxis = Math.abs(up.x) > 0.5 ? 'x' : Math.abs(up.y) > 0.5 ? 'y' : 'z';
    const offset = model.getData?.()?.globalOffset;
    offsetUp = Number(offset?.[upAxis]) || 0;
    const box = model.getBoundingBox();
    modelTopZM = toMetres(box.max[upAxis]);
    host.log(
      `route A heights: ${unitScale} m per unit, up axis ${upAxis}, global offset ${offsetUp}; ` +
        `model box ${box.min[upAxis].toFixed(2)} to ${box.max[upAxis].toFixed(2)}`,
    );
  }

  async function readLevels(doc: Av): Promise<void> {
    if (indexed) {
      levels = indexed.map((storey) => {
        const z = storey.placementZM ?? storey.elevationM;
        return { storey, viewerZ: z === null ? null : toViewerZ(z) };
      });
      return;
    }
    // A model that Autodesk converted from Revit carries its levels: ask the levels extension for them.
    try {
      await doc.downloadAecModelData?.();
      const extension = await viewer.loadExtension('Autodesk.AEC.LevelsExtension', {
        doNotCreateUI: true,
      });
      const floors: Av[] = extension?.floorSelector?.floorData ?? [];
      levels = floors.map((floor, i) => ({
        storey: {
          expressId: i,
          name: typeof floor.name === 'string' ? floor.name : null,
          elevationM: Number.isFinite(floor.zMin)
            ? Math.round(toMetres(floor.zMin) * 1000) / 1000
            : null,
          placementZM: Number.isFinite(floor.zMin) ? toMetres(floor.zMin) : null,
          elementCount: null,
        },
        viewerZ: Number.isFinite(floor.zMin) ? floor.zMin : null,
      }));
      levels.sort((a, b) => (a.viewerZ ?? 0) - (b.viewerZ ?? 0));
    } catch (error) {
      host.log(`levels extension: ${String(error)}`);
      levels = [];
    }
  }

  function centre(): Av {
    return model.getBoundingBox().getCenter(new THREE.Vector3());
  }

  function frameWholeModel(): void {
    const box = model.getBoundingBox();
    const middle = centre();
    const radius = Math.max(box.getSize(new THREE.Vector3()).length() / 2, 1);
    const direction = new THREE.Vector3(1, 1, 1);
    direction[upAxis] = 0.9;
    direction.normalize();
    const position = middle.clone().add(direction.multiplyScalar(radius * 2.4));
    viewer.navigation.setView(position, middle);
    viewer.navigation.setCameraUpVector(viewer.navigation.getWorldUpVector());
  }

  function frameFloor(floorViewerZ: number): void {
    const box = model.getBoundingBox();
    const size = box.getSize(new THREE.Vector3());
    const horizontal = (['x', 'y', 'z'] as const).filter((axis) => axis !== upAxis);
    const widest = Math.max(size[horizontal[0]!], size[horizontal[1]!], 1);
    const halfFov = ((viewer.navigation.getVerticalFov?.() ?? 45) * Math.PI) / 360;
    const distance = (widest / (2 * Math.tan(halfFov))) * 1.6;
    const target = centre();
    target[upAxis] = floorViewerZ;
    const position = target.clone();
    position[upAxis] += distance;
    position[horizontal[1]!] -= distance * 0.35;
    viewer.navigation.setView(position, target);
    viewer.navigation.setCameraUpVector(viewer.navigation.getWorldUpVector());
  }

  /** The dbIds and fragment ids of everything on the given storeys. */
  async function elementsOfStoreys(
    indexes: number[],
    aboveViewerZ: number,
  ): Promise<{ dbIds: number[]; fragIds: number[]; how: string }> {
    const tree: Av = await treeReady;
    const dbIds: number[] = [];
    const fragIds: number[] = [];
    const names = new Set(indexes.map((i) => levels[i]?.storey.name).filter((name) => name));
    const storeyNodes: number[] = [];
    if (tree && names.size > 0) {
      tree.enumNodeChildren(
        tree.getRootId(),
        (dbId: number) => {
          if (names.has(tree.getNodeName(dbId))) storeyNodes.push(dbId);
        },
        true,
      );
    }
    if (tree && storeyNodes.length > 0) {
      for (const node of storeyNodes) {
        tree.enumNodeChildren(
          node,
          (dbId: number) => {
            if (tree.getChildCount(dbId) === 0) dbIds.push(dbId);
          },
          true,
        );
        tree.enumNodeFragments(node, (fragId: number) => fragIds.push(fragId), true);
      }
      return { dbIds, fragIds, how: 'storey nodes of the model tree' };
    }
    // No storey node by that name: take every fragment that starts above the next storey's height.
    const list = model.getFragmentList();
    const box = new THREE.Box3();
    const seen = new Set<number>();
    const count: number = list.getCount();
    for (let fragId = 0; fragId < count; fragId++) {
      list.getWorldBounds(fragId, box);
      if (box.min[upAxis] < aboveViewerZ) continue;
      fragIds.push(fragId);
      const dbId: number = list.getDbIds(fragId);
      if (!seen.has(dbId)) {
        seen.add(dbId);
        dbIds.push(dbId);
      }
    }
    return { dbIds, fragIds, how: 'fragments above the next storey, by height' };
  }

  async function liftAway(fragIds: number[], ms: number): Promise<void> {
    const proxies = fragIds.map((fragId) => viewer.impl.getFragmentProxy(model, fragId));
    const height =
      Math.max(model.getBoundingBox().getSize(new THREE.Vector3())[upAxis], 3 / unitScale) * 0.6;
    const move = (distance: number) => {
      for (const proxy of proxies) {
        proxy.getAnimTransform();
        proxy.position[upAxis] = distance;
        proxy.updateAnimTransform();
      }
      viewer.impl.sceneUpdated(true);
    };
    const start = performance.now();
    await new Promise<void>((resolve) => {
      const step = (now: number) => {
        const t = Math.min((now - start) / ms, 1);
        move(easeOut(t) * height);
        if (t >= 1) resolve();
        else requestAnimationFrame(step);
      };
      requestAnimationFrame(step);
    });
    move(0);
  }

  function restore(): void {
    viewer.setCutPlanes([]);
    cutViewerZ = null;
    if (hiddenDbIds.length > 0) {
      viewer.show(hiddenDbIds);
      hiddenDbIds = [];
    }
  }

  async function cutAtFloor(index: number): Promise<void> {
    const plan = planCut(
      levels.map((level) => level.storey),
      index,
      modelTopZM,
    );
    if (!plan) throw new Error('This storey has no height in the model, so it cannot be cut.');
    restore();

    const nextZM = Math.min(
      ...plan.storeysAbove.map(
        (i) => levels[i]?.storey.placementZM ?? levels[i]?.storey.elevationM ?? Infinity,
      ),
    );
    let lifted = 0;
    let how = 'no storey above';
    if (plan.storeysAbove.length > 0) {
      try {
        const above = await elementsOfStoreys(plan.storeysAbove, toViewerZ(nextZM));
        how = above.how;
        lifted = above.dbIds.length;
        if (host.animationMs > 0 && above.fragIds.length > 0)
          await liftAway(above.fragIds, host.animationMs);
        if (above.dbIds.length > 0) {
          viewer.hide(above.dbIds);
          hiddenDbIds = above.dbIds;
        }
      } catch (error) {
        how = `lift skipped: ${String(error)}`;
      }
    }

    cutViewerZ = toViewerZ(plan.cutZM);
    const plane = new THREE.Vector4(0, 0, 0, -cutViewerZ);
    plane[upAxis] = 1;
    viewer.setCutPlanes([plane]);
    frameFloor(toViewerZ(plan.floorZM));
    await drawn();
    host.mark('floor-cut-done', `storey ${index}, ${lifted} elements lifted (${how})`);
  }

  async function showAll(): Promise<void> {
    restore();
    if (home) {
      viewer.navigation.setView(home.position, home.target);
      viewer.navigation.setCameraUpVector(viewer.navigation.getWorldUpVector());
    }
    await drawn();
  }

  async function pick(x: number, y: number): Promise<PickedElement | null> {
    const hit: Av = viewer.impl.hitTest(x, y, false);
    const point = hit?.intersectPoint ?? hit?.point;
    const removedByCut = cutViewerZ !== null && point && point[upAxis] > cutViewerZ + 1e-3;
    if (!hit || typeof hit.dbId !== 'number' || removedByCut) {
      viewer.clearSelection();
      return null;
    }
    viewer.select([hit.dbId]);
    const result: Av = await new Promise((resolve, reject) =>
      viewer.getProperties(hit.dbId, resolve, reject),
    );
    const groups = new Map<string, [string, string][]>();
    for (const property of (result?.properties ?? []) as Av[]) {
      if (property.hidden) continue;
      const category: string = property.displayCategory || 'Element';
      if (category.startsWith('__')) continue;
      const rows = groups.get(category) ?? [];
      const unit = property.units ? ` ${property.units}` : '';
      rows.push([String(property.displayName), `${displayValue(property.displayValue)}${unit}`]);
      groups.set(category, rows);
    }
    const list: PropertyGroup[] = [...groups].map(([title, rows]) => ({ title, rows }));
    if (result?.externalId)
      list.unshift({ title: 'Element', rows: [['externalId', String(result.externalId)]] });
    return { id: hit.dbId, title: result?.name || `Element ${hit.dbId}`, groups: list };
  }

  function orbit(ms: number): Promise<OrbitStats> {
    const navigation = viewer.navigation;
    const target = navigation.getTarget().clone();
    const offset = navigation.getPosition().clone().sub(target);
    const up = navigation.getWorldUpVector().clone();
    return measureFrames(ms, (progress) => {
      const turned = offset.clone().applyAxisAngle(up, progress * Math.PI * 2);
      navigation.setView(target.clone().add(turned), target);
    });
  }

  return {
    route: 'a',
    get engine() {
      const version = (window as any).LMV_VIEWER_VERSION ?? VIEWER_VERSION;
      return `Autodesk viewer ${version} (${svf2 ? 'SVF2' : 'SVF'})`;
    },
    load,
    storeys: () => levels.map((level) => level.storey),
    cutAtFloor,
    showAll,
    pick,
    orbit,
  };
}
