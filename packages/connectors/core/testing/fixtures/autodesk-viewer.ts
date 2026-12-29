/**
 * SYNTHETIC answers shaped like what the Autodesk viewer route reads (ADR 0025, 05 section 8.6a, P2-40):
 * - the Model Derivative MANIFEST of one file version, with a 3D view, 2D sheets, a 2D view and the entry of
 *   `AECModelData.json`;
 * - `AECModelData.json` itself, the level list of a Revit model;
 * - a two-legged TOKEN answer;
 * - a 429 answer with `Retry-After`;
 * - a manifest whose conversion FAILED at Autodesk, and the 404 of a version that has NO manifest (P2-40 part 2).
 *
 * Made up for tests: Autodesk sent none of it, and every id, URN, name and token is invented. The shapes follow the
 * phase 2 research (`08-autodesk-viewer-drawings-captures.md`), and they are checked against real Autodesk in the
 * spike (P2-41a, P2-41b) before anything depends on a detail of them. A fake proves what Nexus asks for and how it
 * reads an answer. It never proves what Autodesk allows a token to do.
 *
 * UNVERIFIED, on the P2-41a list: where a viewport names its level (`extensions.viewRange.cutPlane.levelGuid`),
 * that `viewGuid` and `sheetGuid` are Revit unique ids equal to a manifest node's `viewableID`, that a viewport
 * exists only for a view placed on a sheet, and the unit of the elevations (believed decimal feet, Q503).
 *
 * Read-only by shape: the manifest is one that EXISTS (`status: success`). There is no fixture of a job being
 * started, because no code path of Nexus may start a conversion.
 */

/** One node of a manifest: a viewable, a resource, or a group of them. */
export interface AutodeskManifestNode {
  guid: string;
  type: string;
  role?: string;
  name?: string;
  status?: string;
  progress?: string;
  hasThumbnail?: string;
  viewableID?: string;
  urn?: string;
  mime?: string;
  children?: AutodeskManifestNode[];
}

/** GET modelderivative/v2/designdata/{urn}/manifest */
export interface AutodeskManifest {
  type: 'manifest';
  urn: string;
  region: string;
  version: string;
  status: string;
  progress: string;
  hasThumbnail: string;
  derivatives: {
    name: string;
    outputType: string;
    status: string;
    progress: string;
    hasThumbnail: string;
    children: AutodeskManifestNode[];
  }[];
}

/**
 * One level of `AECModelData.json`. `guid` is the Revit unique id of the level (a uuid and an 8-hex element id).
 * `elevation` and `height` are as the file gives them: believed to be Revit's internal unit, decimal FEET, whatever
 * unit the project shows (Q503, unverified). Nexus reports them with no unit until the spike confirms it.
 */
export interface AutodeskAecLevel {
  guid: string;
  name: string;
  elevation: number;
  height: number;
  extension: {
    buildingStory: boolean;
    structure: boolean;
    computationHeight: number;
    groundPlane: boolean;
    hasAssociatedViewPlans: boolean;
  };
}

/** The parts of `AECModelData.json` Nexus reads: the levels, and which view shows which level. */
export interface AutodeskAecModelData {
  version: string;
  documentId: string;
  levels: AutodeskAecLevel[];
  /**
   * A viewport places a view on a sheet, so a view that is on no sheet has no viewport. UNVERIFIED (P2-41a):
   * `viewGuid` and `sheetGuid` are Revit unique ids, and each equals the `viewableID` of a manifest node when that
   * view or sheet was published. They are not the manifest's `guid`.
   */
  viewports: AutodeskAecViewport[];
}

/** One viewport of `AECModelData.json`. */
export interface AutodeskAecViewport {
  viewportGuid: string;
  viewGuid: string;
  sheetGuid: string;
  viewType: string;
  /**
   * UNVERIFIED (P2-41a): a plan view names its level in its view range, at the cut plane. Absent on a view that is
   * not a plan.
   */
  extensions?: { viewRange?: { cutPlane?: { levelGuid: string; offset: number } } };
}

