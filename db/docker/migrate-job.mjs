// Entry point of the migrate job image (db/Dockerfile). Runs inside the Azure network before every release.
//
//   (no argument)                        migrate, then seed (a new environment, azure-environment.md 4.1)
//   migrate [--confirm-database=<name>]  apply pending migrations, then db/roles.sql
//   seed                                 the seeds that belong to APP_ENV
//
// --confirm-database is only for an existing database that has no environment marker yet (docs/12 section 6).
// Going back (`down`, `redo`) drops tables, so this image refuses it: fix forward or restore.
//
// The last line of a run is one JSON event, nexus.migrate.done or nexus.migrate.failed. The alert "migrate job
// failed" searches for it (infra/modules/alerts.bicep). Never print the environment or a database URL here.

const usage = 'usage: [migrate [--confirm-database=<name>] | seed]';

function fail(step, message) {
  console.error(message);
  console.error(JSON.stringify({ event: 'nexus.migrate.failed', step }));
  process.exitCode = 1;
}

function parseArguments(argv) {
  const [command = 'all', ...rest] = argv;
  if (!['all', 'migrate', 'seed'].includes(command)) return undefined;
  if (rest.length === 0) return { command };
  const confirm = /^--confirm-database=([A-Za-z0-9_-]{1,63})$/.exec(rest[0]);
  if (command !== 'migrate' || rest.length > 1 || confirm === null) return undefined;
  return { command, confirmDatabase: confirm[1] };
}

const options = parseArguments(process.argv.slice(2));
if (options === undefined) {
  // The arguments are not echoed: nobody knows what was pasted there.
  fail('arguments', `Unknown arguments. ${usage}`);
} else {
  let step = 'start';
  try {
    const { adminTarget, migrate, parseAppEnv, seed } = await import('../dist/admin/index.js');
    const appEnv = parseAppEnv(process.env.APP_ENV);
    const { url } = adminTarget(); // prints host and database name only
    const log = (message) => console.log(message);
    if (options.command !== 'seed') {
      step = 'migrate';
      const { confirmDatabase } = options;
      const { applied } = await migrate({ url, direction: 'up', appEnv, confirmDatabase, log });
      console.log(applied.length > 0 ? `applied: ${applied.join(', ')}` : 'already up to date');
    }
    if (options.command !== 'migrate') {
      step = 'seed';
      const { ran } = await seed({ url, appEnv, log });
      console.log(`seeded: ${ran.join(', ')}`);
    }
    console.log(JSON.stringify({ event: 'nexus.migrate.done', command: options.command }));
  } catch (error) {
    // The message only: no stack and no connection details (as db/src/admin/cli.ts runScript does).
    fail(step, error instanceof Error ? error.message : String(error));
  }
}
