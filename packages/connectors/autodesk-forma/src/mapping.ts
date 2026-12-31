/**
 * THE MAPPING: Autodesk's answers to the source-neutral types (docs/07b section 7, rule 3). Pure functions, no
 * request. Every field name read here is named with the page it comes from.
 *
 * NO PERSON IS CARRIED. Autodesk sends who created and who last changed every folder, file and version
 * (`createUserId`, `createUserName`, `lastModifiedUserId`, `lastModifiedUserName`). These functions build new
 * objects from named fields only, so those fields cannot pass.
 *
 * Nothing is invented (hard rule 1): a field Autodesk did not send stays absent, and a row that cannot be used is
 * dropped and counted.
 */

import type {
  SourceModelItem,
  SourceModelLevel,
  SourceModelPlanTie,
  SourceModelProject,
  SourceModelVersion,
  SourceModelVersionDetail,
  SourceModelView,
} from '@nexus/connectors-core';

/** A JSON:API resource, as the Data Management API sends it. Read as untrusted data. */
export interface AutodeskResource {
  type?: unknown;
  id?: unknown;
  attributes?: Record<string, unknown>;
  relationships?: Record<string, { data?: { type?: unknown; id?: unknown } } | undefined>;
}

/** A JSON:API document. */
export interface AutodeskDocument {
  data?: unknown;
  included?: unknown;
  links?: { next?: { href?: unknown } | null };
}

const text = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() !== '' ? value : undefined;

const finite = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** The rows of a list answer (`data` is an array). Anything else is no rows. */
export function rowsOf(document: unknown): AutodeskResource[] {
  const data = isRecord(document) ? document.data : undefined;
  return Array.isArray(data) ? data.filter(isRecord) : [];
}

/** The resource of a single answer (`data` is an object). */
export function resourceOf(document: unknown): AutodeskResource | undefined {
  const data = isRecord(document) ? document.data : undefined;
  return isRecord(data) ? data : undefined;
}

/** Whether a list answer has a `data` array at all: an answer without one is not a list. */
export const isListAnswer = (document: unknown): boolean =>
  isRecord(document) && Array.isArray(document.data);

/**
 * Whether the list has a next page (`links.next.href`). ONLY ITS PRESENCE IS READ: the connector asks for the
 * next `page[number]` itself and never follows an address from an answer with its token.
 */
export function hasNextPage(document: unknown): boolean {
  const links = isRecord(document) ? document.links : undefined;
  const next = isRecord(links) ? links.next : undefined;
  return isRecord(next) && text(next.href) !== undefined;
}

export interface AutodeskHub {
  id: string;
  name?: string;
  region?: string;
}

/** `attributes.name`, `attributes.region`: https://aps.autodesk.com/en/docs/data/v2/reference/http/hubs-GET/ */
export function mapHub(row: AutodeskResource): AutodeskHub | undefined {
  const id = text(row.id);
  if (row.type !== 'hubs' || id === undefined) return undefined;
  const name = text(row.attributes?.name);
  const region = text(row.attributes?.region);
  return {
    id,
    ...(name !== undefined ? { name } : {}),
    ...(region !== undefined ? { region } : {}),
  };
}

/** `attributes.name`: https://aps.autodesk.com/en/docs/data/v2/reference/http/hubs-hub_id-projects-GET/ */
export function mapProject(
  row: AutodeskResource,
  hub: AutodeskHub,
): SourceModelProject | undefined {
  const id = text(row.id);
  const name = text(row.attributes?.name);
  if (row.type !== 'projects' || id === undefined || name === undefined) return undefined;
  return {
    externalId: id,
    hubExternalId: hub.id,
    name,
    ...(hub.name !== undefined ? { hubName: hub.name } : {}),
    ...(hub.region !== undefined ? { region: hub.region } : {}),
  };
}

function extensionOf(name: string): string | undefined {
  const dot = name.lastIndexOf('.');
  if (dot <= 0 || dot === name.length - 1) return undefined;
  const extension = name.slice(dot + 1).toLowerCase();
  return /^[a-z0-9]{1,16}$/.test(extension) ? extension : undefined;
}

