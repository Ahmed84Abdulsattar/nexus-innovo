// Shared by start.mjs (pnpm mock:api) and smoke.mjs (pnpm mock:api:smoke). P2-34.
//
// The mock API is Stoplight Prism serving docs/proposals/phase2/openapi-phase2.yaml, so the frontend
// can build the phase 2 screens before the API exists. It is a developer tool only: it has no data,
// no database, no DATOMS and no sign-in, and nothing starts it except the two scripts above.
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';

const require = createRequire(import.meta.url);

export const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url));
export const SPEC_RELATIVE_PATH = 'docs/proposals/phase2/openapi-phase2.yaml';
export const SPEC_PATH = join(REPO_ROOT, SPEC_RELATIVE_PATH);

/** Loopback only: the mock is never reachable from the network. */
export const HOST = '127.0.0.1';
/** Prism's own default. Change it with MOCK_API_PORT. */
export const DEFAULT_PORT = 4010;
/** The web dev server, whose origin the CORS check of the smoke script uses. */
export const WEB_DEV_ORIGIN = 'http://localhost:5173';

/** Ports that belong to something else on a developer machine. The mock never binds them. */
const RESERVED_PORTS = [
  [3000, 3000, 'the Nexus API (and other local apps)'],
  [5173, 5173, 'the web dev server'],
  [5432, 5432, 'PostgreSQL'],
  // The web servers of the Playwright runs that QA keeps going in other worktrees (E2E_PORT, apps/web/playwright.*.config.ts).
  [5671, 5673, 'the web servers of the QA end-to-end runs (E2E_PORT)'],
];

/** The reason a port may not be used, or undefined when it may. */
export function reservedPortReason(port) {
  return RESERVED_PORTS.find(([from, to]) => port >= from && port <= to)?.[2];
}

/**
 * Why the mock may not start in this environment, or undefined when it may. A developer machine only:
 * deployed environments set APP_ENV to dev or prod, and production builds and images set NODE_ENV.
 */
export function refusalReason(env = process.env) {
  const appEnv = env.APP_ENV;
  if (appEnv && appEnv !== 'local') return `APP_ENV is "${appEnv}"`;
  if (env.NODE_ENV === 'production') return 'NODE_ENV is "production"';
  return undefined;
}

/** Reads MOCK_API_PORT (or the default). Throws a plain message for a bad or reserved port. */
export function resolvePort(value = process.env.MOCK_API_PORT) {
  if (value === undefined || value === '') return DEFAULT_PORT;
  if (!/^\d{1,5}$/.test(value)) throw new Error(`MOCK_API_PORT must be a port number, got "${value}".`);
  const port = Number(value);
  if (port < 1024 || port > 65535) throw new Error('MOCK_API_PORT must be between 1024 and 65535.');
  const reason = reservedPortReason(port);
  if (reason) throw new Error(`MOCK_API_PORT ${port} is reserved for ${reason}. Pick another port.`);
  return port;
}

/** Whether nothing listens on the port (on the loopback address) right now. */
export function isPortFree(port) {
  return new Promise((resolve) => {
    const probe = createServer();
    probe.once('error', () => resolve(false));
    probe.listen({ port, host: HOST, exclusive: true }, () => probe.close(() => resolve(true)));
  });
}

/** A free port picked by the operating system, never a reserved one. Used by the smoke script. */
export async function findFreePort() {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const port = await new Promise((resolve, reject) => {
      const probe = createServer();
      probe.once('error', reject);
      probe.listen({ port: 0, host: HOST }, () => {
        const { port: picked } = probe.address();
        probe.close(() => resolve(picked));
      });
    });
    if (!reservedPortReason(port)) return port;
  }
  throw new Error('Could not find a free port for the mock API.');
}

/** The OpenAPI file as an object. A YAML error stops here with the parser's message. */
export function loadSpec() {
  return parse(readFileSync(SPEC_PATH, 'utf8'));
}

/**
 * Writes the copy of the contract that Prism serves, into a new temporary folder, and returns the
 * file path and a function that removes the folder again.
 *
 * The copy differs from the file in one way: the `security` requirements are left out. Prism would
 * otherwise answer 401 to every request without a bearer token, and the web app has no token when
 * it runs without the API (no Entra, no dev sign-in). The mock therefore never checks who is calling.
 * Paths, parameters, bodies, schemas and examples are served unchanged.
 */
