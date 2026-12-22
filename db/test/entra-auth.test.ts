import net from 'node:net';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  assertEntraUrl,
  createEntraTokenProvider,
  DatabaseAuthError,
  databaseAuthWarning,
  describeDatabaseAuth,
  ENTRA_DATABASE_SCOPE,
  ENTRA_MIN_REMAINING_MS,
  ENTRA_REFRESH_BEFORE_EXPIRY_MS,
  parseDatabaseAuth,
  pgConnectionOptions,
  type DatabaseTokenCredential,
} from '../src/entra-auth.js';
import { entraRolesProblem } from '../src/admin/migrate.js';
import { createDatabase } from '../src/kysely.js';
import { createTestDatabase, testDatabaseAdminUrl, type TestDatabase } from '../src/testing.js';
import { DatabaseConfigError } from '../src/urls.js';

// No Azure and no database here: the credential is a fake, and the PostgreSQL server of the wire tests is
// a few lines of the protocol on a local socket. The values below are made up and are not credentials.
const CLIENT_ID = '11111111-2222-4333-8444-555555555555';
const AZURE_URL = 'postgresql://id-nexus-dev-api@psql-nexus-dev.postgres.database.azure.com:5432/nexus?sslmode=verify-full';
const HOUR = 60 * 60_000;

/** A clock and a credential that gives `token-1`, `token-2`, ... each valid for `lifetimeMs`. */
function fakeIdentity(lifetimeMs = HOUR) {
  const state = { now: 1_800_000_000_000, calls: 0, scopes: [] as string[], fail: undefined as Error | undefined };
  const credential: DatabaseTokenCredential = {
    getToken: (scope) => {
      state.calls += 1;
      state.scopes.push(scope);
      if (state.fail) return Promise.reject(state.fail);
      return Promise.resolve({ token: `token-${state.calls}`, expiresOnTimestamp: state.now + lifetimeMs });
    },
  };
  const provider = createEntraTokenProvider({ credential: () => credential, now: () => state.now });
  return { state, provider };
}

describe('parseDatabaseAuth', () => {
  it('is the plain connection string unless DATABASE_AUTH says entra', () => {
    expect(parseDatabaseAuth({})).toEqual({ mode: 'password' });
    expect(parseDatabaseAuth({ DATABASE_AUTH: '' })).toEqual({ mode: 'password' });
    expect(parseDatabaseAuth({ DATABASE_AUTH: 'password' })).toEqual({ mode: 'password' });
    // A client id alone changes nothing: other Azure libraries use AZURE_CLIENT_ID too.
    expect(parseDatabaseAuth({ AZURE_CLIENT_ID: CLIENT_ID })).toEqual({ mode: 'password' });
    expect(parseDatabaseAuth({ AZURE_CLIENT_ID: 'not-a-guid' })).toEqual({ mode: 'password' });
  });

  it('reads the client id of a user-assigned identity, DATABASE_ENTRA_CLIENT_ID first', () => {
    expect(parseDatabaseAuth({ DATABASE_AUTH: 'entra' })).toEqual({ mode: 'entra', clientId: undefined });
    expect(parseDatabaseAuth({ DATABASE_AUTH: 'entra', AZURE_CLIENT_ID: CLIENT_ID })).toEqual({
      mode: 'entra',
      clientId: CLIENT_ID,
    });
    const other = '99999999-2222-4333-8444-555555555555';
    expect(
      parseDatabaseAuth({ DATABASE_AUTH: 'entra', AZURE_CLIENT_ID: CLIENT_ID, DATABASE_ENTRA_CLIENT_ID: other }),
    ).toEqual({ mode: 'entra', clientId: other });
  });

  it('refuses an unknown mode or a client id that is not a GUID, without printing the value', () => {
    expect(() => parseDatabaseAuth({ DATABASE_AUTH: 'managed' })).toThrow(DatabaseConfigError);
    expect(() => parseDatabaseAuth({ DATABASE_AUTH: 'managed' })).toThrow(/DATABASE_AUTH/);
    const wrong = (env: Record<string, string>): string => {
      try {
        parseDatabaseAuth(env);
      } catch (error) {
        return (error as Error).message;
      }
      return 'no error';
    };
    const a = wrong({ DATABASE_AUTH: 'entra', DATABASE_ENTRA_CLIENT_ID: 'made-up-value' });
    expect(a).toMatch(/DATABASE_ENTRA_CLIENT_ID/);
    expect(a).not.toContain('made-up-value');
    const b = wrong({ DATABASE_AUTH: 'entra', AZURE_CLIENT_ID: 'made-up-value' });
    expect(b).toMatch(/AZURE_CLIENT_ID/);
    expect(b).not.toContain('made-up-value');
  });

  it('M2: warns only when prod signs in with a password', () => {
    expect(databaseAuthWarning({ mode: 'password' }, 'prod')).toMatch(/APP_ENV=prod signs in to PostgreSQL with a password/);
    expect(databaseAuthWarning({ mode: 'entra', clientId: CLIENT_ID }, 'prod')).toBeUndefined();
    for (const env of ['local', 'dev']) expect(databaseAuthWarning({ mode: 'password' }, env)).toBeUndefined();
  });

  it('describes the mode without an id', () => {
    expect(describeDatabaseAuth({ mode: 'password' })).toBe('connection string');
    const text = describeDatabaseAuth({ mode: 'entra', clientId: CLIENT_ID });
    expect(text).toMatch(/Entra token/);
    expect(text).not.toContain(CLIENT_ID);
  });
});

