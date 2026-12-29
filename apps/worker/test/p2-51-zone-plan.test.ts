import type { SourceModelZone } from '@nexus/connectors-core';
import { describe, expect, it } from 'vitest';
import type { BimSourceSyncStep } from '../src/jobs/bim-source-sync/bim-source-steps.js';
import { LEVELS_PLANS_STEP_NAME } from '../src/jobs/bim-source-sync/levels-plans-step.js';
import {
  distanceM,
  planZones,
  ZONE_NAME_MAX,
  zoneExternalId,
  zoneInputHash,
  zonePointsOf,
  ZONE_PLAN_YIELD_EVERY,
  type StoredZone,
  type ZonePlanInput,
} from '../src/jobs/bim-zone-sync/bim-zone-plan.js';
import {
  BIM_ZONE_SYNC_STEP,
  BimZoneSyncStep,
  withZoneStep,
  ZONE_STEP_RUNS_AFTER,
} from '../src/jobs/bim-zone-sync/bim-zone-sync.step.js';

/** P2-51: what one read of a model's rooms changes, with no database. */

const MODEL = { id: 'model-1', projectId: 'project-1', sourceItemExternalId: 'file-1' };
const SQUARE = [
  [55.2, 25.0],
  [55.2001, 25.0],
  [55.2001, 25.0001],
  [55.2, 25.0001],
  [55.2, 25.0],
];

const input = (
  zones: SourceModelZone[],
  stored: StoredZone[] = [],
  more: Partial<ZonePlanInput> = {},
): ZonePlanInput => ({
  model: MODEL,
  levelByGuid: new Map([['g1', 'level-1']]),
  projectPoint: { longitude: 55.2, latitude: 25.0 },
  maxDistanceM: 5000,
  zones,
  invalidRows: 0,
  stored,
  ...more,
});

const storedZone = (roomId: string, more: Partial<StoredZone> = {}): StoredZone => ({
  id: `zone-${roomId}`,
  projectId: MODEL.projectId,
  externalId: zoneExternalId(MODEL.sourceItemExternalId, roomId),
  levelId: 'level-1',
  name: 'Store',
  kind: null,
  boundary: null,
  bimRef: { modelId: MODEL.id, roomId },
  retired: false,
  ...more,
});

