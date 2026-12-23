/**
 * How a process signs in to PostgreSQL (docs/06 section 9, Q103 (a); docs/runbooks/database-entra-auth.md).
 *
 *   DATABASE_AUTH=password   the default: the connection string is used as it is (local, tests, CI).
 *   DATABASE_AUTH=entra      Azure: no password anywhere. The process asks Microsoft Entra for a token for
 *                            its own managed identity and sends that as the password of each new connection.
 *
 * Settings of the entra mode:
 *   - the user name is the user of the connection string (the PostgreSQL role made for the identity with
 *     pgaadauth_create_principal_with_oid, e.g. id-nexus-prod-api). The string must hold no password, must
 *     use sslmode=verify-full, must point at <server>.postgres.database.azure.com and may carry no other
 *     query parameter than application_name and connect_timeout, so a token is never sent to a host that
 *     is not an Azure PostgreSQL server;
 *   - DATABASE_ENTRA_CLIENT_ID, or else AZURE_CLIENT_ID: the client id of the user-assigned identity.
 *     With neither, the system-assigned identity of the app is used.
 *
 * A token is valid for about an hour and is checked by the server only when a connection is opened, so the
 * pool keeps working with connections opened earlier. The token is cached in memory, renewed five minutes
 * before it expires, and never handed out with less than a minute left. It is never logged, and no error
 * of this module contains it.
 */
import type pg from 'pg';
import { z } from 'zod';
import { DatabaseConfigError } from './urls.js';

/** The Entra scope of Azure Database for PostgreSQL (the same for every server). */
export const ENTRA_DATABASE_SCOPE = 'https://ossrdbms-aad.database.windows.net/.default';

/** A cached token is renewed once it has less than this left. */
export const ENTRA_REFRESH_BEFORE_EXPIRY_MS = 5 * 60_000;
/** A token with less than this left is never given to a new connection. */
export const ENTRA_MIN_REMAINING_MS = 60_000;

const AZURE_POSTGRES_HOST = /^[a-z0-9][a-z0-9-]*\.postgres\.database\.azure\.com$/;

export type DatabaseAuth =
  | { mode: 'password' }
  | {
      mode: 'entra';
      /** Client id of the user-assigned managed identity; undefined = the system-assigned identity. */
      clientId: string | undefined;
    };

type Env = Readonly<Record<string, string | undefined>>;

const blankToUndefined = (v: unknown): unknown => (typeof v === 'string' && v.trim() === '' ? undefined : v);

/**
 * The zod fields of the settings above. The worker and the db scripts read all three through
 * `parseDatabaseAuth`. AZURE_CLIENT_ID is plain text here because other Azure libraries own it: this module
 * checks that it is a GUID only when the entra mode really uses it (databaseAuthFromEnv).
 *
 * The API takes DATABASE_AUTH and DATABASE_ENTRA_CLIENT_ID from here and defines AZURE_CLIENT_ID itself, once,
 * as an optional GUID (apps/api/src/config/env.ts): it also signs the telemetry in with it. Both definitions
 * accept the same good values; the API only refuses a non-GUID earlier, in every mode.
 */
export const databaseAuthEnvShape = {
  DATABASE_AUTH: z.preprocess(blankToUndefined, z.enum(['password', 'entra']).default('password')),
  DATABASE_ENTRA_CLIENT_ID: z.preprocess(blankToUndefined, z.guid().optional()),
  AZURE_CLIENT_ID: z.preprocess(blankToUndefined, z.string().trim().optional()),
};

const databaseAuthEnvSchema = z.object(databaseAuthEnvShape);

export type DatabaseAuthEnv = z.infer<typeof databaseAuthEnvSchema>;

/** Turns the validated fields into the sign-in mode. Returns a problem text instead of throwing. */
export function databaseAuthFromEnv(env: DatabaseAuthEnv): DatabaseAuth | { problem: string } {
  if (env.DATABASE_AUTH === 'password') return { mode: 'password' };
  const clientId = env.DATABASE_ENTRA_CLIENT_ID ?? env.AZURE_CLIENT_ID;
  if (clientId !== undefined && !z.guid().safeParse(clientId).success) {
    return { problem: 'AZURE_CLIENT_ID: must be the client id (a GUID) of the managed identity when DATABASE_AUTH=entra' };
  }
  return { mode: 'entra', clientId: clientId?.toLowerCase() };
}

