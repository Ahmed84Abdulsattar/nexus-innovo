// Shared by the laptop demo scripts (P2-24): start.mjs, stop.mjs, check.mjs, reset.mjs.
// docs/runbooks/laptop-demo.md explains them for a person who does not develop Nexus.
//
// The rules that keep a demo away from anything real live here, so one unit test file covers them
// (lib.test.mjs, `pnpm demo:test`):
//   - the database name guard: only `nexus_demo` (or `nexus_demo_<suffix>`), never `nexus` or `nexus_preview`;
//   - the environment refusals: no DATOMS, Autodesk, Entra or Azure secret, no live switch, APP_ENV local only;
//   - the demo file `.env.demo`: only the names on its allow-list, so a secret cannot hide in it;
//   - the ports: never 3000, 5173, 4010, 5432, 5671 to 5673 or 55439;
//   - the environment of each child: built from an allow-list, so nothing the scripts did not choose reaches it.
// Nothing here prints a value of an environment variable: messages name variables only.
import { spawn, spawnSync } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { connect, createServer } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';

export const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url));
/** Where the scripts keep their state file and the logs of the processes they started (git-ignored). */
export const STATE_DIR = join(REPO_ROOT, '.demo');
export const STATE_FILE = join(STATE_DIR, 'state.json');
export const LOG_DIR = join(STATE_DIR, 'logs');
/** The operator's own demo file. The scripts read no other `.env` file. */
export const DEMO_ENV_FILE = join(REPO_ROOT, '.env.demo');

// ---- The database name guard --------------------------------------------------------------------------

export const DEFAULT_DATABASE = 'nexus_demo';
/** The development database of `pnpm dev:local` and the preview database: a demo never touches either. */
export const PROTECTED_DATABASES = ['nexus', 'nexus_preview'];
/** `nexus_demo`, or `nexus_demo_` and a short suffix of lower-case letters and digits (a second demo, CI). */
const DEMO_DATABASE_PATTERN = /^nexus_demo(?:_[a-z0-9]{1,32})?$/;

/**
 * The reason a database name may not be used by the demo scripts, or undefined when it may. Every script calls
 * this before it connects to, creates, migrates, seeds or drops a database.
 */
export function databaseNameRefusal(name) {
  if (typeof name !== 'string' || name === '') return 'the demo database has no name';
  if (PROTECTED_DATABASES.includes(name.toLowerCase())) {
    return `"${name}" is the ${name.toLowerCase() === 'nexus' ? 'development' : 'preview'} database; the demo uses its own database (${DEFAULT_DATABASE}) and never touches ${PROTECTED_DATABASES.join(' or ')}`;
  }
  if (!DEMO_DATABASE_PATTERN.test(name)) {
    return `"${name}" is not a demo database name: it must be ${DEFAULT_DATABASE} or ${DEFAULT_DATABASE}_<letters and digits>`;
  }
  return undefined;
}

/** Throws with the reason when the name may not be used. */
export function assertDemoDatabase(name) {
  const reason = databaseNameRefusal(name);
  if (reason) throw new DemoRefusal([`DEMO_DB_NAME: ${reason}`]);
  return name;
}

// ---- Ports ----------------------------------------------------------------------------------------------

export const DEFAULT_PORTS = { api: 3710, web: 5710 };
/** Ports that belong to something else on a developer or demo machine. The demo never binds them. */
const RESERVED_PORTS = [
  [3000, 3000, 'the Nexus API of pnpm dev:local'],
  [4010, 4010, 'the phase 2 mock API (pnpm mock:api)'],
  [5173, 5173, 'the web dev server of pnpm dev:local'],
  [5432, 5432, 'PostgreSQL'],
  [5671, 5673, 'the web servers of the QA end-to-end runs (E2E_PORT)'],
  [55439, 55439, 'the preview environment'],
];

export function reservedPortReason(port) {
  return RESERVED_PORTS.find(([from, to]) => port >= from && port <= to)?.[2];
}

function parsePort(name, value, fallback, errors) {
  if (value === undefined || value === '') return fallback;
  if (!/^\d{1,5}$/.test(value)) {
    errors.push(`${name}: must be a port number`);
    return fallback;
  }
  const port = Number(value);
  if (port < 1024 || port > 65535) {
    errors.push(`${name}: must be between 1024 and 65535`);
    return fallback;
  }
  const reserved = reservedPortReason(port);
  if (reserved) errors.push(`${name}: ${port} is kept for ${reserved}; pick another port`);
  return port;
}