/** What the folder contents answer says about an item's newest version (its `included` array). */
export interface AutodeskTipVersion {
  versionNo?: number;
  fileType?: string;
}

/**
 * The newest version of each item of a folder page: "The tip version for each item resource is included by default
 * in the `included` array", with `versionNumber` and `fileType`.
 * https://aps.autodesk.com/en/docs/data/v2/reference/http/projects-project_id-folders-folder_id-contents-GET/
 */
export function tipVersionsOf(document: unknown): Map<string, AutodeskTipVersion> {
  const out = new Map<string, AutodeskTipVersion>();
  const included = isRecord(document) ? document.included : undefined;
  if (!Array.isArray(included)) return out;
  for (const row of included.filter(isRecord) as AutodeskResource[]) {
    const id = text(row.id);
    if (row.type !== 'versions' || id === undefined) continue;
    const versionNo = finite(row.attributes?.versionNumber);
    const fileType = text(row.attributes?.fileType)?.toLowerCase();
    out.set(id, {
      ...(versionNo !== undefined && Number.isInteger(versionNo) && versionNo >= 1
        ? { versionNo }
        : {}),
      ...(fileType !== undefined && /^[a-z0-9]{1,16}$/.test(fileType) ? { fileType } : {}),
    });
  }
  return out;
}

/**
 * A folder or a file of a folder page, or a top folder (`parent` undefined: no parent, and its name is its path).
 * - A folder's name is `attributes.name` (`displayName` "is reserved for future releases and should not be used").
 * - A file's name is `attributes.displayName` (the documented item has no `name`).
 * - `relationships.tip.data.id` names the newest version, found in `tips`.
 * https://aps.autodesk.com/en/docs/data/v2/reference/http/projects-project_id-folders-folder_id-contents-GET/
 * https://aps.autodesk.com/en/docs/data/v2/reference/http/hubs-hub_id-projects-project_id-topFolders-GET/
 */
export function mapItem(
  row: AutodeskResource,
  parent: { id: string; path: string } | undefined,
  tips: ReadonlyMap<string, AutodeskTipVersion> = new Map(),
): SourceModelItem | undefined {
  const id = text(row.id);
  if (id === undefined) return undefined;
  const link = parent ? { parentExternalId: parent.id } : {};
  if (row.type === 'folders') {
    const name = text(row.attributes?.name) ?? text(row.attributes?.displayName);
    if (name === undefined) return undefined;
    // Absolute from the project's root, whatever folder the walk started from.
    return {
      externalId: id,
      ...link,
      kind: 'folder',
      name,
      path: parent ? `${parent.path}/${name}` : name,
    };
  }
  // A file always has a folder above it.
  if (row.type !== 'items' || !parent) return undefined;
  const name = text(row.attributes?.displayName) ?? text(row.attributes?.name);
  if (name === undefined) return undefined;
  const tip = tips.get(text(row.relationships?.tip?.data?.id) ?? '');
  // The type as Autodesk reports it for the newest version; otherwise the extension of the reported name.
  const fileType = tip?.fileType ?? extensionOf(name);
  return {
    externalId: id,
    ...link,
    kind: 'file',
    name,
    path: `${parent.path}/${name}`,
    ...(fileType !== undefined ? { fileType } : {}),
    ...(tip?.versionNo !== undefined ? { latestVersionNo: tip.versionNo } : {}),
  };
}

/**
 * One version of a file. `versionNumber`, `createTime`, `storageSize`, `relationships.derivatives`:
 * https://aps.autodesk.com/en/docs/data/v2/reference/http/projects-project_id-items-item_id-versions-GET/
 *
 * `extension.data.revitProjectVersion` (the Revit release) is NOT on that page: it is read when present.
 * VERIFY IN P2-41b (Q500).
 *
 * `hasDerivative` says only that the listing links a derivative. The state of the conversion is read from the
 * existing manifest (`readManifest`); nothing is ever requested.
 */
