import { describe, expect, it } from 'vitest';
import {
  AUTODESK_SHAPED_AEC_MODEL_DATA,
  AUTODESK_SHAPED_MANIFEST,
  AUTODESK_SHAPED_MANIFEST_IN_PROGRESS,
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
    const guids = viewables.map((node) => node.guid);
    expect(new Set(guids).size).toBe(guids.length);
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
    expect(AUTODESK_SHAPED_MANIFEST_IN_PROGRESS.derivatives).toEqual([]);
  });

  it('the level data ties a plan to a level by ids of the model, never by a name', () => {
    const { levels, viewports } = AUTODESK_SHAPED_AEC_MODEL_DATA;
    const levelGuids = new Set(levels.map((level) => level.guid));
    expect(levelGuids.size).toBe(levels.length);
    const twoD = new Set(of('2d').map((node) => node.guid));
    for (const viewport of viewports) {
      // Every viewport names a 2D viewable of the manifest.
      expect(twoD.has(viewport.viewGuid)).toBe(true);
      if (viewport.levelGuid !== undefined) expect(levelGuids.has(viewport.levelGuid)).toBe(true);
    }
    // Three of five levels have a plan. The basement and the roof have none: `no_2d_view_for_level`.
    const withPlan = new Set(viewports.map((viewport) => viewport.levelGuid).filter(Boolean));
    expect(withPlan.size).toBe(3);
    expect(withPlan.has(AUTODESK_VIEWER_IDS.levelB1)).toBe(false);
    expect(withPlan.has(AUTODESK_VIEWER_IDS.levelRoof)).toBe(false);
    // At most one plan per level in this fixture, so a reader needs no rule to pick one.
    expect(viewports.filter((viewport) => viewport.levelGuid !== undefined)).toHaveLength(3);
    // The trap: a sheet that shows no level. A reader that links by a look-alike name would take it.
    const cover = viewports.find(
      (viewport) => viewport.viewGuid === AUTODESK_VIEWER_IDS.sheetCover,
    );
    expect(cover?.levelGuid).toBeUndefined();
    // A sheet and a view are both there, for `plan.kind`.
    expect(of('2d').some((node) => node.name?.startsWith('Floor Plan:'))).toBe(true);
    expect(of('2d').some((node) => node.name?.startsWith('A-1'))).toBe(true);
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
