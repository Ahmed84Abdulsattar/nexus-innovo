import { buildingShapeSchema, type LevelPlan } from '@nexus/shared';
import { describe, expect, it } from 'vitest';
import { etagOf, ifNoneMatchHits } from '../src/common/http/conditional-get.js';
import {
  buildingShapeOf,
  type StoredBuildingShape,
} from '../src/modules/spatial/building-shape.js';
import { levelPlanOf, NoPlanLinks, type PlanLinks } from '../src/modules/spatial/level-plan.js';
import {
  OncePerInterval,
  ONCE_PER_INTERVAL_DEFAULT_MS,
  ONCE_PER_INTERVAL_DEFAULT_MAX_KEYS,
} from '../src/common/logging/once-per-interval.js';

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

  it('NoPlanLinks, the reader of the unit tests, has read nothing: a current version is not read yet', async () => {
    const none = await new NoPlanLinks().plansOfProject();
    expect(none.readVersionIds.size).toBe(0);
    expect(none.byLevelId.size).toBe(0);
    expect(levelPlanOf(VERSION, LEVEL, none).planMissing).toBe('not_read_yet');
  });
});

describe('buildingShapeOf: the stored shape of a building, and its slices (P2-48a)', () => {
  const SQUARE = {
    type: 'Polygon',
    coordinates: [
      [
        [55.262, 25.045],
        [55.2625, 25.045],
        [55.2625, 25.0453],
        [55.262, 25.0453],
        [55.262, 25.045],
      ],
    ],
  };
  const WRITTEN = new Date('2027-01-11T08:42:00.000Z');
  const NOTHING: StoredBuildingShape = {
    footprint: null,
    footprint_source: null,
    footprint_kind: null,
    footprint_missing_reason: null,
    base_elevation_m: null,
    height_m: null,
    shape_updated_at: null,
    shape_source_version_id: null,
  };
  const OUTLINE: StoredBuildingShape = {
    ...NOTHING,
    footprint: SQUARE,
    footprint_source: 'model',
    footprint_kind: 'outline',
    height_m: '10.80',
    shape_updated_at: WRITTEN,
    shape_source_version_id: VERSION,
  };
  const THREE = [
    { elevationM: 0, heightM: null },
    { elevationM: 3.6, heightM: null },
    { elevationM: 7.2, heightM: null },
  ];

  it('gives a stored outline as stored, with its kind, version and time, and the slices', () => {
    const { shape, slices } = buildingShapeOf(OUTLINE, THREE);
    expect(buildingShapeSchema.parse(shape)).toEqual(shape);
    expect(shape).toEqual({
      footprint: SQUARE,
      footprintSource: 'model',
      footprintKind: 'outline',
      footprintMissingReason: null,
      sourceVersionId: VERSION,
      baseElevationM: null,
      heightM: 10.8,
      groundLevelElevationM: 0,
      drawOffsetM: 0,
      display: 'slices',
      missing: ['base_elevation'],
      updatedAt: '2027-01-11T08:42:00.000Z',
    });
    expect(slices).toEqual([
      { slice: { bottomM: 0, topM: 3.6 }, sliceMissing: null },
      { slice: { bottomM: 3.6, topM: 7.2 }, sliceMissing: null },
      // The last floor is closed by the building's top: the ground level plus the stored height.
      { slice: { bottomM: 7.2, topM: 10.8 }, sliceMissing: null },
    ]);
  });

  it('the four display values come from what is stored', () => {
    const display = (stored: StoredBuildingShape, levels = THREE) =>
      buildingShapeOf(stored, levels).shape.display;
    expect(display(NOTHING)).toBe('none');
    expect(display({ ...OUTLINE, height_m: null }, [])).toBe('outline');
    expect(display(OUTLINE, [])).toBe('block');
    expect(display(OUTLINE)).toBe('slices');
    // A bounding box is an outline too; its kind is given as stored.
    expect(buildingShapeOf({ ...OUTLINE, footprint_kind: 'bounding_box' }, []).shape).toMatchObject(
      {
        footprintKind: 'bounding_box',
        display: 'block',
      },
    );
  });

  it('no stored outline and no stored reason is not_read_yet: no version, no time, never a box', () => {
    const { shape, slices } = buildingShapeOf(NOTHING, THREE);
    expect(buildingShapeSchema.parse(shape)).toEqual(shape);
    expect(shape).toEqual({
      footprint: null,
      footprintSource: null,
      footprintKind: null,
      footprintMissingReason: 'not_read_yet',
      sourceVersionId: null,
      baseElevationM: null,
      heightM: null,
      groundLevelElevationM: 0,
      drawOffsetM: 0,
      display: 'none',
      missing: ['footprint', 'base_elevation', 'height', 'top_level_height'],
      updatedAt: null,
    });
    // The slices feed the floor list also when nothing is drawn. Each has a slice or a reason, never neither.
    expect(slices).toEqual([
      { slice: { bottomM: 0, topM: 3.6 }, sliceMissing: null },
      { slice: { bottomM: 3.6, topM: 7.2 }, sliceMissing: null },
      { slice: null, sliceMissing: 'height' },
    ]);
  });

  it('gives each stored reason as stored, with the version and the time of that write', () => {
    for (const reason of [
      'no_georeference',
      'outline_not_readable',
      'geometry_invalid',
      'too_far_from_project',
      'no_project_point',
    ] as const) {
      const { shape } = buildingShapeOf(
        {
          ...NOTHING,
          footprint_missing_reason: reason,
          height_m: '9.00',
          shape_updated_at: WRITTEN,
          shape_source_version_id: VERSION,
        },
        [],
      );
      expect(buildingShapeSchema.parse(shape)).toEqual(shape);
      expect(shape).toMatchObject({
        footprint: null,
        footprintSource: null,
        footprintKind: null,
        footprintMissingReason: reason,
        sourceVersionId: VERSION,
        updatedAt: '2027-01-11T08:42:00.000Z',
        // The height is stored also when there is no outline. Nothing is drawn.
        heightM: 9,
        display: 'none',
      });
      expect(shape.missing.includes('georeference')).toBe(reason === 'no_georeference');
      expect(shape.missing).toContain('footprint');
    }
  });

  it('a reason the contract does not know, and a stored not_read_yet, are answered as not_read_yet', () => {
    for (const reason of ['made_up', 'not_read_yet', '']) {
      const { shape } = buildingShapeOf(
        { ...NOTHING, footprint_missing_reason: reason, shape_updated_at: WRITTEN },
        [],
      );
      expect(shape).toMatchObject({
        footprintMissingReason: 'not_read_yet',
        sourceVersionId: null,
        updatedAt: null,
      });
    }
  });

  it("a stored outline that is not the contract's form is not drawn: geometry_invalid, the rest as stored", () => {
    const open = {
      type: 'Polygon',
      coordinates: [
        [
          [55.2, 25.0],
          [55.3, 25.0],
          [55.3, 25.1],
        ],
      ],
    };
    const bad: unknown[] = [
      open,
      { type: 'Polygon', coordinates: [] },
      { type: 'Polygon' },
      { type: 'MultiPolygon', coordinates: [[]] },
      {
        type: 'Polygon',
        coordinates: [
          [
            [555, 25],
            [55.3, 25],
            [55.3, 25.1],
            [555, 25],
          ],
        ],
      },
      'Polygon',
      7,
    ];
    for (const footprint of bad) {
      const { shape } = buildingShapeOf({ ...OUTLINE, footprint }, THREE);
      expect(buildingShapeSchema.parse(shape)).toEqual(shape);
      expect(shape, JSON.stringify(footprint)).toMatchObject({
        footprint: null,
        footprintSource: null,
        footprintKind: null,
        footprintMissingReason: 'geometry_invalid',
        sourceVersionId: VERSION,
        updatedAt: '2027-01-11T08:42:00.000Z',
        heightM: 10.8,
        display: 'none',
      });
    }
  });

  it('names what it refused, for the log: the form of an outline apart from its source or kind', () => {
    expect(buildingShapeOf(OUTLINE, THREE).refused).toEqual([]);
    expect(buildingShapeOf(NOTHING, THREE).refused).toEqual([]);
    expect(buildingShapeOf({ ...OUTLINE, footprint: 7 }, []).refused).toEqual(['footprint_form']);
    expect(
      buildingShapeOf({ ...NOTHING, footprint_missing_reason: 'made_up' }, []).refused,
    ).toEqual(['footprint_missing_reason']);
    expect(
      buildingShapeOf(
        { ...OUTLINE, footprint_kind: 'sketch', height_m: 'NaN', base_elevation_m: '10000.01' },
        [],
      ).refused,
    ).toEqual(['footprint_source_or_kind', 'base_elevation_m', 'height_m']);
  });

  // P2-48a review, N2. The contract has no reason for "a sound outline of an unknown source or kind", and the
  // database's CHECKs refuse such a row. If one is ever stored it is answered like an outline that cannot be
  // used, `geometry_invalid`, and named apart in `refused`.
  it('a sound outline whose source or kind the contract does not know is geometry_invalid too', () => {
    for (const odd of [
      { footprint_kind: 'sketch' },
      { footprint_kind: null },
      { footprint_source: 'drawn' },
      { footprint_source: null },
    ]) {
      const { shape, refused } = buildingShapeOf({ ...OUTLINE, ...odd }, []);
      expect(buildingShapeSchema.parse(shape)).toEqual(shape);
      expect(shape, JSON.stringify(odd)).toMatchObject({
        footprint: null,
        footprintSource: null,
        footprintKind: null,
        footprintMissingReason: 'geometry_invalid',
        display: 'none',
      });
      expect(refused).toEqual(['footprint_source_or_kind']);
    }
  });

  it('a stored height or base outside the contract is answered as not known, never clipped', () => {
    const { shape } = buildingShapeOf(
      { ...OUTLINE, height_m: '1000.01', base_elevation_m: '10000.01' },
      [],
    );
    expect(shape).toMatchObject({ heightM: null, baseElevationM: null, display: 'outline' });
    expect(buildingShapeOf({ ...OUTLINE, height_m: '0.00' }, []).shape.heightM).toBeNull();
    expect(buildingShapeOf({ ...OUTLINE, height_m: 'x' }, []).shape.heightM).toBeNull();
    // PostgreSQL's numeric can hold NaN: not known, never a number in the answer.
    expect(
      buildingShapeOf({ ...OUTLINE, height_m: 'NaN', base_elevation_m: 'NaN' }, []).shape,
    ).toMatchObject({ heightM: null, baseElevationM: null, display: 'outline' });
    // Inside the bounds: as stored.
    expect(
      buildingShapeOf({ ...OUTLINE, height_m: '1000.00', base_elevation_m: '-1000.00' }, []).shape,
    ).toMatchObject({ heightM: 1000, baseElevationM: -1000, drawOffsetM: -1000 });
  });

  it('a known base moves the draw offset and puts a basement below the ground', () => {
    const levels = [
      { elevationM: -3.2, heightM: null },
      { elevationM: 0, heightM: 3.6 },
    ];
    expect(buildingShapeOf({ ...OUTLINE, base_elevation_m: '0.00' }, levels)).toMatchObject({
      shape: { baseElevationM: 0, drawOffsetM: 0, missing: [] },
      slices: [{ slice: { bottomM: -3.2, topM: 0 } }, { slice: { bottomM: 0, topM: 3.6 } }],
    });
    expect(buildingShapeOf(OUTLINE, levels).slices[0]).toEqual({
      slice: null,
      sliceMissing: 'below_ground_unknown_base',
    });
  });

  it('survey heights do not float: the ground level stands on the ground', () => {
    const { shape } = buildingShapeOf(NOTHING, [
      { elevationM: 104.5, heightM: null },
      { elevationM: 100.9, heightM: null },
      { elevationM: null, heightM: null },
    ]);
    expect(shape).toMatchObject({ groundLevelElevationM: 100.9, drawOffsetM: -100.9 });
    expect(shape.missing).toContain('level_elevation');
    expect(
      Object.is(buildingShapeOf(NOTHING, [{ elevationM: 0, heightM: null }]).shape.drawOffsetM, -0),
    ).toBe(false);
  });
});

