// pnpm demo:start [--skip-build]
// Starts the laptop demo (P2-24, docs/runbooks/laptop-demo.md):
//   1. refuses when a real secret, a live switch or APP_ENV other than local is set, or when .env.demo holds a
//      name that is not a demo setting (lib.mjs environmentRefusals, parseDemoFile);
//   2. takes .demo/lock (one start or reset at a time), and refuses when a demo is already running, when a recorded
//      pid is alive but cannot be verified, or when a demo port is taken; the old state file is replaced only when a
//      new process starts;
//   3. builds the workspace packages the apps import (skip with --skip-build when nothing changed);
//   4. creates the demo database (nexus_demo, never nexus or nexus_preview), migrates it, seeds the local roles and
//      sample projects, and loads the synthetic phase 2 content once, through the worker's own steps (ADR 0026);
//   5. starts the API (dev sign-in), the worker (DATOMS fixtures) and the web app on the demo ports, writes the
//      state file .demo/state.json (so demo:stop stops only these), waits until each answers, and prints a table.
// It reads no .env file other than the operator's .env.demo, and prints no value of any variable.
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import {
  acquireLock,
  apiOrigin,
  assertNothingRecordedRuns,
  buildPackages,
  childEnvs,
  clearState,
  ensureDatabase,
  exitWithRefusal,
  processOwnership,
  loadDemoConfig,
  portInUse,
  postgresAnswers,
  prepareDatabase,
  processSpecs,
  readState,
  secondsFromEnv,
  sleep,
  startDetached,
  stopRecorded,
  webOrigin,
  writeState,
  DemoRefusal,
} from './lib.mjs';

const READY_TIMEOUT_MS = secondsFromEnv(process.env.DEMO_READY_TIMEOUT_SECONDS, 180) * 1000;

async function main() {
  const config = loadDemoConfig();
  const skipBuild = process.argv.includes('--skip-build');

  acquireLock('start');
  // A state file in a shape start does not write is refused here (readState), and a recorded process that runs, or
  // whose pid is alive but cannot be verified, stops the start. The old state file stays until a new process starts.
  assertNothingRecordedRuns(readState());
  const busy = [];
  for (const [name, port] of Object.entries(config.ports)) {
    if (await portInUse(port)) busy.push(`DEMO_${name.toUpperCase()}_PORT: port ${port} is in use by another program`);
  }
  if (busy.length > 0) throw new DemoRefusal(busy);
  if (!(await postgresAnswers(config))) {
    throw new DemoRefusal([
      `PostgreSQL does not answer on ${config.pg.host}:${config.pg.port}. Start it first: ` +
        'powershell -ExecutionPolicy Bypass -File scripts/pg-local.ps1 start (or docker compose up -d)',
    ]);
  }

  const envs = childEnvs(config);
  if (!skipBuild) buildPackages(envs);
  const created = await ensureDatabase(config);
  console.log(`\n[demo] database ${config.database}: ${created ? 'created' : 'already there'}`);
  prepareDatabase(config, envs);

  const runId = randomBytes(4).toString('hex');
  const specs = processSpecs(config, runId);
  const state = {
    runId,
    startedAt: new Date().toISOString(),
    database: config.database,
    ports: config.ports,
    processes: [],
  };
  for (const spec of specs) {
    const { pid, logFile } = startDetached(spec, envs[spec.name]);
    state.processes.push({ name: spec.name, pid, title: spec.title, port: spec.port, logFile });
    // Written after each start, so demo:stop can stop what was started even if this script dies here.
    writeState(state);
  }

  const ready = await waitUntilReady(config, state);
  if (!ready.ok) {
    console.error(`\n[demo] ${ready.name} did not become ready: ${ready.reason}. Its log: ${ready.logFile}`);
    console.error('[demo] Stopping what was started.');
    const stopped = await stopRecorded(state);
    for (const line of stopped.lines) console.error(`[demo] ${line}`);
    if (!stopped.keepState) clearState();
    process.exit(1);
  }
  printTable(config, state);
}

/** Waits for the API's readiness, the web app's first page and the worker's start line. */
async function waitUntilReady(config, state) {
  const deadline = Date.now() + READY_TIMEOUT_MS;
  const checks = {
    api: async () => (await fetchStatus(`${apiOrigin(config)}/health/ready`)) === 200,
    web: async () => (await fetchStatus(`${webOrigin(config)}/`)) === 200,
    worker: async (entry) => readLog(entry.logFile).includes('worker started'),
  };
  for (const entry of state.processes) {
    for (;;) {
      // 'unknown' (the command line could not be read this time) is not taken for a stop: the next look decides.
      const now = processOwnership(entry);
      if (now === 'gone' || now === 'other') {
        return { ok: false, name: entry.name, reason: 'it stopped', logFile: entry.logFile };
      }
      if (await checks[entry.name](entry)) break;
      if (Date.now() > deadline) {
        return { ok: false, name: entry.name, reason: 'timed out', logFile: entry.logFile };
      }
      await sleep(1000);
    }
  }
  return { ok: true };
}

async function fetchStatus(url) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
    await res.arrayBuffer();
    return res.status;
  } catch {
    return 0;
  }
}

function readLog(file) {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

function printTable(config, state) {
  const rows = state.processes.map((p) => [
    p.name,
    String(p.pid),
    p.port === undefined ? '-' : `http://localhost:${p.port}`,
    p.logFile,
  ]);
  const head = ['process', 'pid', 'address', 'log'];
  const widths = head.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i].length)));
  const line = (cells) => cells.map((c, i) => c.padEnd(widths[i])).join('  ');
  console.log(`\n[demo] Nexus demo is running on database ${config.database}.\n`);
  console.log(line(head));
  console.log(line(widths.map((w) => '-'.repeat(w))));
  for (const r of rows) console.log(line(r));
  console.log(
    `\nOpen ${webOrigin(config)} in the browser, then the user menu: "Sign in as ...".` +
      '\nCheck it: pnpm demo:check    Stop it: pnpm demo:stop',
  );
}

main().catch((error) => exitWithRefusal(error, 'start'));