// ---- The environment refusals ---------------------------------------------------------------------------

/** Names the operator may put in `.env.demo`. Anything else in that file stops the scripts. */
export const DEMO_FILE_NAMES = [
  'DEMO_DB_NAME',
  'DEMO_PG_HOST',
  'DEMO_PG_PORT',
  'DEMO_PG_ADMIN_USER',
  'DEMO_API_PORT',
  'DEMO_WEB_PORT',
  // The referrer-restricted browser key of the map (docs/04). Not a server secret: the API serves it to every
  // signed-in browser. Without it the map says "Map key not configured" and the rest of the demo works.
  'ARCGIS_API_KEY',
];

/** Hosts the demo database may be on: this machine only (the dev sign-in needs it, docs/08 section 7). */
const LOCAL_HOSTS = ['localhost', '127.0.0.1', '::1', '[::1]'];
const DATABASE_URL_NAMES = ['DATABASE_URL', 'WORKER_DATABASE_URL', 'DATABASE_ADMIN_URL'];
/** The families of names whose secrets belong to a real service. */
const SECRET_FAMILIES = /^(NEXUS|DATABASE|ENTRA|AZURE|AUTODESK|DATOMS|ARCGIS|WEB_PUBSUB|APPLICATIONINSIGHTS|VITE)_/;
const SECRET_WORDS = /(SECRET|PASSWORD|PASSWD|PRIVATE_KEY|TOKEN|CONNECTION_STRING|CERTIFICATE|CREDENTIAL|(^|_)(API_)?KEY($|_))/;

const isSet = (value) => typeof value === 'string' && value.trim() !== '';

function hasPasswordOrRemoteHost(value) {
  try {
    const url = new URL(value);
    if (url.password !== '') return 'holds a password';
    const host = url.hostname || new URLSearchParams(url.search).get('host') || '';
    if (host !== '' && !LOCAL_HOSTS.includes(host)) return 'names a database that is not on this machine';
  } catch {
    return 'is not a database address';
  }
  return undefined;
}

/**
 * Every reason the demo must not start in this environment, as `NAME: why` lines (names only, never a value).
 * Empty when it may start. `env` is the merged environment: the process's own, then `.env.demo`.
 */
export function environmentRefusals(env) {
  const out = [];
  const appEnv = env.APP_ENV;
  if (isSet(appEnv) && appEnv.trim() !== 'local') {
    out.push('APP_ENV: the demo runs only as APP_ENV=local (unset it, or set it to local)');
  }
  if (env.NODE_ENV === 'production') out.push('NODE_ENV: the demo is never a production build');
  for (const [name, value] of Object.entries(env)) {
    if (!isSet(value)) continue;
    const upper = name.toUpperCase();
    if (upper === 'DATOMS_LIVE') {
      if (value.trim() !== 'false') {
        out.push('DATOMS_LIVE: the demo runs on DATOMS fixtures only; unset it (live DATOMS needs Ahmed\'s go, P2-25)');
      }
      continue;
    }
    if (upper === 'DATOMS_TOKEN' || upper === 'DATOMS_API_KEY') {
      out.push(`${name}: a DATOMS key is set; the demo never calls DATOMS (unset it in this terminal)`);
      continue;
    }
    if (upper.startsWith('AUTODESK_')) {
      out.push(`${name}: an Autodesk credential is set; the demo never calls Autodesk (unset it in this terminal)`);
      continue;
    }
    if (upper === 'DATABASE_AUTH' && value.trim() === 'entra') {
      out.push('DATABASE_AUTH: entra signs in to an Azure database; the demo uses the local PostgreSQL only');
      continue;
    }
    if (upper === 'APPLICATIONINSIGHTS_CONNECTION_STRING' || upper.startsWith('WEB_PUBSUB_')) {
      out.push(`${name}: points at a live Azure service; the demo sends nothing to Azure (unset it)`);
      continue;
    }
    if (DATABASE_URL_NAMES.includes(upper)) {
      const why = hasPasswordOrRemoteHost(value);
      if (why) out.push(`${name}: ${why}; the demo makes its own local addresses (unset it in this terminal)`);
      continue;
    }
    if (upper === 'ARCGIS_API_KEY') continue;
    if (SECRET_FAMILIES.test(upper) && SECRET_WORDS.test(upper)) {
      out.push(`${name}: looks like a secret of a real service; the demo needs none (unset it in this terminal)`);
    }
  }
  return out;
}