/**
 * Reads DATABASE_AUTH, DATABASE_ENTRA_CLIENT_ID and AZURE_CLIENT_ID. Unset means `password`, so nothing
 * changes for local runs, tests and CI. Throws DatabaseConfigError naming the variable, never its value.
 */
export function parseDatabaseAuth(env: Env): DatabaseAuth {
  const parsed = databaseAuthEnvSchema.safeParse(env);
  if (!parsed.success) {
    const problems = parsed.error.issues.map((i) => `${i.path.join('.') || '(env)'}: ${i.message}`);
    throw new DatabaseConfigError(problems.join('; '));
  }
  const auth = databaseAuthFromEnv(parsed.data);
  if ('problem' in auth) throw new DatabaseConfigError(auth.problem);
  return auth;
}

/** The only query parameters of the entra mode. Anything else is refused (see parseEntraUrl). */
const ENTRA_URL_PARAMETERS = ['sslmode', 'application_name', 'connect_timeout'];

interface EntraUrlFields {
  host: string;
  port: number;
  user: string;
  database: string;
  applicationName: string | undefined;
  connectTimeoutSeconds: number | undefined;
}

/**
 * The connection string rules of the entra mode (see the top of this file), and the only reading of the
 * URL that the entra mode uses. The value is never printed.
 *
 * The query string is an allow-list: exactly one sslmode=verify-full, and optionally application_name and
 * connect_timeout. Every other parameter is refused, because the node-postgres parser copies unknown
 * parameters into its config, where they can replace what was checked here: `connectionString=` would be
 * parsed again by pg and move the connection (and the token) to another host; `sslrootcert`, `sslcert`,
 * `sslkey`, `host`, `port`, `user`, `password`, `options` and others change who is trusted or who signs in.
 */