describe('planZones', () => {
  it('the key is the file and the room', () => {
    expect(zoneExternalId('file-1', 'r1')).toBe('file-1:r1');
  });

  it('a row that did not change is not written, whatever the order of the members jsonb gives back', async () => {
    const plan = await planZones(
      input(
        [
          {
            externalId: 'r1',
            name: 'Store',
            number: '1.01',
            kind: 'Room',
            levelGuid: 'g1',
            boundary: { type: 'Polygon', coordinates: [SQUARE] },
          },
        ],
        [
          storedZone('r1', {
            kind: 'Room',
            boundary: { coordinates: [SQUARE], type: 'Polygon' },
            bimRef: { number: '1.01', roomId: 'r1', modelId: MODEL.id },
          }),
        ],
      ),
    );
    expect(plan).toMatchObject({ inserts: [], updates: [], retires: [] });
    expect(plan.counts.unchanged).toBe(1);
  });

  it('each change of a room is one update of its row', async () => {
    const base: SourceModelZone = { externalId: 'r1', name: 'Store', levelGuid: 'g1' };
    const changes: SourceModelZone[] = [
      { ...base, name: 'Main store' },
      { ...base, kind: 'Area' },
      { ...base, number: '1.01' },
      { ...base, boundary: { type: 'Polygon', coordinates: [SQUARE] } },
    ];
    for (const zone of changes) {
      const plan = await planZones(input([zone], [storedZone('r1')]));
      expect(plan.updates.map((u) => [u.id, u.revived])).toEqual([['zone-r1', false]]);
      expect(plan.inserts).toEqual([]);
    }
    // A number or an outline that is gone is a change too.
    const plan = await planZones(
      input([base], [storedZone('r1', { boundary: { type: 'Polygon', coordinates: [SQUARE] } })]),
    );
    expect(plan.updates).toHaveLength(1);
    expect(plan.updates[0]!.boundary).toBeNull();
  });

  it('a row that is not a room is counted and left out, and nothing is retired from such a list', async () => {
    const plan = await planZones(
      input(
        [
          { externalId: 'r1', name: 'x'.repeat(ZONE_NAME_MAX + 1), levelGuid: 'g1' },
          { externalId: '', name: 'No id', levelGuid: 'g1' },
          { externalId: 'r2', name: 'Twice', levelGuid: 'g1' },
          { externalId: 'r2', name: 'Twice again', levelGuid: 'g1' },
          { externalId: 'r3', name: 7 as unknown as string, levelGuid: 'g1' },
          // An empty optional field is a field the model leaves out, not a bad row.
          { externalId: 'r4', name: 'Kind', kind: '', number: '', levelGuid: 'g1' },
        ],
        [storedZone('r9')],
      ),
    );
    expect(plan.inserts.map((z) => [z.name, z.kind, z.bimRef.number])).toEqual([
      ['Twice', null, undefined],
      ['Kind', null, undefined],
    ]);
    expect(plan.counts.invalid).toBe(4);
    expect(plan.retires).toEqual([]);
    expect(plan.counts.retireSkipped).toBe(true);
  });

  it('only live zones of this model are retired', async () => {
    const plan = await planZones(
      input(
        [],
        [
          storedZone('r1'),
          storedZone('r2', { retired: true }),
          storedZone('r3', { bimRef: { modelId: 'model-2', roomId: 'r3' } }),
          storedZone('r4', { projectId: 'project-2' }),
          storedZone('r5', { bimRef: null }),
        ],
      ),
    );
    expect(plan.retires).toEqual(['zone-r1']);
  });

  it('the distance is in metres', () => {
    // One degree of latitude is about 111.2 km.
    expect(distanceM([55.2, 25], [55.2, 26]) / 1000).toBeCloseTo(111.2, 0);
    expect(distanceM([55.2, 25], [55.2, 25])).toBe(0);
  });

  it('an outline within the distance is stored, one beyond it is not, and with no project point none is stored (Q643)', async () => {
    const near = {
      externalId: 'r1',
      name: 'Near',
      levelGuid: 'g1',
      boundary: { type: 'Polygon', coordinates: [SQUARE] },
    };
    const point = { projectPoint: { longitude: 55.2, latitude: 25.03 } };
    expect((await planZones(input([near], [], point))).inserts[0]!.boundary).not.toBeNull();
    const far = await planZones(input([near], [], { ...point, maxDistanceM: 3000 }));
    expect(far.inserts[0]!.boundary).toBeNull();
    expect(far.counts.boundaryRefused).toEqual({ too_far_from_project: 1 });
    // No point to measure from: the zone is kept, with no outline, and counted.
    const bare = input([near]);
    delete bare.projectPoint;
    const none = await planZones(bare);
    expect(none.inserts.map((z) => [z.name, z.boundary])).toEqual([['Near', null]]);
    expect(none.counts.boundaryRefused).toEqual({ no_project_point: 1 });
  });

  it('every part of a MultiPolygon is measured: one part too far drops the whole outline (review N3)', async () => {
    const point = { projectPoint: { longitude: 55.2, latitude: 25.0 } };
    const away = (dLon: number) => SQUARE.map(([x, y]) => [(x as number) + dLon, y as number]);
    const zoneOf = (coordinates: number[][][][]) => ({
      externalId: 'r1',
      name: 'Two parts',
      levelGuid: 'g1',
      boundary: { type: 'MultiPolygon', coordinates },
    });
    const near = await planZones(input([zoneOf([[SQUARE], [away(0.001)]])], [], point));
    expect(near.inserts[0]!.boundary).not.toBeNull();
    // The first part is on the site, the second one about 100 km away.
    const split = await planZones(input([zoneOf([[SQUARE], [away(1)]])], [], point));
    expect(split.inserts[0]!.boundary).toBeNull();
    expect(split.counts.boundaryRefused).toEqual({ too_far_from_project: 1 });
  });

  it('the inputs hash: the same for the same inputs in any order, another when a level, the building, the point or the limit changes', () => {
    const base = {
      buildingId: 'b1',
      levelByGuid: new Map([
        ['g1', 'l1'],
        ['g2', 'l2'],
      ]),
      projectPoint: { longitude: 55.2, latitude: 25.0 },
      maxDistanceM: 5000,
    };
    const hash = zoneInputHash(base);
    expect(hash).toMatch(/^[\w-]{22}$/);
    expect(
      zoneInputHash({
        ...base,
        levelByGuid: new Map([
          ['g2', 'l2'],
          ['g1', 'l1'],
        ]),
      }),
    ).toBe(hash);
    const others = [
      { ...base, levelByGuid: new Map([['g1', 'l1']]) },
      { ...base, levelByGuid: new Map([...base.levelByGuid, ['g3', 'l3']]) },
      // The same guid on another level row (a level retired and made again).
      {
        ...base,
        levelByGuid: new Map([
          ['g1', 'l9'],
          ['g2', 'l2'],
        ]),
      },
      { ...base, buildingId: 'b2' },
      { ...base, projectPoint: { longitude: 55.21, latitude: 25.0 } },
      { buildingId: base.buildingId, levelByGuid: base.levelByGuid, maxDistanceM: 5000 },
      { ...base, maxDistanceM: 3000 },
    ];
    const hashes = new Set([hash, ...others.map(zoneInputHash)]);
    expect(hashes.size).toBe(others.length + 1);
  });

  it('an empty level reference is no level reference', async () => {
    const plan = await planZones(input([{ externalId: 'r1', name: 'Yard', levelGuid: '' }]));
    expect(plan.counts).toMatchObject({ noLevel: 1, invalid: 0 });
  });

  it('gives the event loop a turn while it plans many rooms', async () => {
    let turned = false;
    setImmediate(() => {
      turned = true;
    });
    const rooms = Array.from({ length: ZONE_PLAN_YIELD_EVERY + 1 }, (_, i) => ({
      externalId: `r${i}`,
      name: `Room ${i}`,
      levelGuid: 'g1',
    }));
    const plan = await planZones(input(rooms));
    expect(plan.inserts).toHaveLength(ZONE_PLAN_YIELD_EVERY + 1);
    expect(turned).toBe(true);
  });

  it('counts the positions of all outlines by the ring lengths, and stops past the limit', () => {
    const ring = SQUARE;
    expect(
      zonePointsOf([
        { externalId: 'a', name: 'A', boundary: { type: 'Polygon', coordinates: [ring, ring] } },
        {
          externalId: 'b',
          name: 'B',
          boundary: { type: 'MultiPolygon', coordinates: [[ring], [ring, ring]] },
        },
        { externalId: 'c', name: 'C' },
        { externalId: 'd', name: 'D', boundary: 'not an outline' },
        { externalId: 'e', name: 'E', boundary: { type: 'Polygon', coordinates: [7, [1, 2]] } },
      ]),
    ).toBe(5 * 5 + 2);
    const big = { externalId: 'x', name: 'X', boundary: { type: 'Polygon', coordinates: [ring] } };
    expect(zonePointsOf([big, big, big], 6)).toBe(10);
  });
});

describe('the place of the zones step in a run', () => {
  const stub = (name: string): BimSourceSyncStep => ({
    name,
    run: () => Promise.resolve({ read: 0, written: 0 }),
  });

  it('runs last among the afterVersions steps, after the levels and plans step and the model sync', () => {
    const zones = new BimZoneSyncStep({ reader: { readZones: () => Promise.reject(new Error()) } });
    expect(zones.name).toBe(BIM_ZONE_SYNC_STEP);
    expect(ZONE_STEP_RUNS_AFTER).toEqual([LEVELS_PLANS_STEP_NAME, 'model-sync']);
    const steps = withZoneStep([stub(LEVELS_PLANS_STEP_NAME), stub('model-sync')], zones);
    expect(steps.map((s) => s.name)).toEqual([LEVELS_PLANS_STEP_NAME, 'model-sync', 'zones']);
    // A zones step put too early is moved to the end, once.
    const moved = withZoneStep([stub(LEVELS_PLANS_STEP_NAME), zones, stub('model-sync')], zones);
    expect(moved.map((s) => s.name)).toEqual([LEVELS_PLANS_STEP_NAME, 'model-sync', 'zones']);
  });
});
