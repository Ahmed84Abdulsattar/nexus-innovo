import {
  AUTODESK_SHAPED_AEC_MODEL_DATA,
  AUTODESK_SHAPED_IDS as IDS,
  AUTODESK_SHAPED_MANIFEST,
  AUTODESK_SHAPED_MANIFEST_IN_PROGRESS,
  AUTODESK_VIEWER_IDS,
  deepKeys,
  modelVersionDetailViolations,
} from '@nexus/connectors-core/testing';
import { describe, expect, it } from 'vitest';
import { mapLevelData, mapManifest, mapVersionDetail } from '../src/mapping.js';
import { fakeAutodesk, makeConnector } from './fake-autodesk.js';

/**
 * P2-39: what is inside a file version, read for the catalogue. The Autodesk shapes are the P2-40 fixtures
 * (`autodesk-viewer.ts`): a manifest with three sheets and two plan views, and `AECModelData.json` with five levels
 * and four viewports. THE JOIN IS UNVERIFIED AGAINST REAL AUTODESK (P2-41a): a viewport names its level at
 * `extensions.viewRange.cutPlane.levelGuid`, and its `viewGuid` / `sheetGuid` equal a manifest node's `viewableID`.
 */

const { node, revit } = AUTODESK_VIEWER_IDS;
const project = { externalId: IDS.project1, hubExternalId: IDS.hub, region: 'EMEA' };
const version = { externalId: IDS.rvtVersion3, project };
const LEVEL_DATA_URN = `urn:adsk.viewing:fs.file:${AUTODESK_VIEWER_IDS.urn}/output/Resource/AECModelData.json`;

const converted = (levelData: unknown = AUTODESK_SHAPED_AEC_MODEL_DATA) =>
  fakeAutodesk({
    manifests: { [IDS.rvtVersion3]: AUTODESK_SHAPED_MANIFEST },
    levelData: { [LEVEL_DATA_URN]: levelData },
  });