function parseEntraUrl(url: string, variable: string): EntraUrlFields {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new DatabaseConfigError(`${variable} is not a valid URL (value not shown).`);
  }
  const problem = (text: string): never => {
    throw new DatabaseConfigError(`${variable} ${text} when DATABASE_AUTH=entra.`);
  };
  if (u.protocol !== 'postgres:' && u.protocol !== 'postgresql:') {
    throw new DatabaseConfigError(`${variable} must start with postgres:// or postgresql://`);
  }
  if (u.password !== '' || u.searchParams.has('password')) {
    problem('must not hold a password (the Entra token is the password)');
  }
  if (u.username === '' || u.searchParams.has('user')) {
    problem('must name the PostgreSQL role of the managed identity as its user, in the form postgresql://<role>@<server>');
  }
  const host = u.hostname.toLowerCase();
  if (!AZURE_POSTGRES_HOST.test(host) || u.searchParams.has('host')) {
    problem('must point at <server>.postgres.database.azure.com, so the token goes only to Azure Database for PostgreSQL');
  }
  const modes = u.searchParams.getAll('sslmode');
  if (modes.length !== 1 || modes[0] !== 'verify-full') {
    problem('must use sslmode=verify-full, once (the server certificate is checked before the token is sent)');
  }
  const names = [...u.searchParams.keys()];
  const unknown = names.find((name) => !ENTRA_URL_PARAMETERS.includes(name));
  if (unknown !== undefined || new Set(names).size !== names.length) {
    // The name is not echoed: it is part of a value nobody should have to read in a log.
    problem(`may have only these query parameters, each once: ${ENTRA_URL_PARAMETERS.join(', ')}`);
  }
  let user = '';
  let database = '';
  try {
    user = decodeURIComponent(u.username);
    database = decodeURIComponent(u.pathname.replace(/^\//, ''));
  } catch {
    problem('has a user or database name that is not valid URL encoding');
  }
  if (database === '' || database.includes('/')) problem('must name the database, in the form .../<database>');
  const port = u.port === '' ? 5432 : Number(u.port);
  const timeout = u.searchParams.get('connect_timeout');
  if (timeout !== null && !/^[1-9][0-9]{0,3}$/.test(timeout)) {
    problem('must give connect_timeout as whole seconds');
  }
  return {
    host,
    port,
    user,
    database,
    applicationName: u.searchParams.get('application_name') ?? undefined,
    connectTimeoutSeconds: timeout === null ? undefined : Number(timeout),
  };
}

export function assertEntraUrl(url: string, variable: string): void {
  parseEntraUrl(url, variable);
}

// ---------------------------------------------------------------------------------------------
// Token
// ---------------------------------------------------------------------------------------------

/** The part of an @azure/identity credential this module uses (a fake one is enough in tests). */
export interface DatabaseTokenCredential {
  getToken(scope: string): Promise<{ token: string; expiresOnTimestamp: number } | null>;
}

export interface EntraTokenProvider {
  /** A token that is valid for at least ENTRA_MIN_REMAINING_MS. Throws DatabaseAuthError otherwise. */
  getToken(): Promise<string>;
}

/** A failed token request. The message names the kind of failure and never holds a token or a secret. */
export class DatabaseAuthError extends Error {
  override readonly name = 'DatabaseAuthError';
}

export interface EntraTokenProviderOptions {
  /** Created on first use, so the Azure library is loaded only by a process that needs it. */
  credential: () => DatabaseTokenCredential | Promise<DatabaseTokenCredential>;
  /** Milliseconds since 1970; a test passes its own clock. */
  now?: () => number;
}

export function createEntraTokenProvider(options: EntraTokenProviderOptions): EntraTokenProvider {
  const now = options.now ?? Date.now;
  let credential: DatabaseTokenCredential | undefined;
  let cached: { token: string; expiresAt: number } | undefined;
  let inFlight: Promise<string> | undefined;

  const remaining = (): number => (cached === undefined ? 0 : cached.expiresAt - now());

  async function fetchToken(): Promise<string> {
    try {
      credential ??= await options.credential();
      const result = await credential.getToken(ENTRA_DATABASE_SCOPE);
      if (result === null || typeof result.token !== 'string' || result.token === '') {
        throw new DatabaseAuthError(describeFailure('the credential returned no token'));
      }
      if (!(result.expiresOnTimestamp - now() >= ENTRA_MIN_REMAINING_MS)) {
        throw new DatabaseAuthError(describeFailure('the credential returned a token that has expired or is about to'));
      }
      cached = { token: result.token, expiresAt: result.expiresOnTimestamp };
      return result.token;
    } catch (error) {
      // A token that is still good for a while survives one failed renewal (a short outage of the
      // identity endpoint); the next new connection tries again.
      if (cached !== undefined && remaining() >= ENTRA_MIN_REMAINING_MS) return cached.token;
      cached = undefined;
      if (error instanceof DatabaseAuthError) throw error;
      // The original error is not attached and its message is not copied: only its class name is shown.
      throw new DatabaseAuthError(describeFailure(safeErrorName(error)));
    }
  }

  return {
    getToken(): Promise<string> {
      if (cached !== undefined && remaining() >= ENTRA_REFRESH_BEFORE_EXPIRY_MS) {
        return Promise.resolve(cached.token);
      }
      // One request at a time: connections opened together share it.
      inFlight ??= fetchToken().finally(() => {
        inFlight = undefined;
      });
      return inFlight;
    },
  };
}

function describeFailure(reason: string): string {
  return (
    // Short on purpose: the start-up log of the api cuts a line at 300 characters.
    `Could not get a Microsoft Entra token for the database sign-in (DATABASE_AUTH=entra): ${reason}. ` +
    "Check the app's managed identity and its client id (DATABASE_ENTRA_CLIENT_ID or AZURE_CLIENT_ID): " +
    'docs/runbooks/database-entra-auth.md section 9.'
  );
}

function safeErrorName(error: unknown): string {
  const name = error instanceof Error ? error.name : '';
  return /^[A-Za-z][A-Za-z0-9]{0,59}$/.test(name) ? name : 'unknown error';
}

/**
 * The managed identity of this app, and nothing else: not DefaultAzureCredential, which would also try
 * environment variables, a developer's Azure CLI sign-in and more, so the login could differ by machine.
 */
async function managedIdentityCredential(clientId: string | undefined): Promise<DatabaseTokenCredential> {
  const { ManagedIdentityCredential } = await import('@azure/identity');
  return clientId === undefined ? new ManagedIdentityCredential() : new ManagedIdentityCredential({ clientId });
}

// One provider (one token cache) per identity in a process: the pool, the LISTEN connection, the leader
// lock and the boot check share it.
const sharedProviders = new Map<string, EntraTokenProvider>();

function sharedTokenProvider(clientId: string | undefined): EntraTokenProvider {
  const key = clientId ?? '';
  let provider = sharedProviders.get(key);
  if (provider === undefined) {
    provider = createEntraTokenProvider({ credential: () => managedIdentityCredential(clientId) });
    sharedProviders.set(key, provider);
  }
  return provider;
}

// ---------------------------------------------------------------------------------------------
// node-postgres
// ---------------------------------------------------------------------------------------------

export interface PgConnectionOptions {
  /** Default: read from process.env (so every connection of a process signs in the same way). */
  auth?: DatabaseAuth | undefined;
  /** Tests only: a provider with a fake credential. */
  tokenProvider?: EntraTokenProvider | undefined;
}

/**
 * The connection part of a `pg.Client` or `pg.Pool` config. Every connection the api, the worker and the
 * migrate job open goes through this one function.
 *
 *  - password mode: `{ connectionString: url }`, exactly what the callers passed before.
 *  - entra mode: host, port, user and database taken from the URL that parseEntraUrl checked, TLS with full
 *    verification, and a `password` function that node-postgres calls for each new connection. Neither the
 *    connection string nor the output of the node-postgres URL parser is passed on: a connection string
 *    overwrites `password`, and the parser copies query parameters into the config unchecked.
 */
export function pgConnectionOptions(url: string, options: PgConnectionOptions = {}): pg.ClientConfig {
  const auth = options.auth ?? parseDatabaseAuth(process.env);
  if (auth.mode === 'password') return { connectionString: url };
  const fields = parseEntraUrl(url, 'The database URL');
  const provider = options.tokenProvider ?? sharedTokenProvider(auth.clientId);
  return {
    host: fields.host,
    port: fields.port,
    user: fields.user,
    database: fields.database,
    // sslmode=verify-full: certificate chain (system CA store) and host name are both checked.
    ssl: { rejectUnauthorized: true },
    ...(fields.applicationName !== undefined ? { application_name: fields.applicationName } : {}),
    ...(fields.connectTimeoutSeconds !== undefined
      ? { connectionTimeoutMillis: fields.connectTimeoutSeconds * 1000 }
      : {}),
    password: () => provider.getToken(),
  };
}

/** For a start-up log line: the mode, never an id or a token. */
export function describeDatabaseAuth(auth: DatabaseAuth): string {
  if (auth.mode === 'password') return 'connection string';
  return `Microsoft Entra token (${auth.clientId === undefined ? 'system-assigned' : 'user-assigned'} managed identity)`;
}

/**
 * A warning for the start-up log, or undefined. Prod is meant to sign in with Entra only (security review
 * M2); the password mode there is the emergency way back of docs/runbooks/database-entra-auth.md section 7,
 * and must be visible in the log for as long as it lasts.
 */
export function databaseAuthWarning(auth: DatabaseAuth, appEnv: string): string | undefined {
  if (appEnv !== 'prod' || auth.mode !== 'password') return undefined;
  return (
    'APP_ENV=prod signs in to PostgreSQL with a password (DATABASE_AUTH is not entra). This is only for the ' +
    'emergency way back; return to Entra sign-in and turn password logins off (docs/runbooks/database-entra-auth.md sections 6 and 7).'
  );
}
