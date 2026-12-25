/**
 * SYNTHETIC answers shaped like Autodesk's documents, for this package's tests. Made up: no hub sent them, every
 * id and name is invented. The shapes follow the pages named in `src/endpoints.ts` and `src/mapping.ts`; a real
 * sample (tokens and people removed) replaces them after P2-41b.
 */

/** A manifest of a Revit model that Forma converted to SVF2: two sheets, one plan view, one 3D view, level data. */
export const SYNTHETIC_MANIFEST = {
  urn: 'c3ludGhldGlj',
  type: 'manifest',
  region: 'EMEA',
  version: '1.0',
  status: 'success',
  progress: 'complete',
  hasThumbnail: 'true',
  derivatives: [
    {
      name: 'Synthetic-Architecture.rvt',
      outputType: 'svf2',
      status: 'success',
      progress: 'complete',
      hasThumbnail: 'true',
      properties: {
        'Document Information': { RVTVersion: '2025', Author: 'Synthetic Person Two' },
      },
      children: [
        {
          guid: 'syn-aec-guid',
          type: 'resource',
          role: 'Autodesk.AEC.ModelData',
          mime: 'application/json',
          urn: 'urn:adsk.viewing:fs.file:c3ludGhldGlj/output/Resource/AECModelData.json',
          status: 'success',
        },
        {
          guid: 'syn-3d-guid',
          type: 'geometry',
          role: '3d',
          name: '{3D}',
          viewableID: 'syn-3d-viewable',
          status: 'success',
          hasThumbnail: 'true',
          progress: 'complete',
          children: [
            { guid: 'syn-3d-view-guid', type: 'view', role: '3d', name: '{3D}', status: 'success' },
            {
              guid: 'syn-3d-graphics',
              type: 'resource',
              role: 'graphics',
              mime: 'application/autodesk-svf2',
              urn: 'urn:adsk.viewing:fs.file:c3ludGhldGlj/output/Resource/3D View/{3D}/{3D}.svf',
            },
          ],
        },
        {
          guid: 'syn-sheet-a101-guid',
          type: 'geometry',
          role: '2d',
          name: 'A101 - Ground Floor Plan',
          viewableID: 'syn-sheet-a101',
          status: 'success',
          children: [
            {
              guid: 'syn-sheet-a101-view',
              type: 'view',
              role: '2d',
              name: 'A101 - Ground Floor Plan',
              status: 'success',
            },
          ],
        },
        {
          guid: 'syn-sheet-a102-guid',
          type: 'geometry',
          role: '2d',
          name: 'A102 - First Floor Plan',
          viewableID: 'syn-sheet-a102',
          status: 'success',
          children: [],
        },
        {
          guid: 'syn-plan-l1-guid',
          type: 'geometry',
          role: '2d',
          name: 'Level 1',
          viewableID: 'syn-plan-l1',
          status: 'success',
          children: [],
        },
        // The same sheet listed a second time, and a viewable with no guid: one is skipped, one is counted.
        {
          guid: 'syn-sheet-a101-guid',
          type: 'geometry',
          role: '2d',
          name: 'A101 - Ground Floor Plan',
        },
        { type: 'geometry', role: '2d', name: 'No guid' },
      ],
    },
    { outputType: 'thumbnail', status: 'success', children: [] },
  ],
};

/** A conversion that Forma has not finished: nothing may be started for it. */
export const SYNTHETIC_MANIFEST_IN_PROGRESS = {
  urn: 'c3ludGhldGlj',
  type: 'manifest',
  region: 'EMEA',
  status: 'inprogress',
  progress: '42% complete',
  derivatives: [{ outputType: 'svf2', status: 'inprogress', children: [] }],
};

