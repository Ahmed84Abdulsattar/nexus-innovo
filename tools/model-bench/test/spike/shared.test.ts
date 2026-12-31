import { describe, expect, it } from 'vitest';
import {
  addCspReports,
  combine,
  elevationFactor,
  isMetered,
  levelZeroVerdict,
  matchLevels,
  originOf,
  pathClass,
  refreshMargin,
} from '../../src/spike/shared/checks.js';
import {
  boxPlanCorners,
  compareCorners,
  distanceM,
  fitZoom,
  lessOffset,
  metresPerPixel,
  tilesFor,
  toView,
  viewFor,
  worldImageryTile,
  worldPixel,
} from '../../src/spike/shared/geo.js';
import type { LonLat, SpikeLevel } from '../../src/spike/shared/types.js';

// A synthetic place in the UAE; every number below is invented.
const DUBAI: LonLat = [55.2708, 25.2048];

describe('the spike page arithmetic (S10)', () => {
  it('measures a metre as a metre', () => {
    const north: LonLat = [DUBAI[0], DUBAI[1] + 1 / 111_000];
    expect(distanceM(DUBAI, north)).toBeGreaterThan(0.99);
    expect(distanceM(DUBAI, north)).toBeLessThan(1.01);
    expect(distanceM(DUBAI, DUBAI)).toBe(0);
  });

  it('passes S10(a) only when every corner is within a metre', () => {
    const ours: LonLat[] = [DUBAI, [DUBAI[0] + 0.001, DUBAI[1]]];
    const close = compareCorners(ours, [
      [DUBAI[0] + 0.000001, DUBAI[1]],
      [DUBAI[0] + 0.001, DUBAI[1] + 0.000002],
    ]);
    expect(close.pass).toBe(true);
    expect(close.maxDistanceM).toBeLessThan(1);
    const far = compareCorners(ours, [DUBAI, [DUBAI[0] + 0.0011, DUBAI[1]]]);
    expect(far.pass).toBe(false);
    expect(far.maxDistanceM).toBeGreaterThan(9);
  });

  it('says nothing when the viewer gave no corner', () => {
    const none = compareCorners([DUBAI], [null]);
    expect(none.pass).toBeNull();
    expect(none.maxDistanceM).toBeNull();
    expect(compareCorners([DUBAI], [[Number.NaN, 25]]).corners[0]?.viewer).toBeNull();
  });

  it("gives the corners in placeAutodeskBox's order, and takes the viewer's offset off", () => {
    const corners = boxPlanCorners({ min: [-1, -2, -3], max: [4, 5, 6] });
    expect(corners).toEqual([
      [-1, -2, -3],
      [4, -2, -3],
      [4, 5, -3],
      [-1, 5, -3],
    ]);
    expect(lessOffset([10, 20, 30], [1, 2, 3])).toEqual([9, 18, 27]);
    expect(lessOffset([10, 20, 30], undefined)).toEqual([10, 20, 30]);
  });

  it('lays the World Imagery tiles under the outline', () => {
    const ring: LonLat[] = [
      DUBAI,
      [DUBAI[0] + 0.001, DUBAI[1]],
      [DUBAI[0] + 0.001, DUBAI[1] + 0.001],
    ];
    const zoom = fitZoom(ring, 380, 300);
    expect(zoom).toBeGreaterThanOrEqual(15);
    expect(zoom).toBeLessThanOrEqual(19);
    const view = viewFor(ring, 380, 300);
    for (const point of ring) {
      const [x, y] = toView(point, view);
      expect(x).toBeGreaterThanOrEqual(0);
      expect(x).toBeLessThanOrEqual(380);
      expect(y).toBeGreaterThanOrEqual(0);
      expect(y).toBeLessThanOrEqual(300);
    }
    const tiles = tilesFor(view);
    expect(tiles.length).toBeGreaterThan(0);
    expect(tiles.every((t) => t.left > -256 && t.top > -256 && t.left < 380 && t.top < 300)).toBe(
      true,
    );
    expect(worldPixel([0, 0], 0)).toEqual([128, 128]);
    expect(worldImageryTile(17, 1, 2)).toBe(
      'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/17/1/2',
    );
    expect(metresPerPixel(0, 0)).toBeCloseTo(156_543, 0);
  });
});

