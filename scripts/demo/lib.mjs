// Shared by the laptop demo scripts (P2-24): start.mjs, stop.mjs, check.mjs, reset.mjs.
// docs/runbooks/laptop-demo.md explains them for a person who does not develop Nexus.
//
// The rules that keep a demo away from anything real live here, so one unit test file covers them
// (lib.test.mjs, `pnpm demo:test`):
//   - the database name guard: only `nexus_demo` (or `nexus_demo_<suffix>`), never `nexus` or `nexus_preview`;
//   - the environment refusals: no DATOMS, Autodesk, Entra or Azure secret, no live switch, APP_ENV local only;
//   - the demo file `.env.demo`: only the names on its allow-list, so a secret cannot hide in it;
//   - the ports: never 3000, 3300, 4010, 5173, 5273, 5432, 5671 to 5673 or 55439;
//   - the processes: stop and start act only on a pid whose command line still carries the title start gave it,
//     and a pid whose command line cannot be read is "unknown", never taken for ours or for another program's;
//   - the state file and the lock: a state file is accepted only in the shape start writes, and start and reset
//     hold .demo/lock, so two of them never run at once;
//   - the environment of each child: built from an allow-list, so nothing the scripts did not choose reaches it.
// Nothing here prints a value of an environment variable: messages name variables only.
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  closeSync,
  existsSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { connect, createServer } from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';

export const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url));
/** Where the scripts keep their state file and the logs of the processes they started (git-ignored). */
export const STATE_DIR = join(REPO_ROOT, '.demo');
export const STATE_FILE = join(STATE_DIR, 'state.json');
export const LOG_DIR = join(STATE_DIR, 'logs');
/** Held by demo:start and demo:reset while they run (acquireLock). */
export const LOCK_FILE = join(STATE_DIR, 'lock');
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
  [3300, 3300, 'the API of the QA end-to-end runs against a real API (E2E_API_PORT)'],
  [4010, 4010, 'the phase 2 mock API (pnpm mock:api)'],
  [5173, 5173, 'the web dev server of pnpm dev:local'],
  [5273, 5273, 'the web server of the QA end-to-end runs against a real API (E2E_PORT)'],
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

/** True for a host of this machine: a loopback name (any case) or a Unix socket folder (`/tmp`). */
const isLocalHost = (host) => host.startsWith('/') || LOCAL_HOSTS.includes(host.toLowerCase());

/**
 * Why a database address in the environment may not stay set during a demo, or undefined when it may. Only a
 * `postgres://` address without a password, whose hosts (the address's own and any `?host=`) are all on this
 * machine, may stay. A libpq `key=value` string is not read at all: it is refused as "not a database address", and so
 * is an address with a broken %-escape. An address with `hostaddr` or `service` is refused too.
 */