/** An older conversion to SVF, with no level data file. */
export const SYNTHETIC_MANIFEST_SVF = {
  type: 'manifest',
  region: 'EMEA',
  status: 'success',
  progress: 'complete',
  derivatives: [
    {
      outputType: 'svf',
      status: 'success',
      children: [{ guid: 'syn-old-3d', type: 'geometry', role: '3d', name: '{3D}', children: [] }],
    },
  ],
};

export const SYNTHETIC_SVF_URN =
  'urn:adsk.viewing:fs.file:c3ludGhldGlj/output/Resource/3D View/{3D} 1/{3D}.svf';

/**
 * A manifest that lists BOTH conversions, SVF2 and SVF: the case in which the bounding box can be read with no
 * job (Q505, option A). Whether Forma ever lists an SVF output is for the spike (P2-41a).
 */
export const SYNTHETIC_MANIFEST_BOTH = {
  ...SYNTHETIC_MANIFEST,
  derivatives: [
    ...SYNTHETIC_MANIFEST.derivatives,
    {
      name: 'Synthetic-Architecture.rvt',
      outputType: 'svf',
      status: 'success',
      progress: 'complete',
      children: [
        {
          guid: 'syn-svf-3d-guid',
          type: 'geometry',
          role: '3d',
          name: '{3D}',
          viewableID: 'syn-svf-3d-viewable',
          status: 'success',
          children: [
            { guid: 'syn-svf-view', type: 'view', role: '3d', name: '{3D}', status: 'success' },
            {
              guid: 'syn-svf-graphics',
              type: 'resource',
              role: 'graphics',
              mime: 'application/autodesk-svf',
              urn: SYNTHETIC_SVF_URN,
            },
          ],
        },
      ],
    },
  ],
};

/**
 * `metadata.json` of an `.svf` pack. MADE UP: the field names are the ones the SVF format is known by, and no
 * Autodesk reference page lists them. P2-41a replaces this with what a real model gives (Q505).
 */
export const SYNTHETIC_SVF_METADATA = {
  version: '1.0',
  metadata: {
    'world bounding box': { minXYZ: [-120.5, -80.25, -4], maxXYZ: [95.75, 60, 88.5] },
    'world up vector': { XYZ: [0, 0, 1] },
    'distance unit': { type: 'string', value: 'foot' },
    georeference: { positionLL84: [55.2708, 25.2048, 0], refPointLMV: [10, 20, 0] },
    'custom values': {
      angleToTrueNorth: 12.5,
      refPointTransform: [1, 0, 0, 0, 1, 0, 0, 0, 1, 12.5, -3.25, 0],
    },
  },
};

/** `AECModelData.json`, shaped like the sample of Autodesk's article. The unit of the numbers is not stated. */
export const SYNTHETIC_LEVEL_DATA = {
  version: '1.0',
  documentId: 'syn-document',
  phases: [{ name: 'New Construction' }],
  levels: [
    {
      guid: 'syn-level-0',
      name: 'Level 1',
      elevation: 0,
      height: 13.123359580052492,
      extension: { buildingStory: true, structure: false, computationHeight: 0, groundPlane: true },
    },
    {
      guid: 'syn-level-1',
      name: 'Level 2',
      elevation: 13.123359580052492,
      height: 9.842519685039369,
      extension: { buildingStory: true, structure: false },
    },
    {
      guid: 'syn-level-2',
      name: 'Top of Parapet',
      elevation: 22.96587926509186,
      extension: { buildingStory: false },
    },
    // A level whose elevation is not a number keeps its name and gets no elevation; a level with no name is dropped.
    { guid: 'syn-level-3', name: 'Roof', elevation: 'unknown' },
    { guid: 'syn-level-4', elevation: 30 },
  ],
  viewports: [],
  grids: [],
  scopeBoxes: [],
  linkedDocuments: [],
  levelOccluderIds: [],
  refPointTransformation: [1, 0, 0, 0, 1, 0, 0, 0, 1, 12.5, -3.25, 0],
  locationParameters: { placeName: 'Synthetic place', nested: { dropped: true } },
};
