import { describe, expect, it } from 'vitest';
import type {
  BimModelVersionWorkerInsert,
  BimModelVersionWorkerUpdate,
  BimModelWorkerInsert,
  BimModelWorkerUpdate,
  BuildingShapeWorkerUpdate,
  BuildingWorkerInsert,
  LevelWorkerInsert,
  LevelShapeWorkerUpdate,
  ZoneWorkerInsert,
  ZoneWorkerUpdate,
} from '../src/index.js';
import { bimProviderRefJson } from '../src/index.js';

const ID = '00000000-0000-4000-8000-000000000001';

/**
 * The worker's write types follow the column grants and the guard of migrations 0028 and 0029 (ADR 0026: the worker
 * writes, the API reads), so a wrong write fails at compile time (`pnpm typecheck` checks the @ts-expect-error lines).
 */
describe('bim and spatial write types (compile-time)', () => {
  it('allow the worker its own columns and steps only', () => {
    const model: BimModelWorkerInsert = { project_id: ID, kind: 'building', name: 'Tower', source_system: 'bim', external_id: 'x' };
    const retire: BimModelWorkerUpdate = { retired_at: new Date() };
    const version: BimModelVersionWorkerInsert = {
      model_id: ID,
      project_id: ID,
      version_no: 1,
      source_version_id: 'v1',
      delivery: 'aps_viewable',
      provider_ref: bimProviderRefJson({ urn: 'dXJu', region: 'EMEA' }),
    };
    const ready: BimModelVersionWorkerUpdate = { status: 'ready', ready_at: new Date() };
    const shape: BuildingShapeWorkerUpdate = {
      footprint: '{}',
      footprint_source: 'model',
      footprint_kind: 'outline',
      height_m: '12.5',
      shape_source_version_id: ID,
    };
    const level: LevelShapeWorkerUpdate = { elevation_m: '3.5', elevation_source: 'model' };
    const zone: ZoneWorkerInsert = { project_id: ID, name: 'Room 101', source_system: 'bim', external_id: 'r1' };
    const zoneGone: ZoneWorkerUpdate = { retired_at: new Date() };
    const building: BuildingWorkerInsert = { project_id: ID, name: 'Tower', source_system: 'bim', external_id: 'm1' };
    const floor: LevelWorkerInsert = { building_id: ID, name: 'L01', source_system: 'bim', external_id: 'm1:L01', elevation_m: '0', elevation_source: 'model' };
    expect([model, retire, version, ready, shape, level, zone, zoneGone, building, floor]).toHaveLength(10);

    // @ts-expect-error a model's kind is one of the two
    const badKind: BimModelWorkerInsert = { project_id: ID, kind: 'campus', name: 'x', source_system: 'bim', external_id: 'x' };
    // @ts-expect-error no backdating a model
    const backdated: BimModelWorkerInsert = { project_id: ID, kind: 'site', name: 'x', source_system: 'bim', external_id: 'x', created_at: new Date() };
    // @ts-expect-error a model never moves to another project
    const moved: BimModelWorkerUpdate = { project_id: ID };
    // @ts-expect-error a model always has its source key
    const noModelKey: BimModelWorkerInsert = { project_id: ID, kind: 'site', name: 'x' };
    // @ts-expect-error a model keeps no pointer to its current version: it is the one ready version
    const pointer: BimModelWorkerUpdate = { current_version_id: ID };
    // @ts-expect-error "not read yet" is never stored
    const notRead: BuildingShapeWorkerUpdate = { footprint_missing_reason: 'not_read_yet' };
    // @ts-expect-error a new version is always syncing
    const born: BimModelVersionWorkerInsert = { ...version, status: 'ready' };
    // @ts-expect-error a version's source id is required
    const noSource: BimModelVersionWorkerInsert = { model_id: ID, project_id: ID, version_no: 1, delivery: 'aps_viewable', provider_ref: '{}' };
    // @ts-expect-error the only delivery is the Autodesk viewer
    const oldKind: BimModelVersionWorkerInsert = { ...version, delivery: 'none' };
    // @ts-expect-error a version always says where Autodesk keeps the viewable
    const noRef: BimModelVersionWorkerInsert = { model_id: ID, project_id: ID, version_no: 1, source_version_id: 'v1', delivery: 'aps_viewable' };
    // @ts-expect-error the admin states are gone
    const published: BimModelVersionWorkerUpdate = { status: 'published' };
    // @ts-expect-error what was read from the source never changes
    const swapped: BimModelVersionWorkerUpdate = { source_version_id: 'v2' };
    // @ts-expect-error nobody draws an outline
    const drawn: BuildingShapeWorkerUpdate = { footprint_source: 'drawn' };
    // @ts-expect-error the shape fill does not rename a building
    const renamed: BuildingShapeWorkerUpdate = { name: 'x' };
    // @ts-expect-error nothing writes a legacy elevation
    const legacy: LevelShapeWorkerUpdate = { elevation_m: '1', elevation_source: 'legacy' };
    // @ts-expect-error a zone never moves to another project
    const zoneMoved: ZoneWorkerUpdate = { project_id: ID };
    // @ts-expect-error the worker writes only rows of the model: a zone needs its source key
    const noKey: ZoneWorkerInsert = { project_id: ID, name: 'x' };
    // @ts-expect-error a building of another source is not the worker's
    const other: BuildingWorkerInsert = { project_id: ID, name: 'x', source_system: 'datoms', external_id: 'x' };
    expect([badKind, backdated, moved, noModelKey, pointer, notRead, born, noSource, oldKind, noRef, published, swapped, drawn, renamed, legacy, zoneMoved, noKey, other]).toHaveLength(
      18,
    );
    // The JSON text holds the two keys and nothing else, whatever the object carried.
    expect(JSON.parse(bimProviderRefJson({ urn: 'dXJu', region: 'EMEA', token: 'x' } as never))).toEqual({ urn: 'dXJu', region: 'EMEA' });
  });
});
