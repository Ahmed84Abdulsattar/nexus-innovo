import * as OBC from '@thatopen/components';
import * as FRAGS from '@thatopen/fragments';
import * as THREE from 'three';
// The minified worker of @thatopen/fragments, copied by the build as a file of its own (vite.config.ts).
import workerUrl from 'fragments-worker?url';
import {
  liftExpected,
  OFFSET_TOLERANCE_M,
  offsetMatchesStorey,
  planCut,
  storeyZ,
  type BenchStorey,
} from './cut';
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
  VIEWER_BACKGROUND,
} from './viewer-api';

/**
 * ROUTE B: the IFC file was converted once into a Fragments file (`convert`), and this viewer, built with
 * That Open Engine (`@thatopen/components`, `@thatopen/fragments`, three.js), shows it.
 *
 * The browser downloads two files: `model.frag` and `storeys.json`. It never sees the IFC file.
 *
 * - Storeys and their elements come from the Classifier (`byIfcBuildingStorey`), matched by name to the floor list.
 * - The floor cut is one clipping plane, plus the storeys above lifted away, faded and hidden.
 * - The lift moves a second, temporary model that holds only the storeys above (`getSubsetBuffer`): a Fragments
 *   model moves as a whole, not element by element.
 * - MATERIALS OF THE TWO MODELS. Fragments keeps one material list for all models, and a material's key holds
 *   the model's id (`MaterialManager.get` in @thatopen/fragments 3.6.2), so the temporary model gets materials
 *   of its own and fading it does not fade the building. That is how the library is today, not a promise: the
 *   lift checks every material it is about to fade against the building's, and fades a copy when one is shared.
 *
 * TWO THINGS FAIL LOUDLY INSTEAD OF SHOWING A WRONG PICTURE:
 * - the height offset of the scene does not fit the lowest storey's own geometry (every cut would be misplaced);
 * - a floor cut lifted nothing although the file puts elements on a storey above (the storeys were not matched).
 */

interface StoreysFile {
  storeys: BenchStorey[];
}

type World = OBC.SimpleWorld<OBC.SimpleScene, OBC.SimpleCamera, OBC.SimpleRenderer>;

const HIGHLIGHT = new THREE.Color(0x9ef3ee);
const LIFT_MODEL_SUFFIX = '--lift';
/** The model counts as loaded when nothing has changed for this many frames in a row. */
const STABLE_FRAMES = 12;
/** …and for at least this long, so a slow device's long frames do not end the wait early. */
const STABLE_MS = 250;
const LOAD_TIMEOUT_MS = 180_000;

