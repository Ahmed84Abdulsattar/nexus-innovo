// pnpm demo:stop
// Stops the processes that pnpm demo:start started, and nothing else (P2-24, docs/runbooks/laptop-demo.md).
// It reads .demo/state.json and stops a process only while its pid still carries the title demo:start gave it
// (`node --title=nexus-demo-<run>-<name>`), so a pid the system has since given to another program is left alone.
// The database is kept: pnpm demo:start uses it again, pnpm demo:reset makes it new.
import { clearState, isAlive, isOurProcess, readState, stopProcess } from './lib.mjs';

async function main() {
  const state = readState();
  if (!state || !Array.isArray(state.processes) || state.processes.length === 0) {
    console.log('[demo:stop] No demo was started from this folder (no .demo/state.json). Nothing to stop.');
    return;
  }
  let failed = 0;
  for (const entry of [...state.processes].reverse()) {
    if (!isAlive(entry.pid)) {
      console.log(`[demo:stop] ${entry.name}: already stopped.`);
      continue;
    }
    if (!isOurProcess(entry)) {
      console.log(`[demo:stop] ${entry.name}: pid ${entry.pid} now belongs to another program; left alone.`);
      continue;
    }
    if (await stopProcess(entry)) {
      console.log(`[demo:stop] ${entry.name}: stopped (pid ${entry.pid}).`);
    } else {
      failed += 1;
      console.error(`[demo:stop] ${entry.name}: pid ${entry.pid} did not stop. See the runbook, "Troubleshooting".`);
    }
  }
  if (failed > 0) process.exit(1);
  clearState();
  console.log(`[demo:stop] Done. The database ${state.database} is kept (pnpm demo:reset makes it new).`);
}

main().catch((error) => {
  console.error(`[demo:stop] ${error instanceof Error ? error.message : 'failed'}`);
  process.exit(1);
});
