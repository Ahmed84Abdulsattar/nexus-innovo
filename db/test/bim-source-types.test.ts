import { describe, expect, it } from 'vitest';
import type {
  BimFloorPlanWorkerInsert,
  BimFloorPlanWorkerUpdate,
  BimSourceItemWorkerInsert,
  BimSourceItemWorkerUpdate,
  BimSourceLevelWorkerInsert,
  BimSourceProjectWorkerInsert,
  BimSourceProjectWorkerUpdate,
  BimSourceVersionWorkerInsert,
  BimSourceVersionWorkerUpdate,
  BimSourceViewWorkerInsert,
} from '../src/index.js';

const ID = '00000000-0000-4000-8000-000000000001';

/**
 * The worker's write types of the source catalogue follow the column grants of migration 0032 (ADR 0026: the worker
 * writes, the API reads), so a wrong write fails at compile time (`pnpm typecheck` checks the @ts-expect-error lines).
 */
describe('source catalogue write types (compile-time)', () => {
  it('allow the worker its own columns only', () => {
    const project: BimSourceProjectWorkerInsert = { source_system: 'autodesk_forma', external_id: 'p1', hub_external_id: 'h1', name: 'P' };
    const walked: BimSourceProjectWorkerUpdate = { last_walk_at: new Date(), last_walk_complete: true, walk_requested_at: null };
    const folder: BimSourceItemWorkerInsert = { source_project_id: ID, external_id: 'f1', kind: 'folder', name: 'Models', path: 'Models' };
    const moved: BimSourceItemWorkerUpdate = { parent_id: ID, path: 'Archive/Tower.rvt', missed_reads: 0, retired_at: null };
    const tracked: BimSourceItemWorkerUpdate = { tracked: true };
    const version: BimSourceVersionWorkerInsert = { source_item_id: ID, external_id: 'v1', version_no: 1 };
    const converted: BimSourceVersionWorkerUpdate = { has_derivative: true, derivative_state: 'success' };
    const view: BimSourceViewWorkerInsert = { source_item_id: ID, external_id: 'g1', name: 'Level 01', dimension: '2d', first_seen_version_id: ID, last_seen_version_id: ID };
    const level: BimSourceLevelWorkerInsert = { source_item_id: ID, name: 'Level 01', elevation: '11.482939632545932', first_seen_version_id: ID, last_seen_version_id: ID };
    const plan: BimFloorPlanWorkerInsert = { project_id: ID, level_id: ID, source_view_id: ID, source_item_id: ID };
    const planGone: BimFloorPlanWorkerUpdate = { retired_at: new Date() };
    expect([project, walked, folder, moved, tracked, version, converted, view, level, plan, planGone]).toHaveLength(11);

    // @ts-expect-error no backdating: first_seen_at is the database's
    const backdated: BimSourceProjectWorkerInsert = { ...project, first_seen_at: new Date() };
    // @ts-expect-error a source project keeps its key
    const rekeyed: BimSourceProjectWorkerUpdate = { external_id: 'p2' };
    // @ts-expect-error an item is a folder or a file
    const badKind: BimSourceItemWorkerInsert = { ...folder, kind: 'link' };
    // @ts-expect-error a new item is never tracked: the worker's rule marks it afterwards
    const bornTracked: BimSourceItemWorkerInsert = { ...folder, tracked: true };
    // @ts-expect-error an item never moves to another source project
    const otherProject: BimSourceItemWorkerUpdate = { source_project_id: ID };
    // @ts-expect-error a folder does not become a file
    const kindChanged: BimSourceItemWorkerUpdate = { kind: 'file' };
    // @ts-expect-error a version stays with its file
    const otherFile: BimSourceVersionWorkerUpdate = { source_item_id: ID };
    // @ts-expect-error a view is 2d or 3d
    const badDimension: BimSourceViewWorkerInsert = { ...view, dimension: '4d' };
    // @ts-expect-error a link is retired and made again, never pointed at another view
    const repointed: BimFloorPlanWorkerUpdate = { source_view_id: ID };
    // @ts-expect-error nothing is stored or drawn for a plan
    const rendered: BimFloorPlanWorkerInsert = { ...plan, render: 'tiles' };
    expect([backdated, rekeyed, badKind, bornTracked, otherProject, kindChanged, otherFile, badDimension, repointed, rendered]).toHaveLength(10);
  });
});