export async function createRouteB(host: ViewerHost): Promise<BenchViewer> {
  const base = `/models/${encodeURIComponent(host.modelId)}`;
  const version = host.version ? `?v=${encodeURIComponent(host.version)}` : '';
  let storeys: BenchStorey[] = [];
  let world: World;
  let fragments: OBC.FragmentsManager;
  let model: FRAGS.FragmentsModel;
  /** Fragments local ids of the elements of each storey, by the storey's index in the floor list. */
  const storeyItems = new Map<number, number[]>();
  /** World height (three.js Y, metres) minus the height in the IFC file's coordinates. */
  let offsetY = 0;
  let modelTopZM: number | null = null;
  const cutPlane = new THREE.Plane(new THREE.Vector3(0, -1, 0), 0);
  let cutY: number | null = null;
  let hidden: number[] = [];
  let homeView: { position: THREE.Vector3; target: THREE.Vector3 } | null = null;

  const update = (force: boolean) => fragments.core.update(force);

  function setClipping(active: boolean): void {
    const planes = active ? [cutPlane] : [];
    // three.js clips what is drawn; the model is told as well, so it does not load what the cut removes.
    world.renderer!.three.clippingPlanes = planes;
    model.getClippingPlanesEvent = () => planes;
  }

  async function load(): Promise<void> {
    const [index, bytes] = await Promise.all([
      fetchJson<StoreysFile>(`${base}/storeys.json${version}`),
      fetch(`${base}/model.frag${version}`).then((response) => {
        if (!response.ok) throw new Error(`model.frag answered ${response.status}`);
        return response.arrayBuffer();
      }),
    ]);
    storeys = index.storeys;

    const components = new OBC.Components();
    world = components
      .get(OBC.Worlds)
      .create<OBC.SimpleScene, OBC.SimpleCamera, OBC.SimpleRenderer>();
    world.scene = new OBC.SimpleScene(components);
    world.scene.setup();
    world.scene.three.background = new THREE.Color(VIEWER_BACKGROUND.hex);
    world.renderer = new OBC.SimpleRenderer(components, host.container);
    world.camera = new OBC.SimpleCamera(components);
    components.init();

    fragments = components.get(OBC.FragmentsManager);
    fragments.init(workerUrl);
    const controls = world.camera.controls;
    controls.addEventListener('update', () => void update(false));
    controls.addEventListener('rest', () => void update(true));

    model = await fragments.core.load(bytes, {
      modelId: host.modelId,
      camera: world.camera.three,
    });
    world.scene.three.add(model.object);

    // The first piece of the building is in the scene; two frames later it is on screen.
    let firstSeen = false;
    const onFirstTile = () => {
      if (firstSeen) return;
      firstSeen = true;
      void frames(2).then(() => host.mark('geometry-first-visible', 'first Fragments tile drawn'));
    };
    model.tiles.onItemSet.add(onFirstTile);
    if (model.tiles.size > 0) onFirstTile();

    frameWholeModel(false);
    await update(true);
    await whenStable();

    // The storeys' elements, for the floor cut. Not part of "model loaded": the floor list is already shown.
    await readStoreyItems(components);
    await calibrateHeights();
    // The tile count is kept: if it has grown since "model loaded", that mark came too early.
    host.mark('floors-ready', `Classifier.byIfcBuildingStorey, ${model.tiles.size} tiles`);
  }

  /** Resolves when the model is not busy and its number of drawn pieces has stopped changing. */
  function whenStable(): Promise<void> {
    return new Promise((resolve, reject) => {
      const started = performance.now();
      let stableSince = 0;
      let stableFrames = 0;
      let lastTiles = -1;
      const step = (now: number) => {
        const tiles = model.tiles.size;
        if (!model.isBusy && tiles > 0 && tiles === lastTiles) {
          if (stableFrames === 0) stableSince = now;
          stableFrames += 1;
        } else {
          stableFrames = 0;
        }
        lastTiles = tiles;
        if (stableFrames >= STABLE_FRAMES && now - stableSince >= STABLE_MS) {
          host.mark('model-loaded', `Fragments model idle, ${tiles} tiles stable`, stableSince);
          resolve();
        } else if (now - started > LOAD_TIMEOUT_MS) {
          reject(new Error('The Fragments model did not finish loading in time.'));
        } else {
          requestAnimationFrame(step);
        }
      };
      requestAnimationFrame(step);
    });
  }

  async function readStoreyItems(components: OBC.Components): Promise<void> {
    const classifier = components.get(OBC.Classifier);
    await classifier.byIfcBuildingStorey({ classificationName: 'storeys' });
    const groups = classifier.list.get('storeys');
    if (!groups) return;
    const taken = new Set<number>();
    for (const [name, group] of groups) {
      const ids = [...(group.map[host.modelId] ?? [])];
      // The Classifier names a group by the storey's name. Two storeys with one name share the first match.
      const index = storeys.findIndex((storey, i) => storey.name === name && !taken.has(i));
      if (index < 0) continue;
      taken.add(index);
      storeyItems.set(index, ids);
    }
  }

  /**
   * The importer moves the model near the origin, so a height of the IFC file is not a height of the scene.
   * The difference is the same for the whole model. It is read from the model's coordination matrix and checked
   * against the lowest storey that has elements.
   */
  async function calibrateHeights(): Promise<void> {
    const box = model.box;
    try {
      const matrix = await model.getCoordinationMatrix();
      offsetY = new THREE.Vector3().setFromMatrixPosition(matrix).y;
    } catch {
      offsetY = 0;
    }
    modelTopZM = box.isEmpty() ? null : box.max.y - offsetY;

    // The offset is checked against geometry: the lowest storey that has elements must sit where it says.
    const lowest = storeys.findIndex(
      (storey, i) => storeyZ(storey) !== null && (storeyItems.get(i)?.length ?? 0) > 0,
    );
    const lowestStorey = storeys[lowest];
    const fileZ = lowestStorey ? storeyZ(lowestStorey) : null;
    if (lowestStorey && fileZ !== null) {
      const own = await model.getMergedBox(storeyItems.get(lowest) ?? []);
      if (own.isEmpty()) {
        host.log(
          `route B heights: storey "${lowestStorey.name ?? '—'}" has no geometry to check against`,
        );
      } else if (!offsetMatchesStorey(fileZ + offsetY, own.min.y, own.max.y)) {
        throw new Error(
          `The scene's height offset does not fit the model: storey "${lowestStorey.name ?? '—'}" is at ` +
            `${fileZ.toFixed(2)} m in the file, which is ${(fileZ + offsetY).toFixed(2)} m in the scene, but its ` +
            `elements span ${own.min.y.toFixed(2)} to ${own.max.y.toFixed(2)} m (tolerance ${OFFSET_TOLERANCE_M} m). ` +
            'Every floor cut would be at the wrong height.',
        );
      } else {
        host.log(
          `route B heights: checked on storey "${lowestStorey.name ?? '—'}": floor at ${(fileZ + offsetY).toFixed(2)} m, ` +
            `its elements span ${own.min.y.toFixed(2)} to ${own.max.y.toFixed(2)} m`,
        );
      }
    }
    host.log(
      `route B heights: scene Y = IFC height ${offsetY >= 0 ? '+' : '−'} ${Math.abs(offsetY).toFixed(3)} m; ` +
        `model box Y ${box.min.y.toFixed(2)} to ${box.max.y.toFixed(2)}`,
    );
  }

  function modelSphere(): THREE.Sphere {
    return model.box.getBoundingSphere(new THREE.Sphere());
  }

  /** The whole building, seen from above at an angle. */
  function frameWholeModel(animate: boolean): void {
    const sphere = modelSphere();
    const radius = Math.max(sphere.radius, 1);
    const direction = new THREE.Vector3(1, 0.9, 1).normalize();
    const position = sphere.center.clone().addScaledVector(direction, radius * 2.4);
    homeView = { position, target: sphere.center.clone() };
    void world.camera.controls.setLookAt(
      position.x,
      position.y,
      position.z,
      sphere.center.x,
      sphere.center.y,
      sphere.center.z,
      animate,
    );
  }

  /** The picked floor from above, slightly tilted so the walls read as walls. */
  function frameFloor(floorY: number, animate: boolean): void {
    const box = model.box;
    const centre = box.getCenter(new THREE.Vector3());
    const size = box.getSize(new THREE.Vector3());
    const camera = world.camera.three as THREE.PerspectiveCamera;
    const halfFov = THREE.MathUtils.degToRad((camera.fov ?? 60) / 2);
    const distance = (Math.max(size.x, size.z, 1) / (2 * Math.tan(halfFov))) * 1.6;
    void world.camera.controls.setLookAt(
      centre.x,
      floorY + distance,
      centre.z + distance * 0.35,
      centre.x,
      floorY,
      centre.z,
      animate,
    );
  }

  /** Every material a model draws with right now. */
  function materialsOf(object: THREE.Object3D): Set<THREE.Material> {
    const found = new Set<THREE.Material>();
    object.traverse((child) => {
      const material = (child as THREE.Mesh).material as
        THREE.Material | THREE.Material[] | undefined;
      for (const one of Array.isArray(material) ? material : material ? [material] : [])
        found.add(one);
    });
    return found;
  }

  /**
   * Lifts and fades the given elements, as a temporary model of their own. They are hidden in the real model.
   * Returns how many materials the temporary model shared with the building (each was faded as a copy).
   */
  async function liftAway(ids: number[], ms: number): Promise<number> {
    const liftId = `${host.modelId}${LIFT_MODEL_SUFFIX}`;
    const subset = (await model.getSubsetBuffer(ids, true)) as ArrayBuffer | Uint8Array;
    const ghost = await fragments.core.load(subset, {
      modelId: liftId,
      camera: world.camera.three,
      raw: true,
    });
    world.scene.three.add(ghost.object);
    await update(true);
    await frames(2);
    await model.setVisible(ids, false);
    await update(true);

    const height = Math.max(model.box.getSize(new THREE.Vector3()).y, 3) * 0.6;
    // The building's own materials must keep their opacity: a shared one is replaced by a copy before it fades.
    const buildings = materialsOf(model.object);
    const copies = new Map<THREE.Material, THREE.Material>();
    const own = (material: THREE.Material): THREE.Material => {
      if (!buildings.has(material)) return material;
      let copy = copies.get(material);
      if (!copy) copies.set(material, (copy = material.clone()));
      return copy;
    };
    const start = performance.now();
    await new Promise<void>((resolve) => {
      const step = (now: number) => {
        const t = Math.min((now - start) / ms, 1);
        ghost.object.position.y = easeOut(t) * height;
        const opacity = 1 - t;
        ghost.object.traverse((child) => {
          const mesh = child as THREE.Mesh;
          const material = mesh.material as THREE.Material | THREE.Material[] | undefined;
          if (!material) return;
          if (Array.isArray(material)) mesh.material = material.map(own);
          else mesh.material = own(material);
          const mine = mesh.material;
          for (const one of Array.isArray(mine) ? mine : [mine]) {
            one.transparent = true;
            one.opacity = opacity;
          }
        });
        if (t >= 1) resolve();
        else requestAnimationFrame(step);
      };
      requestAnimationFrame(step);
    });
    world.scene.three.remove(ghost.object);
    await fragments.core.disposeModel(liftId);
    for (const copy of copies.values()) copy.dispose();
    return copies.size;
  }

  async function restore(): Promise<void> {
    setClipping(false);
    cutY = null;
    if (hidden.length > 0) {
      await model.setVisible(hidden, true);
      hidden = [];
    }
  }

  async function cutAtFloor(index: number): Promise<void> {
    const plan = planCut(storeys, index, modelTopZM);
    if (!plan) throw new Error('This storey has no height in the file, so it cannot be cut.');
    await restore();

    const above = plan.storeysAbove.flatMap((i) => storeyItems.get(i) ?? []);
    if (above.length === 0 && liftExpected(storeys, plan.storeysAbove)) {
      throw new Error(
        `The floor cut found nothing to lift, but the file puts elements on ${plan.storeysAbove.length} ` +
          'storey(s) above this one: the storeys of the model were not matched to the floor list.',
      );
    }
    let sharedMaterials = 0;
    if (above.length > 0) {
      if (host.animationMs > 0) sharedMaterials = await liftAway(above, host.animationMs);
      else await model.setVisible(above, false);
      hidden = above;
    }

    cutY = plan.cutZM + offsetY;
    cutPlane.constant = cutY;
    setClipping(true);
    frameFloor(plan.floorZM + offsetY, host.animationMs > 0);
    await update(true);
    await frames(2);
    host.mark(
      'floor-cut-done',
      `storey ${index}, ${above.length} elements ${host.animationMs > 0 ? 'lifted' : 'hidden'}` +
        (sharedMaterials > 0 ? `, ${sharedMaterials} shared materials copied` : ''),
    );
  }

  async function showAll(): Promise<void> {
    await restore();
    if (homeView) {
      const { position, target } = homeView;
      void world.camera.controls.setLookAt(
        position.x,
        position.y,
        position.z,
        target.x,
        target.y,
        target.z,
        host.animationMs > 0,
      );
    }
    await update(true);
    await frames(2);
  }

  async function pick(x: number, y: number): Promise<PickedElement | null> {
    const canvas = world.renderer!.three.domElement;
    const rect = canvas.getBoundingClientRect();
    const hits =
      (await model.raycastAll({
        camera: world.camera.three,
        mouse: new THREE.Vector2(rect.left + x, rect.top + y),
        dom: canvas,
      })) ?? [];
    // What the cut removed cannot be clicked: the first hit under the cut height counts.
    const hit = hits
      .filter((one) => cutY === null || one.point.y <= cutY + 1e-3)
      .sort((a, b) => a.distance - b.distance)[0];
    await model.resetHighlight();
    if (!hit) {
      await update(true);
      return null;
    }
    await model.highlight([hit.localId], {
      color: HIGHLIGHT,
      renderedFaces: FRAGS.RenderedFaces.ONE,
      opacity: 1,
      transparent: false,
    });
    await update(true);

    const [data] = await model.getItemsData([hit.localId], {
      attributesDefault: true,
      relations: { IsDefinedBy: { attributes: true, relations: true } },
      relationsDefault: { attributes: false, relations: false },
    });
    return toPicked(hit.localId, data);
  }

  function orbit(ms: number): Promise<OrbitStats> {
    const controls = world.camera.controls;
    const startAngle = controls.azimuthAngle;
    const polar = controls.polarAngle;
    return measureFrames(ms, (progress) => {
      void controls.rotateTo(startAngle + progress * Math.PI * 2, polar, false);
    });
  }

  function settings(): Record<string, string> {
    const three = world.renderer!.three;
    return {
      antialias: three.getContext().getContextAttributes()?.antialias ? 'on (MSAA)' : 'off',
      pixelRatio: String(three.getPixelRatio()),
      shadows: three.shadowMap.enabled ? 'on' : 'off',
      edges: 'off',
      progressive: 'no: every frame is complete',
      background: `#${VIEWER_BACKGROUND.hex.toString(16)}`,
      camera: 'framed from the model box before the first tile',
      cameraReframed: 'no',
    };
  }

  return {
    route: 'b',
    engine: `@thatopen/fragments + @thatopen/components, three.js r${THREE.REVISION}`,
    settings,
    load,
    storeys: () => storeys,
    cutAtFloor,
    showAll,
    pick,
    orbit,
  };
}

