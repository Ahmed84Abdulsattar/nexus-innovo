import type { SourceModelShapeRead } from '@nexus/connectors-core';
import { syntheticBoxOutline, syntheticRoundOutline } from '@nexus/connectors-core/testing';
import { describe, expect, it } from 'vitest';
import type { BimSourceSyncStep } from '../src/jobs/bim-source-sync/bim-source-steps.js';
import {
  buildingHeight,
  planShape,
  shapeInputHash,
  type ShapeLevel,
  type ShapePlanInput,
} from '../src/jobs/bim-shape-fill/bim-shape-plan.js';
import {
  attemptsOf,
  BIM_SHAPE_FILL_STEP,
  BimShapeFillStep,
  createShapeFillStep,
  notShownOf,
  SHAPE_STEP_RUNS_AFTER,
  withShapeStep,
} from '../src/jobs/bim-shape-fill/bim-shape-fill.step.js';
import type { ShapeModel } from '../src/jobs/bim-shape-fill/bim-shape-store.js';
import { withZoneStep } from '../src/jobs/bim-zone-sync/bim-zone-sync.step.js';

/** P2-48b: the height, the unit and the checks of one shape read, with no database. Everything is made up. */

const SITE: [number, number] = [55.2, 25.0];
const level = (
  id: string,
  sortOrder: number,
  elevationM: number | null,
  heightM: number | null = null,
): ShapeLevel => ({
  id,
  sortOrder,
  elevationM,
  heightM,
});
const box = (bottomM: number, topM: number, sharesLevelZero = false) => ({
  bottomM,
  topM,
  sharesLevelZero,
});

describe('the building height: a size, not an elevation', () => {
  it("is the last level's top less the ground level", () => {
    const levels = [level('a', 1, 0), level('b', 2, 3.6), level('c', 3, 7.2, 3.6)];
    expect(buildingHeight(levels, undefined)).toEqual({ heightM: 10.8 });
  });

  it('survey heights: a ground floor at 104.5 gives a few metres, never 111.7', () => {
    const levels = [level('gf', 1, 104.5), level('l1', 2, 108.1, 3.6)];
    expect(buildingHeight(levels, undefined)).toEqual({ heightM: 7.2 });
  });

  it('"the last level" goes by sortOrder, then id; "the ground level" by elevation', () => {
    // The last by order is at 3.6 with its own height; the lowest at or above 0 is 0.
    const levels = [level('b', 2, 3.6, 3), level('a', 1, 7.2), level('z', 0, 0)];
    expect(buildingHeight(levels, undefined)).toEqual({ heightM: 6.6 });
    // Two levels with one sortOrder: the id decides.
    expect(buildingHeight([level('x', 1, 0, 3), level('y', 1, 0, 4)], undefined)).toEqual({
      heightM: 4,
    });
  });

  it('no level at or above 0: the height of the bounding box', () => {
    const levels = [level('b2', 1, -6), level('b1', 2, -3, 3)];
    expect(buildingHeight(levels, box(-6, 0))).toEqual({ heightM: 6 });
    expect(buildingHeight([], box(-1.25, 30.5))).toEqual({ heightM: 31.75 });
  });

  it('neither: null', () => {
    expect(buildingHeight([], undefined)).toEqual({ heightM: null });
    expect(buildingHeight([level('b2', 1, -6)], undefined)).toEqual({ heightM: null });
    expect(buildingHeight([level('a', 1, null)], undefined)).toEqual({ heightM: null });
  });

  it("the box's top less a level's elevation only when the shared zero is proven; until then null", () => {
    const levels = [level('a', 1, 0), level('b', 2, 3.6)];
    expect(buildingHeight(levels, box(-2, 12))).toEqual({
      heightM: null,
      held: 'box_zero_not_proven',
    });
    expect(buildingHeight(levels, box(-2, 12, true))).toEqual({ heightM: 12 });
    // With no box, nothing to hold.
    expect(buildingHeight(levels, undefined)).toEqual({ heightM: null });
  });

  it('a height that is not above 0 or is above 1,000 m is not stored', () => {
    expect(buildingHeight([level('a', 1, 0), level('b', 2, 0, 0)], undefined)).toEqual({
      heightM: null,
      held: 'height_out_of_range',
    });
    expect(buildingHeight([], box(0, 1000.01))).toEqual({
      heightM: null,
      held: 'height_out_of_range',
    });
    expect(buildingHeight([], box(0, 1000))).toEqual({ heightM: 1000 });
    // A box that is upside down or not a number is no box.
    expect(buildingHeight([], box(5, 1))).toEqual({ heightM: null });
    expect(buildingHeight([], box(Number.NaN, 1))).toEqual({ heightM: null });
  });

  it('counts in whole centimetres', () => {
    expect(buildingHeight([level('a', 1, 0.1), level('b', 2, 0.3, 0.2)], undefined)).toEqual({
      heightM: 0.4,
    });
    expect(buildingHeight([], box(0.1, 0.3))).toEqual({ heightM: 0.2 });
  });
});

