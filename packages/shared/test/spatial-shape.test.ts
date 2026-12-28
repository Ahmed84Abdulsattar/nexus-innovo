import { describe, expect, it } from 'vitest';
import {
  buildingShapeSchema,
  levelSliceSchema,
  workOutBuildingShape,
  type BuildingShapeDisplay,
  type BuildingShapeMissing,
  type LevelSliceMissingReason,
  type ShapeLevelInput,
} from '../src/index.js';

/**
 * P2-48a: the slice rule, row by row as `docs/sprints/P2.md` P2-48 "Tests, the slice function" lists them.
 * Elevations and heights in metres. `H` is the building's stored height. The base is not known unless a row says so.
 */

/** A level: its elevation and its own height, null = not known. */
const lv = (elevationM: number | null, heightM: number | null = null): ShapeLevelInput => ({
  elevationM,
  heightM,
});
/** A building with an outline and nothing else known. */
const NOTHING = {
  hasFootprint: true,
  noGeoreference: false,
  baseElevationM: null,
  heightM: null,
};

/** A slice `[bottom, top]`, or the reason there is none. */
type Expected = [number, number] | LevelSliceMissingReason;

interface Row {
  n: number;
  what: string;
  levels: ShapeLevelInput[];
  H?: number;
  base?: number;
  slices: Expected[];
  ground: number | null;
  offset: number;
  display: BuildingShapeDisplay;
  /** `missing[]` besides `base_elevation`, which every row without a known base has. */
  missing: BuildingShapeMissing[];
}

const L0_L1_L2 = [lv(0), lv(3.6), lv(7.2, 3.6)];
const L2_NO_HEIGHT = [lv(0), lv(3.6), lv(7.2)];
const SURVEY = [lv(104.5), lv(108.1, 3.6)];
const BASEMENT = [lv(-3.2), lv(0), lv(3.6, 3.6)];
const BELOW_ONLY = [lv(-6), lv(-3, 3)];