/** One attribute of a Fragments item: `{ value, type }`. */
function attributeValue(entry: unknown): unknown {
  if (entry !== null && typeof entry === 'object' && 'value' in entry)
    return (entry as { value: unknown }).value;
  return undefined;
}

function toPicked(localId: number, data: FRAGS.ItemData | undefined): PickedElement {
  const groups: PropertyGroup[] = [];
  const attributes: [string, string][] = [];
  let title = `Element ${localId}`;
  for (const [key, entry] of Object.entries(data ?? {})) {
    if (Array.isArray(entry)) continue;
    const value = attributeValue(entry);
    if (value === undefined) continue;
    if (key === 'Name' && typeof value === 'string' && value !== '') title = value;
    attributes.push([key.replace(/^_/, ''), displayValue(value)]);
  }
  groups.push({ title: 'Element', rows: attributes });

  const sets = data?.['IsDefinedBy'];
  for (const set of Array.isArray(sets) ? sets : []) {
    const rows: [string, string][] = [];
    const properties = set['HasProperties'];
    for (const property of Array.isArray(properties) ? properties : []) {
      const name = attributeValue(property['Name']);
      if (typeof name !== 'string') continue;
      rows.push([name, displayValue(attributeValue(property['NominalValue']))]);
    }
    if (rows.length > 0) groups.push({ title: displayValue(attributeValue(set['Name'])), rows });
  }
  return { id: localId, title, groups };
}