const read = (
  more: Partial<Extract<SourceModelShapeRead, { found: true }>> = {},
): Extract<SourceModelShapeRead, { found: true }> => ({
  found: true,
  outline: { kind: 'outline', geometry: syntheticBoxOutline(SITE, 40, 20, 15) },
  ...more,
});
const input = (more: Partial<ShapePlanInput> = {}): ShapePlanInput => ({
  read: read(),
  versionId: 'version-2',
  levels: [level('a', 1, 0), level('b', 2, 3.6, 3.6)],
  project: { point: { longitude: SITE[0], latitude: SITE[1] } },
  maxDistanceM: 5000,
  stored: { hasFootprint: false, versionId: null },
  ...more,
});

describe('planShape: one unit from one version', () => {
  it('an outline that passes: the whole unit, with its kind, the height and the version', () => {
    const plan = planShape(input());
    expect(plan.notShown).toBeNull();
    expect(plan.unit).toMatchObject({
      kind: 'outline',
      reason: null,
      heightM: 7.2,
      versionId: 'version-2',
    });
    expect(plan.unit?.footprint?.type).toBe('Polygon');
  });

  it('a bounding box is stored as what it is', () => {
    const plan = planShape(
      input({
        read: read({
          outline: { kind: 'bounding_box', geometry: syntheticBoxOutline(SITE, 40, 20) },
        }),
      }),
    );
    expect(plan.unit?.kind).toBe('bounding_box');
  });

  it('both ring directions come in; the RFC 7946 one is stored', () => {
    const ccw = syntheticBoxOutline(SITE, 40, 20);
    const cw = { type: 'Polygon', coordinates: [[...ccw.coordinates[0]!].reverse()] };
    expect(
      planShape(input({ read: read({ outline: { kind: 'outline', geometry: cw } }) })).unit
        ?.footprint,
    ).toEqual(ccw);
  });

  it('a 600-point outline is simplified to at most 500 and stored, and says so', () => {
    const plan = planShape(
      input({
        read: read({
          outline: { kind: 'outline', geometry: syntheticRoundOutline(SITE, 30, 600) },
        }),
      }),
    );
    expect(plan.unit?.footprint).not.toBeNull();
    expect(plan.simplified).toEqual({ from: 600, to: 500 });
    expect(plan.unit?.footprint?.coordinates[0]).toHaveLength(500);
  });

  it.each([
    [
      'a ring that is not closed',
      {
        type: 'Polygon',
        coordinates: [
          [
            [55.2, 25],
            [55.2001, 25],
            [55.2001, 25.0001],
            [55.2, 25.0001],
          ],
        ],
      },
      'ring_not_closed',
    ],
    [
      'a ring that crosses itself',
      {
        type: 'Polygon',
        coordinates: [
          [
            [55.2, 25],
            [55.203, 25.002],
            [55.203, 25],
            [55.2, 25.001],
            [55.2, 25],
          ],
        ],
      },
      'ring_crosses_itself',
    ],
    [
      'a ring with no area',
      {
        type: 'Polygon',
        coordinates: [
          [
            [55.2, 25],
            [55.2001, 25],
            [55.2002, 25],
            [55.2, 25],
          ],
        ],
      },
      'ring_no_area',
    ],
    [
      'a hole outside its outer ring',
      {
        type: 'Polygon',
        coordinates: [
          syntheticBoxOutline(SITE, 40, 20).coordinates[0]!,
          syntheticBoxOutline([55.3, 25], 4, 4).coordinates[0]!,
        ],
      },
      'hole_outside',
    ],
    [
      'overlapping polygons',
      {
        type: 'MultiPolygon',
        coordinates: [
          syntheticBoxOutline(SITE, 40, 20).coordinates,
          syntheticBoxOutline([55.2001, 25], 40, 20).coordinates,
        ],
      },
      'polygons_overlap',
    ],
  ])('refuses %s: geometry_invalid, with no outline', (_what, geometry, refused) => {
    const plan = planShape(input({ read: read({ outline: { kind: 'outline', geometry } }) }));
    expect(plan).toMatchObject({ notShown: 'geometry_invalid', refused });
    expect(plan.unit).toMatchObject({
      footprint: null,
      kind: null,
      reason: 'geometry_invalid',
      heightM: 7.2,
    });
  });

  it('a kind the contract does not know is refused, never stored', () => {
    const plan = planShape(
      input({
        read: read({
          outline: { kind: 'sketch' as 'outline', geometry: syntheticBoxOutline(SITE, 4, 4) },
        }),
      }),
    );
    expect(plan).toMatchObject({ notShown: 'geometry_invalid', refused: 'unknown_kind' });
  });

  it('a model at a default location, far from the project: too_far_from_project', () => {
    const plan = planShape(
      input({
        read: read({ outline: { kind: 'outline', geometry: syntheticBoxOutline([0, 0], 40, 20) } }),
      }),
    );
    expect(plan.unit).toMatchObject({ footprint: null, reason: 'too_far_from_project' });
  });

  it("measures from the project's boundary first, then its point; a project with neither stores no outline (Q767)", () => {
    const far = { kind: 'outline' as const, geometry: syntheticBoxOutline([55.3, 25], 40, 20) };
    // 0.1 degrees east of the point: about 10 km.
    expect(planShape(input({ read: read({ outline: far }) })).notShown).toBe(
      'too_far_from_project',
    );
    // Inside a large site boundary: 0.
    const site = syntheticBoxOutline([55.25, 25], 15_000, 5_000);
    expect(
      planShape(
        input({
          read: read({ outline: far }),
          project: { boundary: site, point: { longitude: 50, latitude: 20 } },
        }),
      ).notShown,
    ).toBeNull();
    // Neither (P2-48c review M1, Q767): nothing shows the outline stands at the project, so it is not stored,
    // however near or far it is. The height is still the unit's.
    for (const outline of [
      far,
      { kind: 'outline' as const, geometry: syntheticBoxOutline([55.2, 25], 40, 20) },
    ]) {
      const plan = planShape(input({ read: read({ outline, box: box(0, 9) }), project: {} }));
      expect(plan.notShown).toBe('no_project_point');
      expect(plan.unit).toMatchObject({ footprint: null, kind: null, reason: 'no_project_point' });
    }
  });

  it("no georeference: no outline, never a pin; the height is still the unit's", () => {
    const plan = planShape(
      input({ read: read({ outline: null, outlineMissing: 'no_georeference', box: box(0, 9) }) }),
    );
    expect(plan).toMatchObject({ notShown: 'no_georeference' });
    expect(plan.unit).toEqual({
      footprint: null,
      kind: null,
      reason: 'no_georeference',
      heightM: 7.2,
      versionId: 'version-2',
    });
    expect(planShape(input({ read: read({ outline: null }) })).unit?.reason).toBe(
      'outline_not_readable',
    );
  });

  it("a reason while an older version's outline is stored: nothing is written, the reason is not shown", () => {
    const stored = { hasFootprint: true, versionId: 'version-1' };
    for (const r of [
      read({ outline: null, outlineMissing: 'no_georeference' }),
      read({ outline: { kind: 'outline', geometry: syntheticBoxOutline([0, 0], 40, 20) } }),
      read({ outline: { kind: 'outline', geometry: { type: 'Polygon', coordinates: [] } } }),
    ]) {
      const plan = planShape(input({ read: r, stored }));
      expect(plan.unit).toBeNull();
      expect(plan.notShown).not.toBeNull();
    }
  });

  it('an outline of a RETIRED version counts as none: the version shown again replaces it, even with a reason (L3)', () => {
    const stored = { hasFootprint: true, versionId: 'version-3', versionRetired: true };
    const plan = planShape(
      input({ read: read({ outline: null, outlineMissing: 'no_georeference' }), stored }),
    );
    expect(plan.unit).toMatchObject({
      footprint: null,
      reason: 'no_georeference',
      versionId: 'version-2',
    });
    expect(plan.notShown).toBe('no_georeference');
  });

  it('the requests a read says it made are a whole number, 0 or more (N2)', () => {
    expect([
      attemptsOf(3),
      attemptsOf(0),
      attemptsOf(2.7),
      attemptsOf(-4),
      attemptsOf(Number.NaN),
      attemptsOf(undefined),
      attemptsOf(Infinity),
    ]).toEqual([3, 0, 2, 0, 1, 1, 1]);
  });

  it('a reason for the version whose outline is stored (read again for new inputs): the unit is written', () => {
    const plan = planShape(
      input({
        read: read({ outline: { kind: 'outline', geometry: syntheticBoxOutline([0, 0], 40, 20) } }),
        stored: { hasFootprint: true, versionId: 'version-2' },
      }),
    );
    expect(plan.unit).toMatchObject({
      footprint: null,
      reason: 'too_far_from_project',
      versionId: 'version-2',
    });
  });

  it('the height that would mix the box with a level elevation is null while the shared zero is not proven', () => {
    const levels = [level('a', 1, 0), level('b', 2, 3.6)];
    const plan = planShape(input({ levels, read: read({ box: box(0, 12) }) }));
    expect(plan.unit?.heightM).toBeNull();
    expect(plan.heightHeld).toBe('box_zero_not_proven');
  });
});

