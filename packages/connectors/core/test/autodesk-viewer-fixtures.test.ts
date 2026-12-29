import { describe, expect, it } from 'vitest';
import {
  AUTODESK_SHAPED_AEC_MODEL_DATA,
  AUTODESK_SHAPED_MANIFEST,
  AUTODESK_SHAPED_MANIFEST_FAILED,
  AUTODESK_SHAPED_MANIFEST_IN_PROGRESS,
  AUTODESK_SHAPED_MANIFEST_NOT_FOUND,
  AUTODESK_SHAPED_RATE_LIMITED,
  AUTODESK_SHAPED_TOKEN_ANSWER,
  AUTODESK_VIEWER_IDS,
  type AutodeskManifestNode,
} from '../testing/index.js';

/**
 * P2-40: the synthetic fixtures of the Autodesk viewer route hang together, so the tests of the connector (P2-29),
 * the catalogue sync (P2-39), the model sync (P2-50) and the access endpoint (P2-38) can build on them.
 */

const viewables = (AUTODESK_SHAPED_MANIFEST.derivatives[0]?.children ?? []).filter(
  (node) => node.type === 'geometry',
);
const of = (role: string): AutodeskManifestNode[] => viewables.filter((node) => node.role === role);

/** Every node of a manifest, the children too. */
function nodesOf(nodes: AutodeskManifestNode[]): AutodeskManifestNode[] {
  return nodes.flatMap((node) => [node, ...nodesOf(node.children ?? [])]);
}

const REVIT_UNIQUE_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}-[0-9a-f]{8}$/;

/** Every key of a value, at any depth. */
function keysOf(value: unknown, found = new Set<string>()): Set<string> {
  if (Array.isArray(value)) value.forEach((item) => keysOf(item, found));
  else if (value !== null && typeof value === 'object') {
    for (const [key, below] of Object.entries(value)) {
      found.add(key);
      keysOf(below, found);
    }
  }
  return found;
}

