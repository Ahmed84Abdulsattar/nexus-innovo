// The entry point that `pnpm demo:start` and `pnpm demo:reset` run (scripts/demo/lib.mjs `prepareDatabase`), with
// the worker's development loader, from apps/worker:
//   node --import @swc-node/register/esm-register test/demo/seed-demo.ts
// It loads the synthetic phase 2 content into the DEMO database only (synthetic-demo-content.ts, Q750), as the
// worker's own login (WORKER_DATABASE_URL, the passwordless local `nexus_worker_local`). It refuses any other
// database name, any APP_ENV but local, and a database whose environment marker is not local. It prints counts
// and never the address.
import { assertRuntimeDatabase, createDatabase } from '@nexus/db';
import { seedSyntheticDemo } from './synthetic-demo-content.js';

/** The same rule as `databaseNameRefusal` of scripts/demo/lib.mjs: only nexus_demo or nexus_demo_<suffix>. */
const DEMO_DATABASE = /^nexus_demo(?:_[a-z0-9]{1,32})?$/;

async function main(): Promise<void> {
  if (process.env['APP_ENV'] !== 'local')
    throw new Error('APP_ENV must be local for the demo content.');
  const url = process.env['WORKER_DATABASE_URL'];
  if (!url) throw new Error('WORKER_DATABASE_URL is not set.');
  const parsed = new URL(url);
  const database = decodeURIComponent(parsed.pathname.replace(/^\//, ''));
  // Never into the real-content database (P2-25-PREP, Q830): synthetic and real content never mix.
  if (!DEMO_DATABASE.test(database) || /^nexus_demo_real(?:_|$)/.test(database)) {
    throw new Error(
      'The demo content goes into a demo database only (nexus_demo); this one is not.',
    );
  }
  if (parsed.password !== '') throw new Error('The demo database address must hold no password.');
  await assertRuntimeDatabase({ url, appEnv: 'local' });
  const db = createDatabase({ url, applicationName: 'nexus-demo-content', poolMax: 2 });
  try {
    const outcome = await seedSyntheticDemo(db, {
      log: (line) => console.log(`[demo content] ${line}`),
    });
    if (!outcome.skipped) console.log(`[demo content] run ${outcome.status}`);
  } finally {
    await db.destroy();
  }
}

main().catch((error: unknown) => {
  // A message only: an error of the database driver can carry connection details, so no stack and no cause.
  console.error(
    `[demo content] failed: ${error instanceof Error ? error.message : 'unknown error'}`,
  );
  process.exitCode = 1;
});