describe('readVersionDetail', () => {
  it('lists the views and levels of a converted version, and ties a level to a 2D view by the viewport only', async () => {
    const fake = converted();
    const detail = await makeConnector(fake).readVersionDetail(version);
    expect(modelVersionDetailViolations(detail)).toEqual([]);
    expect(detail).toMatchObject({
      derivativeState: 'success',
      converted: true,
      hasLevelData: true,
      invalidRows: 0,
      complete: true,
    });
    // One manifest read, then the address of the level data file and the file: three requests, all counted.
    expect(detail.attempts).toBe(3);
    expect(fake.apiCalls().every((c) => c.method === 'GET')).toBe(true);

    // The views are the manifest's viewables, by the manifest's own guid. A sheet and a view are told apart only by
    // what a viewport names them as; the roof view is on no sheet, so the model does not say what it is.
    expect(detail.views).toEqual([
      { externalId: node.view3d, name: '{3D}', dimension: '3d', kind: 'view' },
      { externalId: node.sheetL00, name: 'A-100 - Level 00 plan', dimension: '2d', kind: 'sheet' },
      { externalId: node.sheetL01, name: 'A-101 - Level 01 plan', dimension: '2d', kind: 'sheet' },
      { externalId: node.sheetCover, name: 'A-000 - Cover sheet', dimension: '2d', kind: 'sheet' },
      { externalId: node.viewL02, name: 'Floor Plan: Level 02', dimension: '2d', kind: 'view' },
      { externalId: node.viewRoof, name: 'Floor Plan: Roof', dimension: '2d' },
    ]);
    // The levels, as reported: no unit, nothing rounded.
    expect(detail.elevationUnit).toBeUndefined();
    expect(detail.levels).toEqual([
      { guid: revit.levelB1, name: 'B1', elevation: -11.48, height: 11.48, buildingStory: true },
      { guid: revit.levelL00, name: 'Level 00', elevation: 0, height: 13.78, buildingStory: true },
      {
        guid: revit.levelL01,
        name: 'Level 01',
        elevation: 13.78,
        height: 11.81,
        buildingStory: true,
      },
      {
        guid: revit.levelL02,
        name: 'Level 02',
        elevation: 25.59,
        height: 11.81,
        buildingStory: true,
      },
      { guid: revit.levelRoof, name: 'Roof', elevation: 37.4, height: 0, buildingStory: true },
    ]);
    // The ties: two levels through the sheet that holds their plan, one through its own published plan view.
    expect(detail.planTies).toEqual([
      { levelGuid: revit.levelL00, viewExternalId: node.sheetL00, via: 'sheet' },
      { levelGuid: revit.levelL01, viewExternalId: node.sheetL01, via: 'sheet' },
      { levelGuid: revit.levelL02, viewExternalId: node.viewL02, via: 'view' },
    ]);
  });

  it('THE TRAP: "Floor Plan: Roof" is not tied to the level "Roof", and the basement and the cover sheet tie nothing', async () => {
    const detail = await makeConnector(converted()).readVersionDetail(version);
    const tiedLevels = detail.planTies.map((t) => t.levelGuid);
    const tiedViews = detail.planTies.map((t) => t.viewExternalId);
    expect(tiedLevels).not.toContain(revit.levelRoof);
    expect(tiedLevels).not.toContain(revit.levelB1);
    expect(tiedViews).not.toContain(node.viewRoof);
    expect(tiedViews).not.toContain(node.sheetCover);
    // Even when a level and a view have exactly the same name, the name ties nothing.
    const sameName = structuredClone(AUTODESK_SHAPED_AEC_MODEL_DATA);
    sameName.levels.find((l) => l.guid === revit.levelRoof)!.name = 'Floor Plan: Roof';
    const again = await makeConnector(converted(sameName)).readVersionDetail(version);
    expect(again.planTies.map((t) => t.levelGuid)).not.toContain(revit.levelRoof);
  });

  it('a version Autodesk has not converted lists nothing and waits; nothing is started', async () => {
    const none = fakeAutodesk();
    const noManifest = await makeConnector(none).readVersionDetail(version);
    expect(modelVersionDetailViolations(noManifest)).toEqual([]);
    expect(noManifest).toEqual({
      converted: false,
      views: [],
      hasLevelData: false,
      levels: [],
      planTies: [],
      invalidRows: 0,
      complete: false,
      attempts: 1,
    });
    const running = fakeAutodesk({
      manifests: { [IDS.rvtVersion3]: AUTODESK_SHAPED_MANIFEST_IN_PROGRESS },
    });
    const inProgress = await makeConnector(running).readVersionDetail(version);
    expect(inProgress).toMatchObject({
      derivativeState: 'inprogress',
      converted: false,
      complete: false,
      views: [],
    });
    for (const fake of [none, running]) {
      expect(fake.apiCalls()).toHaveLength(1);
      expect(fake.apiCalls().every((c) => c.method === 'GET')).toBe(true);
    }
  });

  it('a converted file with no level data (a drawing) has views and no levels, and is complete', async () => {
    const manifest = structuredClone(AUTODESK_SHAPED_MANIFEST);
    manifest.derivatives[0]!.children = manifest.derivatives[0]!.children.filter(
      (c) => c.type !== 'resource',
    );
    const fake = fakeAutodesk({ manifests: { [IDS.rvtVersion3]: manifest } });
    const detail = await makeConnector(fake).readVersionDetail(version);
    expect(modelVersionDetailViolations(detail)).toEqual([]);
    expect(detail).toMatchObject({
      converted: true,
      hasLevelData: false,
      levels: [],
      planTies: [],
      complete: true,
    });
    expect(detail.views).toHaveLength(6);
    // No viewport was read, so no view has a kind.
    expect(detail.views.every((v) => v.kind === undefined)).toBe(true);
    expect(fake.apiCalls()).toHaveLength(1);
  });

  it('a dropped row makes the answer not complete: a level with no name, a level guid given twice', async () => {
    const data = structuredClone(AUTODESK_SHAPED_AEC_MODEL_DATA) as unknown as {
      levels: Record<string, unknown>[];
    };
    data.levels.push({ guid: 'no-name', elevation: 50 });
    data.levels.push({ guid: revit.levelL00, name: 'Level 00 again', elevation: 1 });
    const detail = await makeConnector(converted(data)).readVersionDetail(version);
    expect(modelVersionDetailViolations(detail)).toEqual([]);
    expect(detail).toMatchObject({ converted: true, invalidRows: 2, complete: false });
    expect(detail.levels).toHaveLength(5);
  });

  it('two levels with one name are two levels; a level with no guid is kept and ties nothing', async () => {
    const data = structuredClone(AUTODESK_SHAPED_AEC_MODEL_DATA) as unknown as {
      levels: Record<string, unknown>[];
    };
    data.levels.push({ guid: `${revit.levelL00}-b`, name: 'Level 00', elevation: 0.5 });
    data.levels.push({ name: 'Mezzanine', elevation: 6 });
    const detail = await makeConnector(converted(data)).readVersionDetail(version);
    expect(detail.complete).toBe(true);
    expect(detail.levels.filter((l) => l.name === 'Level 00')).toHaveLength(2);
    expect(detail.levels.at(-1)).toEqual({ name: 'Mezzanine', elevation: 6 });
    expect(detail.planTies).toHaveLength(3);
  });

  it('carries nobody: no user field of the manifest or the level data is in the answer', async () => {
    const manifest = {
      ...structuredClone(AUTODESK_SHAPED_MANIFEST),
      createUserName: 'Synthetic Person',
    };
    const data = {
      ...structuredClone(AUTODESK_SHAPED_AEC_MODEL_DATA),
      lastModifiedUserName: 'Synthetic Person',
    };
    const fake = fakeAutodesk({
      manifests: { [IDS.rvtVersion3]: manifest },
      levelData: { [LEVEL_DATA_URN]: data },
    });
    const detail = await makeConnector(fake).readVersionDetail(version);
    expect([...deepKeys(detail)].filter((k) => /user|author|owner|email/i.test(k))).toEqual([]);
    expect(JSON.stringify(detail)).not.toContain('Synthetic Person');
  });
});

