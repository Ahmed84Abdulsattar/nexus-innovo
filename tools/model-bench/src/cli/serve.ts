import { takeApsClient } from '../lib/aps.js';
import { DEFAULT_PORT } from '../lib/paths.js';
import { startBenchServer } from '../lib/server.js';

/**
 * `pnpm --filter @nexus/model-bench serve`: the bench page on https://localhost:8790, to look at both routes.
 *
 * The certificate is made at start and is not known to your browser: it will warn once, and you accept it for
 * localhost. While this runs with the APS credentials set, anything on this machine that can reach localhost can
 * ask it for a `viewables:read` token. STOP IT (Ctrl+C) WHEN YOU ARE NOT LOOKING AT THE PAGE.
 */
async function main(): Promise<void> {
  const port = Number(process.env['BENCH_PORT'] ?? DEFAULT_PORT);
  // Read once and taken out of the environment.
  const aps = takeApsClient();
  const bench = await startBenchServer({ port, aps });
  console.log(`Model bench on ${bench.url} (a certificate made just now: accept it for localhost)`);
  console.log('  Stop it with Ctrl+C when you are not using it.');
  console.log(
    aps
      ? '  Route A: APS credentials found in the environment. The page can ask for a viewables:read token.'
      : '  Route A is off: APS_CLIENT_ID and APS_CLIENT_SECRET are not set in the environment of this command.',
  );
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