/** Thrown when the demo must not go on. `lines` name variables and reasons, never values. */
export class DemoRefusal extends Error {
  constructor(lines) {
    super(lines.join('\n'));
    this.lines = lines;
  }
}

/**
 * Reads `.env.demo` text. Only the names of DEMO_FILE_NAMES are accepted; any other name is a refusal, so the
 * file can never carry a DATOMS, Autodesk or Entra secret into the demo.
 */
export function parseDemoFile(text) {
  const values = parseEnv(text);
  const refused = Object.keys(values)
    .filter((name) => !DEMO_FILE_NAMES.includes(name))
    .map((name) => `${name} (in .env.demo): not a demo setting; .env.demo takes only ${DEMO_FILE_NAMES.join(', ')}`);
  return { values, refused };
}

/**
 * The demo's settings from the process environment and `.env.demo` (the process wins). Throws a DemoRefusal with
 * every reason at once when the demo must not run.
 */
export function loadDemoConfig({ env = process.env, demoFileText } = {}) {
  const fileText = demoFileText ?? (existsSync(DEMO_ENV_FILE) ? readFileSync(DEMO_ENV_FILE, 'utf8') : '');
  const { values: file, refused } = parseDemoFile(fileText);
  const merged = { ...file };
  for (const [name, value] of Object.entries(env)) if (value !== undefined) merged[name] = value;
  const errors = [...refused, ...environmentRefusals(merged)];

  const database = merged.DEMO_DB_NAME?.trim() || DEFAULT_DATABASE;
  const dbReason = databaseNameRefusal(database);
  if (dbReason) errors.push(`DEMO_DB_NAME: ${dbReason}`);
  const pgHost = merged.DEMO_PG_HOST?.trim() || 'localhost';
  if (!LOCAL_HOSTS.includes(pgHost)) {
    errors.push('DEMO_PG_HOST: the demo database must be on this machine (localhost)');
  }
  const pgPort = parsePortAllowingPostgres(merged.DEMO_PG_PORT, errors);
  const pgAdminUser = merged.DEMO_PG_ADMIN_USER?.trim() || 'nexus';
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(pgAdminUser)) {
    errors.push('DEMO_PG_ADMIN_USER: a PostgreSQL login name (lower-case letters, digits and _)');
  }
  const api = parsePort('DEMO_API_PORT', merged.DEMO_API_PORT, DEFAULT_PORTS.api, errors);
  const web = parsePort('DEMO_WEB_PORT', merged.DEMO_WEB_PORT, DEFAULT_PORTS.web, errors);
  if (api === web) errors.push('DEMO_WEB_PORT: must differ from DEMO_API_PORT');
  if (errors.length > 0) throw new DemoRefusal(errors);
  return {
    database,
    pg: { host: pgHost, port: pgPort, adminUser: pgAdminUser },
    ports: { api, web },
    arcgisApiKey: isSet(merged.ARCGIS_API_KEY) ? merged.ARCGIS_API_KEY.trim() : undefined,
  };
}

function parsePortAllowingPostgres(value, errors) {
  if (value === undefined || value === '') return 5432;
  if (!/^\d{1,5}$/.test(value) || Number(value) < 1 || Number(value) > 65535) {
    errors.push('DEMO_PG_PORT: must be a port number');
    return 5432;
  }
  return Number(value);
}

// ---- Addresses ------------------------------------------------------------------------------------------

/**
 * A database address with NO password: the local PostgreSQL trusts loopback connections (docker-compose.yml,
 * scripts/pg-local.ps1). The name is checked by the guard every time an address is made.
 */
export function databaseUrl(config, login, database = config.database) {
  if (database !== 'postgres') assertDemoDatabase(database);
  const host = config.pg.host.includes(':') && !config.pg.host.startsWith('[') ? `[${config.pg.host}]` : config.pg.host;
  return `postgres://${login}@${host}:${config.pg.port}/${database}`;
}

/** The three logins of docs/04: the migrator's administrator, and the passwordless local app logins. */
export function demoUrls(config) {
  return {
    admin: databaseUrl(config, config.pg.adminUser),
    maintenance: databaseUrl(config, config.pg.adminUser, 'postgres'),
    api: databaseUrl(config, 'nexus_api_local'),
    worker: databaseUrl(config, 'nexus_worker_local'),
  };
}

export const apiOrigin = (config) => `http://localhost:${config.ports.api}`;
export const webOrigin = (config) => `http://localhost:${config.ports.web}`;

