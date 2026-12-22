/**
 * How a process signs in to PostgreSQL (docs/06 section 9, Q103 (a); docs/runbooks/database-entra-auth.md).
 *
 *   DATABASE_AUTH=password   the default: the connection string is used as it is (local, tests, CI).
 *   DATABASE_AUTH=entra      Azure: no password anywhere. The process asks Microsoft Entra for a token for
 *                            its own managed identity and sends that as the password of each new connection.
 *
 * Settings of the entra mode:
 *   - the user name is the user of the connection string (the PostgreSQL role made for the identity with
 *     pgaadauth_create_principal, e.g. id-nexus-prod-api). The string must hold no password, must use
 *     sslmode=verify-full and must point at <server>.postgres.database.azure.com, so a token is never sent
 *     to a host that is not an Azure PostgreSQL server;
 *   - DATABASE_ENTRA_CLIENT_ID, or else AZURE_CLIENT_ID: the client id of the user-assigned identity.
 *     With neither, the system-assigned identity of the app is used.
 *
 * A token is valid for about an hour and is checked by the server only when a connection is opened, so the
 * pool keeps working with connections opened earlier. The token is cached in memory, renewed five minutes
 * before it expires, and never handed out with less than a minute left. It is never logged, and no error
 * of this module contains it.
 */
import type pg from 'pg';
import { parse } from 'pg-connection-string';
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
 * The zod fields of the settings above. The API spreads them into its own environment schema; the worker
 * and the db scripts use `parseDatabaseAuth`. AZURE_CLIENT_ID is read as plain text here because other
 * Azure libraries own it: it is checked only when the entra mode really uses it.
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

/**
 * The connection string rules of the entra mode (see the top of this file). The value is never printed.
 */
export function assertEntraUrl(url: string, variable: string): void {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new DatabaseConfigError(`${variable} is not a valid URL (value not shown).`);
  }
  const problem = (text: string): never => {
    throw new DatabaseConfigError(`${variable} ${text} when DATABASE_AUTH=entra.`);
  };
  if (u.password !== '' || u.searchParams.has('password')) {
    problem('must not hold a password (the Entra token is the password)');
  }
  if (u.username === '' || u.searchParams.has('user')) {
    problem('must name the PostgreSQL role of the managed identity as its user, in the form postgresql://<role>@<server>');
  }
  if (!AZURE_POSTGRES_HOST.test(u.hostname.toLowerCase()) || u.searchParams.has('host')) {
    problem('must point at <server>.postgres.database.azure.com, so the token goes only to Azure Database for PostgreSQL');
  }
  const modes = u.searchParams.getAll('sslmode');
  if (modes.length !== 1 || modes[0] !== 'verify-full') {
    problem('must use sslmode=verify-full (the server certificate is checked before the token is sent)');
  }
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
 *  - entra mode: the parsed fields of the URL plus a `password` function that node-postgres calls for each
 *    new connection. `connectionString` itself is not passed: node-postgres lets a connection string
 *    overwrite `password`, which would silently drop the function.
 */
export function pgConnectionOptions(url: string, options: PgConnectionOptions = {}): pg.ClientConfig {
  const auth = options.auth ?? parseDatabaseAuth(process.env);
  if (auth.mode === 'password') return { connectionString: url };
  assertEntraUrl(url, 'The database URL');
  const provider = options.tokenProvider ?? sharedTokenProvider(auth.clientId);
  return { ...(parse(url) as pg.ClientConfig), password: () => provider.getToken() };
}

/** For a start-up log line: the mode, never an id or a token. */
export function describeDatabaseAuth(auth: DatabaseAuth): string {
  if (auth.mode === 'password') return 'connection string';
  return `Microsoft Entra token (${auth.clientId === undefined ? 'system-assigned' : 'user-assigned'} managed identity)`;
}
