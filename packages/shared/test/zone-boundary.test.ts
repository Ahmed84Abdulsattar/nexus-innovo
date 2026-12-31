import { describe, expect, it } from 'vitest';
import {
  cleanZoneBoundary,
  FOOTPRINT_MAX_HOLES,
  FOOTPRINT_MAX_POLYGONS,
  ZONE_BOUNDARY_MAX_BYTES,
  ZONE_BOUNDARY_MAX_POINTS,
  ZONE_BOUNDARY_REFUSALS,
  zoneSchema,
  type ZoneBoundaryRefusal,
} from '../src/index.js';

/**
 * The check of a zone's boundary before the worker stores it (P2-51): clean RFC 7946 geometry or nothing.
 */

// A square, counter-clockwise (the RFC's direction for an outer ring), and the same one clockwise.
const CCW = [
  [55.1, 25.1],
  [55.2, 25.1],
  [55.2, 25.2],
  [55.1, 25.2],
  [55.1, 25.1],
];
const CW = [...CCW].reverse();
// A small square inside it.
const HOLE_CCW = [
  [55.14, 25.14],
  [55.16, 25.14],
  [55.16, 25.16],
  [55.14, 25.16],
  [55.14, 25.14],
];
const HOLE_CW = [...HOLE_CCW].reverse();
// The same square, half a degree to the east.
const FAR = CCW.map(([x, y]) => [(x as number) + 0.5, y as number]);
const FAR_CW = [...FAR].reverse();

const reasonOf = (value: unknown): ZoneBoundaryRefusal | 'stored' => {
  const result = cleanZoneBoundary(value);
  return result.ok ? 'stored' : result.reason;
};