// ---- The environment of each child ----------------------------------------------------------------------

/**
 * The only names a child gets from the operator's environment: what the operating system, Node and pnpm need to
 * run. Everything else a child gets is set below by the scripts. So a value in the operator's terminal (a token,
 * a key, another database) never reaches the API, the worker or the web app.
 */
const PASS_THROUGH = new Set(
  [
    'PATH',
    'PATHEXT',
    'SYSTEMROOT',
    'SYSTEMDRIVE',
    'WINDIR',
    'COMSPEC',
    'TEMP',
    'TMP',
    'TMPDIR',
    'HOME',
    'USERPROFILE',
    'HOMEDRIVE',
    'HOMEPATH',
    'APPDATA',
    'LOCALAPPDATA',
    'PROGRAMDATA',
    'PROGRAMFILES',
    'PROGRAMFILES(X86)',
    'COMMONPROGRAMFILES',
    'NUMBER_OF_PROCESSORS',
    'PROCESSOR_ARCHITECTURE',
    'OS',
    'LANG',
    'LC_ALL',
    'TERM',
    'SHELL',
    'USER',
    'USERNAME',
    'LOGNAME',
    'XDG_CACHE_HOME',
    'XDG_CONFIG_HOME',
    'XDG_DATA_HOME',
    'PNPM_HOME',
    'COREPACK_HOME',
    'NVM_DIR',
    'NVM_HOME',
    'NVM_SYMLINK',
  ].map((n) => n.toUpperCase()),
);

export function baseEnv(env = process.env) {
  const out = {};
  for (const [name, value] of Object.entries(env)) {
    if (value !== undefined && PASS_THROUGH.has(name.toUpperCase())) out[name] = value;
  }
  return out;
}

/**
 * Names the web dev server would otherwise read from the repository's `.env` file: Vite reads the `VITE_` names of
 * the repo-root `.env` itself (apps/web/vite.config.ts `envDir`). A name that is already in the environment, even
 * empty, is never overridden by a `.env` file, so these are set to "". They are the public names the web app's own
 * guard allows (apps/web/plugins/envGuards.ts `ALLOWED_VITE_VARS`, and the removed map key it ignores in dev); it
 * refuses every other `VITE_` name, so nothing else can come through.
 */
const WEB_BLOCKED = [
  'VITE_DEV_ARCGIS_API_KEY',
  'VITE_ENTRA_TENANT_ID',
  'VITE_ENTRA_WEB_CLIENT_ID',
  'VITE_ENTRA_API_SCOPE',
];

/** The environment of each step and process of the demo. Pure: tested by lib.test.mjs. */
export function childEnvs(config, env = process.env) {
  const base = baseEnv(env);
  const urls = demoUrls(config);
  const local = { ...base, APP_ENV: 'local', NODE_ENV: 'development', LOG_LEVEL: 'info' };
  return {
    // `pnpm exec turbo run build` of the packages the apps import.
    build: { ...base },
    // `db:migrate` and `db:seed` (db/scripts), as the local administrator.
    db: { ...local, DATABASE_ADMIN_URL: urls.admin },
    // The synthetic phase 2 content, through the worker's own steps, as the worker's login.
    seed: { ...local, WORKER_DATABASE_URL: urls.worker },
    api: {
      ...local,
      AUTH_MODE: 'dev',
      DATABASE_URL: urls.api,
      PORT: String(config.ports.api),
      CORS_ALLOWED_ORIGINS: webOrigin(config),
      LIVE_MODE: 'poll',
      ...(config.arcgisApiKey ? { ARCGIS_API_KEY: config.arcgisApiKey } : {}),
    },
    worker: {
      ...local,
      WORKER_DATABASE_URL: urls.worker,
      // docs/04: fixtures, never live. ADR 0005: a local worker uses at most a tenth of the shared quota.
      DATOMS_LIVE: 'false',
      DATOMS_MAX_SHARE_CEILING: '0.1',
      LIVE_MODE: 'poll',
    },
    web: {
      ...base,
      VITE_AUTH_MODE: 'dev',
      VITE_USE_MOCKS: 'false',
      VITE_API_BASE_URL: apiOrigin(config),
      ...Object.fromEntries(WEB_BLOCKED.map((name) => [name, ''])),
    },
  };
}

// ---- The processes --------------------------------------------------------------------------------------

