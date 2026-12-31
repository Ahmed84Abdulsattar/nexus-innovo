// pnpm demo:stop
// Stops the processes that pnpm demo:start started, and nothing else (P2-24, docs/runbooks/laptop-demo.md).
// It reads .demo/state.json (refused, with nothing touched, when it is not in the shape start writes) and stops a
// process only while its pid still carries the title demo:start gave it (`node --title=nexus-demo-<run>-<name>`):
//   - a pid the system has since given to another program is left alone;
//   - a pid that is alive but whose command line cannot be read is left alone too, the state file is kept and the
//     exit code is 1 ("could not verify pid N"), so nothing is forgotten that may still run.
// The database is kept: pnpm demo:start uses it again, pnpm demo:reset makes it new.
import { clearState, exitWithRefusal, readState, stopRecorded } from './lib.mjs';

async function main() {
  const state = readState();
  if (!state || state.processes.length === 0) {
    console.log('[demo:stop] No demo was started from this folder (no .demo/state.json). Nothing to stop.');
    if (state) clearState();
    return;
  }
  const { lines, exitCode, keepState } = await stopRecorded(state);
  for (const line of lines) (exitCode === 0 ? console.log : console.error)(`[demo:stop] ${line}`);
  if (keepState) process.exit(exitCode);
  clearState();
  if (exitCode !== 0) process.exit(exitCode); // A child process outlived its parent: named above.
  console.log(`[demo:stop] Done. The database ${state.database} is kept (pnpm demo:reset makes it new).`);
}

main().catch((error) => exitWithRefusal(error, 'stop'));