/** POST authentication/v2/token */
export interface AutodeskTokenAnswer {
  access_token: string;
  token_type: 'Bearer';
  expires_in: number;
}

/** An HTTP answer as a fake server gives it. */
export interface AutodeskHttpAnswer {
  status: number;
  headers: Record<string, string>;
  body: unknown;
}

/** Unpadded base64url, as the viewer takes a URN. Not a real one. */
const URN = 'dXJuOlNZTlRIRVRJQy1OT1QtQS1SRUFMLVVSTg';

/** Node ids of the manifest: plain uuids, one per node, the children too. */
const GUID = {
  view3d: '00000000-0000-4000-8000-0000000003d1',
  view3dChild: '00000000-0000-4000-8000-0000000003c1',
  sheetL00: '00000000-0000-4000-8000-0000000002d1',
  sheetL00Child: '00000000-0000-4000-8000-0000000002c1',
  sheetL01: '00000000-0000-4000-8000-0000000002d2',
  sheetL01Child: '00000000-0000-4000-8000-0000000002c2',
  sheetCover: '00000000-0000-4000-8000-0000000002d9',
  sheetCoverChild: '00000000-0000-4000-8000-0000000002c9',
  viewL02: '00000000-0000-4000-8000-0000000002e1',
  viewL02Child: '00000000-0000-4000-8000-0000000002b1',
  viewRoof: '00000000-0000-4000-8000-0000000002e2',
  viewRoofChild: '00000000-0000-4000-8000-0000000002b2',
  aec: '00000000-0000-4000-8000-0000000000ae',
} as const;

/** Revit unique ids: the uuid of the edit episode and the element id as 8 hex digits. Invented. */
const REVIT = 'a1b2c3d4-0000-4000-8000-00000000aec0';
const REVIT_ID = {
  // Levels.
  levelB1: `${REVIT}-000000b1`,
  levelL00: `${REVIT}-00000100`,
  levelL01: `${REVIT}-00000101`,
  levelL02: `${REVIT}-00000102`,
  levelRoof: `${REVIT}-000001ff`,
  // Published views and sheets: each is the `viewableID` of a manifest node.
  view3d: `${REVIT}-00003d01`,
  sheetL00: `${REVIT}-00002d00`,
  sheetL01: `${REVIT}-00002d01`,
  sheetCover: `${REVIT}-00002d09`,
  viewL02: `${REVIT}-00002e02`,
  viewRoof: `${REVIT}-00002eff`,
  // In the model, and not published: no manifest node has these.
  planL00: `${REVIT}-00002a00`,
  planL01: `${REVIT}-00002a01`,
  sheetL02: `${REVIT}-00002d02`,
  // Viewports.
  viewportL00: `${REVIT}-00004f00`,
  viewportL01: `${REVIT}-00004f01`,
  viewportL02: `${REVIT}-00004f02`,
  viewportCover: `${REVIT}-00004f09`,
} as const;

const viewable = (
  guid: string,
  childGuid: string,
  role: '2d' | '3d',
  name: string,
  viewableID: string,
): AutodeskManifestNode => ({
  guid,
  type: 'geometry',
  role,
  name,
  status: 'success',
  progress: 'complete',
  hasThumbnail: 'true',
  viewableID,
  children: [{ guid: childGuid, type: 'view', role, name }],
});

/**
 * A converted Revit file: one 3D view, three sheets (two floor plans and a cover sheet that shows no level), a 2D
 * view of a third floor, a 2D view of the roof that is on no sheet, and the level data. The basement has no 2D view
 * at all.
 */