describe('the inputs of a read', () => {
  const base = {
    buildingId: 'b1',
    levels: [level('a', 1, 0), level('b', 2, 3.6)],
    projectPoint: { longitude: 55.2, latitude: 25 },
    projectBoundary: null,
    maxDistanceM: 5000,
  };
  it('is the same for the same inputs, in any order of levels, and changes with each input', () => {
    const h = shapeInputHash(base);
    expect(shapeInputHash({ ...base, levels: [...base.levels].reverse() })).toBe(h);
    for (const other of [
      { ...base, buildingId: 'b2' },
      { ...base, levels: [level('a', 1, 0), level('b', 2, 3.7)] },
      { ...base, levels: [level('a', 1, 0), level('b', 2, 3.6, 3)] },
      { ...base, projectPoint: { longitude: 55.3, latitude: 25 } },
      { ...base, projectBoundary: syntheticBoxOutline(SITE, 100, 100) },
      { ...base, maxDistanceM: 4000 },
      { ...base, kept: { versionId: 'v1', retired: false } },
    ]) {
      expect(shapeInputHash(other)).not.toBe(h);
    }
  });
});

describe('the kept outline in the inputs (re-check L1)', () => {
  it('an older outline kept, and its version retired, are inputs; none kept is the hash with no such input', () => {
    const base = {
      buildingId: 'b1',
      levels: [level('a', 1, 0)],
      projectBoundary: null,
      maxDistanceM: 5000,
    };
    const keptLive = shapeInputHash({ ...base, kept: { versionId: 'v1', retired: false } });
    expect(shapeInputHash({ ...base, kept: { versionId: 'v1', retired: true } })).not.toBe(
      keptLive,
    );
    expect(shapeInputHash({ ...base, kept: { versionId: 'v0', retired: false } })).not.toBe(
      keptLive,
    );
    expect(shapeInputHash({ ...base, kept: null })).toBe(shapeInputHash(base));
  });
});

