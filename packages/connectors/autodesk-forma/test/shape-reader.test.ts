import { RequestBudgetExceededError, type SourceModelShapeRead } from '@nexus/connectors-core';
import {
  AUTODESK_SHAPED_IDS as IDS,
  describeModelShapeReaderContract,
  shapeReadViolations,
} from '@nexus/connectors-core/testing';
import { describe, expect, it } from 'vitest';
import type { AutodeskNothingReason, AutodeskOutlineRead } from '../src/connector.js';
import { SourceFileTooLargeError } from '../src/errors.js';
import { MAX_JSON_BYTES } from '../src/http.js';
import type { AutodeskManifest } from '../src/mapping.js';
import {
  AUTODESK_OUTLINE_ANSWERS,
  createAutodeskShapeReader,
  shapeReadOfNothing,
  type AutodeskShapeSource,
} from '../src/shape-reader.js';
import {
  ANGLE_TO_TRUE_NORTH_SIGN,
  DISTANCE_UNIT_METRES,
  metresPerDegree,
  metresPerUnit,
  placeAutodeskBox,
  type AutodeskBoxInput,
} from '../src/shape-transform.js';
import { COOKIE_NAMES, DERIVATIVE_HOST, fakeAutodesk, makeConnector } from './fake-autodesk.js';
import {
  SYNTHETIC_MANIFEST,
  SYNTHETIC_MANIFEST_BOTH,
  SYNTHETIC_MANIFEST_IN_PROGRESS,
  SYNTHETIC_SVF_METADATA,
  SYNTHETIC_SVF_URN,
} from './fixtures.js';
import { makeZip } from './zip-builder.js';

/**
 * P2-48c: the Autodesk shape reader. The transform on hand-built metadata, the mapping of every connector answer,
 * the byte caps, the abort signal, the budget, and the kit's `ModelShapeReader` contract. No network: every
 * request goes to the fake transport.
 */

const project = { externalId: IDS.project1, hubExternalId: IDS.hub, region: 'EMEA' };
const rvt3 = { externalId: IDS.rvtVersion3, project };

/**
 * THE WORKED EXAMPLE, by hand (no code of the reader used to get the numbers).
 *
 * A box near Abu Dhabi, in feet, its reference point 100 ft east of the model origin, turned 90 degrees:
 *   positionLL84 = [54.3773, 24.4539, 0] (longitude, latitude), refPointLMV = [100, 0, 0] ft, angle = 90.
 *   world bounding box: min [-50, -100, -10] ft, max [450, 100, 290] ft.
 *
 * 1. Metres from the reference point (1 ft = 0.3048 m):
 *    x from -50 - 100 = -150 ft = -45.72 m to 450 - 100 = 350 ft = 106.68 m;
 *    y from -100 ft = -30.48 m to 100 ft = 30.48 m.
 * 2. The turn (S3, an assumption the spike confirms: a positive angle turns the model clockwise; east = dx cos t + dy sin t,
 *    north = -dx sin t + dy cos t): at 90 degrees, east = dy and north = -dx. So east runs from -30.48 to 30.48 m
 *    and north from -106.68 to 45.72 m: the model's long side (X) now points south.
 * 3. Metres per degree at latitude 24.4539 on WGS 84 (a = 6378137, e^2 = 0.00669438):
 *    sin(24.4539 deg) = 0.413961, sin^2 = 0.171364, w = 1 - e^2 sin^2 = 0.998853;
 *    M = a (1 - e^2) / w^1.5 = 6335439.3 / 0.998280 = 6346356 m, so 110765 m per degree of latitude;
 *    N = a / w^0.5 = 6378137 / 0.999426 = 6381799 m, cos = 0.910295, N cos = 5809316 m, so 101391 m per degree
 *    of longitude.
 * 4. Degrees: 30.48 / 101391 = 0.00030062; 45.72 / 110765 = 0.00041277; 106.68 / 110765 = 0.00096312.
 *    Longitude 54.3773 -+ 0.00030062 = 54.3769994 and 54.3776006;
 *    latitude 24.4539 + 0.00041277 = 24.4543128, and - 0.00096312 = 24.4529369.
 * 5. The corners, in the model's counter-clockwise order (min x min y, max x min y, max x max y, min x max y):
 *    (east -30.48, north 45.72), (-30.48, -106.68), (30.48, -106.68), (30.48, 45.72), so
 *    [54.3769994, 24.4543128], [54.3769994, 24.4529369], [54.3776006, 24.4529369], [54.3776006, 24.4543128].
 * 6. The heights: -10 ft = -3.048 m and 290 ft = 88.392 m; their zero is not proven to be the levels' (S7).
 */