describe('the synthetic Autodesk viewer fixtures (P2-40)', () => {
  it('the manifest is a finished one, with one 3D view, 2D sheets and views, and the level data', () => {
    expect(AUTODESK_SHAPED_MANIFEST.status).toBe('success');
    expect(of('3d')).toHaveLength(1);
    expect(of('2d').length).toBeGreaterThan(2);
    // Every node id is its own, the children too.
    const all = nodesOf(AUTODESK_SHAPED_MANIFEST.derivatives.flatMap((item) => item.children));
    expect(all.length).toBeGreaterThan(viewables.length * 2);
    const guids = all.map((node) => node.guid);
    expect(new Set(guids).size).toBe(guids.length);
    const nodeIds = Object.values(AUTODESK_VIEWER_IDS.node);
    expect(new Set(nodeIds).size).toBe(nodeIds.length);
    expect([...guids].sort()).toEqual([...nodeIds].sort());
    // A viewable names its view or sheet by a Revit unique id, and no two share one.
    const viewableIds = viewables.map((node) => node.viewableID);
    for (const id of viewableIds) expect(id).toMatch(REVIT_UNIQUE_ID);
    expect(new Set(viewableIds).size).toBe(viewableIds.length);
    const revitIds = Object.values(AUTODESK_VIEWER_IDS.revit);
    expect(new Set(revitIds).size).toBe(revitIds.length);
    for (const id of revitIds) expect(id).toMatch(REVIT_UNIQUE_ID);
    const aec = AUTODESK_SHAPED_MANIFEST.derivatives[0]?.children.find(
      (node) => node.role === 'Autodesk.AEC.ModelData',
    );
    expect(aec?.urn).toMatch(/AECModelData\.json$/);
    // The URN is what the access answer may carry: unpadded base64url (MODEL_URN_PATTERN of @nexus/shared).
    expect(AUTODESK_SHAPED_MANIFEST.urn).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(AUTODESK_VIEWER_IDS.urn).toBe(AUTODESK_SHAPED_MANIFEST.urn);
    expect(AUTODESK_VIEWER_IDS.region).toBe(AUTODESK_SHAPED_MANIFEST.region);
  });

  it('a manifest that is not finished has nothing to show, and nothing in it asks for a conversion', () => {
    expect(AUTODESK_SHAPED_MANIFEST_IN_PROGRESS.status).not.toBe('success');
    // The derivative is listed, in progress, with nothing to show yet.
    expect(AUTODESK_SHAPED_MANIFEST_IN_PROGRESS.derivatives).toHaveLength(1);
    for (const derivative of AUTODESK_SHAPED_MANIFEST_IN_PROGRESS.derivatives) {
      expect(derivative.status).toBe('inprogress');
      expect(derivative.children).toEqual([]);
    }
  });

  it('a failed manifest is of the same file, shows nothing, and carries only the text of Autodesk', () => {
    expect(AUTODESK_SHAPED_MANIFEST_FAILED.status).toBe('failed');
    // The same file version as the finished one: a test can swap one for the other.
    expect(AUTODESK_SHAPED_MANIFEST_FAILED.urn).toBe(AUTODESK_SHAPED_MANIFEST.urn);
    expect(AUTODESK_SHAPED_MANIFEST_FAILED.region).toBe(AUTODESK_SHAPED_MANIFEST.region);
    expect(AUTODESK_SHAPED_MANIFEST_FAILED.derivatives).toHaveLength(1);
    for (const derivative of AUTODESK_SHAPED_MANIFEST_FAILED.derivatives) {
      expect(derivative.status).toBe('failed');
      expect(derivative.children).toEqual([]);
      expect(derivative.messages.map((m) => m.type)).toEqual(['error']);
      // Marked, so a test can look for Autodesk's text in an answer or a log of Nexus.
      expect(derivative.messages[0]?.code).toMatch(/^SYNTHETIC-/);
    }
  });

  it('a version with no manifest is a 404 with a marked body', () => {
    expect(AUTODESK_SHAPED_MANIFEST_NOT_FOUND.status).toBe(404);
    expect(JSON.stringify(AUTODESK_SHAPED_MANIFEST_NOT_FOUND.body)).toContain('SYNTHETIC-404');
  });

  it('no manifest fixture names a job, an output to make or a write: they are answers of a read', () => {
    for (const fixture of [
      AUTODESK_SHAPED_MANIFEST,
      AUTODESK_SHAPED_MANIFEST_IN_PROGRESS,
      AUTODESK_SHAPED_MANIFEST_FAILED,
      AUTODESK_SHAPED_MANIFEST_NOT_FOUND,
    ]) {
      const keys = [...keysOf(fixture)].map((key) => key.toLowerCase());
      // The keys of a job order (the body of the conversion call), which no fixture and no code of Nexus has.
      for (const key of ['input', 'output', 'formats', 'destination', 'acceptedjobs', 'result']) {
        expect(keys, key).not.toContain(key);
      }
    }
  });

  it('the level data ties a plan to a level by ids of the model, never by a name', () => {
    const { levels, viewports } = AUTODESK_SHAPED_AEC_MODEL_DATA;
    const ids = AUTODESK_VIEWER_IDS.revit;
    const levelGuids = new Set(levels.map((level) => level.guid));
    expect(levelGuids.size).toBe(levels.length);
    for (const guid of levelGuids) expect(guid).toMatch(REVIT_UNIQUE_ID);
    const twoD = new Map(of('2d').map((node) => [node.viewableID, node]));
    const levelOf = (viewport: (typeof viewports)[number]): string | undefined =>
      viewport.extensions?.viewRange?.cutPlane?.levelGuid;
    // What a reader may link: a 2D viewable that a viewport names as its view or its sheet, to that viewport's level.
    const links = viewports.flatMap((viewport) => {
      const level = levelOf(viewport);
      const node = twoD.get(viewport.viewGuid) ?? twoD.get(viewport.sheetGuid);
      return level !== undefined && node !== undefined ? [{ level, node }] : [];
    });
    for (const link of links) expect(levelGuids.has(link.level)).toBe(true);
    // Three of five levels have a plan, one each, so a reader needs no rule to pick one.
    expect(links.map((link) => link.level).sort()).toEqual(
      [ids.levelL00, ids.levelL01, ids.levelL02].sort(),
    );
    // Two come through a published sheet and one through a published view, for `plan.kind`.
    expect(links.map((link) => link.node.viewableID).sort()).toEqual(
      [ids.sheetL00, ids.sheetL01, ids.viewL02].sort(),
    );
    // A viewport joins on `viewableID`, never on the manifest's node guid.
    const nodeGuids = new Set(Object.values(AUTODESK_VIEWER_IDS.node) as string[]);
    for (const viewport of viewports) {
      expect(nodeGuids.has(viewport.viewGuid)).toBe(false);
      expect(nodeGuids.has(viewport.sheetGuid)).toBe(false);
    }
    // The traps. The cover sheet's viewport names no level.
    const cover = viewports.find((viewport) => viewport.sheetGuid === ids.sheetCover);
    expect(cover).toBeDefined();
    expect(cover && levelOf(cover)).toBeUndefined();
    // "Floor Plan: Roof" is published and on no sheet: no viewport names it, so only its name points at the roof.
    expect(twoD.get(ids.viewRoof)?.name).toBe('Floor Plan: Roof');
    expect(
      viewports.some(
        (viewport) => viewport.viewGuid === ids.viewRoof || viewport.sheetGuid === ids.viewRoof,
      ),
    ).toBe(false);
    // The roof even says it has plans. That flag is not a link.
    expect(
      levels.find((level) => level.guid === ids.levelRoof)?.extension.hasAssociatedViewPlans,
    ).toBe(true);
    expect(links.some((link) => link.level === ids.levelRoof || link.level === ids.levelB1)).toBe(
      false,
    );
  });

  it('the levels are in order, with one ground plane', () => {
    const { levels } = AUTODESK_SHAPED_AEC_MODEL_DATA;
    const elevations = levels.map((level) => level.elevation);
    expect([...elevations].sort((a, b) => a - b)).toEqual(elevations);
    expect(levels.filter((level) => level.extension.groundPlane)).toHaveLength(1);
    expect(elevations.some((elevation) => elevation < 0)).toBe(true);
  });

  it('the token answer and the 429 are what a fake Autodesk gives', () => {
    expect(AUTODESK_SHAPED_TOKEN_ANSWER.token_type).toBe('Bearer');
    expect(AUTODESK_SHAPED_TOKEN_ANSWER.expires_in).toBeGreaterThan(15 * 60);
    expect(AUTODESK_SHAPED_TOKEN_ANSWER.access_token).toContain('NOT-A-REAL-TOKEN');
    expect(AUTODESK_SHAPED_RATE_LIMITED.status).toBe(429);
    expect(Number(AUTODESK_SHAPED_RATE_LIMITED.headers['Retry-After'])).toBeGreaterThan(0);
  });

  it('no fixture carries a person', () => {
    const keys = keysOf([
      AUTODESK_SHAPED_MANIFEST,
      AUTODESK_SHAPED_AEC_MODEL_DATA,
      AUTODESK_SHAPED_TOKEN_ANSWER,
      AUTODESK_SHAPED_RATE_LIMITED,
    ]);
    for (const key of keys) {
      expect(key).not.toMatch(/user|email|author|owner|person|creator|modifiedby/i);
    }
  });
});
