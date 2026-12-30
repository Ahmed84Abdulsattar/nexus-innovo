import { describe, expect, it } from 'vitest';
import type { SourceModelShapeRead } from '../src/model-shape-reader.js';
import {
  SyntheticModelShapeReader,
  describeModelShapeReaderContract,
  shapeReadViolations,
  syntheticBoxOutline,
  syntheticRoundOutline,
} from '../testing/index.js';

/**
 * P2-48c: the `ModelShapeReader` contract of the kit, run against the synthetic reader (the Autodesk adapter runs
 * the same in its own package). The second half proves the checks bite: a broken answer is refused.
 */

const project = { externalId: 'syn-project', hubExternalId: 'syn-hub' };
const AT: readonly [number, number] = [54.3773, 24.4539];

const reader = (): SyntheticModelShapeReader => {
  const r = new SyntheticModelShapeReader();
  r.setShape(
    'syn-box',
    { kind: 'bounding_box', geometry: syntheticBoxOutline(AT, 60, 40, 15) },
    {
      bottomM: -3,
      topM: 42,
      sharesLevelZero: false,
    },
  );
  r.setShape('syn-round', { kind: 'outline', geometry: syntheticRoundOutline(AT, 30, 40) });
  r.setNoOutline('syn-no-geo', 'no_georeference', { bottomM: 0, topM: 30, sharesLevelZero: false });
  r.setNoOutline('syn-unreadable', 'outline_not_readable');
  r.setNothing('syn-waiting', 'not_converted');
  return r;
};

describeModelShapeReaderContract('synthetic shapes', () => ({
  reader: reader(),
  versions: [
    'syn-box',
    'syn-round',
    'syn-no-geo',
    'syn-unreadable',
    'syn-waiting',
    'syn-unknown',
  ].map((externalId) => ({ externalId, project })),
}));

describe('the shape contract checks bite', () => {
  const box = { bottomM: 0, topM: 10, sharesLevelZero: false };
  const geometry = syntheticBoxOutline(AT, 20, 10);
  const broken: [string, unknown, string][] = [
    ['no outline, no reason', { found: true, outline: null }, 'no outline and no reason'],
    [
      'a reason the contract does not have',
      { found: true, outline: null, outlineMissing: 'too_far_from_project' },
      'no outline and no reason',
    ],
    [
      'an outline and a reason',
      { found: true, outline: { kind: 'outline', geometry }, outlineMissing: 'no_georeference' },
      'an outline and a reason both',
    ],
    ['an unknown kind', { found: true, outline: { kind: 'pin', geometry } }, 'kind is not'],
    [
      'a ring that crosses itself',
      {
        found: true,
        outline: {
          kind: 'bounding_box',
          geometry: {
            type: 'Polygon',
            coordinates: [
              [
                [54.377, 24.453],
                [54.378, 24.454],
                [54.378, 24.453],
                [54.377, 24.454],
                [54.377, 24.453],
              ],
            ],
          },
        },
      },
      'geometry is refused',
    ],
    [
      'longitude and latitude out of range',
      {
        found: true,
        outline: { kind: 'bounding_box', geometry: syntheticBoxOutline([200, 24], 20, 10) },
      },
      'geometry is refused',
    ],
    [
      'a box upside down',
      { found: true, outline: null, outlineMissing: 'no_georeference', box: { ...box, topM: -1 } },
      'the bottom is above the top',
    ],
    [
      'a box with no number',
      {
        found: true,
        outline: null,
        outlineMissing: 'no_georeference',
        box: { ...box, topM: Number.NaN },
      },
      'a height is not a number',
    ],
    [
      'a box with no zero flag',
      {
        found: true,
        outline: null,
        outlineMissing: 'no_georeference',
        box: { bottomM: 0, topM: 1 },
      },
      'sharesLevelZero',
    ],
    ['a sentence as reason', { found: false, reason: 'Not converted yet.' }, 'short fixed code'],
    ['attempts not a count', { found: false, reason: 'no_manifest', attempts: -1 }, 'attempts'],
    [
      'a key of its own',
      { found: true, outline: null, outlineMissing: 'no_georeference', author: 'x' },
      'unknown keys',
    ],
    [
      'a person',
      {
        found: true,
        outline: { kind: 'outline', geometry },
        box: { ...box, modelledBy: { userName: 'x' } },
      },
      'carries a person',
    ],
  ];
  for (const [label, read, expected] of broken) {
    it(`refuses ${label}`, () => {
      expect(shapeReadViolations(read as SourceModelShapeRead).join('; ')).toContain(expected);
    });
  }

  it('accepts what the synthetic reader gives', async () => {
    const r = reader();
    for (const id of ['syn-box', 'syn-round', 'syn-no-geo', 'syn-unreadable', 'syn-waiting']) {
      expect(shapeReadViolations(await r.readShape({ externalId: id, project })), id).toEqual([]);
    }
  });
});
