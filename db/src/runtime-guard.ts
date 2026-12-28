import pg from 'pg';
import { pgConnectionOptions } from './entra-auth.js';

type AppEnv = 'local' | 'dev' | 'prod';

export class RuntimeDatabaseError extends Error {
  override readonly name = 'RuntimeDatabaseError';
}

export interface RuntimeDatabaseFacts {
  /** The login the process connected as. */
  sessionUser: string;
  superuser: boolean;
  /** Member of nexus_migrator (directly or through another role): it owns the schema and may write anything. */
  migratorMember: boolean;
  /**
   * Member of the administrator role of an Azure Flexible Server (azure_pg_admin; false where that role
   * does not exist, e.g. locally). The migrate and ops identities are; an app must never be.
   */
  serverAdminMember: boolean;
  /** Role attributes an app login must not have: CREATEROLE, CREATEDB, REPLICATION, BYPASSRLS. */
  attributes: string[];
  /** Content of public.nexus_environment, null when there is no table or no row. */
  marker: string | null;
}

/**
 * Start-up check of the API and the worker (S8-01 review L3). The app must connect as its own least-privilege
 * login, never as a superuser or a member of nexus_migrator (that would make every grant, the settings
 * trigger and the environment marker meaningless), and must be talking to a database that belongs to its
 * APP_ENV.
 *
 *  - dev and prod: a superuser, a member of nexus_migrator, a member of azure_pg_admin (the Entra and
 *    password administrators of an Azure server) and a login with CREATEROLE, CREATEDB, REPLICATION or
 *    BYPASSRLS are refused; the marker must exist and equal APP_ENV.
 *  - local: the same marker rule when a marker exists (an APP_ENV=local app must never run against a database
 *    marked dev or prod); a missing marker is fine, and an administrator login only warns, because a local
 *    `.env` may use DATABASE_URL for everything (docs/04).
 *
 * The messages never contain the connection string.
 */
export function evaluateRuntimeDatabase(
  facts: RuntimeDatabaseFacts,
  appEnv: AppEnv,
): { problems: string[]; warnings: string[] } {
  const problems: string[] = [];
  const warnings: string[] = [];
  if (facts.superuser || facts.migratorMember) {
    const text = `The database login "${facts.sessionUser}" is ${facts.superuser ? 'a superuser' : 'a member of nexus_migrator'}. The API and the worker must use their own login (a member of nexus_api or nexus_worker only).`;
    (appEnv === 'local' ? warnings : problems).push(text);
  }
  if (facts.serverAdminMember) {
    const text = `The database login "${facts.sessionUser}" is a member of ${SERVER_ADMIN_ROLE} (an administrator of the server). The API and the worker must use their own login (a member of nexus_api or nexus_worker only).`;
    (appEnv === 'local' ? warnings : problems).push(text);
  }
  // A superuser has them all and is already reported above.
  if (!facts.superuser && facts.attributes.length > 0) {
    const text = `The database login "${facts.sessionUser}" has ${facts.attributes.join(', ')}. The login of the API or the worker must have none of CREATEROLE, CREATEDB, REPLICATION and BYPASSRLS.`;
    (appEnv === 'local' ? warnings : problems).push(text);
  }
  if (facts.marker === null) {
    if (appEnv !== 'local') {
      problems.push(
        `The database has no environment marker (public.nexus_environment); run \`pnpm db:migrate\` with APP_ENV=${appEnv}.`,
      );
    }
  } else if (facts.marker !== appEnv) {
    problems.push(`The database is marked as ${facts.marker}, but APP_ENV is ${appEnv}.`);
  }
  return { problems, warnings };
}

/** The role every administrator of an Azure Database for PostgreSQL Flexible Server is a member of. */
export const SERVER_ADMIN_ROLE = 'azure_pg_admin';

export async function readRuntimeDatabaseFacts(
  client: pg.Client,
  /** Tests only: another role name, so no role called azure_pg_admin has to exist on a test server. */
  serverAdminRole: string = SERVER_ADMIN_ROLE,
): Promise<RuntimeDatabaseFacts> {
  const who = await client.query<{
    session_user: string;
    su: boolean;
    mig: boolean;
    adm: boolean;
    attrs: string[];
    t: boolean;
  }>(
    `
    SELECT session_user AS session_user,
           coalesce((SELECT rolsuper FROM pg_roles WHERE rolname = session_user), false) AS su,
           (to_regrole('nexus_migrator') IS NOT NULL AND pg_has_role(session_user, 'nexus_migrator', 'MEMBER')) AS mig,
           coalesce((SELECT pg_has_role(session_user, a.oid, 'MEMBER') FROM pg_roles a WHERE a.rolname = $1), false) AS adm,
           coalesce((SELECT array_remove(ARRAY[
                       CASE WHEN rolcreaterole THEN 'CREATEROLE' END,
                       CASE WHEN rolcreatedb THEN 'CREATEDB' END,
                       CASE WHEN rolreplication THEN 'REPLICATION' END,
                       CASE WHEN rolbypassrls THEN 'BYPASSRLS' END], NULL)
                     FROM pg_roles WHERE rolname = session_user), '{}') AS attrs,
           coalesce((SELECT relowner = to_regrole('nexus_migrator') FROM pg_class WHERE oid = to_regclass('public.nexus_environment')), false) AS t`,
    [serverAdminRole],
  );
  const row = who.rows[0];
  let marker: string | null = null;
  if (row?.t === true) {
    const m = await client.query<{ environment: string }>('SELECT environment FROM public.nexus_environment');
    marker = m.rows[0]?.environment ?? null;
  }
  return {
    sessionUser: row?.session_user ?? 'unknown',
    superuser: row?.su ?? false,
    migratorMember: row?.mig ?? false,
    serverAdminMember: row?.adm ?? false,
    attributes: row?.attrs ?? [],
    marker,
  };
}

/**
 * Connects once with the app's own URL, checks, and closes. Throws RuntimeDatabaseError on a problem.
 * It is the first connection of the process, so with DATABASE_AUTH=entra a managed identity that cannot
 * get a token stops the start-up here with a DatabaseAuthError (no token and no connection details in it).
 */
export async function assertRuntimeDatabase(options: {
  url: string;
  appEnv: AppEnv;
  warn?: (message: string) => void;
}): Promise<void> {
  const client = new pg.Client({ ...pgConnectionOptions(options.url), application_name: 'nexus-boot-check' });
  await client.connect();
  let facts: RuntimeDatabaseFacts;
  try {
    facts = await readRuntimeDatabaseFacts(client);
  } finally {
    await client.end();
  }
  const { problems, warnings } = evaluateRuntimeDatabase(facts, options.appEnv);
  for (const w of warnings) options.warn?.(w);
  if (problems.length > 0) throw new RuntimeDatabaseError(`Database check failed: ${problems.join(' ')}`);
}