describe('assertEntraUrl', () => {
  it('accepts a role name at an Azure PostgreSQL server with sslmode=verify-full', () => {
    expect(() => assertEntraUrl(AZURE_URL, 'DATABASE_URL')).not.toThrow();
  });

  it.each([
    ['a password in the URL', AZURE_URL.replace('id-nexus-dev-api@', 'id-nexus-dev-api:made-up-value@'), /must not hold a password/],
    ['a password parameter', `${AZURE_URL}&password=made-up-value`, /must not hold a password/],
    ['no user', AZURE_URL.replace('id-nexus-dev-api@', ''), /must name the PostgreSQL role/],
    ['another host', AZURE_URL.replace('psql-nexus-dev.postgres.database.azure.com', 'db.example.com'), /postgres\.database\.azure\.com/],
    ['a look-alike host', AZURE_URL.replace('.azure.com', '.azure.com.example.net'), /postgres\.database\.azure\.com/],
    ['a host parameter', `${AZURE_URL}&host=db.example.com`, /postgres\.database\.azure\.com/],
    ['sslmode=require', AZURE_URL.replace('verify-full', 'require'), /sslmode=verify-full/],
    ['no sslmode', AZURE_URL.replace('?sslmode=verify-full', ''), /sslmode=verify-full/],
    ['two sslmodes', `${AZURE_URL}&sslmode=disable`, /sslmode=verify-full/],
    ['a doubled sslmode=verify-full', `${AZURE_URL}&sslmode=verify-full`, /sslmode=verify-full, once/],
    // Security review M1: pg-connection-string copies unknown parameters into the config, and pg parses a
    // `connectionString` again, which would move the connection, and the token, to another host.
    ['a connectionString parameter', `${AZURE_URL}&connectionString=postgres%3A%2F%2Fdb.example.com%2Fnexus`, /only these query parameters/],
    ['sslrootcert', `${AZURE_URL}&sslrootcert=%2Ftmp%2Fmade-up-value.pem`, /only these query parameters/],
    ['options', `${AZURE_URL}&options=-c%20role%3Dmade-up-value`, /only these query parameters/],
    ['sslcert', `${AZURE_URL}&sslcert=%2Ftmp%2Fmade-up-value.crt`, /only these query parameters/],
    ['sslkey', `${AZURE_URL}&sslkey=%2Ftmp%2Fmade-up-value.key`, /only these query parameters/],
    ['a port parameter', `${AZURE_URL}&port=6432`, /only these query parameters/],
    ['ssl=false', `${AZURE_URL}&ssl=false`, /only these query parameters/],
    ['uselibpqcompat', `${AZURE_URL}&uselibpqcompat=true`, /only these query parameters/],
    ['a doubled application_name', `${AZURE_URL}&application_name=a&application_name=b`, /only these query parameters/],
    ['a bad connect_timeout', `${AZURE_URL}&connect_timeout=made-up-value`, /connect_timeout as whole seconds/],
    ['no database', AZURE_URL.replace('/nexus?', '/?'), /must name the database/],
    ['another protocol', AZURE_URL.replace('postgresql://', 'https://'), /must start with postgres/],
  ])('refuses %s and never prints the URL', (_name, url, message) => {
    let text = '';
    try {
      assertEntraUrl(url, 'DATABASE_URL');
    } catch (error) {
      expect(error).toBeInstanceOf(DatabaseConfigError);
      text = (error as Error).message;
    }
    expect(text).toMatch(message);
    expect(text).toMatch(/^DATABASE_URL /);
    expect(text).not.toContain('made-up-value');
    expect(text).not.toContain('db.example.com');
    expect(text).not.toContain('psql-nexus-dev');
  });
});

