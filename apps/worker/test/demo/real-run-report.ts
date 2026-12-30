// The entry point that `pnpm demo:start --real` runs at its end (scripts/demo/start.mjs), with the worker's
// development loader, from apps/worker:
//   node --import @swc-node/register/esm-register test/demo/real-run-report.ts <since ISO time> <wait seconds>
// It waits for the first model-source run that started at or after <since> to finish (or the kill switch to say
// there will be none), then prints its status and call count (real-run-summary.ts, Q527). It reads the REAL-content
// demo database only, as the worker's own login, and prints no address.
import { assertRuntimeDatabase, createDatabase } from '@nexus/db';
import { formatRealRunSummary, readRealRunSummary } from './real-run-summary.js';

const REAL_DATABASE = /^nexus_demo_real(?:_[a-z0-9]{1,27})?$/;

async function main(): Promise<void> {
  if (process.env['APP_ENV'] !== 'local') throw new Error('APP_ENV must be local.');
  const url = process.env['WORKER_DATABASE_URL'];
  if (!url) throw new Error('WORKER_DATABASE_URL is not set.');
  const parsed = new URL(url);
  if (!REAL_DATABASE.test(decodeURIComponent(parsed.pathname.replace(/^\//, '')))) {
    throw new Error('The run report reads the real-content demo database only (nexus_demo_real).');
  }
  if (parsed.password !== '') throw new Error('The demo database address must hold no password.');
  const since = new Date(process.argv[2] ?? '');
  const waitSeconds = Number(process.argv[3]);
  if (Number.isNaN(since.getTime()) || !Number.isFinite(waitSeconds) || waitSeconds <= 0) {
    throw new Error('usage: real-run-report.ts <since ISO time> <wait seconds>');
  }
  await assertRuntimeDatabase({ url, appEnv: 'local' });
  const db = createDatabase({ url, applicationName: 'nexus-demo-real-report', poolMax: 1 });
  try {
    const deadline = Date.now() + waitSeconds * 1000;
    let summary = await readRealRunSummary(db, since);
    while (!summary.killSwitchOff && !summary.run && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 5000));
      summary = await readRealRunSummary(db, since);
    }
    for (const line of formatRealRunSummary(summary, waitSeconds)) console.log(`[demo] ${line}`);
  } finally {
    await db.destroy();
  }
}

main().catch((error: unknown) => {
  console.error(
    `[demo] run report failed: ${error instanceof Error ? error.message : 'unknown error'}`,
  );
  process.exitCode = 1;
});