const ROWS: Row[] = [
  {
    n: 1,
    what: 'three floors, the last with its own height',
    levels: L0_L1_L2,
    slices: [
      [0, 3.6],
      [3.6, 7.2],
      [7.2, 10.8],
    ],
    ground: 0,
    offset: 0,
    display: 'slices',
    missing: [],
  },
  {
    n: 2,
    what: 'the last floor has no height, and the building has none',
    levels: L2_NO_HEIGHT,
    slices: [[0, 3.6], [3.6, 7.2], 'height'],
    ground: 0,
    offset: 0,
    display: 'slices',
    missing: ['height', 'top_level_height'],
  },
  {
    n: 3,
    what: "the building's height closes the last floor: 0 + 10.8",
    levels: L2_NO_HEIGHT,
    H: 10.8,
    slices: [
      [0, 3.6],
      [3.6, 7.2],
      [7.2, 10.8],
    ],
    ground: 0,
    offset: 0,
    display: 'slices',
    missing: [],
  },
  {
    n: 4,
    what: "the building's top is not above the last floor",
    levels: L2_NO_HEIGHT,
    H: 7.2,
    slices: [[0, 3.6], [3.6, 7.2], 'height'],
    ground: 0,
    offset: 0,
    display: 'slices',
    missing: ['top_level_height'],
  },
  {
    n: 5,
    what: "the last floor's own height wins over the building's",
    levels: L0_L1_L2,
    H: 12,
    slices: [
      [0, 3.6],
      [3.6, 7.2],
      [7.2, 10.8],
    ],
    ground: 0,
    offset: 0,
    display: 'slices',
    missing: [],
  },
  {
    n: 6,
    what: "a slice above the building's top is given as stored",
    levels: L0_L1_L2,
    H: 9,
    slices: [
      [0, 3.6],
      [3.6, 7.2],
      [7.2, 10.8],
    ],
    ground: 0,
    offset: 0,
    display: 'slices',
    missing: [],
  },
  {
    n: 7,
    what: 'a level with no elevation in the middle',
    levels: [lv(0), lv(null), lv(7.2, 3.6)],
    slices: ['next_level_unknown', 'elevation', [7.2, 10.8]],
    ground: 0,
    offset: 0,
    display: 'slices',
    missing: ['level_elevation'],
  },
  {
    n: 8,
    what: 'two levels at one elevation',
    levels: [lv(0), lv(0), lv(3.6, 3.6)],
    slices: ['same_elevation', [0, 3.6], [3.6, 7.2]],
    ground: 0,
    offset: 0,
    display: 'slices',
    missing: [],
  },
  {
    n: 9,
    what: 'the order and the elevations disagree',
    levels: [lv(0), lv(7.2), lv(3.6, 3.6)],
    slices: [[0, 7.2], 'same_elevation', [3.6, 7.2]],
    ground: 0,
    offset: 0,
    display: 'slices',
    missing: [],
  },
  {
    n: 10,
    what: 'the lowest is not the first',
    levels: [lv(3.6), lv(0, 3)],
    slices: ['same_elevation', [0, 3]],
    ground: 0,
    offset: 0,
    display: 'slices',
    missing: [],
  },
  {
    n: 11,
    what: 'a basement, base known (0): drawn below the ground',
    levels: BASEMENT,
    base: 0,
    slices: [
      [-3.2, 0],
      [0, 3.6],
      [3.6, 7.2],
    ],
    ground: 0,
    offset: 0,
    display: 'slices',
    missing: [],
  },
  {
    n: 12,
    what: 'a basement, base not known',
    levels: BASEMENT,
    slices: ['below_ground_unknown_base', [0, 3.6], [3.6, 7.2]],
    ground: 0,
    offset: 0,
    display: 'slices',
    missing: [],
  },
  {
    n: 13,
    what: 'survey heights',
    levels: SURVEY,
    slices: [
      [104.5, 108.1],
      [108.1, 111.7],
    ],
    ground: 104.5,
    offset: -104.5,
    display: 'slices',
    missing: [],
  },
  {
    n: 14,
    what: "survey heights, the building's height closes the last floor: 104.5 + 7.2",
    levels: [lv(104.5), lv(108.1)],
    H: 7.2,
    slices: [
      [104.5, 108.1],
      [108.1, 111.7],
    ],
    ground: 104.5,
    offset: -104.5,
    display: 'slices',
    missing: [],
  },
  {
    n: 15,
    what: 'survey heights, no slice possible: a block on the ground, 7.2 high',
    levels: [lv(104.5), lv(null)],
    H: 7.2,
    slices: ['next_level_unknown', 'elevation'],
    ground: 104.5,
    offset: -104.5,
    display: 'block',
    missing: ['level_elevation'],
  },
  {
    n: 16,
    what: 'survey heights, base known (-104.5)',
    levels: SURVEY,
    base: -104.5,
    slices: [
      [104.5, 108.1],
      [108.1, 111.7],
    ],
    ground: 104.5,
    offset: -104.5,
    display: 'slices',
    missing: [],
  },
  {
    n: 17,
    what: 'nothing at or above 0',
    levels: BELOW_ONLY,
    slices: ['below_ground_unknown_base', 'below_ground_unknown_base'],
    ground: null,
    offset: 0,
    display: 'outline',
    missing: ['height'],
  },
  {
    n: 18,
    what: 'nothing at or above 0, with a height: a block on the ground',
    levels: BELOW_ONLY,
    H: 9,
    slices: ['below_ground_unknown_base', 'below_ground_unknown_base'],
    ground: null,
    offset: 0,
    display: 'block',
    missing: [],
  },
  {
    n: 19,
    what: 'no levels',
    levels: [],
    slices: [],
    ground: null,
    offset: 0,
    display: 'outline',
    missing: ['height'],
  },
  {
    n: 20,
    what: 'no levels, with a height: a block on the ground',
    levels: [],
    H: 9,
    slices: [],
    ground: null,
    offset: 0,
    display: 'block',
    missing: [],
  },
  {
    n: 21,
    what: 'a height does not close a floor with no elevation',
    levels: [lv(0), lv(3.6), lv(null)],
    H: 12,
    slices: [[0, 3.6], 'next_level_unknown', 'elevation'],
    ground: 0,
    offset: 0,
    display: 'slices',
    missing: ['level_elevation'],
  },
  {
    n: 22,
    what: 'exact in centimetres',
    levels: [lv(0.1), lv(0.3, 0.2)],
    slices: [
      [0.1, 0.3],
      [0.3, 0.5],
    ],
    ground: 0.1,
    offset: -0.1,
    display: 'slices',
    missing: [],
  },
  {
    // Row 23, "a retired level is not there", is the caller's: the function gets live levels only. The API test
    // site-layout-db.test.ts covers it. Here: the same input as row 1 gives the same answer.
    n: 23,
    what: 'as row 1 (a retired level is never passed in)',
    levels: L0_L1_L2,
    slices: [
      [0, 3.6],
      [3.6, 7.2],
      [7.2, 10.8],
    ],
    ground: 0,
    offset: 0,
    display: 'slices',
    missing: [],
  },
  {
    n: 24,
    what: 'base known (0), nothing at or above 0, the last level with no own height',
    levels: [lv(-6), lv(-3)],
    H: 9,
    base: 0,
    slices: [[-6, -3], 'height'],
    ground: null,
    offset: 0,
    display: 'slices',
    missing: ['top_level_height'],
  },
];