/** The three processes the demo starts. `title` marks each one (`node --title`), so stop finds only its own. */
export function processSpecs(config, runId) {
  const node = (dir, title, args) => ({
    cwd: join(REPO_ROOT, dir),
    command: process.execPath,
    args: [`--title=${title}`, ...args],
    title,
  });
  const swc = ['--import', '@swc-node/register/esm-register'];
  return [
    { name: 'api', port: config.ports.api, ...node('apps/api', `nexus-demo-${runId}-api`, [...swc, 'src/main.ts']) },
    { name: 'worker', port: undefined, ...node('apps/worker', `nexus-demo-${runId}-worker`, [...swc, 'src/main.ts']) },
    {
      name: 'web',
      port: config.ports.web,
      ...node('apps/web', `nexus-demo-${runId}-web`, [
        'node_modules/vite/bin/vite.js',
        '--port',
        String(config.ports.web),
        '--strictPort',
      ]),
    },
  ];
}

/** Starts one process detached from this script, its output in its own log file. Returns its pid. */
export function startDetached(spec, env) {
  mkdirSync(LOG_DIR, { recursive: true });
  const logFile = join(LOG_DIR, `${spec.name}.log`);
  const fd = openSync(logFile, 'w');
  try {
    const child = spawn(spec.command, spec.args, {
      cwd: spec.cwd,
      env,
      detached: true,
      windowsHide: true,
      stdio: ['ignore', fd, fd],
    });
    child.unref();
    return { pid: child.pid, logFile };
  } finally {
    closeSync(fd);
  }
}

/** Runs one step to its end, output shown. Throws on a non-zero exit. */
export function runStep(label, command, args, { cwd = REPO_ROOT, env, shell = false } = {}) {
  console.log(`\n[demo] ${label}`);
  const result = spawnSync(command, args, { cwd, env, stdio: 'inherit', shell, windowsHide: true });
  if (result.status !== 0) {
    throw new Error(`"${label}" failed (exit ${result.status ?? result.signal}).`);
  }
}

/** A pnpm command (pnpm is a .cmd on Windows, so it needs a shell there; the arguments are fixed strings). */
export function runPnpm(label, args, options) {
  const quoted = args.map((a) => (/[\s^&|<>"]/.test(a) ? `"${a}"` : a)).join(' ');
  runStep(label, `pnpm ${quoted}`, [], { ...options, shell: true });
}

/** A TypeScript entry point of the repository, run with the loader the apps use in development. */
export function runTypeScript(label, dir, file, env) {
  runStep(label, process.execPath, ['--import', '@swc-node/register/esm-register', file], {
    cwd: join(REPO_ROOT, dir),
    env,
  });
}

/** True while a process with this pid exists. */
export function isAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

/** The command line of a process, to see that it is still the one the demo started (a pid can be reused). */
export function commandLineOf(pid) {
  if (process.platform === 'win32') {
    const result = spawnSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `(Get-CimInstance Win32_Process -Filter "ProcessId=${Number(pid)}").CommandLine`,
      ],
      { encoding: 'utf8', windowsHide: true },
    );
    return result.status === 0 ? result.stdout.trim() : '';
  }
  const result = spawnSync('ps', ['-p', String(Number(pid)), '-o', 'args='], { encoding: 'utf8' });
  return result.status === 0 ? result.stdout.trim() : '';
}

/** True when the pid is alive and still carries the title the demo gave it. */
export function isOurProcess(entry) {
  if (!isAlive(entry.pid)) return false;
  return commandLineOf(entry.pid).includes(entry.title);
}

/** Stops one process the demo started, and its children. */
export async function stopProcess(entry) {
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/pid', String(entry.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
  } else {
    // Detached: the process leads its own group, so the group signal reaches what it started (Vite, esbuild).
    try {
      process.kill(-entry.pid, 'SIGTERM');
    } catch {
      /* already gone */
    }
    for (let i = 0; i < 40 && isAlive(entry.pid); i += 1) await sleep(250);
    try {
      process.kill(-entry.pid, 'SIGKILL');
    } catch {
      /* stopped */
    }
  }
  for (let i = 0; i < 40 && isAlive(entry.pid); i += 1) await sleep(250);
  return !isAlive(entry.pid);
}

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---- The state file -------------------------------------------------------------------------------------

export function readState() {
  if (!existsSync(STATE_FILE)) return undefined;
  try {
    return JSON.parse(readFileSync(STATE_FILE, 'utf8'));
  } catch {
    return undefined;
  }
}