describe('viewableRef', () => {
  it('works the viewer reference out from the version id and the hub region, with no request', () => {
    const fake = converted();
    const connector = makeConnector(fake);
    const ref = connector.viewableRef(version);
    // The urn is the version id in URL-safe base64 without padding: the form the database CHECK takes.
    expect(ref?.urn).toBe(Buffer.from(version.externalId, 'utf8').toString('base64url'));
    expect(ref?.urn).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(ref?.region).toBe(version.project.region?.toUpperCase());
    expect(fake.apiCalls()).toEqual([]);

    // A hub that reported no region is in the source's default region; a region the source does not list gives
    // no reference, and nothing is guessed.
    const noRegion = {
      externalId: version.project.externalId,
      hubExternalId: version.project.hubExternalId,
    };
    expect(connector.viewableRef({ ...version, project: noRegion })?.region).toBe('US');
    expect(
      connector.viewableRef({ ...version, project: { ...version.project, region: 'emea' } })
        ?.region,
    ).toBe('EMEA');
    expect(
      connector.viewableRef({ ...version, project: { ...version.project, region: 'MARS' } }),
    ).toBeUndefined();
  });
});

describe('mapVersionDetail', () => {
  const manifest = mapManifest(AUTODESK_SHAPED_MANIFEST, AUTODESK_VIEWER_IDS.urn);

  it('a view that is published on its own AND on a published sheet is tied both ways, the view first', () => {
    const data = structuredClone(AUTODESK_SHAPED_AEC_MODEL_DATA);
    // The plan of level 00 is now the published view "Floor Plan: Level 02"'s node, on the published sheet A-100.
    data.viewports[0]!.viewGuid = revit.viewL02;
    const detail = mapVersionDetail(manifest, mapLevelData(data), 3);
    expect(detail.planTies.filter((t) => t.levelGuid === revit.levelL00)).toEqual([
      { levelGuid: revit.levelL00, viewExternalId: node.viewL02, via: 'view' },
      { levelGuid: revit.levelL00, viewExternalId: node.sheetL00, via: 'sheet' },
    ]);
    expect(modelVersionDetailViolations(detail)).toEqual([]);
  });

  it('a viewport that names an unknown level, or a 3D viewable, ties nothing', () => {
    const data = structuredClone(AUTODESK_SHAPED_AEC_MODEL_DATA);
    data.viewports[0]!.extensions = {
      viewRange: { cutPlane: { levelGuid: 'not-a-level', offset: 4 } },
    };
    data.viewports[3]!.extensions = {
      viewRange: { cutPlane: { levelGuid: revit.levelB1, offset: 4 } },
    };
    data.viewports[3]!.sheetGuid = 'not-published';
    const detail = mapVersionDetail(manifest, mapLevelData(data), 3);
    expect(detail.planTies.map((t) => t.levelGuid)).toEqual([revit.levelL01, revit.levelL02]);
  });
});

describe('mapLevelData: the keys of locationParameters come from the file (P2-SEC, Q784)', () => {
  it('a key __proto__, constructor or prototype is dropped, and the map has no prototype', () => {
    // JSON.parse makes `__proto__` an own key, as a parsed answer of Autodesk would.
    const body: unknown = JSON.parse(
      '{"locationParameters":{"__proto__":"x","constructor":"y","prototype":3,"placeName":"Synthetic place","polluted":true}}',
    );
    const parameters = mapLevelData(body).georeference.locationParameters;
    expect(parameters).toBeDefined();
    expect(Object.getPrototypeOf(parameters)).toBeNull();
    expect(Object.keys(parameters!).sort()).toEqual(['placeName', 'polluted']);
    expect(parameters!['placeName']).toBe('Synthetic place');
    expect(Object.prototype.hasOwnProperty.call(parameters, '__proto__')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(parameters, 'constructor')).toBe(false);
    // Nothing reached the prototype every object shares.
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
    expect(JSON.parse(JSON.stringify(parameters))).toEqual({
      placeName: 'Synthetic place',
      polluted: true,
    });
  });

  it('an object value under __proto__ changes nothing either', () => {
    const body: unknown = JSON.parse(
      '{"locationParameters":{"__proto__":{"polluted":true},"constructor":{"prototype":{"polluted":true}}}}',
    );
    expect(mapLevelData(body).georeference.locationParameters).toBeUndefined();
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
  });
});