const ABU_DHABI: AutodeskBoxInput = {
  min: [-50, -100, -10],
  max: [450, 100, 290],
  distanceUnit: 'foot',
  placement: {
    worldUpVector: [0, 0, 1],
    positionLL84: [54.3773, 24.4539, 0],
    refPointLMV: [100, 0, 0],
    angleToTrueNorth: 90,
  },
};
const ABU_DHABI_CORNERS: [number, number][] = [
  [54.3769994, 24.4543128],
  [54.3769994, 24.4529369],
  [54.3776006, 24.4529369],
  [54.3776006, 24.4543128],
];
/** Metres between two positions near the example, by the hand figures of step 3. */
const metresApart = (a: readonly number[], b: readonly number[]): number =>
  Math.hypot((a[0]! - b[0]!) * 101_391, (a[1]! - b[1]!) * 110_765);

const ringOf = (input: AutodeskBoxInput): [number, number][] => {
  const placed = placeAutodeskBox(input);
  if (!placed.placed) throw new Error(`not placed: ${placed.why}`);
  return placed.geometry.coordinates[0]!;
};

describe('the transform to WGS 84 and metres (shape-transform.ts), on hand-built metadata', () => {
  it('places the Abu Dhabi box exactly on the corners worked out by hand (7 decimals)', () => {
    const placed = placeAutodeskBox(ABU_DHABI);
    expect(placed.placed).toBe(true);
    if (!placed.placed) return;
    const ring = placed.geometry.coordinates[0]!;
    expect(ring).toEqual([...ABU_DHABI_CORNERS, ABU_DHABI_CORNERS[0]!]);
    for (const [index, expected] of ABU_DHABI_CORNERS.entries()) {
      expect(metresApart(ring[index]!, expected), String(index)).toBeLessThan(1);
    }
    expect(placed.box.bottomM).toBeCloseTo(-3.048, 9);
    expect(placed.box.topM).toBeCloseTo(88.392, 9);
    expect(placed.box.sharesLevelZero).toBe(false);
    // 7 decimals, as the worker stores them.
    for (const [lon, lat] of ring) {
      expect(Math.round(lon * 1e7) / 1e7).toBe(lon);
      expect(Math.round(lat * 1e7) / 1e7).toBe(lat);
    }
  });

  it('the hand figures of metres per degree match the ellipsoid', () => {
    const perDegree = metresPerDegree(24.4539);
    expect(Math.abs(perDegree.lat - 110_765)).toBeLessThan(1);
    expect(Math.abs(perDegree.lon - 101_391)).toBeLessThan(1);
  });

  it('with no turn, metres east and north of the reference point; the sides keep their lengths', () => {
    // A 60 m by 40 m box in metres, its reference point at its south-west corner.
    const ring = ringOf({
      min: [0, 0, 0],
      max: [60, 40, 30],
      distanceUnit: 'meter',
      placement: {
        positionLL84: [54.3773, 24.4539, 0],
        refPointLMV: [0, 0, 0],
        angleToTrueNorth: 0,
      },
    });
    expect(metresApart(ring[0]!, [54.3773, 24.4539])).toBeLessThan(0.02);
    expect(metresApart(ring[1]!, [54.3773 + 60 / 101_391, 24.4539])).toBeLessThan(0.02);
    expect(metresApart(ring[3]!, [54.3773, 24.4539 + 40 / 110_765])).toBeLessThan(0.02);
    expect(metresApart(ring[0]!, ring[1]!)).toBeCloseTo(60, 1);
    expect(metresApart(ring[1]!, ring[2]!)).toBeCloseTo(40, 1);
  });

  it('the reference point moves the box the other way: a box east of it lies east of the position', () => {
    const ring = ringOf({
      min: [100, 0, 0],
      max: [110, 10, 1],
      distanceUnit: 'meter',
      placement: {
        positionLL84: [54.3773, 24.4539, 0],
        refPointLMV: [0, 0, 0],
        angleToTrueNorth: 0,
      },
    });
    expect(ring[0]![0]).toBeGreaterThan(54.3773);
    expect(metresApart(ring[0]!, [54.3773 + 100 / 101_391, 24.4539])).toBeLessThan(0.02);
  });

  it('S3: a positive angle turns the model clockwise (an assumption; the spike confirms the sign, S10)', () => {
    expect(ANGLE_TO_TRUE_NORTH_SIGN).toBe(1);
    // A point 100 m along model +Y (project north), turned by 30 degrees, lies north-east of the position.
    const ring = ringOf({
      min: [-0.5, 99.5, 0],
      max: [0.5, 100.5, 1],
      distanceUnit: 'meter',
      placement: {
        positionLL84: [54.3773, 24.4539, 0],
        refPointLMV: [0, 0, 0],
        angleToTrueNorth: 30,
      },
    });
    const centre = [(ring[0]![0] + ring[2]![0]) / 2, (ring[0]![1] + ring[2]![1]) / 2];
    // east = 100 sin 30 = 50 m, north = 100 cos 30 = 86.6 m.
    expect(metresApart(centre, [54.3773 + 50 / 101_391, 24.4539 + 86.6025 / 110_765])).toBeLessThan(
      0.05,
    );
  });

  it('S2: refPointTransform, when given, alone places the box (refPointLMV and the angle are not used)', () => {
    // The worked example as a matrix by columns: x' = y, y' = -x + 100 (the turn of 90 degrees after the
    // reference point is taken off). X column (0, -1, 0), Y column (1, 0, 0), Z column (0, 0, 1), move (0, 100, 0).
    const ring = ringOf({
      ...ABU_DHABI,
      placement: {
        positionLL84: [54.3773, 24.4539, 0],
        refPointLMV: [999, 999, 0],
        angleToTrueNorth: 0,
        refPointTransform: [0, -1, 0, 1, 0, 0, 0, 0, 1, 0, 100, 0],
      },
    });
    for (const [index, expected] of ABU_DHABI_CORNERS.entries()) {
      expect(metresApart(ring[index]!, expected), String(index)).toBeLessThan(1);
    }
    // With the matrix, no reference point and no angle are needed.
    expect(
      placeAutodeskBox({
        ...ABU_DHABI,
        placement: {
          positionLL84: [54.3773, 24.4539, 0],
          refPointTransform: [0, -1, 0, 1, 0, 0, 0, 0, 1, 0, 100, 0],
        },
      }).placed,
    ).toBe(true);
  });

  it('S2: a matrix that is not a turn (a scale, a mirror, a shear, Z moving the plan) is not readable', () => {
    const matrices: number[][] = [
      [2, 0, 0, 0, 2, 0, 0, 0, 1, 0, 0, 0],
      [-1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0],
      [1, 0, 0, 0.3, 1, 0, 0, 0, 1, 0, 0, 0],
      [1, 0, 0, 0, 1, 0, 0.5, 0, 1, 0, 0, 0],
    ];
    for (const refPointTransform of matrices) {
      expect(
        placeAutodeskBox({
          ...ABU_DHABI,
          placement: { ...ABU_DHABI.placement, refPointTransform },
        }),
        refPointTransform.join(','),
      ).toMatchObject({
        placed: false,
        outlineMissing: 'outline_not_readable',
        why: 'transform_not_rotation',
      });
    }
  });

  it('the ring runs counter-clockwise (RFC 7946), whatever the angle', () => {
    for (const angle of [0, 45, 90, 179, -90, 270, 360]) {
      const ring = ringOf({
        ...ABU_DHABI,
        placement: { ...ABU_DHABI.placement, angleToTrueNorth: angle },
      });
      let area2 = 0;
      for (let i = 0; i < 4; i++) {
        const [x1, y1] = [ring[i]![0] - ring[0]![0], ring[i]![1] - ring[0]![1]];
        const [x2, y2] = [ring[i + 1]![0] - ring[0]![0], ring[i + 1]![1] - ring[0]![1]];
        area2 += x1 * y2 - x2 * y1;
      }
      expect(area2, String(angle)).toBeGreaterThan(0);
    }
  });

  it('S6: a model that does not state its place gives no_georeference with its heights, never a guess', () => {
    const cases: [string, AutodeskBoxInput['placement']][] = [
      ['no_position', { refPointLMV: [0, 0, 0], angleToTrueNorth: 0 }],
      ['no_ref_point', { positionLL84: [54.3773, 24.4539, 0], angleToTrueNorth: 0 }],
      ['no_angle', { positionLL84: [54.3773, 24.4539, 0], refPointLMV: [0, 0, 0] }],
      ['unset_location', { positionLL84: [0, 0, 0], refPointLMV: [0, 0, 0], angleToTrueNorth: 0 }],
      [
        'unset_location',
        { positionLL84: [0.0000004, -0.0000002, 12], refPointLMV: [5, 5, 0], angleToTrueNorth: 10 },
      ],
      ['no_position', {}],
    ];
    for (const [why, placement] of cases) {
      expect(placeAutodeskBox({ ...ABU_DHABI, placement }), why).toEqual({
        placed: false,
        outlineMissing: 'no_georeference',
        why,
        box: {
          bottomM: expect.closeTo(-3.048, 9) as number,
          topM: expect.closeTo(88.392, 9) as number,
          sharesLevelZero: false,
        },
      });
    }
  });

  it('a position out of range, or a flat box, is not readable: nothing is repaired', () => {
    const at = (positionLL84: [number, number, number]) => ({
      ...ABU_DHABI,
      placement: { ...ABU_DHABI.placement, positionLL84 },
    });
    expect(placeAutodeskBox(at([190, 24, 0]))).toMatchObject({
      placed: false,
      outlineMissing: 'outline_not_readable',
      why: 'position_out_of_range',
    });
    expect(placeAutodeskBox(at([54, 89, 0]))).toMatchObject({ why: 'position_out_of_range' });
    expect(placeAutodeskBox(at([179.9999, 24, 0]))).toMatchObject({ why: 'position_out_of_range' });
    expect(placeAutodeskBox({ ...ABU_DHABI, max: [-50, 100, 290] })).toMatchObject({
      outlineMissing: 'outline_not_readable',
      why: 'flat_box',
    });
    // Narrower than the 7 decimals keep (about 1 cm).
    expect(
      placeAutodeskBox({
        ...ABU_DHABI,
        min: [0, 0, 0],
        max: [0.001, 0.001, 1],
        distanceUnit: 'mm',
      }),
    ).toMatchObject({ why: 'flat_box' });
  });

  it('S4 and S5: an unknown unit or another up axis gives no box and no outline', () => {
    for (const distanceUnit of [undefined, 'furlong', 'constructor', '', 'toString']) {
      const input: AutodeskBoxInput = { ...ABU_DHABI };
      if (distanceUnit === undefined) delete input.distanceUnit;
      else input.distanceUnit = distanceUnit;
      expect(placeAutodeskBox(input), String(distanceUnit)).toEqual({
        placed: false,
        outlineMissing: 'outline_not_readable',
        why: 'unit_unknown',
      });
    }
    expect(
      placeAutodeskBox({
        ...ABU_DHABI,
        placement: { ...ABU_DHABI.placement, worldUpVector: [0, 1, 0] },
      }),
    ).toEqual({ placed: false, outlineMissing: 'outline_not_readable', why: 'up_not_z' });
    // No up vector reported: Revit's Z up.
    const noUp = { ...ABU_DHABI.placement };
    delete noUp.worldUpVector;
    expect(placeAutodeskBox({ ...ABU_DHABI, placement: noUp }).placed).toBe(true);
  });

  it('S5, review L1: an up vector that is there and unreadable gives no box and no outline', () => {
    expect(
      placeAutodeskBox({
        ...ABU_DHABI,
        placement: { ...ABU_DHABI.placement, worldUpVector: 'unreadable' },
      }),
    ).toEqual({ placed: false, outlineMissing: 'outline_not_readable', why: 'up_not_z' });
  });

  it('S2, review L2: a refPointTransform that is there and unreadable is not readable, never the fallback', () => {
    // refPointLMV and the angle would place it; they are not used in its stead.
    expect(
      placeAutodeskBox({
        ...ABU_DHABI,
        placement: { ...ABU_DHABI.placement, refPointTransform: 'unreadable' },
      }),
    ).toMatchObject({
      placed: false,
      outlineMissing: 'outline_not_readable',
      why: 'transform_unreadable',
      box: { sharesLevelZero: false },
    });
  });

  it('S4: the unit table', () => {
    expect(metresPerUnit('foot')).toBe(0.3048);
    expect(metresPerUnit(' Foot ')).toBe(0.3048);
    expect(metresPerUnit('millimeter')).toBe(0.001);
    expect(metresPerUnit('metre')).toBe(1);
    expect(metresPerUnit('inch')).toBe(0.0254);
    expect(metresPerUnit('hasOwnProperty')).toBeUndefined();
    expect(Object.isFrozen(DISTANCE_UNIT_METRES)).toBe(true);
  });
});