const run = (row: Row, hasFootprint = true, noGeoreference = false) =>
  workOutBuildingShape(row.levels, {
    hasFootprint,
    noGeoreference,
    baseElevationM: row.base ?? null,
    heightM: row.H ?? null,
  });

const slicesOf = (row: Row) =>
  row.slices.map((expected) =>
    typeof expected === 'string'
      ? { slice: null, sliceMissing: expected }
      : { slice: { bottomM: expected[0], topM: expected[1] }, sliceMissing: null },
  );

/** `missing[]` in the contract's order. */
const ORDER: BuildingShapeMissing[] = [
  'footprint',
  'georeference',
  'base_elevation',
  'height',
  'level_elevation',
  'top_level_height',
];
const inOrder = (values: BuildingShapeMissing[]) => ORDER.filter((value) => values.includes(value));

describe('workOutBuildingShape: the slice rule (P2-48a)', () => {
  it.each(ROWS)('row $n: $what', (row) => {
    const worked = run(row);
    expect(worked.levels).toEqual(slicesOf(row));
    expect(worked.groundLevelElevationM).toBe(row.ground);
    expect(worked.drawOffsetM).toBe(row.offset);
    expect(Object.is(worked.drawOffsetM, -0)).toBe(false);
    expect(worked.display).toBe(row.display);
    expect(worked.missing).toEqual(
      inOrder([...(row.base === undefined ? (['base_elevation'] as const) : []), ...row.missing]),
    );
  });

  it.each(ROWS)(
    'row 25 on row $n: with no outline the slices, the ground level and the offset stay; display is none',
    (row) => {
      const withOutline = run(row);
      for (const noGeoreference of [false, true]) {
        const worked = run(row, false, noGeoreference);
        expect(worked.levels).toEqual(withOutline.levels);
        expect(worked.groundLevelElevationM).toBe(withOutline.groundLevelElevationM);
        expect(worked.drawOffsetM).toBe(withOutline.drawOffsetM);
        expect(worked.display).toBe('none');
        expect(worked.missing).toEqual(
          inOrder([
            'footprint',
            ...(noGeoreference ? (['georeference'] as const) : []),
            ...withOutline.missing,
          ]),
        );
      }
    },
  );

  it('a georeference is missing only as the reason of a missing outline', () => {
    const [row] = ROWS;
    expect(run(row!, true, true).missing).not.toContain('georeference');
  });

  it('exactly one of slice and sliceMissing is null on every level of every row', () => {
    for (const row of ROWS) {
      for (const level of run(row).levels) {
        expect((level.slice === null) !== (level.sliceMissing === null)).toBe(true);
        if (level.slice) expect(level.slice.topM).toBeGreaterThan(level.slice.bottomM);
      }
    }
  });

  it('every number it returns is exactly cents / 100, so multipleOf 0.01 never fails', () => {
    // Values that are not exact in binary: 4.35, 111.7, 0.1 + 0.2, 1.005 and survey heights.
    const cases: [ShapeLevelInput[], number | null][] = [
      [[lv(0.75), lv(4.35), lv(111.7, 0.07)], null],
      [[lv(0.1), lv(0.3), lv(0.7)], 1.15],
      [[lv(104.57), lv(108.13), lv(111.69)], 10.65],
      [[lv(-3.33), lv(0.01), lv(8.19, 2.86)], null],
      [[lv(1.005), lv(2.675, 1.115)], null],
    ];
    for (const [levels, heightM] of cases) {
      for (const baseElevationM of [null, 12.34]) {
        const worked = workOutBuildingShape(levels, {
          hasFootprint: true,
          noGeoreference: false,
          baseElevationM,
          heightM,
        });
        const numbers = [
          worked.drawOffsetM,
          ...(worked.groundLevelElevationM === null ? [] : [worked.groundLevelElevationM]),
          ...worked.levels.flatMap((level) =>
            level.slice ? [level.slice.bottomM, level.slice.topM] : [],
          ),
        ];
        expect(numbers.length).toBeGreaterThan(2);
        for (const value of numbers) {
          expect(value).toBe(Math.round(value * 100) / 100);
          // The same check the contract's schema makes.
          expect(() => levelSliceSchema.shape.bottomM.parse(value)).not.toThrow();
        }
        for (const level of worked.levels) {
          if (level.slice) expect(() => levelSliceSchema.parse(level.slice)).not.toThrow();
        }
      }
    }
    // 0.1 + 0.2 is 0.30000000000000004 in floating point; in centimetres it is 0.3.
    expect(workOutBuildingShape([lv(0.1, 0.2)], NOTHING).levels[0]?.slice).toEqual({
      bottomM: 0.1,
      topM: 0.3,
    });
    expect(workOutBuildingShape([lv(4.35), lv(111.7)], NOTHING).levels[0]?.slice).toEqual({
      bottomM: 4.35,
      topM: 111.7,
    });
  });

  it('is total: odd inputs still give one answer per level, and a valid shape', () => {
    const odd: ShapeLevelInput[][] = [
      [lv(null)],
      [lv(null), lv(null)],
      [lv(0, 0.01)],
      [lv(100_000, 100)],
      [lv(-100_000), lv(100_000)],
      [lv(5), lv(5), lv(5)],
      [lv(9), lv(6), lv(3), lv(0)],
    ];
    for (const levels of odd) {
      for (const heightM of [null, 0.01, 1000]) {
        for (const baseElevationM of [null, -1000, 10_000]) {
          for (const hasFootprint of [true, false]) {
            const worked = workOutBuildingShape(levels, {
              hasFootprint,
              noGeoreference: !hasFootprint,
              baseElevationM,
              heightM,
            });
            expect(worked.levels).toHaveLength(levels.length);
            expect(new Set(worked.missing).size).toBe(worked.missing.length);
            const shape = {
              footprint: null,
              footprintSource: null,
              footprintKind: null,
              footprintMissingReason: hasFootprint ? null : 'no_georeference',
              sourceVersionId: null,
              baseElevationM,
              heightM,
              groundLevelElevationM: worked.groundLevelElevationM,
              drawOffsetM: worked.drawOffsetM,
              display: worked.display,
              missing: worked.missing,
              updatedAt: null,
            };
            expect(() => buildingShapeSchema.parse(shape)).not.toThrow();
            for (const level of worked.levels) {
              if (level.slice) expect(() => levelSliceSchema.parse(level.slice)).not.toThrow();
            }
          }
        }
      }
    }
  });

  it('never invents a height: a last floor with nothing to close it has no slice', () => {
    expect(workOutBuildingShape([lv(0)], NOTHING)).toMatchObject({
      levels: [{ slice: null, sliceMissing: 'height' }],
      display: 'outline',
      missing: ['base_elevation', 'height', 'top_level_height'],
    });
  });
});
