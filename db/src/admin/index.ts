// Tools for migrations, seeds and checks. Used by the db scripts and the tests, never by the api or worker at runtime.
export { adminTarget, explainAdminError, runScript } from './cli.js';
export {
  BOOTSTRAP_ADMIN_GROUP_ENV,
  bootstrapAdminGroup,
  parseBootstrapAdminGroupId,
  readBackAdminGroups,
  type BootstrapAdminOutcome,
} from './bootstrap-admin.js';
export { checkSchema, diffLines, normalizeDump, type CheckResult } from './check.js';
export { runCodegen, TYPES_FILE } from './codegen.js';
export {
  applyRoles,
  migrate,
  type MigrateDirection,
  type MigrateOptions,
  type MigrateResult,
} from './migrate.js';
export {
  ADMIN_LOGIN_SETTING,
  APP_LOGIN_SETTINGS,
  bootstrapRoles,
  entraRolesProblem,
  grantAdminOption,
  grantAppRoles,
  MIGRATOR_ROLE,
  parseAdminLogin,
  parseAppLogins,
  prepareRoles,
  revokeAdminMembership,
  type AppLogins,
} from './role-bootstrap.js';
export {
  assertMayMigrate,
  assertMayMigrateBeforeRoles,
  ENVIRONMENT_TABLE,
  markEnvironment,
  readEnvironmentMarker,
} from './environment.js';
export { DB_ROOT, MIGRATIONS_DIR, ROLES_FILE, SCHEMA_FILE, SEEDS_DIR } from './paths.js';
export { findPgTool, pgDump, postgresEnvironment } from './pg-tools.js';
export { parseAppEnv, seed, SEEDS, type AppEnv, type SeedResult } from './seed.js';