export function mapVersion(row: AutodeskResource): SourceModelVersion | undefined {
  const id = text(row.id);
  const attributes = row.attributes ?? {};
  const versionNo = finite(attributes.versionNumber);
  if (
    row.type !== 'versions' ||
    id === undefined ||
    versionNo === undefined ||
    !Number.isInteger(versionNo) ||
    versionNo < 1
  ) {
    return undefined;
  }
  const createdText = text(attributes.createTime);
  const created = createdText !== undefined ? new Date(createdText) : undefined;
  const size = finite(attributes.storageSize);
  const extension = isRecord(attributes.extension) ? attributes.extension : undefined;
  const data = extension && isRecord(extension.data) ? extension.data : undefined;
  const authoring = data?.revitProjectVersion;
  const authoringVersion =
    typeof authoring === 'number' && Number.isFinite(authoring)
      ? String(authoring)
      : text(authoring);
  return {
    externalId: id,
    versionNo,
    ...(created && !Number.isNaN(created.getTime()) ? { sourceCreatedAt: created } : {}),
    ...(size !== undefined && Number.isInteger(size) && size >= 0 ? { sizeBytes: size } : {}),
    ...(authoringVersion !== undefined ? { authoringVersion } : {}),
    hasDerivative: text(row.relationships?.derivatives?.data?.id) !== undefined,
  };
}

/** Where a version's bytes are stored. */
export interface AutodeskStorage {
  bucketKey: string;
  objectKey: string;
  /** `attributes.storageSize`, when reported. */
  sizeBytes?: number;
}

/**
 * The storage of a version: `relationships.storage.data.id`, of the form
 * `urn:adsk.objects:os.object:<bucket key>/<object key>`.
 * https://aps.autodesk.com/en/docs/data/v2/reference/http/projects-project_id-versions-version_id-GET/
 * https://aps.autodesk.com/en/docs/data/v2/tutorials/download-file/ (the form of the id is shown by example only)
 */
