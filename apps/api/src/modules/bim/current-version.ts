import { MODEL_DELIVERIES } from '@nexus/shared';

/**
 * The current version of a model (migration 0029, ADR 0026): its one version with the status `ready`. There is no
 * `current_version_id` column; `model_version_current_uq` keeps it to one per model.
 *
 * A version counts only when its `delivery` is a kind the contract knows (`MODEL_DELIVERIES`). Since migration
 * 0031 the column's CHECK takes `aps_viewable` only, so every row passes; the filter stays as the API's own guard
 * (Q532). A version no viewer can open would make its model a model with no current version.
 */
export const CURRENT_VERSION_STATUS = 'ready';
export const CURRENT_VERSION_DELIVERIES: string[] = [...MODEL_DELIVERIES];
