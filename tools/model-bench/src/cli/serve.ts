import { ApsClient, readApsCredentials } from '../lib/aps.js';
import { DEFAULT_PORT } from '../lib/paths.js';
import { startBenchServer } from '../lib/server.js';

/** `pnpm --filter @nexus/model-bench serve`: the bench page on http://localhost:8790, to look at both routes. */
async function main(): Promise<void> {
  const port = Number(process.env['BENCH_PORT'] ?? DEFAULT_PORT);
  const aps = apsFromEnvironment();
  const bench = await startBenchServer({ port, aps });
  console.log(`Model bench on ${bench.url}`);
  console.log(
    aps
      ? '  Route A: APS credentials found in the environment. The page can ask for a viewables:read token.'
      : '  Route A is off: APS_CLIENT_ID and APS_CLIENT_SECRET are not set in the environment of this command.',
  );
}

export function apsFromEnvironment(): ApsClient | null {
  try {
    return new ApsClient(readApsCredentials(process.env));
  } catch {
    return null;
  }
}

if (process.argv[1]?.endsWith('serve.js')) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
