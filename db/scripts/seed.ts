// pnpm db:seed
// Runs the seeds that belong to APP_ENV (see SEEDS in src/admin/seed.ts):
//   every environment  datoms-parameters.sql
//   local and dev      dev-roles.sql, dev-sample-projects.sql
//   local only         dev-login-roles.sql (passwordless nexus_api_local / nexus_worker_local)
import { adminTarget, explainAdminError, runScript } from '../src/admin/cli.js';
import { parseAppEnv, seed } from '../src/admin/seed.js';

/** `--skip <file>` (repeatable): seed files not to run this time (P2-25-PREP, Q831). */
function skipArgs(argv: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] !== '--skip') continue;
    const file = argv[i + 1];
    if (file === undefined || file.startsWith('--')) throw new Error('--skip needs a seed file name');
    out.push(file);
    i += 1;
  }
  return out;
}

await runScript(async () => {
  const appEnv = parseAppEnv(process.env['APP_ENV']);
  const target = adminTarget();
  const skip = skipArgs(process.argv.slice(2));
  try {
    const { ran, skipped } = await seed({
      url: target.url,
      appEnv,
      log: (m) => console.log(m),
      skip,
    });
    console.log(`seeded: ${ran.join(', ')}${skipped.length > 0 ? `; skipped: ${skipped.join(', ')}` : ''}`);
  } catch (error) {
    explainAdminError(error, target);
  }
});