export function storageOf(row: AutodeskResource | undefined): AutodeskStorage | undefined {
  const id = text(row?.relationships?.storage?.data?.id);
  const match = id === undefined ? null : /^urn:adsk\.objects:os\.object:([^/]+)\/(.+)$/.exec(id);
  if (!match?.[1] || !match[2]) return undefined;
  const size = finite(row?.attributes?.storageSize);
  return {
    bucketKey: match[1],
    objectKey: match[2],
    ...(size !== undefined && size >= 0 ? { sizeBytes: size } : {}),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// The manifest: what Autodesk has already converted of one file version.
// https://aps.autodesk.com/en/docs/model-derivative/v2/reference/http/manifest/urn-manifest-GET/
// ---------------------------------------------------------------------------------------------------------------

/** The manifest's status when the conversion is finished. Other values: pending, inprogress, failed, timeout. */
export const MANIFEST_STATE_DONE = 'success';

/** A named view inside a viewable (a manifest node of type `view`). */
export interface AutodeskView {
  guid: string;
  name: string;
  /** As reported (`2d` or `3d`). */
  role: string;
}

/**
 * One thing the viewer can open: a manifest node of type `geometry` with the role `2d` (a sheet or a 2D view) or
 * `3d` (a 3D view).
 *
 * WHETHER A 2D VIEWABLE IS A SHEET OR A PLAN VIEW IS NOT SAID BY ANY DOCUMENTED FIELD OF THE MANIFEST. The
 * connector does not guess it from a name. VERIFY IN P2-41a (Q501).
 */
export interface AutodeskViewable {
  /** The viewable's `guid`: its id in the manifest. Whether it is the same in the next version: P2-41b. */
  guid: string;
  /** As the model names it. */
  name: string;
  role: '2d' | '3d';
  /** `viewableID`, as reported. */
  viewableId?: string;
  /** The output it belongs to, as reported (`svf`, `svf2`). */
  outputType?: string;
  /** As reported. */
  status?: string;
  /** The named views inside it, as reported. */
  views: AutodeskView[];
  /**
   * The `urn` of the viewable's graphics file (a child of type `resource`, role `graphics`), as reported, with its
   * `mime`. For an SVF conversion it is the small `.svf` pack that holds the model's `metadata.json` (the bounding
   * box). VERIFY IN P2-41a (Q505).
   */
  graphicsUrn?: string;
  graphicsMime?: string;
}

export interface AutodeskManifest {
  /** False when Autodesk holds no manifest for this version (HTTP 404): nothing was converted yet. */
  exists: boolean;
  /** The `urn` of the Model Derivative addresses (and of the viewer): the version id, URL-safe Base64. */
  encodedUrn: string;
  /** `status`, as reported. Absent when there is no manifest. */
  state?: string;
  /** `progress`, as reported. */
  progress?: string;
  /** `region`, as reported. */
  region?: string;
  /** `outputType` of every derivative, as reported. */
  outputTypes: string[];
  /**
   * P2-OSS review: `outputType` of each derivative whose OWN `status` is `success`, as reported. The manifest's
   * status can be `success` while one derivative is not; the bucket source counts a copy as ready only by this.
   */
  readyOutputTypes?: string[];
  /** The 2D and 3D viewables, each once. */
  viewables: AutodeskViewable[];
  /** The derivative `urn` of `AECModelData.json` (the level data), when the manifest lists it. */
  levelDataUrn?: string;
  /** Nodes that should be a viewable and could not be read (count only). */
  invalidRows: number;
}

const LEVEL_DATA_FILE = /(^|\/)AECModelData\.json$/;
/**
 * The role of the level data node. VERIFY IN P2-41a (Q502): the role is not on a reference page; the node is also
 * recognised by its file name, which the Autodesk articles give.
 */
const LEVEL_DATA_ROLE = 'Autodesk.AEC.ModelData';

function childrenOf(node: Record<string, unknown>): Record<string, unknown>[] {
  return Array.isArray(node.children) ? node.children.filter(isRecord) : [];
}

/** Maps a manifest answer. `body` undefined: there is no manifest. */
export function mapManifest(body: unknown, encodedUrn: string): AutodeskManifest {
  if (!isRecord(body)) {
    return {
      exists: false,
      encodedUrn,
      outputTypes: [],
      readyOutputTypes: [],
      viewables: [],
      invalidRows: 0,
    };
  }
  const outputTypes: string[] = [];
  const readyOutputTypes: string[] = [];
  const viewables = new Map<string, AutodeskViewable>();
  let levelDataUrn: string | undefined;
  let invalidRows = 0;

  const visit = (
    node: Record<string, unknown>,
    outputType: string | undefined,
    depth: number,
  ): void => {
    // A manifest is a shallow tree; the limit keeps a hostile answer from a deep recursion.
    if (depth > 16) return;
    const urn = text(node.urn);
    if (
      levelDataUrn === undefined &&
      urn !== undefined &&
      (node.role === LEVEL_DATA_ROLE || LEVEL_DATA_FILE.test(urn))
    ) {
      levelDataUrn = urn;
    }
    if (node.type === 'geometry' && (node.role === '2d' || node.role === '3d')) {
      const guid = text(node.guid);
      const name = text(node.name);
      if (guid === undefined || name === undefined) {
        invalidRows += 1;
      } else if (!viewables.has(guid)) {
        const viewableId = text(node.viewableID);
        const status = text(node.status);
        const views: AutodeskView[] = [];
        let graphicsUrn: string | undefined;
        let graphicsMime: string | undefined;
        for (const child of childrenOf(node)) {
          const viewGuid = text(child.guid);
          const viewName = text(child.name);
          const viewRole = text(child.role);
          if (child.type === 'view' && viewGuid && viewName && viewRole) {
            views.push({ guid: viewGuid, name: viewName, role: viewRole });
          }
          if (graphicsUrn === undefined && child.type === 'resource' && child.role === 'graphics') {
            graphicsUrn = text(child.urn);
            graphicsMime = text(child.mime);
          }
        }
        viewables.set(guid, {
          guid,
          name,
          role: node.role,
          ...(viewableId !== undefined ? { viewableId } : {}),
          ...(outputType !== undefined ? { outputType } : {}),
          ...(status !== undefined ? { status } : {}),
          views,
          ...(graphicsUrn !== undefined ? { graphicsUrn } : {}),
          ...(graphicsUrn !== undefined && graphicsMime !== undefined ? { graphicsMime } : {}),
        });
      }
    }
    for (const child of childrenOf(node)) visit(child, outputType, depth + 1);
  };

  for (const derivative of Array.isArray(body.derivatives)
    ? body.derivatives.filter(isRecord)
    : []) {
    const outputType = text(derivative.outputType);
    if (outputType !== undefined && !outputTypes.includes(outputType)) outputTypes.push(outputType);
    if (
      outputType !== undefined &&
      text(derivative.status) === MANIFEST_STATE_DONE &&
      !readyOutputTypes.includes(outputType)
    ) {
      readyOutputTypes.push(outputType);
    }
    for (const child of childrenOf(derivative)) visit(child, outputType, 0);
  }
  const state = text(body.status);
  const progress = text(body.progress);
  const region = text(body.region);
  return {
    exists: true,
    encodedUrn,
    ...(state !== undefined ? { state } : {}),
    ...(progress !== undefined ? { progress } : {}),
    ...(region !== undefined ? { region } : {}),
    outputTypes,
    readyOutputTypes,
    viewables: [...viewables.values()],
    ...(levelDataUrn !== undefined ? { levelDataUrn } : {}),
    invalidRows,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// The level data: `AECModelData.json`, a small file Autodesk makes when it converts a Revit model.
// Described in Autodesk's articles, not on a reference page:
//   https://aps.autodesk.com/node/1584 (levels with name, elevation, height; refPointTransformation)
//   https://aps.autodesk.com/blog/consume-aec-data-which-are-model-derivative-api (what the fields mean)
// ---------------------------------------------------------------------------------------------------------------

/** One level of the model. */
export interface AutodeskLevel {
  /** As the model names it. */
  name: string;
  /** As reported. THE UNIT IS NOT STATED BY ANY PAGE READ: verify in P2-41a (Q503). Absent when not a number. */
  elevation?: number;
  /** The distance to the next level, as reported, in the same unknown unit. */
  height?: number;
  /** As reported. */
  guid?: string;
  /** `extension.buildingStory`, as reported: whether the model marks the level as a storey (Q481). */
  buildingStory?: boolean;
}

/**
 * Where the model says it is. Both parts are passed on AS REPORTED; what they mean, and whether they are enough to
 * place a building on a map, is for the spike to prove. VERIFY IN P2-41a (Q504). Nexus never places a model by
 * anything else (05 section 7.2a).
 */
export interface AutodeskGeoreference {
  /** `refPointTransformation`: 12 numbers, as reported. */
  refPointTransformation?: number[];
  /** `locationParameters`: its plain values, as reported. */
  locationParameters?: Record<string, string | number | boolean>;
}

/**
 * One viewport of the level data: a view placed on a sheet. VERIFY IN P2-41a (the P2-40 list): that `viewGuid` and
 * `sheetGuid` equal the `viewableID` of a manifest node when that view or sheet was published, that a plan view
 * names its level at `extensions.viewRange.cutPlane.levelGuid`, and that a view on no sheet has no viewport.
 */
export interface AutodeskViewport {
  viewGuid?: string;
  sheetGuid?: string;
  /** The level the view is cut at, as reported. Absent on a view that is not a plan. */
  levelGuid?: string;
}

export interface AutodeskLevelData {
  levels: AutodeskLevel[];
  /** As reported. Empty when the file has none. */
  viewports: AutodeskViewport[];
  /**
   * Always absent today: the file states no unit and no page read documents one (Q503). An elevation is stored
   * with an unknown unit and `core.level.elevation_m` stays null until the unit is known (05 section 8.6a).
   */
  elevationUnit?: string;
  georeference: AutodeskGeoreference;
  /** Level rows dropped because they had no name (count only). */
  invalidRows: number;
}

/** Keys a file may not set in a map Nexus builds from it: they name the object machinery, never a place (Q784). */
const UNSAFE_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

export function mapLevelData(body: unknown): AutodeskLevelData {
  const root = isRecord(body) ? body : {};
  const levels: AutodeskLevel[] = [];
  let invalidRows = 0;
  for (const row of Array.isArray(root.levels) ? root.levels : []) {
    const name = isRecord(row) ? text(row.name) : undefined;
    if (!isRecord(row) || name === undefined) {
      invalidRows += 1;
      continue;
    }
    const elevation = finite(row.elevation);
    const height = finite(row.height);
    const guid = text(row.guid);
    const extension = isRecord(row.extension) ? row.extension : undefined;
    const buildingStory = extension?.buildingStory;
    levels.push({
      name,
      ...(elevation !== undefined ? { elevation } : {}),
      ...(height !== undefined ? { height } : {}),
      ...(guid !== undefined ? { guid } : {}),
      ...(typeof buildingStory === 'boolean' ? { buildingStory } : {}),
    });
  }

  const viewports: AutodeskViewport[] = [];
  for (const row of Array.isArray(root.viewports) ? root.viewports : []) {
    if (!isRecord(row)) {
      invalidRows += 1;
      continue;
    }
    const extensions = isRecord(row.extensions) ? row.extensions : undefined;
    const viewRange =
      extensions && isRecord(extensions.viewRange) ? extensions.viewRange : undefined;
    const cutPlane = viewRange && isRecord(viewRange.cutPlane) ? viewRange.cutPlane : undefined;
    const viewGuid = text(row.viewGuid);
    const sheetGuid = text(row.sheetGuid);
    const levelGuid = text(cutPlane?.levelGuid);
    viewports.push({
      ...(viewGuid !== undefined ? { viewGuid } : {}),
      ...(sheetGuid !== undefined ? { sheetGuid } : {}),
      ...(levelGuid !== undefined ? { levelGuid } : {}),
    });
  }

  const georeference: AutodeskGeoreference = {};
  const transform = root.refPointTransformation;
  if (
    Array.isArray(transform) &&
    transform.length === 12 &&
    transform.every((n) => finite(n) !== undefined)
  ) {
    georeference.refPointTransformation = transform as number[];
  }
  // TO NARROW AFTER THE SPIKE (P2-41a, Q504): today every plain value is passed on, because no page lists the
  // keys. Once the spike has shown which keys place a building, only those named keys are kept here.
  // The keys come from the file (untrusted): the object has no prototype, so a key `__proto__` is a plain key and
  // never changes what the object is, and the keys that name the object machinery are dropped, because a later
  // copy into an ordinary object (a spread, a parse) would give them their special meaning again (P2-SEC, Q784).
  if (isRecord(root.locationParameters)) {
    const plain = Object.create(null) as Record<string, string | number | boolean>;
    for (const [key, value] of Object.entries(root.locationParameters).slice(0, 32)) {
      if (UNSAFE_KEYS.has(key)) continue;
      if (typeof value === 'boolean' || finite(value) !== undefined) {
        plain[key] = value as number | boolean;
      } else if (typeof value === 'string' && value.length <= 200) {
        plain[key] = value;
      }
    }
    if (Object.keys(plain).length > 0) georeference.locationParameters = plain;
  }
  return { levels, viewports, georeference, invalidRows };
}

/**
 * What is inside one file version, in the source-neutral form (P2-39): the manifest's viewables as views, the
 * levels, and WHICH 2D VIEW SHOWS WHICH LEVEL.
 *
 * THE TIE COMES FROM THE MODEL'S DATA ONLY, NEVER FROM A NAME: a viewport that names a level at its cut plane ties
 * that level to the published 2D viewable whose `viewableID` is the viewport's view (`via: 'view'`) and to the one
 * whose `viewableID` is the viewport's sheet (`via: 'sheet'`). A 2D view that is on no sheet has no viewport and
 * so no tie, whatever it is called ("Floor Plan: Roof" is not tied to the level "Roof"). VERIFY IN P2-41a.
 *
 * A viewable's `kind` is given only when a viewport names it: as a sheet, or as a view. Named as both, or by no
 * viewport: absent (Q501: never guessed).
 */
export function mapVersionDetail(
  manifest: AutodeskManifest,
  levelData: AutodeskLevelData | undefined,
  attempts: number,
): SourceModelVersionDetail {
  const converted = manifest.exists && manifest.state === MANIFEST_STATE_DONE;
  const state = manifest.state !== undefined ? { derivativeState: manifest.state } : {};
  if (!converted) {
    return {
      ...state,
      converted: false,
      views: [],
      hasLevelData: false,
      levels: [],
      planTies: [],
      invalidRows: 0,
      complete: false,
      attempts,
    };
  }
  let invalidRows = manifest.invalidRows + (levelData?.invalidRows ?? 0);
  const viewports = levelData?.viewports ?? [];
  const asSheet = new Set(
    viewports.flatMap((v) => (v.sheetGuid !== undefined ? [v.sheetGuid] : [])),
  );
  const asView = new Set(viewports.flatMap((v) => (v.viewGuid !== undefined ? [v.viewGuid] : [])));
  const twoD = new Map<string, string>();
  const views: SourceModelView[] = manifest.viewables.map((viewable) => {
    const id = viewable.viewableId;
    if (viewable.role === '2d' && id !== undefined && !twoD.has(id)) twoD.set(id, viewable.guid);
    const sheet = id !== undefined && asSheet.has(id);
    const view = id !== undefined && asView.has(id);
    return {
      externalId: viewable.guid,
      name: viewable.name,
      dimension: viewable.role,
      ...(sheet !== view ? { kind: sheet ? ('sheet' as const) : ('view' as const) } : {}),
    };
  });

  const levels: SourceModelLevel[] = [];
  const guids = new Set<string>();
  for (const level of levelData?.levels ?? []) {
    if (level.guid !== undefined) {
      // Two levels with one guid: the second cannot be told from the first. Dropped and counted.
      if (guids.has(level.guid)) {
        invalidRows += 1;
        continue;
      }
      guids.add(level.guid);
    }
    levels.push({ ...level });
  }

  const planTies: SourceModelPlanTie[] = [];
  const seen = new Set<string>();
  const tie = (levelGuid: string, id: string | undefined, via: 'view' | 'sheet'): void => {
    const viewExternalId = id === undefined ? undefined : twoD.get(id);
    if (viewExternalId === undefined) return;
    const key = `${levelGuid}\n${viewExternalId}`;
    if (seen.has(key)) return;
    seen.add(key);
    planTies.push({ levelGuid, viewExternalId, via });
  };
  for (const viewport of viewports) {
    if (viewport.levelGuid === undefined || !guids.has(viewport.levelGuid)) continue;
    tie(viewport.levelGuid, viewport.viewGuid, 'view');
    tie(viewport.levelGuid, viewport.sheetGuid, 'sheet');
  }
  return {
    ...state,
    converted: true,
    views,
    hasLevelData: levelData !== undefined,
    levels,
    ...(levelData?.elevationUnit !== undefined ? { elevationUnit: levelData.elevationUnit } : {}),
    planTies,
    invalidRows,
    complete: invalidRows === 0,
    attempts,
  };
}

/**
 * Whether Autodesk marks a folder or a file as hidden (`attributes.hidden`): deleted in Forma, or a system folder.
 * Hidden rows are not part of the catalogue and are skipped, not counted as invalid.
 * https://aps.autodesk.com/en/docs/data/v2/reference/http/projects-project_id-folders-folder_id-contents-GET/
 * VERIFY IN P2-41b (Q518): that no model the BIM team works with is ever marked hidden.
 */
export const isHidden = (row: AutodeskResource): boolean => row.attributes?.hidden === true;

// ---------------------------------------------------------------------------------------------------------------
// The model's `metadata.json`, inside the `.svf` pack of an SVF conversion (Q505, option A).
//
// VERIFY IN P2-41a, ALL OF IT. No Autodesk reference page describes this file. The field names below are the
// ones the SVF format is known by (the viewer reads them): `metadata["world bounding box"]` with `minXYZ` and
// `maxXYZ`, `metadata["distance unit"].value`, `metadata["world up vector"].XYZ`, `metadata.georeference` with `positionLL84` and `refPointLMV`, and
// `metadata["custom values"]` with `angleToTrueNorth` and `refPointTransform`. The fixtures are synthetic. The
// spike confirms the names, the order of `positionLL84` (believed longitude, latitude, height), the unit of the
// box and whether the box and the levels share one zero.
// ---------------------------------------------------------------------------------------------------------------

export type Triple = [number, number, number];

export interface AutodeskSvfMetadata {
  /** `world bounding box`, in model coordinates and the model's distance unit, as reported. */
  boundingBox?: { min: Triple; max: Triple };
  /** `distance unit`.value, as reported (for example `foot`). */
  distanceUnit?: string;
  /**
   * `world up vector`.XYZ, three numbers as reported (P2-48c): which model axis is up. `'unreadable'` when the key
   * is there and its value is not three numbers (review L1): only an absent key is read as Z up. The shape reader
   * takes the box's heights from model Z only when this is absent or `[0, 0, 1]` (`shape-transform.ts`).
   */
  worldUpVector?: Triple | 'unreadable';
  /** `georeference.positionLL84`, three numbers as reported. */
  positionLL84?: Triple;
  /** `georeference.refPointLMV`, three numbers as reported. */
  refPointLMV?: Triple;
  /** `custom values`.angleToTrueNorth, as reported (believed degrees). */
  angleToTrueNorth?: number;
  /**
   * `custom values`.refPointTransform, 12 numbers as reported. `'unreadable'` when the key is there and its value
   * is not 12 numbers (review L2): the shape reader then places nothing, and never falls back to `refPointLMV`.
   */
  refPointTransform?: number[] | 'unreadable';
}

const triple = (value: unknown): Triple | undefined =>
  Array.isArray(value) && value.length === 3 && value.every((n) => finite(n) !== undefined)
    ? (value as Triple)
    : undefined;

export function mapSvfMetadata(body: unknown): AutodeskSvfMetadata {
  const metadata = isRecord(body) && isRecord(body.metadata) ? body.metadata : {};
  const out: AutodeskSvfMetadata = {};
  const box = isRecord(metadata['world bounding box']) ? metadata['world bounding box'] : undefined;
  const min = triple(box?.minXYZ);
  const max = triple(box?.maxXYZ);
  // A box whose corners are out of order is not a box: nothing is repaired.
  if (min && max && min.every((n, i) => n <= (max[i] ?? Number.NaN))) {
    out.boundingBox = { min, max };
  }
  const unit = isRecord(metadata['distance unit'])
    ? text(metadata['distance unit'].value)
    : undefined;
  if (unit !== undefined && unit.length <= 40) out.distanceUnit = unit;
  if (metadata['world up vector'] !== undefined) {
    const up = isRecord(metadata['world up vector'])
      ? triple(metadata['world up vector'].XYZ)
      : undefined;
    out.worldUpVector = up ?? 'unreadable';
  }
  const georeference = isRecord(metadata.georeference) ? metadata.georeference : undefined;
  const position = triple(georeference?.positionLL84);
  if (position) out.positionLL84 = position;
  const refPoint = triple(georeference?.refPointLMV);
  if (refPoint) out.refPointLMV = refPoint;
  const custom = isRecord(metadata['custom values']) ? metadata['custom values'] : undefined;
  const angle = finite(custom?.angleToTrueNorth);
  if (angle !== undefined) out.angleToTrueNorth = angle;
  const transform = custom?.refPointTransform;
  if (transform !== undefined) {
    out.refPointTransform =
      Array.isArray(transform) &&
      transform.length === 12 &&
      transform.every((n) => finite(n) !== undefined)
        ? (transform as number[])
        : 'unreadable';
  }
  return out;
}
