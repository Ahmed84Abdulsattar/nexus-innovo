// The runtime surface used by apps/api and apps/worker: connection strings, the typed query
// builder and the generated table types. Migrations, seeds and checks are in ./admin (scripts only).
export {
  DATABASE_URL_VARIABLE,
  DatabaseConfigError,
  assertDirectConnection,
  describeDatabaseUrl,
  requireTlsUnlessLocal,
  resolveDatabaseUrl,
  type DatabaseRole,
  type ResolvedDatabaseUrl,
} from './urls.js';
export { isLocalHost } from './admin/guards.js';
export {
  RuntimeDatabaseError,
  assertRuntimeDatabase,
  evaluateRuntimeDatabase,
  readRuntimeDatabaseFacts,
  type RuntimeDatabaseFacts,
} from './runtime-guard.js';
export { createDatabase, type CreateDatabaseOptions, type Database } from './kysely.js';
export { loadSiteRetireBaseline } from './site-retire.js';
// The lock key shared by test-template builds and the real-API e2e set-up (apps/web/e2e-api).
export { SERVER_ROLE_LOCK } from './locks.js';
export type * from './types.js';
export type { DataIssueApiInsert, DataIssueApiUpdate } from './data-issues.js';
export type { ProjectModuleApiInsert, ProjectModuleApiUpdate } from './project-module.js';
export type {
  BimModelVersionWorkerInsert,
  BimModelVersionWorkerUpdate,
  BimModelWorkerInsert,
  BimModelWorkerUpdate,
  BuildingShapeWorkerUpdate,
  BuildingWorkerInsert,
  BuildingWorkerUpdate,
  LevelShapeWorkerUpdate,
  LevelWorkerInsert,
  LevelWorkerUpdate,
  ZoneWorkerInsert,
  ZoneWorkerUpdate,
} from './bim.js';
export type {
  BimFloorPlanWorkerInsert,
  BimFloorPlanWorkerUpdate,
  BimSourceItemWorkerInsert,
  BimSourceItemWorkerUpdate,
  BimSourceLevelWorkerInsert,
  BimSourceLevelWorkerUpdate,
  BimSourceProjectWorkerInsert,
  BimSourceProjectWorkerUpdate,
  BimSourceVersionWorkerInsert,
  BimSourceVersionWorkerUpdate,
  BimSourceViewWorkerInsert,
  BimSourceViewWorkerUpdate,
} from './bim-source.js';
