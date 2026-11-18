export const PACKAGE_NAME = '@nexus/connectors-datoms';
export * from './connector.js';
export * from './factory.js';
// The budget window the usage-log retention must cover; the worker may not import datoms-client itself.
export { BUDGET_RESTORE_DAYS } from '@nexus/datoms-client';
// Types the worker needs to persist usage; it may not import datoms-client itself.
export type {
  ApiCallRecord,
  BudgetStore,
  LearnedPageSize,
  PageSizeStore,
} from '@nexus/datoms-client';