describe('OncePerInterval: the warn line of a bad stored shape, at most once an hour (P2-48a)', () => {
  const HOUR = 60 * 60 * 1000;

  it('is one hour and 10,000 keys by default', () => {
    expect(ONCE_PER_INTERVAL_DEFAULT_MS).toBe(HOUR);
    expect(ONCE_PER_INTERVAL_DEFAULT_MAX_KEYS).toBe(10_000);
  });

  it('lets a key through once, then again only when the hour has passed', () => {
    let now = 1_000_000;
    const once = new OncePerInterval(HOUR, 10, () => now);
    expect(once.allow('a')).toBe(true);
    expect(once.allow('a')).toBe(false);
    now += HOUR - 1;
    expect(once.allow('a')).toBe(false);
    now += 1;
    expect(once.allow('a')).toBe(true);
    expect(once.allow('a')).toBe(false);
  });

  it('counts each key on its own', () => {
    const once = new OncePerInterval(HOUR, 10, () => 5);
    expect(once.allow('a')).toBe(true);
    expect(once.allow('b')).toBe(true);
    expect(once.allow('a')).toBe(false);
    expect(once.allow('b')).toBe(false);
  });

  it('1,000 reads of one bad building in an hour write one line', () => {
    let now = 0;
    const once = new OncePerInterval(HOUR, 10, () => now);
    let lines = 0;
    for (let i = 0; i < 1000; i++) {
      now += 3000;
      if (once.allow('building')) lines += 1;
    }
    expect(lines).toBe(1);
  });

  it('never holds more keys than its cap: passed ones go first, then the oldest', () => {
    let now = 0;
    const once = new OncePerInterval(HOUR, 3, () => now);
    for (const key of ['a', 'b', 'c']) {
      expect(once.allow(key)).toBe(true);
      now += 1000;
    }
    // Full, and nothing has passed its hour: the oldest key, a, makes room.
    expect(once.allow('d')).toBe(true);
    expect(once.size).toBe(3);
    expect(once.allow('b')).toBe(false);
    expect(once.allow('c')).toBe(false);
    expect(once.allow('d')).toBe(false);
    // a was dropped early, so it logs again. That takes b's place.
    expect(once.allow('a')).toBe(true);
    expect(once.size).toBe(3);
    // After the hour every key has passed: one new key clears them all.
    now += HOUR;
    expect(once.allow('e')).toBe(true);
    expect(once.size).toBe(1);
    for (let i = 0; i < 50; i++) once.allow(`k${i}`);
    expect(once.size).toBe(3);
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
