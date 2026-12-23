// pnpm mock:api
// Serves every path of docs/proposals/phase2/openapi-phase2.yaml from its examples, with Stoplight
// Prism, on http://127.0.0.1:4010 (MOCK_API_PORT changes the port). For the frontend only (P2-34,
// docs/11 "Phase 2 mock API"). It reads no .env, no database and no secret, and it is not part of
// `pnpm dev`, `pnpm dev:local`, any demo script, any image or any deployment.
import {
  isPortFree,
  refusalReason,
  resolvePort,
  SPEC_RELATIVE_PATH,
  startPrism,
  STOP_SIGNALS,
  writeServedSpec,
} from './lib.mjs';

function fail(message) {
  console.error(`[mock:api] ${message}`);
  process.exit(1);
}

const refusal = refusalReason();
if (refusal) {
  fail(`The mock API runs on a developer machine only (APP_ENV unset or "local", NODE_ENV not "production"): ${refusal}.`);
}

let port;
try {
  port = resolvePort();
} catch (error) {
  fail(error.message);
}
if (!(await isPortFree(port))) {
  fail(`Port ${port} is in use. Stop what uses it, or set MOCK_API_PORT to another free port.`);
}

let served;
try {
  served = writeServedSpec();
} catch (error) {
  fail(`Could not read ${SPEC_RELATIVE_PATH}: ${error.message}`);
}
// Whatever way this process ends (also process.exit and an uncaught error), the temporary copy goes.
process.on('exit', served.cleanup);

const prism = startPrism({ specFile: served.file, port, onOutput: (text) => process.stdout.write(text) });

let stopping = false;
async function shutdown(exitCode) {
  if (stopping) return;
  stopping = true;
  await prism.stop();
  served.cleanup();
  process.exit(exitCode);
}
// Ctrl+C, a stop request, a closed terminal or Ctrl+Break: stop Prism, then leave.
for (const signal of STOP_SIGNALS) process.on(signal, () => void shutdown(0));

try {
  await prism.ready;
} catch (error) {
  served.cleanup();
  fail(error.message);
}

console.log(
  [
    '',
    `[mock:api] Prism ${prism.version} serves ${SPEC_RELATIVE_PATH}`,
    `[mock:api]   at ${prism.baseUrl} (this machine only; CORS is open for the web dev server).`,
    '[mock:api] Sample answers only. No sign-in is checked. The file is read once: restart after an edit.',
    '[mock:api] Stop with Ctrl+C.',
    '',
  ].join('\n'),
);

// Prism ended by itself (a crash): report it and leave no temporary file behind.
const { code } = await prism.exited;
if (!stopping) {
  served.cleanup();
  fail(`Prism stopped (exit code ${code}).`);
}
