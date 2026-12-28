import { buildingShapeSchema, type LevelPlan } from '@nexus/shared';
import { describe, expect, it } from 'vitest';
import { etagOf, ifNoneMatchHits } from '../src/common/http/conditional-get.js';
import {
  groundLevelElevationOf,
  shapeNotWorkedOut,
  sliceNotWorkedOut,
} from '../src/modules/spatial/building-shape.js';
import { levelPlanOf, NoPlanLinks, type PlanLinks } from '../src/modules/spatial/level-plan.js';

/** P2-09: the pure parts of the site layout reads. The routes themselves are in site-layout-db.test.ts. */

const VERSION = '0193a7c2-0000-7000-8000-0000000000e7';
const OLDER = '0193a7c2-0000-7000-8000-0000000000e6';
const LEVEL = '0193a7c2-0000-7000-8000-0000000000f0';
const plan = (versionId: string): LevelPlan => ({
  modelId: '0193a7c2-0000-7000-8000-0000000000d1',
  versionId,
  viewableGuid: '6bfb4886-f2ee-9ccb-8db0-c5c170220c01',
  name: 'A-101 Floor plan',
  role: '2d',
  kind: 'sheet',
});
const links = (read: string[], plans: [string, LevelPlan][] = []): PlanLinks => ({
  readVersionIds: new Set(read),
  byLevelId: new Map(plans),
});

describe('levelPlanOf: the 2D plan of a level, or why it has none', () => {
  it('no_model when the building has no model with a current version, whatever the links hold', () => {
    expect(levelPlanOf(null, LEVEL, links([]))).toEqual({ plan: null, planMissing: 'no_model' });
    expect(levelPlanOf(null, LEVEL, links([VERSION], [[LEVEL, plan(VERSION)]]))).toEqual({
      plan: null,
      planMissing: 'no_model',
    });
  });

  it('not_read_yet when the views of the current version have not been read', () => {
    expect(levelPlanOf(VERSION, LEVEL, links([]))).toEqual({
      plan: null,
      planMissing: 'not_read_yet',
    });
    // Another version was read; this one was not.
    expect(levelPlanOf(VERSION, LEVEL, links([OLDER]))).toEqual({
      plan: null,
      planMissing: 'not_read_yet',
    });
  });

  it('no_2d_view_for_level when the views were read and none is tied to the level', () => {
    expect(levelPlanOf(VERSION, LEVEL, links([VERSION]))).toEqual({
      plan: null,
      planMissing: 'no_2d_view_for_level',
    });
  });

  it('the plan, and no reason, when a view of the current version is tied to the level', () => {
    expect(levelPlanOf(VERSION, LEVEL, links([VERSION], [[LEVEL, plan(VERSION)]]))).toEqual({
      plan: plan(VERSION),
      planMissing: null,
    });
  });

  it('a link to an older version is not a plan of the current one', () => {
    expect(levelPlanOf(VERSION, LEVEL, links([OLDER], [[LEVEL, plan(OLDER)]]))).toEqual({
      plan: null,
      planMissing: 'not_read_yet',
    });
    expect(levelPlanOf(VERSION, LEVEL, links([VERSION, OLDER], [[LEVEL, plan(OLDER)]]))).toEqual({
      plan: null,
      planMissing: 'no_2d_view_for_level',
    });
  });

  it('until bim.floor_plan exists the reader in use has read nothing', async () => {
    const none = await new NoPlanLinks().plansOfProject();
    expect(none.readVersionIds.size).toBe(0);
    expect(none.byLevelId.size).toBe(0);
    expect(levelPlanOf(VERSION, LEVEL, none).planMissing).toBe('not_read_yet');
  });
});

describe('the shape and the slices until P2-48a works them out', () => {
  it('is the contract\'s "not read yet" shape, and a valid one', () => {
    const shape = shapeNotWorkedOut([0, 3.6]);
    expect(buildingShapeSchema.parse(shape)).toEqual(shape);
    expect(shape).toMatchObject({
      footprint: null,
      footprintMissingReason: 'not_read_yet',
      sourceVersionId: null,
      updatedAt: null,
      baseElevationM: null,
      heightM: null,
      groundLevelElevationM: 0,
      display: 'none',
      drawOffsetM: 0,
      missing: ['footprint', 'base_elevation', 'height'],
    });
    expect(Object.is(shape.drawOffsetM, -0)).toBe(false);
  });

  it('works out the ground level and the draw offset from the stored levels (no base is known)', () => {
    // The smallest elevation at or above 0, by elevation and not by order; a level with no elevation is skipped.
    expect(groundLevelElevationOf([7.2, null, -3.5, 3.6])).toBe(3.6);
    expect(groundLevelElevationOf([-3.5, -7])).toBeNull();
    expect(groundLevelElevationOf([null])).toBeNull();
    expect(groundLevelElevationOf([])).toBeNull();
    expect(groundLevelElevationOf([12.345678])).toBe(12.35);

    // Survey heights: the ground level stands on the ground of the map.
    const survey = shapeNotWorkedOut([104.5, 108.1, 100.9]);
    expect(survey).toMatchObject({ groundLevelElevationM: 100.9, drawOffsetM: -100.9 });
    expect(buildingShapeSchema.parse(survey)).toEqual(survey);
    // No level at or above 0: no ground level, and nothing is moved.
    expect(shapeNotWorkedOut([-3.5])).toMatchObject({
      groundLevelElevationM: null,
      drawOffsetM: 0,
    });
    expect(shapeNotWorkedOut([])).toMatchObject({ groundLevelElevationM: null, drawOffsetM: 0 });
  });

  it('lists level_elevation only when a live level has no elevation', () => {
    expect(shapeNotWorkedOut([]).missing).not.toContain('level_elevation');
    expect(shapeNotWorkedOut([0, null]).missing).toContain('level_elevation');
  });

  it('claims no slice and no reason', () => {
    expect(sliceNotWorkedOut()).toEqual({ slice: null, sliceMissing: null });
  });
});

describe('conditional GET: the tag and If-None-Match', () => {
  it('makes a strong tag of the bytes: the same bytes the same tag, other bytes another', () => {
    expect(etagOf('{"items":[]}')).toMatch(/^"[A-Za-z0-9_-]{43}"$/);
    expect(etagOf('{"items":[]}')).toBe(etagOf(Buffer.from('{"items":[]}')));
    expect(etagOf('{"items":[]}')).not.toBe(etagOf('{"items":[1]}'));
  });

  it('matches a tag alone, in a list, with W/ in front, and *', () => {
    const tag = etagOf('x');
    expect(ifNoneMatchHits(tag, tag)).toBe(true);
    expect(ifNoneMatchHits(`W/${tag}`, tag)).toBe(true);
    expect(ifNoneMatchHits(`"a", ${tag} , "b"`, tag)).toBe(true);
    expect(ifNoneMatchHits([`"a"`, tag], tag)).toBe(true);
    expect(ifNoneMatchHits('*', tag)).toBe(true);
  });

  it('does not match another tag, a tag without its quotes, an empty value or no header', () => {
    const tag = etagOf('x');
    expect(ifNoneMatchHits(etagOf('y'), tag)).toBe(false);
    expect(ifNoneMatchHits(tag.slice(1, -1), tag)).toBe(false);
    expect(ifNoneMatchHits('', tag)).toBe(false);
    expect(ifNoneMatchHits(undefined, tag)).toBe(false);
  });
});