// -------------------------------------------------------------------------------------------------------------
// The adapter over the connector.
// -------------------------------------------------------------------------------------------------------------

const ABU_DHABI_METADATA = {
  version: '1.0',
  metadata: {
    'world bounding box': { minXYZ: ABU_DHABI.min, maxXYZ: ABU_DHABI.max },
    'world up vector': { XYZ: [0, 0, 1] },
    'distance unit': { type: 'string', value: 'foot' },
    georeference: { positionLL84: [54.3773, 24.4539, 0], refPointLMV: [100, 0, 0] },
    'custom values': { angleToTrueNorth: 90 },
  },
};
const pack = (metadata: unknown = ABU_DHABI_METADATA): Buffer =>
  makeZip([
    { name: 'manifest.json', data: '{"assets":[]}' },
    { name: 'metadata.json', data: JSON.stringify(metadata) },
  ]);
const withPack = (file: Buffer = pack()) =>
  fakeAutodesk({
    manifests: { [IDS.rvtVersion3]: SYNTHETIC_MANIFEST_BOTH },
    derivativeFiles: { [SYNTHETIC_SVF_URN]: file },
  });

describe('the adapter: one read per version, through the connector', () => {
  it('a georeferenced SVF model: a bounding box in WGS 84, its heights, three GETs counted', async () => {
    const fake = withPack();
    const read = await createAutodeskShapeReader(makeConnector(fake)).readShape(rvt3);
    expect(shapeReadViolations(read)).toEqual([]);
    expect(read).toMatchObject({ found: true, attempts: 3 });
    expect('outlineMissing' in read).toBe(false);
    if (!read.found || read.outline === null) throw new Error('no outline');
    expect(read.outline.kind).toBe('bounding_box');
    const ring = (read.outline.geometry as { coordinates: number[][][] }).coordinates[0]!;
    for (const [index, expected] of ABU_DHABI_CORNERS.entries()) {
      expect(metresApart(ring[index]!, expected)).toBeLessThan(1);
    }
    expect(read.box).toEqual({
      bottomM: expect.closeTo(-3.048, 9) as number,
      topM: expect.closeTo(88.392, 9) as number,
      sharesLevelZero: false,
    });
    // The manifest, the signed address and the pack: GETs only, the level data is never asked for.
    const gets = fake.calls.filter((c) => c.method === 'GET');
    expect(gets.map((c) => c.path.split('/').at(-1))).toEqual([
      'manifest',
      'signedcookies',
      encodeURIComponent(SYNTHETIC_SVF_URN),
    ]);
    expect(fake.calls.some((c) => c.path.includes('AECModelData'))).toBe(false);
    expect(fake.calls.filter((c) => c.method !== 'GET').map((c) => c.path)).toEqual([
      '/authentication/v2/token',
    ]);
  });

  it('a pack with no georeference: no_georeference, with the heights', async () => {
    const rest: Record<string, unknown> = { ...ABU_DHABI_METADATA.metadata };
    delete rest.georeference;
    delete rest['custom values'];
    const read = await createAutodeskShapeReader(
      makeConnector(withPack(pack({ metadata: rest }))),
    ).readShape(rvt3);
    expect(read).toEqual({
      found: true,
      outline: null,
      outlineMissing: 'no_georeference',
      box: {
        bottomM: expect.closeTo(-3.048, 9) as number,
        topM: expect.closeTo(88.392, 9) as number,
        sharesLevelZero: false,
      },
      attempts: 3,
    });
  });

  it('review L2: a pack whose refPointTransform is 16 numbers is not readable, never placed by the fallback', async () => {
    const metadata = structuredClone(ABU_DHABI_METADATA) as unknown as {
      metadata: Record<string, Record<string, unknown>>;
    };
    metadata.metadata['custom values']!.refPointTransform = [
      1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1,
    ];
    const read = await createAutodeskShapeReader(makeConnector(withPack(pack(metadata)))).readShape(
      rvt3,
    );
    expect(read).toMatchObject({
      found: true,
      outline: null,
      outlineMissing: 'outline_not_readable',
      box: { sharesLevelZero: false },
      attempts: 3,
    });
  });

  it('review L1: a pack whose up vector is unreadable gives no box and no outline', async () => {
    const metadata = structuredClone(ABU_DHABI_METADATA) as unknown as {
      metadata: Record<string, unknown>;
    };
    metadata.metadata['world up vector'] = { XYZ: 'up' };
    const read = await createAutodeskShapeReader(makeConnector(withPack(pack(metadata)))).readShape(
      rvt3,
    );
    expect(read).toEqual({
      found: true,
      outline: null,
      outlineMissing: 'outline_not_readable',
      attempts: 3,
    });
  });

  it('a model at the unset location (0, 0): no_georeference, never a place in the sea', async () => {
    const metadata = structuredClone(ABU_DHABI_METADATA);
    metadata.metadata.georeference.positionLL84 = [0, 0, 0];
    const read = await createAutodeskShapeReader(makeConnector(withPack(pack(metadata)))).readShape(
      rvt3,
    );
    expect(read).toMatchObject({ found: true, outline: null, outlineMissing: 'no_georeference' });
  });

  it('the kit fixture (Dubai, feet, a refPointTransform) is placed too, near its position', async () => {
    const read = await createAutodeskShapeReader(
      makeConnector(withPack(pack(SYNTHETIC_SVF_METADATA))),
    ).readShape(rvt3);
    expect(shapeReadViolations(read)).toEqual([]);
    if (!read.found || read.outline === null) throw new Error('no outline');
    const ring = (read.outline.geometry as { coordinates: number[][][] }).coordinates[0]!;
    for (const corner of ring) {
      expect(Math.abs(corner[0]! - 55.2708)).toBeLessThan(0.001);
      expect(Math.abs(corner[1]! - 25.2048)).toBeLessThan(0.001);
    }
  });
});