describe('cleanZoneBoundary', () => {
  it('keeps a clean Polygon and a clean MultiPolygon as they are', () => {
    const polygon = { type: 'Polygon', coordinates: [CCW, HOLE_CW] };
    expect(cleanZoneBoundary(polygon)).toEqual({ ok: true, boundary: polygon });
    const multi = { type: 'MultiPolygon', coordinates: [[CCW, HOLE_CW], [FAR]] };
    expect(cleanZoneBoundary(multi)).toEqual({ ok: true, boundary: multi });
  });

  it('turns a ring into the direction of RFC 7946: the outer ring counter-clockwise, a hole clockwise', () => {
    expect(cleanZoneBoundary({ type: 'Polygon', coordinates: [CW, HOLE_CCW] })).toEqual({
      ok: true,
      boundary: { type: 'Polygon', coordinates: [CCW, HOLE_CW] },
    });
    expect(
      cleanZoneBoundary({ type: 'MultiPolygon', coordinates: [[FAR_CW], [CCW, HOLE_CCW]] }),
    ).toEqual({
      ok: true,
      boundary: { type: 'MultiPolygon', coordinates: [[FAR], [CCW, HOLE_CW]] },
    });
  });

  it('drops a height and cuts a number to 7 decimals; the ring stays closed', () => {
    const ring = [
      [55.123456789, 25.1, 12.5],
      [55.2, 25.1, 12.5],
      [55.2, 25.2, 12.5],
      [55.123456789, 25.1, 12.5],
    ];
    expect(cleanZoneBoundary({ type: 'Polygon', coordinates: [ring] })).toEqual({
      ok: true,
      boundary: {
        type: 'Polygon',
        coordinates: [
          [
            [55.1234568, 25.1],
            [55.2, 25.1],
            [55.2, 25.2],
            [55.1234568, 25.1],
          ],
        ],
      },
    });
  });

  it('does not change what it was given', () => {
    const given = { type: 'Polygon', coordinates: [CW.map((p) => [...p])] };
    const before = JSON.stringify(given);
    cleanZoneBoundary(given);
    expect(JSON.stringify(given)).toBe(before);
  });

  it('what it stores passes the schema of the zones answer', () => {
    const result = cleanZoneBoundary({ type: 'Polygon', coordinates: [CW] });
    if (!result.ok) throw new Error(result.reason);
    const zone = {
      id: '00000000-0000-4000-8000-000000000001',
      name: 'Room 101',
      kind: null,
      levelId: null,
      buildingId: null,
      boundary: result.boundary,
    };
    expect(zoneSchema.safeParse(zone).success).toBe(true);
  });

  const many = (n: number): number[][] => {
    // A regular n-gon, counter-clockwise, closed.
    const ring = Array.from({ length: n - 1 }, (_, i) => {
      const a = (2 * Math.PI * i) / (n - 1);
      return [55 + 0.01 * Math.cos(a), 25 + 0.01 * Math.sin(a)];
    });
    return [...ring, ring[0] as number[]];
  };

  const round7 = (n: number): number => Math.round(n * 1e7) / 1e7;
  const shift = (ring: number[][], dx: number): number[][] =>
    ring.map(([x, y]) => [round7((x as number) + dx), y as number]);

  it('keeps polygons that touch along a side, a polygon in a hole of another, and a hole that touches its outer ring', () => {
    // Two squares that share the side at 55.2.
    expect(reasonOf({ type: 'MultiPolygon', coordinates: [[CCW], [shift(CCW, 0.1)]] })).toBe(
      'stored',
    );
    // A small square inside the hole of the large one.
    const inHole = [
      [55.145, 25.145],
      [55.155, 25.145],
      [55.155, 25.155],
      [55.145, 25.155],
      [55.145, 25.145],
    ];
    expect(reasonOf({ type: 'MultiPolygon', coordinates: [[CCW, HOLE_CW], [inHole]] })).toBe(
      'stored',
    );
    // A triangle hole with one corner on the outer ring.
    const touching = [
      [55.1, 25.15],
      [55.15, 25.14],
      [55.15, 25.16],
      [55.1, 25.15],
    ];
    expect(reasonOf({ type: 'Polygon', coordinates: [CCW, touching] })).toBe('stored');
  });

  it('drops a position that repeats the one before it, also when the cut to 7 decimals makes it so (a curved wall)', () => {
    expect(
      cleanZoneBoundary({
        type: 'Polygon',
        coordinates: [[CCW[0], CCW[1], CCW[1], CCW[2], CCW[3], CCW[0]]],
      }),
    ).toEqual({ ok: true, boundary: { type: 'Polygon', coordinates: [CCW] } });
    // A quarter circle of 400 points, 3 mm apart: many are the same position after the cut.
    const arc = Array.from({ length: 400 }, (_, i) => {
      const a = (Math.PI / 2) * (i / 399);
      return [55.2 + 0.0000108 * Math.cos(a), 25.0 + 0.0000108 * Math.sin(a)];
    });
    const result = cleanZoneBoundary({
      type: 'Polygon',
      coordinates: [[[55.2, 25.0], ...arc, [55.2, 25.0]]],
    });
    if (!result.ok) throw new Error(result.reason);
    const ring = (result.boundary.coordinates as number[][][])[0]!;
    expect(ring.length).toBeLessThan(402);
    expect(ring.length).toBeGreaterThan(20);
    for (let i = 1; i < ring.length; i++) expect(ring[i]).not.toEqual(ring[i - 1]);
    // A ring that is one point after the cut is no ring.
    const dot = [
      [55.2, 25.0],
      [55.20000001, 25.0],
      [55.20000001, 25.00000001],
      [55.2, 25.0],
    ];
    expect(reasonOf({ type: 'Polygon', coordinates: [dot] })).toBe('ring_too_short');
  });

  // Turns a ring by 30 degrees around (55.15, 25.15), with the cut to 7 decimals a source would send.
  const turn = (ring: number[][]): number[][] => {
    const cos = Math.cos(Math.PI / 6);
    const sin = Math.sin(Math.PI / 6);
    return ring.map(([x, y]) => {
      const dx = (x as number) - 55.15;
      const dy = (y as number) - 25.15;
      return [round7(55.15 + dx * cos - dy * sin), round7(25.15 + dx * sin + dy * cos)];
    });
  };

  it('keeps what only touches on an oblique side: two turned rectangles side by side, and a hole on a turned outer ring', () => {
    // Two rectangles that share a whole side, turned.
    expect(
      reasonOf({ type: 'MultiPolygon', coordinates: [[turn(CCW)], [turn(shift(CCW, 0.1))]] }),
    ).toBe('stored');
    // The second one shares only a part of that side (a T), so its corners sit ON the first one's side, off the
    // line by the rounding.
    const half = [
      [55.2, 25.12],
      [55.3, 25.12],
      [55.3, 25.17],
      [55.2, 25.17],
      [55.2, 25.12],
    ];
    expect(reasonOf({ type: 'MultiPolygon', coordinates: [[turn(CCW)], [turn(half)]] })).toBe(
      'stored',
    );
    // A hole with one corner on the outer ring's turned side.
    const hole = [
      [55.1, 25.15],
      [55.15, 25.14],
      [55.15, 25.16],
      [55.1, 25.15],
    ];
    expect(reasonOf({ type: 'Polygon', coordinates: [turn(CCW), turn(hole)] })).toBe('stored');
    // Turned, the ones that really overlap or leave are still refused.
    expect(
      reasonOf({ type: 'MultiPolygon', coordinates: [[turn(CCW)], [turn(shift(CCW, 0.05))]] }),
    ).toBe('polygons_overlap');
    expect(reasonOf({ type: 'Polygon', coordinates: [turn(CCW), turn(shift(HOLE_CW, 0.2))] })).toBe(
      'hole_outside',
    );
  });

  // A plan drawn on a grid of 10 x 10 cells over the square CCW: (x, y) in cells to a position, as a closed ring.
  const grid = (...corners: [number, number][]): number[][] =>
    [...corners, corners[0]!].map(([x, y]) => [round7(55.1 + x * 0.01), round7(25.1 + y * 0.01)]);
  const OUTER = grid([0, 0], [10, 0], [10, 10], [0, 10]);

  it('refuses two holes that overlap, and a hole inside another; keeps two holes that touch', () => {
    const left = grid([2, 2], [5, 2], [5, 5], [2, 5]);
    expect(
      reasonOf({
        type: 'Polygon',
        coordinates: [OUTER, left, grid([4, 4], [7, 4], [7, 7], [4, 7])],
      }),
    ).toBe('holes_overlap');
    // One hole inside the other: no side crosses, only the inner one's corners tell.
    expect(
      reasonOf({
        type: 'Polygon',
        coordinates: [OUTER, left, grid([3, 3], [4, 3], [4, 4], [3, 4])],
      }),
    ).toBe('holes_overlap');
    // The same hole twice.
    expect(reasonOf({ type: 'Polygon', coordinates: [OUTER, left, left] })).toBe('holes_overlap');
    // Touching along a side and at a corner is not overlapping.
    expect(
      reasonOf({
        type: 'Polygon',
        coordinates: [
          OUTER,
          left,
          grid([5, 2], [8, 2], [8, 5], [5, 5]),
          grid([5, 5], [8, 5], [8, 8], [5, 8]),
        ],
      }),
    ).toBe('stored');
  });

  it('refuses a part inside an L-shaped hole that cuts across the solid corner of the L', () => {
    // The hole is an L: the cells x 2..8, y 2..4 and x 2..4, y 4..8. The square x 4..8, y 4..8 is solid.
    const ell = grid([2, 2], [8, 2], [8, 4], [4, 4], [4, 8], [2, 8]);
    // A thin triangle whose corners and side middles all lie in the hole, but whose long side passes through the
    // solid corner near (4.2, 4.1).
    const sliver = grid([7.9, 2.1], [3.9, 4.3], [3.9, 2.1]);
    expect(reasonOf({ type: 'Polygon', coordinates: [OUTER, ell] })).toBe('stored');
    expect(reasonOf({ type: 'MultiPolygon', coordinates: [[OUTER, ell], [sliver]] })).toBe(
      'polygons_overlap',
    );
    expect(reasonOf({ type: 'MultiPolygon', coordinates: [[sliver], [OUTER, ell]] })).toBe(
      'polygons_overlap',
    );
    // The same kind of part that stays in the hole is kept.
    const inArm = grid([7.9, 2.1], [3.9, 3.9], [3.9, 2.1]);
    expect(reasonOf({ type: 'MultiPolygon', coordinates: [[OUTER, ell], [inArm]] })).toBe('stored');
  });

  const REFUSED: [what: string, value: unknown, reason: ZoneBoundaryRefusal][] = [
    [
      'a hole outside its outer ring',
      { type: 'Polygon', coordinates: [CCW, shift(HOLE_CW, 0.2)] },
      'hole_outside',
    ],
    [
      'a hole that crosses its outer ring',
      { type: 'Polygon', coordinates: [CCW, shift(HOLE_CW, 0.05)] },
      'hole_outside',
    ],
    [
      'a hole that is the whole outer ring',
      { type: 'Polygon', coordinates: [CCW, CW] },
      'hole_outside',
    ],
    [
      'two polygons that cross',
      { type: 'MultiPolygon', coordinates: [[CCW], [shift(CCW, 0.05)]] },
      'polygons_overlap',
    ],
    [
      'a polygon inside another',
      { type: 'MultiPolygon', coordinates: [[CCW], [HOLE_CCW]] },
      'polygons_overlap',
    ],
    [
      'the same polygon twice',
      { type: 'MultiPolygon', coordinates: [[CCW], [CCW]] },
      'polygons_overlap',
    ],
    ['null', null, 'not_an_object'],
    ['a text', 'Polygon', 'not_an_object'],
    ['an array', [CCW], 'not_an_object'],
    ['a Point', { type: 'Point', coordinates: [55.1, 25.1] }, 'not_a_polygon'],
    [
      'a Feature',
      { type: 'Feature', geometry: { type: 'Polygon', coordinates: [CCW] } },
      'not_a_polygon',
    ],
    ['no type', { coordinates: [CCW] }, 'not_a_polygon'],
    [
      'a crs member',
      { type: 'Polygon', coordinates: [CCW], crs: { type: 'name' } },
      'other_member',
    ],
    [
      'a bbox member',
      { type: 'Polygon', coordinates: [CCW], bbox: [55.1, 25.1, 55.2, 25.2] },
      'other_member',
    ],
    ['no coordinates', { type: 'Polygon' }, 'bad_coordinates'],
    ['no ring', { type: 'Polygon', coordinates: [] }, 'bad_coordinates'],
    ['no polygon', { type: 'MultiPolygon', coordinates: [] }, 'bad_coordinates'],
    ['a ring that is not an array', { type: 'Polygon', coordinates: ['x'] }, 'bad_coordinates'],
    [
      'a Polygon given the nesting of a MultiPolygon',
      { type: 'Polygon', coordinates: [[CCW]] },
      'ring_too_short',
    ],
    [
      'a position of one number',
      { type: 'Polygon', coordinates: [[[55.1], ...CCW.slice(1)]] },
      'bad_position',
    ],
    [
      'a position of four numbers',
      { type: 'Polygon', coordinates: [[[55.1, 25.1, 0, 0], ...CCW.slice(1)]] },
      'bad_position',
    ],
    [
      'a number as text',
      { type: 'Polygon', coordinates: [[['55.1', 25.1], ...CCW.slice(1)]] },
      'bad_position',
    ],
    [
      'a height that is not a number',
      { type: 'Polygon', coordinates: [[[55.1, 25.1, 'x'], ...CCW.slice(1)]] },
      'bad_position',
    ],
    [
      'a NaN',
      { type: 'Polygon', coordinates: [[[Number.NaN, 25.1], ...CCW.slice(1)]] },
      'bad_position',
    ],
    // Metres of a projected system, not degrees: never stored as if they were WGS 84.
    [
      'projected metres',
      {
        type: 'Polygon',
        coordinates: [
          [
            [500000, 2780000],
            [500010, 2780000],
            [500010, 2780010],
            [500000, 2780000],
          ],
        ],
      },
      'out_of_range',
    ],
    [
      'a latitude over 90',
      { type: 'Polygon', coordinates: [[[55.1, 95], ...CCW.slice(1)]] },
      'out_of_range',
    ],
    [
      'a ring of three positions',
      { type: 'Polygon', coordinates: [[CCW[0], CCW[1], CCW[0]]] },
      'ring_too_short',
    ],
    [
      'a ring that is not closed',
      { type: 'Polygon', coordinates: [CCW.slice(0, 4)] },
      'ring_not_closed',
    ],
    [
      'a ring on one line',
      {
        type: 'Polygon',
        coordinates: [
          [
            [55.1, 25.1],
            [55.2, 25.1],
            [55.3, 25.1],
            [55.1, 25.1],
          ],
        ],
      },
      'ring_no_area',
    ],
    // A figure of eight: the two halves cancel, or one side crosses another.
    [
      'a bow tie with no area',
      {
        type: 'Polygon',
        coordinates: [
          [
            [0, 0],
            [1, 1],
            [1, 0],
            [0, 1],
            [0, 0],
          ],
        ],
      },
      'ring_no_area',
    ],
    [
      'a ring that crosses itself',
      {
        type: 'Polygon',
        coordinates: [
          [
            [0, 0],
            [2, 2],
            [2, 0],
            [0, 1],
            [0, 0],
          ],
        ],
      },
      'ring_crosses_itself',
    ],
    [
      'a side that runs back over the one before',
      {
        type: 'Polygon',
        coordinates: [
          [
            [0, 0],
            [2, 0],
            [1, 0],
            [1, 1],
            [0, 0],
          ],
        ],
      },
      'ring_crosses_itself',
    ],
    [
      'a ring that touches itself at a corner',
      {
        type: 'Polygon',
        coordinates: [
          [
            [0, 0],
            [2, 0],
            [2, 2],
            [1, 0],
            [0, 2],
            [0, 0],
          ],
        ],
      },
      'ring_crosses_itself',
    ],
    [
      'too many points',
      { type: 'Polygon', coordinates: [many(ZONE_BOUNDARY_MAX_POINTS + 1)] },
      'too_many_points',
    ],
    [
      'too many points over all rings',
      {
        type: 'MultiPolygon',
        coordinates: Array.from({ length: 5 }, () => [many(ZONE_BOUNDARY_MAX_POINTS / 5 + 1)]),
      },
      'too_many_points',
    ],
    [
      'too many holes',
      { type: 'Polygon', coordinates: Array.from({ length: FOOTPRINT_MAX_HOLES + 2 }, () => CCW) },
      'too_many_parts',
    ],
    [
      'too many polygons',
      {
        type: 'MultiPolygon',
        coordinates: Array.from({ length: FOOTPRINT_MAX_POLYGONS + 1 }, () => [CCW]),
      },
      'too_many_parts',
    ],
  ];

  it.each(REFUSED)('stores no boundary for %s', (_what, value, reason) => {
    expect(reasonOf(value)).toBe(reason);
  });

  it('every reason is one of the fixed words', () => {
    for (const [, , reason] of REFUSED) expect(ZONE_BOUNDARY_REFUSALS).toContain(reason);
  });

  it('the largest boundary it stores fits the 64 KB of the database check', () => {
    const result = cleanZoneBoundary({
      type: 'Polygon',
      coordinates: [many(ZONE_BOUNDARY_MAX_POINTS)],
    });
    if (!result.ok) throw new Error(result.reason);
    // PostgreSQL writes jsonb as text with a space after each comma and colon.
    const stored = JSON.stringify(result.boundary).replace(/,/g, ', ').replace(/:/g, ': ');
    expect(stored.length).toBeLessThanOrEqual(ZONE_BOUNDARY_MAX_BYTES);
  });

  it('never throws on odd input', () => {
    for (const value of [
      undefined,
      0,
      true,
      () => 1,
      { type: 'Polygon', coordinates: null },
      { type: 'MultiPolygon', coordinates: [null] },
      { type: 'Polygon', coordinates: [[null, null, null, null]] },
    ]) {
      expect(cleanZoneBoundary(value).ok).toBe(false);
    }
  });
});
