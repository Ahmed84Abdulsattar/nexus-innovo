/**
 * The server-wide statements `pnpm db:check` accepts (Q73, server-wide.ts). An entry matches one file and the exact
 * statement: lower case, one space between words, no comments. A reviewer approves every new entry.
 */
export interface AllowedStatement {
  /** File in `db/`. */
  file: string;
  statement: string;
  reason: string;
}

const BOOTSTRAP =
  'Bootstrap: creates the role only when it is missing. The same three roles are created by db/src/admin/role-bootstrap.ts.';
const DEFAULTS =
  'Only takes rights away: no default grants on what nexus_migrator creates. It acts in the current database.';
const LOCAL_LOGIN =
  'Local login user without a password. The file refuses to run unless the database is marked APP_ENV=local.';

export const SERVER_WIDE_ALLOW_LIST: readonly AllowedStatement[] = [
  { file: 'roles.sql', statement: 'create role nexus_migrator nologin', reason: BOOTSTRAP },
  { file: 'roles.sql', statement: 'create role nexus_api nologin', reason: BOOTSTRAP },
  { file: 'roles.sql', statement: 'create role nexus_worker nologin', reason: BOOTSTRAP },
  {
    file: 'roles.sql',
    statement:
      'alter default privileges for role nexus_migrator in schema core , access , telemetry , events , integration , audit revoke select on tables from nexus_api , nexus_worker',
    reason: DEFAULTS,
  },
  {
    file: 'roles.sql',
    statement: 'alter default privileges for role nexus_migrator revoke execute on functions from public',
    reason: DEFAULTS,
  },
  { file: 'seeds/dev-login-roles.sql', statement: 'create role nexus_api_local', reason: LOCAL_LOGIN },
  { file: 'seeds/dev-login-roles.sql', statement: 'create role nexus_worker_local', reason: LOCAL_LOGIN },
  {
    file: 'seeds/dev-login-roles.sql',
    statement:
      'alter role nexus_api_local login inherit nosuperuser nocreatedb nocreaterole noreplication nobypassrls password null',
    reason: LOCAL_LOGIN,
  },
  {
    file: 'seeds/dev-login-roles.sql',
    statement:
      'alter role nexus_worker_local login inherit nosuperuser nocreatedb nocreaterole noreplication nobypassrls password null',
    reason: LOCAL_LOGIN,
  },
  { file: 'seeds/dev-login-roles.sql', statement: 'grant nexus_api to nexus_api_local', reason: LOCAL_LOGIN },
  { file: 'seeds/dev-login-roles.sql', statement: 'grant nexus_worker to nexus_worker_local', reason: LOCAL_LOGIN },
];
