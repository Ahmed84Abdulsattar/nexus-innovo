import { describe, expect, it } from 'vitest';
import type {
  BimFileApiInsert,
  BimFileApiUpdate,
  BimFileWorkerUpdate,
  BimModelApiInsert,
  BimModelApiUpdate,
  BimModelVersionApiInsert,
  BimModelVersionApiUpdate,
  BimModelVersionWorkerUpdate,
} from '../src/index.js';

const ID = '00000000-0000-4000-8000-000000000001';

/**
 * The write types of the model registry follow the column grants and the guards of migration 0028, so a wrong write
 * fails at compile time (`pnpm typecheck` checks the @ts-expect-error lines).
 */
describe('bim write types (compile-time)', () => {
  it('allow each service its own columns and steps only', () => {
    const model: BimModelApiInsert = { project_id: ID, kind: 'building', name: 'Tower', created_by: ID };
    const retire: BimModelApiUpdate = { retired_at: new Date(), retired_by: ID };
    const version: BimModelVersionApiInsert = {
      model_id: ID,
      project_id: ID,
      version_no: 1,
      delivery: 'blob_glb',
      manifest: '{}',
      created_by: ID,
    };
    const submit: BimModelVersionApiUpdate = { status: 'submitted', submitted_at: new Date() };
    const claim: BimModelVersionWorkerUpdate = { status: 'checking', check_claimed_at: new Date(), check_attempts: 1 };
    const file: BimFileApiInsert = {
      model_version_id: ID,
      project_id: ID,
      role: 'model_3d',
      relative_path: 'shell.glb',
      content_type: 'model/gltf-binary',
      size_bytes: 1024,
      sha256: 'a'.repeat(64),
    };
    const uploaded: BimFileApiUpdate = { state: 'uploaded', uploaded_at: new Date() };
    const clean: BimFileWorkerUpdate = { state: 'clean', blob_container: 'bim-served', blob_path: 'p' };

    // @ts-expect-error created_at is never chosen by the API (no backdating)
    const backdated: BimModelApiInsert = { ...model, created_at: new Date() };
    // @ts-expect-error the kind of a model never changes
    const kind: BimModelApiUpdate = { kind: 'site' };
    // @ts-expect-error a new version is always a draft
    const born: BimModelVersionApiInsert = { ...version, status: 'ready' };
    // @ts-expect-error the Autodesk kind comes with its own migration (P2-37)
    const aps: BimModelVersionApiInsert = { ...version, delivery: 'aps_viewable' };
    // @ts-expect-error only the check job makes a version ready
    const skipped: BimModelVersionApiUpdate = { status: 'ready' };
    // @ts-expect-error only the worker's maintenance job expires a draft
    const expired: BimModelVersionApiUpdate = { status: 'expired' };
    // @ts-expect-error the manifest never changes after the insert
    const edited: BimModelVersionApiUpdate = { manifest: '{}' };
    // @ts-expect-error the API never writes a check result
    const report: BimModelVersionApiUpdate = { check_report: '{}' };
    // @ts-expect-error the worker never publishes
    const published: BimModelVersionWorkerUpdate = { status: 'published' };
    // @ts-expect-error a file row starts pending
    const born2: BimFileApiInsert = { ...file, state: 'clean' };
    // @ts-expect-error only the check job decides clean or rejected
    const cleaned: BimFileApiUpdate = { state: 'clean' };
    // @ts-expect-error the declared size never changes
    const resized: BimFileWorkerUpdate = { size_bytes: 1 };
    expect([model, retire, version, submit, claim, file, uploaded, clean]).toHaveLength(8);
    expect([backdated, kind, born, aps, skipped, expired, edited, report, published, born2, cleaned, resized]).toHaveLength(12);
  });
});
