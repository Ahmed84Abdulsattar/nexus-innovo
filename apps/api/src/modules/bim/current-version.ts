import { MODEL_DELIVERIES } from '@nexus/shared';

/**
 * The current version of a model (migration 0029, ADR 0026): its one version with the status `ready`. There is no
 * `current_version_id` column; `model_version_current_uq` keeps it to one per model.
 *
 * A version counts only when its `delivery` is a kind the contract knows (`MODEL_DELIVERIES`). The column still
 * accepts the kinds `blob_glb` and `none` that ADR 0026 dropped, until the Autodesk migration replaces its CHECK
 * (Q532). No viewer can open such a version, so its model is treated as a model with no current version.
 */
export const CURRENT_VERSION_STATUS = 'ready';
export const CURRENT_VERSION_DELIVERIES: string[] = [...MODEL_DELIVERIES];