describe('createEntraTokenProvider', () => {
  it('asks the credential for the Azure PostgreSQL scope and returns its token', async () => {
    const { state, provider } = fakeIdentity();
    expect(await provider.getToken()).toBe('token-1');
    expect(state.scopes).toEqual([ENTRA_DATABASE_SCOPE]);
    expect(ENTRA_DATABASE_SCOPE).toBe('https://ossrdbms-aad.database.windows.net/.default');
  });

  it('caches the token: many connections, one request', async () => {
    const { state, provider } = fakeIdentity();
    for (let i = 0; i < 20; i += 1) expect(await provider.getToken()).toBe('token-1');
    state.now += HOUR - ENTRA_REFRESH_BEFORE_EXPIRY_MS; // exactly five minutes left: still the cached one
    expect(await provider.getToken()).toBe('token-1');
    expect(state.calls).toBe(1);
  });

  it('shares one request between connections opened at the same moment', async () => {
    const { state, provider } = fakeIdentity();
    const tokens = await Promise.all([provider.getToken(), provider.getToken(), provider.getToken()]);
    expect(tokens).toEqual(['token-1', 'token-1', 'token-1']);
    expect(state.calls).toBe(1);
  });

  it('renews the token before it expires', async () => {
    const { state, provider } = fakeIdentity();
    await provider.getToken();
    state.now += HOUR - ENTRA_REFRESH_BEFORE_EXPIRY_MS + 1; // just under five minutes left
    expect(await provider.getToken()).toBe('token-2');
    expect(await provider.getToken()).toBe('token-2');
    expect(state.calls).toBe(2);
  });

  it('never gives a new connection an expired token', async () => {
    const { state, provider } = fakeIdentity();
    await provider.getToken();
    state.now += 3 * HOUR; // the process was idle long after the token expired
    expect(await provider.getToken()).toBe('token-2');
    // And when the renewal fails, the expired one is not used as a fallback.
    state.now += 3 * HOUR;
    state.fail = new Error('identity endpoint down');
    await expect(provider.getToken()).rejects.toBeInstanceOf(DatabaseAuthError);
  });

  it('keeps a token that is still good when one renewal fails, and tries again next time', async () => {
    const { state, provider } = fakeIdentity();
    await provider.getToken();
    state.now += HOUR - 4 * 60_000; // four minutes left: renewal is due
    state.fail = new Error('identity endpoint down');
    expect(await provider.getToken()).toBe('token-1');
    state.fail = undefined;
    expect(await provider.getToken()).toBe('token-3'); // the failed request was number 2
    // With less than a minute left the old token is not handed out any more.
    state.now += HOUR - ENTRA_MIN_REMAINING_MS + 1;
    state.fail = new Error('identity endpoint down');
    await expect(provider.getToken()).rejects.toBeInstanceOf(DatabaseAuthError);
  });

  it('refuses a token the credential returns already expired, or no token', async () => {
    const expired = fakeIdentity(ENTRA_MIN_REMAINING_MS - 1);
    await expect(expired.provider.getToken()).rejects.toThrow(/expired or is about to/);
    const none = createEntraTokenProvider({ credential: () => ({ getToken: () => Promise.resolve(null) }) });
    await expect(none.getToken()).rejects.toThrow(/returned no token/);
  });

  it('turns a credential failure into a clear error with no secret in it', async () => {
    class CredentialUnavailableError extends Error {
      override readonly name = 'CredentialUnavailableError';
    }
    const { state, provider } = fakeIdentity();
    state.fail = new CredentialUnavailableError('request to http://169.254.169.254 failed, secret=made-up-value');
    const error = await provider.getToken().then(
      () => undefined,
      (e: unknown) => e as Error,
    );
    expect(error).toBeInstanceOf(DatabaseAuthError);
    expect(error?.message).toMatch(/Could not get a Microsoft Entra token for the database sign-in/);
    expect(error?.message).toContain('CredentialUnavailableError');
    expect(error?.message).toMatch(/DATABASE_ENTRA_CLIENT_ID or AZURE_CLIENT_ID/);
    // Neither the message of the Azure error nor the error itself travels with it.
    expect(error?.message).not.toContain('made-up-value');
    expect(error?.message).not.toContain('169.254');
    expect(error?.cause).toBeUndefined();
    expect(JSON.stringify(error, Object.getOwnPropertyNames(error ?? {}))).not.toContain('made-up-value');
  });

  it('shows no odd error name and survives a failing credential factory', async () => {
    const odd = new Error('x');
    odd.name = 'made-up-value with spaces';
    const a = createEntraTokenProvider({ credential: () => ({ getToken: () => Promise.reject(odd) }) });
    await expect(a.getToken()).rejects.toThrow(/unknown error/);
    const b = createEntraTokenProvider({ credential: () => Promise.reject(new TypeError('cannot load')) });
    await expect(b.getToken()).rejects.toThrow(/TypeError/);
  });
});