describe('the order of the steps', () => {
  const step = (name: string): BimSourceSyncStep => ({
    name,
    run: () => Promise.resolve({ read: 0, written: 0 }),
  });
  it('the shape fill runs right after the model sync, and the zones stay last', () => {
    expect(SHAPE_STEP_RUNS_AFTER).toEqual(['model-sync']);
    const shape = step(BIM_SHAPE_FILL_STEP);
    const list = withShapeStep([step('levels-plans'), step('model-sync'), step('zones')], shape);
    expect(list.map((s) => s.name)).toEqual(['levels-plans', 'model-sync', 'shape-fill', 'zones']);
    expect(withZoneStep(list, step('zones')).map((s) => s.name)).toEqual([
      'levels-plans',
      'model-sync',
      'shape-fill',
      'zones',
    ]);
    // Already there: moved, not doubled. With no model sync: at the end.
    expect(withShapeStep([shape, step('model-sync')], shape).map((s) => s.name)).toEqual([
      'model-sync',
      'shape-fill',
    ]);
    expect(withShapeStep([step('levels-plans')], shape).map((s) => s.name)).toEqual([
      'levels-plans',
      'shape-fill',
    ]);
  });
});

describe('the step is self-contained', () => {
  it('createShapeFillStep makes the step with its own name, for the factory of bim-source-sync', () => {
    const step = createShapeFillStep({
      reader: { readShape: () => Promise.resolve({ found: false, reason: 'x' }) },
    });
    expect(step).toBeInstanceOf(BimShapeFillStep);
    expect(step.name).toBe(BIM_SHAPE_FILL_STEP);
  });
});

