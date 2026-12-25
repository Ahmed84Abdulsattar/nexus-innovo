/**
 * SYNTHETIC answers shaped like what the Autodesk viewer route reads (ADR 0025, 05 section 8.6a, P2-40):
 * - the Model Derivative MANIFEST of one file version, with a 3D view, 2D sheets, a 2D view and the entry of
 *   `AECModelData.json`;
 * - `AECModelData.json` itself, the level list of a Revit model;
 * - a two-legged TOKEN answer;
 * - a 429 answer with `Retry-After`.
 *
 * Made up for tests: Autodesk sent none of it, and every id, URN, name and token is invented. The shapes follow the
 * phase 2 research (`08-autodesk-viewer-drawings-captures.md`), and they are checked against real Autodesk in the
 * spike (P2-41a, P2-41b) before anything depends on a detail of them. A fake proves what Nexus asks for and how it
 * reads an answer. It never proves what Autodesk allows a token to do.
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

/** One level of `AECModelData.json`. The numbers are in the model's own unit, as the file gives them. */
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
  /** A viewport places a view on a sheet. `viewGuid` and `sheetGuid` are manifest guids. */
  viewports: {
    viewportGuid: string;
    viewGuid: string;
    sheetGuid: string;
    viewType: string;
    /** The level a plan view shows, by the level's guid. Absent on a view that is not a plan. */
    levelGuid?: string;
  }[];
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

const GUID = {
  view3d: '00000000-0000-4000-8000-0000000003d1',
  sheetL00: '00000000-0000-4000-8000-0000000002d1',
  sheetL01: '00000000-0000-4000-8000-0000000002d2',
  sheetCover: '00000000-0000-4000-8000-0000000002d9',
  viewL02: '00000000-0000-4000-8000-0000000002e1',
  aec: '00000000-0000-4000-8000-0000000000ae',
  levelB1: '00000000-0000-4000-8000-00000000a0b1',
  levelL00: '00000000-0000-4000-8000-00000000a000',
  levelL01: '00000000-0000-4000-8000-00000000a001',
  levelL02: '00000000-0000-4000-8000-00000000a002',
  levelRoof: '00000000-0000-4000-8000-00000000a0ff',
} as const;

const viewable = (
  guid: string,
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
  children: [{ guid: `${guid.slice(0, -1)}f`, type: 'view', role, name }],
});

/**
 * A converted Revit file: one 3D view, three sheets (two floor plans and a cover sheet that shows no level), one
 * 2D view of a third floor, and the level data. The roof and the basement have no 2D view at all.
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
        viewable(GUID.view3d, '3d', '{3D}', 'syn-3d-default'),
        viewable(GUID.sheetL00, '2d', 'A-100 - Level 00 plan', 'syn-sheet-a100'),
        viewable(GUID.sheetL01, '2d', 'A-101 - Level 01 plan', 'syn-sheet-a101'),
        viewable(GUID.sheetCover, '2d', 'A-000 - Cover sheet', 'syn-sheet-a000'),
        viewable(GUID.viewL02, '2d', 'Floor Plan: Level 02', 'syn-view-l02'),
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
  derivatives: [],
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

/**
 * The level list of the same file. `viewports` ties a plan to a level by the level's guid: that is the model data a
 * plan link may come from (ADR 0026 decision 7). The cover sheet names no level, and nothing ties B1 or the roof to
 * a view, so a reader that links by a look-alike name is caught by a test.
 */
export const AUTODESK_SHAPED_AEC_MODEL_DATA: AutodeskAecModelData = {
  version: '4.0',
  documentId: 'synthetic-document-1',
  levels: [
    level(GUID.levelB1, 'B1', -3.5, 3.5, false),
    level(GUID.levelL00, 'Level 00', 0, 4.2, true),
    level(GUID.levelL01, 'Level 01', 4.2, 3.6, true),
    level(GUID.levelL02, 'Level 02', 7.8, 3.6, true),
    level(GUID.levelRoof, 'Roof', 11.4, 0, false),
  ],
  viewports: [
    {
      viewportGuid: '00000000-0000-4000-8000-0000000000f1',
      viewGuid: GUID.sheetL00,
      sheetGuid: GUID.sheetL00,
      viewType: 'FloorPlan',
      levelGuid: GUID.levelL00,
    },
    {
      viewportGuid: '00000000-0000-4000-8000-0000000000f2',
      viewGuid: GUID.sheetL01,
      sheetGuid: GUID.sheetL01,
      viewType: 'FloorPlan',
      levelGuid: GUID.levelL01,
    },
    {
      viewportGuid: '00000000-0000-4000-8000-0000000000f3',
      viewGuid: GUID.viewL02,
      sheetGuid: GUID.viewL02,
      viewType: 'FloorPlan',
      levelGuid: GUID.levelL02,
    },
    {
      viewportGuid: '00000000-0000-4000-8000-0000000000f9',
      viewGuid: GUID.sheetCover,
      sheetGuid: GUID.sheetCover,
      viewType: 'DrawingSheet',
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

/** Ids of the fixtures a test may want to name. */
export const AUTODESK_VIEWER_IDS = { urn: URN, region: 'EMEA', ...GUID } as const;
