// pnpm demo:reset [--yes] [--skip-build] [--real]
// Drops the demo database and makes it new: migrated, seeded, with the synthetic phase 2 content loaded again
// (P2-24, docs/runbooks/laptop-demo.md). Only the demo database: the name passes the guard of lib.mjs
// (nexus_demo or nexus_demo_<suffix>; never nexus or nexus_preview) before anything is dropped. It refuses while
// a demo is running (or a recorded pid cannot be verified), holds .demo/lock while it works (one start or reset at a
// time), and asks to type the database name unless --yes is given.
// --real (P2-25-PREP, Q830): the real-content database (nexus_demo_real) instead, made new with no sample projects
// and no synthetic content; the next demo:start --real fills it from the sources.
import { createInterface } from 'node:readline/promises';
import {
  acquireLock,
  assertDemoDatabase,
  assertNothingRecordedRuns,
  buildPackages,
  demoSwitches,
  childEnvs,
  DemoRefusal,
  dropDatabase,
  readDatabaseMark,
  resetMarkRefusal,
  ensureDatabase,
  exitWithRefusal,
  loadDemoConfig,
  postgresAnswers,
  prepareDatabase,
  readState,
} from './lib.mjs';

async function main() {
  // --real: the real-content database (nexus_demo_real); the keys need not be there to make it new (Q830).
  const config = loadDemoConfig({ real: demoSwitches().real, requireKeys: false });
  assertDemoDatabase(config.database);
  acquireLock('reset');
  assertNothingRecordedRuns(readState());
  if (!(await postgresAnswers(config))) {
    throw new DemoRefusal([`PostgreSQL does not answer on ${config.pg.host}:${config.pg.port}; start it first`]);
  }
  if (!process.argv.includes('--yes')) {
    if (!process.stdin.isTTY) {
      throw new DemoRefusal(['no terminal to confirm in; run pnpm demo:reset --yes']);
    }
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    const typed = await rl.question(
      `This deletes everything in the database ${config.database} and loads the demo content again.\n` +
        `Type ${config.database} to go on: `,
    );
    rl.close();
    if (typed.trim() !== config.database) {
      console.log('[demo:reset] Not confirmed. Nothing was changed.');
      return;
    }
  }
  const envs = childEnvs(config);
  // The content step runs the worker's code, which imports the built packages.
  if (!process.argv.includes('--skip-build')) buildPackages(envs);
  // Only a database of this mode, or one with no mark (P2-25-PREP review): read the mark before dropping.
  const markRefusal = resetMarkRefusal(config, await readDatabaseMark(config));
  if (markRefusal) throw new DemoRefusal([markRefusal]);
  await dropDatabase(config);
  console.log(`[demo:reset] dropped ${config.database}`);
  await ensureDatabase(config);
  prepareDatabase(config, envs);
  console.log(`\n[demo:reset] ${config.database} is new. Start the demo with pnpm demo:start${config.mode === 'real' ? ' --real' : ''}.`);
}

main().catch((error) => exitWithRefusal(error, 'reset'));