describe('the adapter maps every answer of the connector (Q681 item 5, Q760)', () => {
  const MANIFEST: AutodeskManifest = {
    exists: true,
    encodedUrn: 'c3ludGhldGlj',
    state: 'success',
    outputTypes: [],
    viewables: [],
    invalidRows: 0,
  } as unknown as AutodeskManifest;
  const stub = (outline: AutodeskOutlineRead): AutodeskShapeSource => ({
    readManifest: () => Promise.resolve({ ...MANIFEST, attempts: 1 }),
    readOutline: () => Promise.resolve(outline),
  });
  const expected: Record<AutodeskNothingReason, SourceModelShapeRead> = {
    no_manifest: { found: false, reason: 'no_manifest', attempts: 3 },
    not_converted: { found: false, reason: 'not_converted', attempts: 3 },
    no_georeference: { found: true, outline: null, outlineMissing: 'no_georeference', attempts: 3 },
    no_3d_viewable: {
      found: true,
      outline: null,
      outlineMissing: 'outline_not_readable',
      attempts: 3,
    },
    svf2_not_downloadable: {
      found: true,
      outline: null,
      outlineMissing: 'outline_not_readable',
      attempts: 3,
    },
    no_graphics_pack: {
      found: true,
      outline: null,
      outlineMissing: 'outline_not_readable',
      attempts: 3,
    },
    no_bounding_box: {
      found: true,
      outline: null,
      outlineMissing: 'outline_not_readable',
      attempts: 3,
    },
    no_level_data: {
      found: true,
      outline: null,
      outlineMissing: 'outline_not_readable',
      attempts: 3,
    },
    not_exposed: {
      found: true,
      outline: null,
      outlineMissing: 'outline_not_readable',
      attempts: 3,
    },
  };

  it('every reason has its meaning, and the table has no other key', () => {
    expect(Object.keys(AUTODESK_OUTLINE_ANSWERS).sort()).toEqual(Object.keys(expected).sort());
  });

  for (const [reason, answer] of Object.entries(expected) as [
    AutodeskNothingReason,
    SourceModelShapeRead,
  ][]) {
    it(`${reason} reads as ${answer.found ? (answer as { outlineMissing: string }).outlineMissing : 'found: false'}`, async () => {
      const read = await createAutodeskShapeReader(
        stub({ found: false, reason, attempts: 2 }),
      ).readShape(rvt3);
      expect(read).toEqual(answer);
      expect(shapeReadViolations(read)).toEqual([]);
      expect(shapeReadOfNothing(reason, 3)).toEqual(answer);
    });
  }

  it('the real connector: a version with no manifest waits (one GET), one in progress waits', async () => {
    const none = await createAutodeskShapeReader(makeConnector(fakeAutodesk())).readShape(rvt3);
    expect(none).toEqual({ found: false, reason: 'no_manifest', attempts: 1 });
    const fake = fakeAutodesk({ manifests: { [IDS.rvtVersion3]: SYNTHETIC_MANIFEST_IN_PROGRESS } });
    expect(await createAutodeskShapeReader(makeConnector(fake)).readShape(rvt3)).toEqual({
      found: false,
      reason: 'not_converted',
      attempts: 1,
    });
  });

  it('the real connector: a model converted to SVF2 only is not readable, after the one manifest GET', async () => {
    const fake = fakeAutodesk({ manifests: { [IDS.rvtVersion3]: SYNTHETIC_MANIFEST } });
    expect(await createAutodeskShapeReader(makeConnector(fake)).readShape(rvt3)).toEqual({
      found: true,
      outline: null,
      outlineMissing: 'outline_not_readable',
      attempts: 1,
    });
    expect(fake.apiCalls()).toHaveLength(1);
  });

  it('the real connector: a pack that is not what was expected is not readable', async () => {
    const fake = withPack(Buffer.from('this is not a zip'));
    expect(await createAutodeskShapeReader(makeConnector(fake)).readShape(rvt3)).toEqual({
      found: true,
      outline: null,
      outlineMissing: 'outline_not_readable',
      attempts: 3,
    });
  });
});