describe('notShown[]', () => {
  const model = (id: string, stored: ShapeModel['stored']): ShapeModel => ({
    modelId: id,
    projectId: '00000000-0000-4000-8000-000000000001',
    buildingId: `b-${id}`,
    buildingName: `Tower ${id}`,
    versionId: 'v',
    sourceVersionId: 'sv',
    project: { externalId: 'p', hubExternalId: 'h' },
    projectBoundary: null,
    stored,
  });
  it("one line per building whose outline is not on the map: the last read's reason, else the stored one", () => {
    const lines = notShownOf(
      [
        model('1', { hasFootprint: true, reason: null, versionId: 'v0', versionRetired: false }),
        model('2', {
          hasFootprint: false,
          reason: 'no_georeference',
          versionId: 'v',
          versionRetired: false,
        }),
        model('3', { hasFootprint: true, reason: null, versionId: 'v0', versionRetired: false }),
        model('4', { hasFootprint: false, reason: null, versionId: null, versionRetired: false }),
      ],
      { why: { '3': 'outline_not_readable' } },
    );
    expect(lines).toEqual([
      {
        kind: 'building_shape',
        projectId: '00000000-0000-4000-8000-000000000001',
        name: 'Tower 2',
        reason: 'no_georeference',
      },
      {
        kind: 'building_shape',
        projectId: '00000000-0000-4000-8000-000000000001',
        name: 'Tower 3',
        reason: 'outline_not_readable',
      },
    ]);
  });
});