export function writeServedSpec(spec = loadSpec()) {
  const served = structuredClone(spec);
  delete served.security;
  for (const pathItem of Object.values(served.paths ?? {})) {
    for (const operation of Object.values(pathItem)) {
      if (operation && typeof operation === 'object') delete operation.security;
    }
  }
  const dir = mkdtempSync(join(tmpdir(), 'nexus-mock-api-'));
  const file = join(dir, 'openapi-phase2.mock.json');
  writeFileSync(file, JSON.stringify(served));
  return { file, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

/** The pinned Prism command line as a file Node can run (no shell, no .cmd shim on Windows). */
function prismEntry() {
  const manifestPath = require.resolve('@stoplight/prism-cli/package.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const bin = typeof manifest.bin === 'string' ? manifest.bin : manifest.bin.prism;
  return { entry: join(dirname(manifestPath), bin), version: manifest.version };
}

/**
 * The arguments of the Prism mock command (after the entry file). Loopback only, CORS for the web dev
 * server, and one process: --cors and a single process are Prism's defaults, but both are spelled out,
 * because the web dev server depends on the first and stop() ends exactly one child.
 */
export function prismArgs({ specFile, port }) {
  return ['mock', specFile, '--host', HOST, '--port', String(port), '--cors', '--multiprocess=false'];
}

/**
 * The signals that end a script of this folder. SIGHUP is a closed terminal; SIGBREAK is Ctrl+Break on
 * Windows. A name the platform does not have is never delivered, so listening for it is harmless.
 */
export const STOP_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK'];

/**
 * Starts Prism in mock mode and resolves once it listens. `onOutput` gets Prism's log text.
 * Returns the child process, the base URL and `stop()`, which ends only this child.
 */
export function startPrism({ specFile, port, onOutput = () => {}, startTimeoutMs = 120_000 }) {
  const { entry, version } = prismEntry();
  const child = spawn(process.execPath, [entry, ...prismArgs({ specFile, port })], {
    cwd: REPO_ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
    // Prism 5 calls url.parse(); the deprecation notice of newer Node versions is only noise here.
    env: { ...process.env, NODE_OPTIONS: '', NODE_NO_WARNINGS: '1' },
    windowsHide: true,
  });

  const exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
  // However this process ends (process.exit, an uncaught error, a signal handler that exits), Prism ends
  // with it. Only the child this call started is ended.
  const killOnExit = () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
  };
  process.once('exit', killOnExit);
  child.once('exit', () => process.removeListener('exit', killOnExit));
  const stop = async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited;
  };

  const ready = new Promise((resolve, reject) => {
    let log = '';
    const timer = setTimeout(() => {
      reject(new Error(`Prism did not start within ${startTimeoutMs / 1000} s.\n${log}`));
    }, startTimeoutMs);
    const onData = (chunk) => {
      const text = chunk.toString();
      log += text;
      onOutput(text);
      if (/Prism is listening/.test(log)) {
        clearTimeout(timer);
        resolve();
      }
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Prism stopped before it was ready (exit code ${code}).\n${log}`));
    });
  });

  return {
    child,
    version,
    baseUrl: `http://${HOST}:${port}`,
    ready: ready.catch(async (error) => {
      await stop();
      throw error;
    }),
    exited,
    stop,
  };
}

/**
 * Splits the failed checks of the smoke script by known-issues.json.
 *
 * An entry is `{ check, problem, expect: [text, ...] }`. A failed check is a known issue only when an
 * entry names it and every problem it reports contains one of the entry's `expect` texts. A problem that
 * no text covers makes the check unexpected (with the uncovered lines in `uncovered`), so a new problem
 * in an already listed check is never hidden. `stale` holds a message for each entry, and each `expect`
 * text, that matches nothing any more.
 */
export function sortFailures(failed, issues) {
  const known = [];
  const unexpected = [];
  const stale = [];
  const isValid = (issue) =>
    typeof issue.check === 'string' &&
    Array.isArray(issue.expect) &&
    issue.expect.length > 0 &&
    issue.expect.every((text) => typeof text === 'string' && text !== '');
  const valid = issues.filter(isValid);
  for (const issue of issues.filter((candidate) => !isValid(candidate))) {
    stale.push(`the entry "${issue.check}" needs a "check" and a non-empty "expect" list of texts.`);
  }
  for (const result of failed) {
    const issue = valid.find((candidate) => candidate.check === result.id);
    if (!issue) {
      unexpected.push(result);
      continue;
    }
    const uncovered = result.problems.filter((problem) => !issue.expect.some((text) => problem.includes(text)));
    if (uncovered.length > 0) unexpected.push({ ...result, uncovered });
    else known.push({ result, issue });
  }
  for (const issue of valid) {
    const result = failed.find((candidate) => candidate.id === issue.check);
    if (!result) {
      stale.push(`"${issue.check}" passes now. Remove the entry.`);
      continue;
    }
    for (const text of issue.expect) {
      if (!result.problems.some((problem) => problem.includes(text))) {
        stale.push(`"${issue.check}" no longer reports "${text}". Remove that text.`);
      }
    }
  }
  return { known, unexpected, stale };
}