describe('the byte caps: a cut read is outline_not_readable, with its requests counted (Q763)', () => {
  it('a pack the signed address says is too large is not fetched', async () => {
    const fake = withPack();
    const read = await createAutodeskShapeReader(
      makeConnector(fake, { maxSvfBytes: 50 }),
    ).readShape(rvt3);
    expect(read).toEqual({
      found: true,
      outline: null,
      outlineMissing: 'outline_not_readable',
      attempts: 2,
    });
    expect(fake.calls.some((c) => c.host === DERIVATIVE_HOST)).toBe(false);
  });

  it('a pack that comes larger than its address said is cut while it is read', async () => {
    const fake = withPack();
    // The address states no size, so the cap bites on the bytes as they come.
    fake.respondOnce(
      (c) => c.path.endsWith('/signedcookies'),
      () => {
        const headers = new Headers({ 'content-type': 'application/json' });
        for (const name of COOKIE_NAMES) headers.append('set-cookie', `${name}=synthetic; Path=/`);
        return new Response(
          JSON.stringify({
            url: `https://${DERIVATIVE_HOST}/derivative/${encodeURIComponent(SYNTHETIC_SVF_URN)}`,
          }),
          { status: 200, headers },
        );
      },
    );
    const read = await createAutodeskShapeReader(
      makeConnector(fake, { maxSvfBytes: 50 }),
    ).readShape(rvt3);
    expect(read).toEqual({
      found: true,
      outline: null,
      outlineMissing: 'outline_not_readable',
      attempts: 3,
    });
  });

  /** A JSON answer that never ends: 1 MB chunks, more than `MAX_JSON_BYTES` in all. */
  const MB = 1024 * 1024;
  const endless = (counter: { sent: number }) => () =>
    new Response(
      new ReadableStream<Uint8Array>({
        pull(controller) {
          counter.sent += 1;
          if (counter.sent > MAX_JSON_BYTES / MB + 24) controller.close();
          else controller.enqueue(new Uint8Array(MB).fill(0x20));
        },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  const cut = (attempts: number) => ({
    found: true,
    outline: null,
    outlineMissing: 'outline_not_readable',
    attempts,
  });

  it('a manifest over MAX_JSON_BYTES (16 MB) is cut, not read whole', async () => {
    expect(MAX_JSON_BYTES).toBe(16 * MB);
    const fake = withPack();
    const counter = { sent: 0 };
    fake.respondOnce((c) => c.path.endsWith('/manifest'), endless(counter));
    const read = await createAutodeskShapeReader(makeConnector(fake)).readShape(rvt3);
    expect(read).toEqual(cut(1));
    // It stopped soon after MAX_JSON_BYTES, and asked for nothing more.
    expect(counter.sent).toBeLessThanOrEqual(MAX_JSON_BYTES / MB + 3);
    expect(fake.apiCalls()).toHaveLength(1);
  });

  it('review L4: a manifest cut after a retry counts both requests (a 503, then a 401)', async () => {
    for (const first of [503, 401]) {
      const fake = withPack();
      const counter = { sent: 0 };
      fake.respondOnce(
        (c) => c.path.endsWith('/manifest'),
        () => new Response('{}', { status: first }),
      );
      fake.respondOnce((c) => c.path.endsWith('/manifest'), endless(counter));
      const read = await createAutodeskShapeReader(makeConnector(fake)).readShape(rvt3);
      expect(read, String(first)).toEqual(cut(2));
      expect(
        fake.apiCalls().filter((c) => c.path.endsWith('/manifest')),
        String(first),
      ).toHaveLength(2);
    }
  });

  it('review L4: a pack refused after a retried signed address counts every request (a 503, then a 401)', async () => {
    for (const first of [503, 401]) {
      const fake = withPack();
      fake.respondOnce(
        (c) => c.path.endsWith('/signedcookies'),
        () => new Response('{}', { status: first }),
      );
      // The address that follows states the pack's size, over the cap: the pack is never fetched.
      const read = await createAutodeskShapeReader(
        makeConnector(fake, { maxSvfBytes: 50 }),
      ).readShape(rvt3);
      // The manifest (1) and the signed address, twice (2).
      expect(read, String(first)).toEqual(cut(3));
      expect(
        fake.calls.some((c) => c.host === DERIVATIVE_HOST),
        String(first),
      ).toBe(false);
    }
  });
});

describe('the abort signal and the budget', () => {
  it('an aborted signal reads nothing', async () => {
    const fake = withPack();
    const controller = new AbortController();
    controller.abort(new Error('stop'));
    await expect(
      createAutodeskShapeReader(makeConnector(fake)).readShape(rvt3, { signal: controller.signal }),
    ).rejects.toThrow('stop');
    expect(fake.calls).toHaveLength(0);
  });

  it('a signal aborted during the read ends it with the abort, never with an answer about the model', async () => {
    const fake = withPack();
    const controller = new AbortController();
    fake.respondOnce(
      (c) => c.path.endsWith('/signedcookies'),
      () => {
        controller.abort(new Error('stop'));
        return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
      },
    );
    await expect(
      createAutodeskShapeReader(makeConnector(fake)).readShape(rvt3, { signal: controller.signal }),
    ).rejects.toThrow('stop');
    expect(fake.calls.some((c) => c.host === DERIVATIVE_HOST)).toBe(false);
  });

  it('an abort while the pack is cut is still the abort', async () => {
    const controller = new AbortController();
    const source: AutodeskShapeSource = {
      readManifest: () =>
        Promise.resolve({
          exists: true,
          encodedUrn: 'x',
          state: 'success',
          outputTypes: [],
          viewables: [],
          invalidRows: 0,
          attempts: 1,
        } as unknown as AutodeskManifest & { attempts: number }),
      readOutline: () => {
        controller.abort(new Error('stop'));
        return Promise.reject(new SourceFileTooLargeError(2));
      },
    };
    await expect(
      createAutodeskShapeReader(source).readShape(rvt3, { signal: controller.signal }),
    ).rejects.toThrow('stop');
  });

  it('every request is counted by the connector budget, by class', async () => {
    const connector = makeConnector(withPack());
    await createAutodeskShapeReader(connector).readShape(rvt3);
    expect(connector.budget.usage('manifest').lastMinute).toBe(1);
    expect(connector.budget.usage('derivative').lastMinute).toBe(2);
  });

  it('a 429 the budget may not wait for goes to the caller as a budget refusal, not as an answer', async () => {
    const fake = withPack();
    fake.respondOnce(
      (c) => c.path.endsWith('/manifest'),
      () => new Response('', { status: 429, headers: { 'retry-after': '30' } }),
    );
    await expect(
      createAutodeskShapeReader(makeConnector(fake)).readShape(rvt3),
    ).rejects.toBeInstanceOf(RequestBudgetExceededError);
  });

  it('a failed request goes to the caller (the shape fill backs off), never as a reason', async () => {
    const fake = withPack();
    fake.respondOnce(
      (c) => c.path.endsWith('/manifest'),
      () => new Response('{}', { status: 403 }),
    );
    await expect(
      createAutodeskShapeReader(makeConnector(fake)).readShape(rvt3),
    ).rejects.toMatchObject({
      name: 'AutodeskRequestError',
      code: 'forbidden',
    });
  });

  it('the read time limit is passed on only when given', () => {
    const connector = makeConnector(withPack());
    expect(createAutodeskShapeReader(connector).readTimeoutMs).toBeUndefined();
    expect(createAutodeskShapeReader(connector, { readTimeoutMs: 90_000 }).readTimeoutMs).toBe(
      90_000,
    );
  });
});

describeModelShapeReaderContract('autodesk-forma', () => {
  const fake = fakeAutodesk({
    manifests: {
      [IDS.rvtVersion3]: SYNTHETIC_MANIFEST_BOTH,
      [IDS.pdfVersion2]: SYNTHETIC_MANIFEST_IN_PROGRESS,
    },
    derivativeFiles: { [SYNTHETIC_SVF_URN]: pack() },
  });
  return {
    reader: createAutodeskShapeReader(makeConnector(fake), { readTimeoutMs: 60_000 }),
    versions: [
      rvt3,
      { externalId: IDS.pdfVersion2, project },
      { externalId: 'syn-no-such-version', project },
    ],
  };
});