export const AUTODESK_SHAPED_MANIFEST: AutodeskManifest = {
  type: 'manifest',
  urn: URN,
  region: 'EMEA',
  version: '1.0',
  status: 'success',
  progress: 'complete',
  hasThumbnail: 'true',
  derivatives: [
    {
      name: 'Synthetic Tower.rvt',
      outputType: 'svf2',
      status: 'success',
      progress: 'complete',
      hasThumbnail: 'true',
      children: [
        viewable(GUID.view3d, GUID.view3dChild, '3d', '{3D}', REVIT_ID.view3d),
        viewable(
          GUID.sheetL00,
          GUID.sheetL00Child,
          '2d',
          'A-100 - Level 00 plan',
          REVIT_ID.sheetL00,
        ),
        viewable(
          GUID.sheetL01,
          GUID.sheetL01Child,
          '2d',
          'A-101 - Level 01 plan',
          REVIT_ID.sheetL01,
        ),
        viewable(
          GUID.sheetCover,
          GUID.sheetCoverChild,
          '2d',
          'A-000 - Cover sheet',
          REVIT_ID.sheetCover,
        ),
        viewable(GUID.viewL02, GUID.viewL02Child, '2d', 'Floor Plan: Level 02', REVIT_ID.viewL02),
        viewable(GUID.viewRoof, GUID.viewRoofChild, '2d', 'Floor Plan: Roof', REVIT_ID.viewRoof),
        {
          guid: GUID.aec,
          type: 'resource',
          role: 'Autodesk.AEC.ModelData',
          urn: `urn:adsk.viewing:fs.file:${URN}/output/Resource/AECModelData.json`,
          mime: 'application/json',
        },
      ],
    },
  ],
};

/** A manifest of a file whose conversion Autodesk has not finished. Nexus waits; it never orders one. */
export const AUTODESK_SHAPED_MANIFEST_IN_PROGRESS: AutodeskManifest = {
  ...AUTODESK_SHAPED_MANIFEST,
  status: 'inprogress',
  progress: '42% complete',
  hasThumbnail: 'false',
  derivatives: [
    {
      name: 'Synthetic Tower.rvt',
      outputType: 'svf2',
      status: 'inprogress',
      progress: '42% complete',
      hasThumbnail: 'false',
      children: [],
    },
  ],
};

/**
 * A manifest of a file whose conversion FAILED at Autodesk (its own conversion: Nexus ordered none). Nothing can be
 * shown, and Nexus does not ask for it again in another way or order a new one: the version stays not current.
 * `messages` is Autodesk's own text about the failure; Nexus never shows it and never stores it.
 */
export const AUTODESK_SHAPED_MANIFEST_FAILED: AutodeskManifest & {
  derivatives: (AutodeskManifest['derivatives'][number] & {
    messages: { type: string; code: string; message: string }[];
  })[];
} = {
  ...AUTODESK_SHAPED_MANIFEST,
  status: 'failed',
  progress: 'complete',
  hasThumbnail: 'false',
  derivatives: [
    {
      name: 'Synthetic Tower.rvt',
      outputType: 'svf2',
      status: 'failed',
      progress: 'complete',
      hasThumbnail: 'false',
      messages: [
        {
          type: 'error',
          code: 'SYNTHETIC-CONVERSION-FAILED',
          message: 'Synthetic: the conversion failed.',
        },
      ],
      children: [],
    },
  ],
};

/**
 * The answer for a version that has NO manifest: Autodesk never converted it. A fake gives this for the manifest
 * address. Nexus reads it as "no viewable yet" and waits; it never orders a conversion to make one.
 */
export const AUTODESK_SHAPED_MANIFEST_NOT_FOUND: AutodeskHttpAnswer = {
  status: 404,
  headers: { 'Content-Type': 'application/json' },
  body: {
    developerMessage: 'Synthetic: the requested resource does not exist.',
    errorCode: 'SYNTHETIC-404',
  },
};