export function hasPasswordOrRemoteHost(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    return 'is not a database address';
  }
  if (!/^postgres(ql)?:$/.test(url.protocol)) return 'is not a database address';
  const keys = [...url.searchParams.keys()].map((k) => k.toLowerCase());
  if (url.password !== '' || keys.includes('password')) return 'holds a password';
  // `hostaddr` connects to an IP address whatever the host says, and `service` takes the address from a
  // pg_service.conf file: neither can be checked here, so neither may stay set.
  if (keys.includes('hostaddr')) return 'names a database by hostaddr, which the demo cannot check';
  if (keys.includes('service')) return 'names a database by service, which the demo cannot check';
  let hosts;
  try {
    hosts = [url.hostname, ...url.searchParams.getAll('host').flatMap((h) => h.split(','))]
      .map((h) => decodeURIComponent(h).trim())
      .filter((h) => h !== '');
  } catch {
    // A broken %-escape (URIError): not an address the demo can read.
    return 'is not a database address';
  }
  if (hosts.some((h) => !isLocalHost(h))) return 'names a database that is not on this machine';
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
  const pgHost = merged.DEMO_PG_HOST?.trim().toLowerCase() || 'localhost';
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
export function startDetached(spec, env, { logDir = LOG_DIR } = {}) {
  mkdirSync(logDir, { recursive: true });
  const logFile = join(logDir, `${spec.name}.log`);
  const fd = openSync(logFile, 'w');
  try {
    const child = spawn(spec.command, spec.args, {
      cwd: spec.cwd,
      env,
      // Its own process group on POSIX, so stop can signal the group (and only it); a new console group on Windows.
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

/** A pnpm command (pnpm is a .cmd on Windows, so it needs a shell there, cmd.exe; the arguments are fixed strings). */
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

/** How long one look at the process table may take before the answer counts as unknown. */
const PROCESS_QUERY_TIMEOUT_MS = 10_000;

/** Runs PowerShell without a profile, for the Win32_Process queries (Windows only). */
function powershell(script, run) {
  return run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: PROCESS_QUERY_TIMEOUT_MS,
  });
}

/** The output of a finished query, or null when it failed, timed out or was killed. */
const outputOf = (result) =>
  !result || result.error || result.signal || result.status !== 0 ? null : String(result.stdout ?? '').trim();

/**
 * The command line of a process, to see that it is still the one the demo started (a pid can be reused), or null
 * when it could not be read (the query failed, timed out or could not start). An empty string means the system
 * answered and the pid has no command line this user may read: not a process the demo started.
 * `run` and `platform` are for the tests.
 */
export function commandLineOf(pid, { run = spawnSync, platform = process.platform } = {}) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  if (platform === 'win32') {
    return outputOf(powershell(`(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`, run));
  }
  return outputOf(
    run('ps', ['-p', String(pid), '-o', 'args='], { encoding: 'utf8', timeout: PROCESS_QUERY_TIMEOUT_MS }),
  );
}

/**
 * What a recorded process is now:
 *   - 'gone': no process has the pid;
 *   - 'ours': the pid's command line carries the title demo:start gave it;
 *   - 'other': the pid belongs to another program (its command line does not carry the title);
 *   - 'unknown': the pid is alive but its command line could not be read. Never stopped, never forgotten.
 * `deps` is for the tests.
 */
export function processOwnership(entry, { alive = isAlive, readCommandLine = commandLineOf } = {}) {
  if (!alive(entry.pid)) return 'gone';
  const line = readCommandLine(entry.pid);
  if (line === null) return alive(entry.pid) ? 'unknown' : 'gone';
  return line.includes(entry.title) ? 'ours' : 'other';
}

/** True when the pid is alive and still carries the title the demo gave it. */
export function isOurProcess(entry, deps) {
  return processOwnership(entry, deps) === 'ours';
}

/**
 * The child processes of a Windows process, and theirs, oldest first: from one Win32_Process snapshot, by
 * ParentProcessId, keeping a child only when it was created no earlier than its parent (a child pid whose parent
 * pid was reused would be older than the parent). Null when the snapshot could not be read.
 */
export function windowsDescendants(pid, { run = spawnSync } = {}) {
  const script = [
    '$all = @(Get-CimInstance Win32_Process | Select-Object ProcessId, ParentProcessId, CreationDate)',
    `$root = $all | Where-Object { $_.ProcessId -eq ${pid} } | Select-Object -First 1`,
    'if ($null -eq $root) { exit 0 }',
    '$queue = New-Object System.Collections.Queue',
    '$queue.Enqueue($root)',
    'while ($queue.Count -gt 0) {',
    '  $parent = $queue.Dequeue()',
    '  foreach ($child in $all) {',
    '    if ($child.ParentProcessId -eq $parent.ProcessId -and $child.ProcessId -ne $parent.ProcessId -and',
    '        $child.CreationDate -ge $parent.CreationDate) {',
    '      $child.ProcessId',
    '      $queue.Enqueue($child)',
    '    }',
    '  }',
    '}',
  ].join('\n');
  const out = outputOf(powershell(script, run));
  if (out === null) return null;
  return out
    .split(/\r?\n/)
    .map((line) => Number(line.trim()))
    .filter((n) => Number.isInteger(n) && n > 0 && n !== pid);
}

/**
 * Stops one process the demo started, and its children. Call it only for a process that processOwnership says is
 * 'ours'. Returns `{ stopped, survivors }`: `stopped` is true when the process is gone afterwards, `survivors` the
 * pids of listed child processes that still run after the wait (Windows; empty elsewhere).
 *   - Windows: the children are listed first (windowsDescendants), then the process and each child are stopped by
 *     their own pid (`taskkill /pid N /F`, never `/T`, which would follow parent pids the system has reused), and
 *     the wait (up to 10 s) is for the process and every listed child.
 *   - POSIX: start made the process the leader of its own group (detached), and a group id is not reused while any
 *     member lives, so the group signal reaches what it started (Vite, esbuild) and nothing else.
 * `run` and `alive` are for the tests.
 */
export async function stopProcess(entry, { run = spawnSync, alive = isAlive, platform = process.platform } = {}) {
  let children = [];
  if (platform === 'win32') {
    const listed = windowsDescendants(entry.pid, { run });
    if (listed === null) {
      console.warn(`[demo] could not list the child processes of pid ${entry.pid}; stopping it alone`);
    }
    children = listed ?? [];
    for (const pid of [entry.pid, ...children]) {
      run('taskkill', ['/pid', String(pid), '/F'], { stdio: 'ignore', windowsHide: true, timeout: PROCESS_QUERY_TIMEOUT_MS });
    }
  } else {
    try {
      process.kill(-entry.pid, 'SIGTERM');
    } catch {
      /* already gone */
    }
    for (let i = 0; i < 40 && alive(entry.pid); i += 1) await sleep(250);
    try {
      process.kill(-entry.pid, 'SIGKILL');
    } catch {
      /* stopped */
    }
  }
  const waitFor = [entry.pid, ...children];
  for (let i = 0; i < 40 && waitFor.some((pid) => alive(pid)); i += 1) await sleep(250);
  return { stopped: !alive(entry.pid), survivors: children.filter((pid) => alive(pid)) };
}

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** A number of seconds from the environment, or the fallback when it is unset, not a finite number or not above 0. */
export function secondsFromEnv(value, fallback) {
  const seconds = typeof value === 'string' && value.trim() !== '' ? Number(value) : Number.NaN;
  return Number.isFinite(seconds) && seconds > 0 ? seconds : fallback;
}

/**
 * Sorts the processes of a state file by what they are now (processOwnership). Start and reset refuse while any is
 * 'ours' or 'unknown'; stop stops the 'ours' ones and keeps the state file while any is 'unknown'.
 */
export function classifyProcesses(state, deps) {
  const out = { ours: [], other: [], unknown: [], gone: [] };
  for (const entry of state?.processes ?? []) out[processOwnership(entry, deps)].push(entry);
  return out;
}

/** Throws when a recorded process still runs, or may still run (its pid is alive but could not be checked). */
export function assertNothingRecordedRuns(state, deps) {
  const { ours, unknown } = classifyProcesses(state, deps);
  const lines = [
    ...ours.map((e) => `${e.name} (pid ${e.pid}): the demo is already running; run pnpm demo:stop first`),
    ...unknown.map(
      (e) =>
        `${e.name}: could not verify pid ${e.pid} (it is alive, but its command line could not be read); ` +
        'run pnpm demo:stop, and see the runbook, "Troubleshooting"',
    ),
  ];
  if (lines.length > 0) throw new DemoRefusal(lines);
}

/**
 * Stops what a state file recorded (last started first), as demo:stop does. Returns the lines to print, the exit
 * code and whether the state file must be kept: it is kept when a process did not stop or could not be verified,
 * so a later demo:stop can still find it. `deps` is for the tests.
 */
export async function stopRecorded(state, { ownership = processOwnership, stop = stopProcess } = {}) {
  const lines = [];
  let keep = false;
  // A child that outlived its stopped parent: exit 1, but the state file goes (the parent is gone, so a later stop
  // could not find the child through it; the message names its pid).
  let failed = false;
  for (const entry of [...(state?.processes ?? [])].reverse()) {
    const now = ownership(entry);
    if (now === 'gone') {
      lines.push(`${entry.name}: already stopped.`);
    } else if (now === 'other') {
      lines.push(`${entry.name}: pid ${entry.pid} now belongs to another program; left alone.`);
    } else if (now === 'unknown') {
      keep = true;
      lines.push(
        `${entry.name}: could not verify pid ${entry.pid}; left alone, and .demo/state.json is kept. ` +
          'See the runbook, "Troubleshooting".',
      );
    } else {
      const result = await stop(entry);
      // A stop function of a test may answer a plain true or false.
      const { stopped, survivors = [] } = typeof result === 'boolean' ? { stopped: result } : result;
      if (stopped && survivors.length === 0) {
        lines.push(`${entry.name}: stopped (pid ${entry.pid}).`);
        continue;
      }
      if (stopped) {
        failed = true;
        lines.push(
          `${entry.name}: stopped (pid ${entry.pid}), but its child process${survivors.length > 1 ? 'es' : ''} ` +
            `${survivors.join(', ')} still run${survivors.length > 1 ? '' : 's'}. See the runbook, "Troubleshooting".`,
        );
        continue;
      }
      keep = true;
      lines.push(`${entry.name}: pid ${entry.pid} did not stop. See the runbook, "Troubleshooting".`);
    }
  }
  return { lines, exitCode: keep || failed ? 1 : 0, keepState: keep };
}

// ---- The state file -------------------------------------------------------------------------------------

/** The title demo:start gives each process: `nexus-demo-<8 hex run id>-<api|worker|web>`. */
const TITLE_PATTERN = /^nexus-demo-([0-9a-f]{8})-(api|worker|web)$/;

/**
 * The reasons a parsed state file is not one demo:start wrote (empty when it is). A process entry is accepted only
 * when its title has the form start gives, with the state's own run id and the entry's name, and its pid is a
 * positive integer.
 */
export function stateFileProblems(state) {
  if (state === null || typeof state !== 'object' || Array.isArray(state)) return ['it is not a JSON object'];
  const problems = [];
  if (typeof state.runId !== 'string' || !/^[0-9a-f]{8}$/.test(state.runId)) {
    problems.push('its runId is not 8 hexadecimal characters');
  }
  const port = (n) => Number.isInteger(n) && n >= 1 && n <= 65535;
  if (state.ports !== undefined && !(port(state.ports?.api) && port(state.ports?.web))) {
    problems.push('its ports are not two port numbers');
  }
  if (!Array.isArray(state.processes)) return [...problems, 'it has no list of processes'];
  state.processes.forEach((entry, i) => {
    const at = `process ${i + 1}`;
    if (entry === null || typeof entry !== 'object') return problems.push(`${at} is not an object`);
    const match = typeof entry.title === 'string' ? TITLE_PATTERN.exec(entry.title) : null;
    if (!match) problems.push(`${at}: its title is not nexus-demo-<8 hex>-<api|worker|web>`);
    else if (match[1] !== state.runId) problems.push(`${at}: its title does not carry the state's runId`);
    else if (match[2] !== entry.name) problems.push(`${at}: its title does not carry its name`);
    if (!Number.isSafeInteger(entry.pid) || entry.pid <= 0) problems.push(`${at}: its pid is not a positive integer`);
  });
  return problems;
}

/**
 * The state file of the last demo:start, or undefined when there is none. Throws a DemoRefusal, having touched
 * nothing, when the file is there but is not one demo:start wrote (stateFileProblems).
 */
export function readState(file = STATE_FILE) {
  if (!existsSync(file)) return undefined;
  let state;
  try {
    state = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    state = Symbol('unreadable');
  }
  const problems = typeof state === 'symbol' ? ['it is not valid JSON'] : stateFileProblems(state);
  if (problems.length > 0) {
    throw new DemoRefusal([
      `.demo/state.json is not a state file demo:start wrote (${problems.join('; ')}). Nothing was stopped or ` +
        'changed. Check in the Task Manager (or ps) that no nexus-demo- process runs, then delete .demo/state.json',
    ]);
  }
  return state;
}

/** The state holds pids, titles, ports and file paths: no address with a login, no key, no token. */
export function writeState(state, file = STATE_FILE) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(state, null, 2)}\n`);
}

export function clearState(file = STATE_FILE) {
  rmSync(file, { force: true });
}

// ---- The lock -------------------------------------------------------------------------------------------

/**
 * True when a command line is one of the two scripts that take the lock (`scripts/demo/start.mjs` or
 * `scripts/demo/reset.mjs`, with either kind of slash, quoted or not, or the bare file name when run from that
 * folder). Matching too much only refuses more often; it never lets a second script in.
 */
export function isLockScript(commandLine) {
  return /(?:^|[\s"'/])(?:start|reset)\.mjs(?=$|[\s"'])/.test(commandLine.replaceAll('\\', '/'));
}

/** The lock's text, or undefined when there is no lock file. */
function readLockText(file) {
  try {
    return readFileSync(file, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return undefined;
    throw error;
  }
}

/**
 * Takes .demo/lock for start or reset, so two of them never run at the same time. The lock holds the pid of its
 * holder, the script and the time. It is removed when this process exits (normally, by process.exit or after an
 * error). Returns the release function. What a lock already there means:
 *   - its pid is alive and its command line is start.mjs or reset.mjs: held, refused;
 *   - its pid is alive but its command line cannot be read (commandLineOf answers null): refused, as for an unknown
 *     pid of the state file;
 *   - its pid is dead, or alive as another program (the pid was reused): stale, taken over;
 *   - it names no pid: refused, with "delete .demo/lock".
 * A stale lock is taken over by renaming it to a name of this process's own (an atomic step: of two scripts that
 * both found it stale, only one rename succeeds), then reading the renamed file again: if it is not the lock that
 * was judged stale (another script took the lock over in between and wrote its own), that lock is put back and this
 * script refuses. `file`, `alive`, `readCommandLine` and `beforeTakeover` are for the tests.
 */
export function acquireLock(
  script,
  {
    file = LOCK_FILE,
    alive = isAlive,
    readCommandLine = commandLineOf,
    beforeTakeover = () => {},
    open = openSync,
    rename = renameSync,
  } = {},
) {
  mkdirSync(dirname(file), { recursive: true });
  const raced = () =>
    new DemoRefusal(['another demo:start or demo:reset took .demo/lock at the same time; try again']);
  // Windows: a virus scanner, an indexer or an editor holding the file gives EPERM, EBUSY or EACCES (Q759).
  const inUse = (error) =>
    ['EPERM', 'EBUSY', 'EACCES'].includes(error?.code)
      ? new DemoRefusal([`.demo/lock is in use by another program (${error.code}); try again in a moment, or check that .demo is writable by you`])
      : error;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const fd = open(file, 'wx');
      try {
        writeFileSync(fd, `${JSON.stringify({ pid: process.pid, script, at: new Date().toISOString() })}\n`);
      } finally {
        closeSync(fd);
      }
      const release = () => {
        try {
          if (JSON.parse(readFileSync(file, 'utf8')).pid === process.pid) rmSync(file, { force: true });
        } catch {
          /* already gone */
        }
      };
      process.once('exit', release);
      return release;
    } catch (error) {
      if (error?.code !== 'EEXIST') throw inUse(error);
    }
    const seen = readLockText(file);
    if (seen === undefined) continue; // Its holder removed it just now: try again.
    let holder;
    try {
      holder = JSON.parse(seen);
    } catch {
      holder = undefined;
    }
    const pid = holder?.pid;
    if (!Number.isSafeInteger(pid) || pid <= 0) {
      throw new DemoRefusal([
        '.demo/lock is there but does not name the pid that holds it; if no demo:start or demo:reset runs, delete .demo/lock',
      ]);
    }
    if (alive(pid)) {
      const line = readCommandLine(pid);
      if (line === null) {
        throw new DemoRefusal([
          `.demo/lock is held by pid ${pid}, which is alive but could not be verified; if no demo:start or ` +
            'demo:reset runs, delete .demo/lock (see the runbook, "Troubleshooting")',
        ]);
      }
      if (isLockScript(line)) {
        throw new DemoRefusal([
          `another demo:${typeof holder.script === 'string' ? holder.script : 'start or reset'} runs (pid ${pid}); wait for it to end`,
        ]);
      }
      // Alive as another program: the holder ended and its pid was given to something else. Stale.
    }
    beforeTakeover();
    const aside = `${file}.stale-${process.pid}-${randomBytes(4).toString('hex')}`;
    try {
      rename(file, aside);
    } catch (error) {
      if (error?.code === 'ENOENT') continue; // Another script took it over (or its holder removed it) first.
      throw inUse(error);
    }
    const taken = readFileSync(aside, 'utf8');
    if (taken === seen) {
      rmSync(aside, { force: true });
      continue; // The stale lock is gone: take a new one with 'wx'.
    }
    // Not the lock judged stale: another script took the lock over in between. Put its lock back and refuse.
    try {
      linkSync(aside, file);
    } catch {
      /* a third script holds the lock now; the one set aside is no longer the lock */
    }
    rmSync(aside, { force: true });
    throw raced();
  }
  throw raced();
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