describe('the floors of the page (S7, P2-40)', () => {
  const ours: SpikeLevel[] = [
    { name: 'Level 1', guid: 'g1', elevation: 0 },
    { name: 'Level 2', guid: 'g2', elevation: 10 },
    { name: 'Roof', guid: 'g3', elevation: 20 },
    { name: 'Not in the viewer', guid: 'g9', elevation: 30 },
  ];

  it('matches by guid first, by name only to say the guid did not match', () => {
    const rows = matchLevels(
      ours,
      [
        { guid: 'g1', name: 'Level 1', zMin: -100 },
        { guid: 'other', name: 'Level 2', zMin: -90 },
        { guid: 'g3', name: 'Roof', zMin: -80 },
      ],
      100,
      0.3048,
    );
    expect(rows.map((r) => r.matchedBy)).toEqual(['guid', 'name', 'guid', 'none']);
    expect(rows[0]?.deltaModelUnits).toBe(0);
    expect(rows[1]?.deltaModelUnits).toBe(0);
    expect(rows[2]?.deltaM).toBe(0);
  });

  it('passes S7 only with every guid match at its elevation and a person saying so', () => {
    const at = matchLevels(
      ours.slice(0, 3),
      [
        { guid: 'g1', zMin: -100 },
        { guid: 'g2', zMin: -90 },
        { guid: 'g3', zMin: -80 },
      ],
      100,
      1,
    );
    expect(levelZeroVerdict(at).verdict).toBe('UNKNOWN');
    at[1]!.isolationLooksRight = true;
    expect(levelZeroVerdict(at).verdict).toBe('PASS');
    at[2]!.isolationLooksRight = false;
    expect(levelZeroVerdict(at).verdict).toBe('FAIL');
  });

  it('names a constant shift as another zero', () => {
    const shifted = matchLevels(
      ours.slice(0, 3),
      [
        { guid: 'g1', zMin: 2 },
        { guid: 'g2', zMin: 12 },
        { guid: 'g3', zMin: 22 },
      ],
      0,
      1,
    );
    const verdict = levelZeroVerdict(shifted);
    expect(verdict.verdict).toBe('FAIL');
    expect(verdict.shiftM).toBeCloseTo(2);
    expect(levelZeroVerdict([]).verdict).toBe('UNKNOWN');
  });

  it('finds the factor between the floors and the elevations (Q503)', () => {
    const rows = matchLevels(
      ours.slice(0, 3),
      [
        { guid: 'g1', zMin: 0 },
        { guid: 'g2', zMin: 3.048 },
        { guid: 'g3', zMin: 6.096 },
      ],
      0,
      1,
    );
    expect(elevationFactor(rows, ours, 0)).toBeCloseTo(0.3048);
  });
});

describe("the viewer's token and the hosts", () => {
  it("measures the viewer's own refresh margin", () => {
    expect(refreshMargin([{ atMs: 0, expiresInS: 180 }])).toBeNull();
    expect(
      refreshMargin([
        { atMs: 1_000, expiresInS: 180 },
        { atMs: 121_000, expiresInS: 180 },
      ]),
    ).toBe(60);
  });

  it('gathers the content security policy reports by directive', () => {
    const into: Record<string, string[]> = {};
    const added = addCspReports(into, [
      {
        'csp-report': {
          'effective-directive': 'script-src-elem',
          'blocked-uri': 'https://developer.api.autodesk.com/x/viewer3D.min.js',
        },
      },
      { 'csp-report': { 'effective-directive': 'worker-src', 'blocked-uri': 'blob' } },
      {
        'csp-report': {
          'violated-directive': 'connect-src https://a',
          'blocked-uri': 'wss://cdn.derivative.autodesk.com/cdnws',
        },
      },
      {
        'csp-report': {
          'effective-directive': 'script-src-elem',
          'blocked-uri': 'https://developer.api.autodesk.com/y.js',
        },
      },
      { nonsense: true },
    ]);
    expect(added).toBe(4);
    expect(into).toEqual({
      'connect-src': ['wss://cdn.derivative.autodesk.com'],
      'script-src-elem': ['https://developer.api.autodesk.com'],
      'worker-src': ['blob'],
    });
    expect(originOf('inline')).toBe('inline');
    expect(originOf('data:image/png;base64,xx')).toBe('data');
  });

  it('keeps no id, query or signature in a path class', () => {
    expect(
      pathClass(
        'https://cdn.derivative.autodesk.com/modeldata/file/urn:adsk.fluent:fs.file:abc/x.pf?Signature=SECRET',
      ),
    ).toBe('cdn.derivative.autodesk.com/modeldata/file');
    expect(
      pathClass(
        'https://developer.api.autodesk.com/modelderivative/v2/designdata/dXJuOmFkc2sub2JqZWN0cw/manifest',
      ),
    ).toBe('developer.api.autodesk.com/modelderivative/v2/designdata');
    expect(
      isMetered('https://developer.api.autodesk.com/modelderivative/v2/designdata/x/manifest'),
    ).toBe(true);
    expect(
      isMetered(
        'https://developer.api.autodesk.com/modelderivative/v2/viewers/7.110/viewer3D.min.js',
      ),
    ).toBe(false);
    expect(isMetered('https://developer.api.autodesk.com/authentication/v2/token')).toBe(false);
  });

  it('puts verdicts together: a FAIL wins, then a PASS', () => {
    expect(combine('UNKNOWN', 'PASS')).toBe('PASS');
    expect(combine('PASS', 'FAIL')).toBe('FAIL');
    expect(combine(undefined, 'UNKNOWN')).toBe('UNKNOWN');
  });
});