const level = (
  guid: string,
  name: string,
  elevation: number,
  height: number,
  hasAssociatedViewPlans: boolean,
): AutodeskAecLevel => ({
  guid,
  name,
  elevation,
  height,
  extension: {
    buildingStory: true,
    structure: false,
    computationHeight: 0,
    groundPlane: elevation === 0,
    hasAssociatedViewPlans,
  },
});

const cutAt = (levelGuid: string): AutodeskAecViewport['extensions'] => ({
  viewRange: { cutPlane: { levelGuid, offset: 4 } },
});

/**
 * The level list of the same file. A viewport ties a plan to a level by the level's guid, at the cut plane of its
 * view range: that is the model data a plan link may come from (ADR 0026 decision 7).
 * - A-100 and A-101 are published sheets. Each holds a plan view that was not published on its own.
 * - "Floor Plan: Level 02" is a published view, placed on a sheet that was not published.
 * - The cover sheet holds a 3D view, which names no level.
 * - "Floor Plan: Roof" is on no sheet, so it has no viewport: nothing but its name points at the roof, and a
 *   reader that links by a look-alike name is caught by a test. Nothing ties B1 to a view either.
 * The elevations are believed to be decimal feet (Q503, unverified): 13.78 is a 4.2 m storey.
 */
export const AUTODESK_SHAPED_AEC_MODEL_DATA: AutodeskAecModelData = {
  version: '4.0',
  documentId: 'synthetic-document-1',
  levels: [
    level(REVIT_ID.levelB1, 'B1', -11.48, 11.48, false),
    level(REVIT_ID.levelL00, 'Level 00', 0, 13.78, true),
    level(REVIT_ID.levelL01, 'Level 01', 13.78, 11.81, true),
    level(REVIT_ID.levelL02, 'Level 02', 25.59, 11.81, true),
    level(REVIT_ID.levelRoof, 'Roof', 37.4, 0, true),
  ],
  viewports: [
    {
      viewportGuid: REVIT_ID.viewportL00,
      viewGuid: REVIT_ID.planL00,
      sheetGuid: REVIT_ID.sheetL00,
      viewType: 'FloorPlan',
      extensions: cutAt(REVIT_ID.levelL00),
    },
    {
      viewportGuid: REVIT_ID.viewportL01,
      viewGuid: REVIT_ID.planL01,
      sheetGuid: REVIT_ID.sheetL01,
      viewType: 'FloorPlan',
      extensions: cutAt(REVIT_ID.levelL01),
    },
    {
      viewportGuid: REVIT_ID.viewportL02,
      viewGuid: REVIT_ID.viewL02,
      sheetGuid: REVIT_ID.sheetL02,
      viewType: 'FloorPlan',
      extensions: cutAt(REVIT_ID.levelL02),
    },
    {
      viewportGuid: REVIT_ID.viewportCover,
      viewGuid: REVIT_ID.view3d,
      sheetGuid: REVIT_ID.sheetCover,
      viewType: 'ThreeD',
    },
  ],
};

/** A token answer. The text is plainly not a token, so a leak into a log or a snapshot is easy to see. */
export const AUTODESK_SHAPED_TOKEN_ANSWER: AutodeskTokenAnswer = {
  access_token: 'SYNTHETIC-NOT-A-REAL-TOKEN',
  token_type: 'Bearer',
  expires_in: 3599,
};

/** Too many requests. Only the status and `Retry-After` (seconds) matter; the body is not read. */
export const AUTODESK_SHAPED_RATE_LIMITED: AutodeskHttpAnswer = {
  status: 429,
  headers: { 'Retry-After': '30', 'Content-Type': 'application/json' },
  body: { developerMessage: 'Synthetic: too many requests.', errorCode: 'SYNTHETIC-429' },
};

/** Ids of the fixtures a test may want to name: `node` has the manifest's node guids, `revit` the Revit unique ids. */
export const AUTODESK_VIEWER_IDS = {
  urn: URN,
  region: 'EMEA',
  node: GUID,
  revit: REVIT_ID,
} as const;