/** The state holds pids, titles, ports and file paths: no address with a login, no key, no token. */
export function writeState(state) {
  mkdirSync(STATE_DIR, { recursive: true });
  writeFileSync(STATE_FILE, `${JSON.stringify(state, null, 2)}\n`);
}

export function clearState() {
  rmSync(STATE_FILE, { force: true });
}

/** The processes of the state file that still run, as the demo started them. */
export function runningProcesses(state = readState()) {
  return (state?.processes ?? []).filter((entry) => isOurProcess(entry));
}

// ---- Network --------------------------------------------------------------------------------------------

/** True when something already listens on the port on this machine (IPv4 or IPv6 loopback). */
export async function portInUse(port) {
  for (const host of ['127.0.0.1', '::1']) {
    const used = await new Promise((resolve) => {
      const socket = connect({ host, port });
      socket.once('connect', () => (socket.destroy(), resolve(true)));
      socket.once('error', () => resolve(false));
      socket.setTimeout(1000, () => (socket.destroy(), resolve(false)));
    });
    if (used) return true;
  }
  // A listener that refuses connections still holds the port: try to take it.
  return new Promise((resolve) => {
    const probe = createServer();
    probe.once('error', () => resolve(true));
    probe.listen({ port, host: '127.0.0.1', exclusive: true }, () => probe.close(() => resolve(false)));
  });
}

/** True when the PostgreSQL port answers. */
export function postgresAnswers(config) {
  return new Promise((resolve) => {
    const socket = connect({ host: config.pg.host.replace(/^\[|\]$/g, ''), port: config.pg.port });
    socket.once('connect', () => (socket.destroy(), resolve(true)));
    socket.once('error', () => resolve(false));
    socket.setTimeout(2000, () => (socket.destroy(), resolve(false)));
  });
}

// ---- The database ---------------------------------------------------------------------------------------

/** node-postgres, from the db package (the repository root has no dependency of its own on it). */
export function loadPg() {
  const require = createRequire(join(REPO_ROOT, 'db', 'package.json'));
  return require('pg');
}

async function withMaintenance(config, fn) {
  const pg = loadPg();
  const client = new pg.Client({ connectionString: demoUrls(config).maintenance });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

/** Quotes a name that the guard has already accepted (lower-case letters, digits and _ only). */
const quoted = (name) => `"${assertDemoDatabase(name)}"`;

export function databaseExists(config) {
  return withMaintenance(config, async (c) => {
    const r = await c.query('SELECT 1 FROM pg_database WHERE datname = $1', [assertDemoDatabase(config.database)]);
    return r.rowCount === 1;
  });
}

/** Creates the demo database when it does not exist. Returns true when it was created. */
export async function ensureDatabase(config) {
  if (await databaseExists(config)) return false;
  await withMaintenance(config, (c) => c.query(`CREATE DATABASE ${quoted(config.database)}`));
  return true;
}

/** Drops the demo database, and only it: the name passes the guard first. */
export function dropDatabase(config) {
  return withMaintenance(config, (c) => c.query(`DROP DATABASE IF EXISTS ${quoted(config.database)} WITH (FORCE)`));
}

/** Migrates and seeds the demo database, then loads the synthetic phase 2 content (once). */
export function prepareDatabase(config, envs) {
  runTypeScript(`migrate ${config.database}`, 'db', 'scripts/migrate.ts', envs.db);
  runTypeScript(`seed ${config.database} (local roles, logins, sample projects)`, 'db', 'scripts/seed.ts', envs.db);
  runTypeScript(
    'synthetic phase 2 content through the worker steps (once)',
    'apps/worker',
    'test/demo/seed-demo.ts',
    envs.seed,
  );
}

/** Builds the workspace packages the three apps import (as pnpm dev:local does). */
export function buildPackages(envs) {
  runPnpm(
    'build workspace packages',
    ['exec', 'turbo', 'run', 'build', '--filter=@nexus/api^...', '--filter=@nexus/worker^...', '--filter=@nexus/web^...'],
    { env: envs.build },
  );
}

/** Prints the refusal lines and exits. */
export function exitWithRefusal(error, script) {
  if (error instanceof DemoRefusal) {
    console.error(`[demo:${script}] Refused:`);
    for (const line of error.lines) console.error(`  - ${line}`);
    console.error('  See docs/runbooks/laptop-demo.md, "Troubleshooting".');
    process.exit(2);
  }
  console.error(`[demo:${script}] ${error instanceof Error ? error.message : 'failed'}`);
  process.exit(1);
}