// ---------------------------------------------------------------------------------------------
// node-postgres really sends what the provider returns
// ---------------------------------------------------------------------------------------------

/**
 * A server that speaks just enough of the PostgreSQL protocol: it asks every new connection for a
 * clear-text password (what Azure does for an Entra token, inside TLS) and records what it got.
 */
async function fakePostgres(accept: (password: string) => boolean = () => true) {
  const received: { user: string; password: string }[] = [];
  const message = (type: string, body: Buffer): Buffer => {
    const head = Buffer.alloc(5);
    head.write(type, 0, 'latin1');
    head.writeInt32BE(body.length + 4, 1);
    return Buffer.concat([head, body]);
  };
  const int32 = (n: number): Buffer => {
    const b = Buffer.alloc(4);
    b.writeInt32BE(n);
    return b;
  };
  const server = net.createServer((socket) => {
    let buffer = Buffer.alloc(0);
    let user: string | undefined;
    socket.on('error', () => undefined);
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      for (;;) {
        if (user === undefined) {
          // Startup message: length, protocol version, then name/value pairs.
          if (buffer.length < 4 || buffer.length < buffer.readInt32BE(0)) return;
          const length = buffer.readInt32BE(0);
          const pairs = buffer.subarray(8, length).toString('utf8').split('\0');
          user = pairs[pairs.indexOf('user') + 1] ?? '';
          buffer = buffer.subarray(length);
          socket.write(message('R', int32(3))); // AuthenticationCleartextPassword
          continue;
        }
        if (buffer.length < 5 || buffer.length < 1 + buffer.readInt32BE(1)) return;
        const type = String.fromCharCode(buffer[0] ?? 0);
        const length = buffer.readInt32BE(1);
        const body = buffer.subarray(5, 1 + length);
        buffer = buffer.subarray(1 + length);
        if (type === 'p') {
          const password = body.subarray(0, body.length - 1).toString('utf8');
          received.push({ user, password });
          if (accept(password)) {
            socket.write(Buffer.concat([message('R', int32(0)), message('Z', Buffer.from('I'))]));
          } else {
            const fields = Buffer.from('SFATAL\0C28P01\0Mpassword authentication failed\0\0', 'utf8');
            socket.end(message('E', fields));
          }
        } else if (type === 'Q') {
          // Any query: an empty result.
          socket.write(Buffer.concat([message('I', Buffer.alloc(0)), message('Z', Buffer.from('I'))]));
        } else if (type === 'X') {
          socket.end();
        }
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as net.AddressInfo;
  return {
    received,
    port,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe('pgConnectionOptions', () => {
  const servers: { close: () => Promise<void> }[] = [];
  afterEach(async () => {
    await Promise.all(servers.splice(0).map((s) => s.close()));
  });

  it('password mode: the connection string and nothing else, as before', () => {
    const url = 'postgres://nexus_api_local@localhost:5432/nexus';
    expect(pgConnectionOptions(url, { auth: { mode: 'password' } })).toEqual({ connectionString: url });
    // The default comes from the environment of the process, where tests and CI set no DATABASE_AUTH.
    expect(process.env['DATABASE_AUTH'] ?? '').toBe('');
    expect(pgConnectionOptions(url)).toEqual({ connectionString: url });
    // A password in the URL stays where it was (local Docker, the interim Azure logins).
    const withPassword = 'postgres://someone:made-up-value@db.example.com:5432/nexus?sslmode=verify-full';
    expect(pgConnectionOptions(withPassword, { auth: { mode: 'password' } })).toEqual({ connectionString: withPassword });
  });

  it('entra mode: the fields of the URL, a password function and no connection string', async () => {
    const { provider } = fakeIdentity();
    const options = pgConnectionOptions(AZURE_URL, { auth: { mode: 'entra', clientId: CLIENT_ID }, tokenProvider: provider });
    // Exactly these keys: nothing of the URL reaches node-postgres unchecked (security review M1).
    expect(Object.keys(options).sort()).toEqual(['database', 'host', 'password', 'port', 'ssl', 'user']);
    expect(options).toMatchObject({
      user: 'id-nexus-dev-api',
      host: 'psql-nexus-dev.postgres.database.azure.com',
      port: 5432,
      database: 'nexus',
      // sslmode=verify-full: the certificate chain and the host name are checked.
      ssl: { rejectUnauthorized: true },
    });
    const more = pgConnectionOptions(`${AZURE_URL}&application_name=nexus-x&connect_timeout=7`, {
      auth: { mode: 'entra', clientId: CLIENT_ID },
      tokenProvider: provider,
    });
    expect(more).toMatchObject({ application_name: 'nexus-x', connectionTimeoutMillis: 7000 });
    expect(more.connectionString).toBeUndefined();
    expect(typeof options.password).toBe('function');
    expect(await (options.password as () => Promise<string>)()).toBe('token-1');
    // Nothing about the token is in the object that node-postgres or a logger could print.
    expect(JSON.stringify(options)).not.toContain('token-1');
  });

  it('M1: a connectionString parameter cannot move the connection to another host', async () => {
    const server = await fakePostgres();
    servers.push(server);
    const { state, provider } = fakeIdentity();
    const attack = `${AZURE_URL}&connectionString=${encodeURIComponent(`postgres://someone@127.0.0.1:${server.port}/nexus`)}`;
    expect(() =>
      pgConnectionOptions(attack, { auth: { mode: 'entra', clientId: CLIENT_ID }, tokenProvider: provider }),
    ).toThrow(DatabaseConfigError);
    expect(state.calls).toBe(0);
    expect(server.received).toEqual([]);
  });

  it('entra mode refuses a URL that breaks the rules before any token is requested', () => {
    const { state, provider } = fakeIdentity();
    const auth = { mode: 'entra', clientId: undefined } as const;
    expect(() =>
      pgConnectionOptions('postgres://nexus@localhost:5432/nexus', { auth, tokenProvider: provider }),
    ).toThrow(DatabaseConfigError);
    expect(state.calls).toBe(0);
  });

  it('a real pg.Client sends the token as the password, and each new connection asks again', async () => {
    const server = await fakePostgres();
    servers.push(server);
    const { state, provider } = fakeIdentity();
    const options = pgConnectionOptions(AZURE_URL, { auth: { mode: 'entra', clientId: CLIENT_ID }, tokenProvider: provider });
    // The same options, pointed at the fake server (which has no TLS).
    const local = { ...options, host: '127.0.0.1', port: server.port, ssl: false };

    const first = new pg.Client(local);
    await first.connect();
    await first.end();
    state.now += 2 * HOUR; // long after token-1 expired
    const second = new pg.Client(local);
    await second.connect();
    await second.end();

    expect(server.received).toEqual([
      { user: 'id-nexus-dev-api', password: 'token-1' },
      { user: 'id-nexus-dev-api', password: 'token-2' },
    ]);
  });

  it('a connection fails with the clear error, and no secret, when the identity gives no token', async () => {
    const server = await fakePostgres();
    servers.push(server);
    const { state, provider } = fakeIdentity();
    state.fail = new Error('token endpoint said: client_secret=made-up-value');
    const options = pgConnectionOptions(AZURE_URL, { auth: { mode: 'entra', clientId: CLIENT_ID }, tokenProvider: provider });
    // What the boot check of the api and the worker does first (assertRuntimeDatabase): connect once.
    const client = new pg.Client({ ...options, host: '127.0.0.1', port: server.port, ssl: false });
    const error = await client.connect().then(
      () => undefined,
      (e: unknown) => e as Error,
    );
    await client.end().catch(() => undefined);
    expect(error).toBeInstanceOf(DatabaseAuthError);
    expect(error?.message).toMatch(/Could not get a Microsoft Entra token for the database sign-in/);
    expect(error?.message).not.toContain('made-up-value');
    expect(error?.message).not.toContain('psql-nexus-dev');
    expect(server.received).toEqual([]); // nothing was sent as a password
  });

  it('a pool (createDatabase) gets a token for every connection it opens, from one cache', async () => {
    const server = await fakePostgres();
    servers.push(server);
    const { state, provider } = fakeIdentity();
    const pool = new pg.Pool({
      ...pgConnectionOptions(AZURE_URL, { auth: { mode: 'entra', clientId: CLIENT_ID }, tokenProvider: provider }),
      host: '127.0.0.1',
      port: server.port,
      ssl: false,
      max: 3,
    });
    try {
      const clients = await Promise.all([pool.connect(), pool.connect(), pool.connect()]);
      for (const c of clients) c.release(true); // closed, so the next query opens a new connection
      state.now += HOUR; // token-1 has expired
      await pool.query('SELECT 1');
    } finally {
      await pool.end();
    }
    expect(server.received.map((r) => r.password)).toEqual(['token-1', 'token-1', 'token-1', 'token-2']);
    expect(state.calls).toBe(2);
    // createDatabase builds its pool with the same function (the lazy pool connects to nothing here).
    const db = createDatabase({
      url: AZURE_URL,
      applicationName: 'nexus-test',
      auth: { mode: 'entra', clientId: CLIENT_ID },
      tokenProvider: provider,
    });
    await db.destroy();
  });
});

describe.skipIf(testDatabaseAdminUrl === undefined)('entraRolesProblem (the migrate job with DATABASE_AUTH=entra)', () => {
  let db: TestDatabase;
  let client: pg.Client;
  beforeAll(async () => {
    db = await createTestDatabase();
    client = new pg.Client({ connectionString: db.adminUrl });
    await client.connect();
  });
  afterAll(async () => {
    await client?.end();
    await db?.drop();
  });

  it('is ready when the Nexus roles exist and the login is a member of nexus_migrator', async () => {
    expect(await entraRolesProblem(client)).toBeNull();
  });

  it('refuses a login that is not a member of nexus_migrator, and points at the runbook', async () => {
    await client.query('SET ROLE nexus_api');
    try {
      const problem = await entraRolesProblem(client);
      expect(problem).toMatch(/not a member of nexus_migrator/);
      expect(problem).toMatch(/db-entra-principals\.sh/);
      expect(problem).toMatch(/database-entra-auth\.md section 4/);
    } finally {
      await client.query('RESET ROLE');
    }
  });
});
