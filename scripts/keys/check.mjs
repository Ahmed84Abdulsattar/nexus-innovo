// pnpm keys:check [autodesk|datoms|arcgis|entra|all]... [--yes]   (P2-KEYS-CHECK, Q775)
//
// The one command to run the minute a key lands: one PASS, FAIL or SKIP line per check, naming what is missing or
// wrong and never a value. Read-only, a fixed number of calls per source (lib.mjs `CALL_CAPS`).
//
// The environment is your git-ignored .env, read by Node itself (`node --env-file-if-exists=.env`, as the dev
// scripts of the API, the worker and db do). This file never opens it. A variable already set in the shell wins.
// The package script builds the two source packages first (turbo, cached), because the checks run their code.
//
// Exit 0: every requested check passed or was skipped. 1: a check failed. 2: misuse.
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { checkArcgis } from './arcgis.mjs';
import { checkAutodesk } from './autodesk.mjs';
import { checkDatoms } from './datoms.mjs';
import { checkEntra } from './entra.mjs';
import { runKeyChecks } from './lib.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));

/** The typed confirmation. Without a terminal there is nobody to type it: the live calls are not sent. */
async function confirm(question, word) {
  if (!process.stdin.isTTY) {
    console.log('  info  no terminal to type the confirmation in: give --yes to send the live calls');
    return false;
  }
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return (await rl.question(`  ${question}`)).trim() === word;
  } finally {
    rl.close();
  }
}

process.exitCode = await runKeyChecks(process.argv.slice(2), {
  env: process.env,
  fetch: globalThis.fetch,
  write: (line) => console.log(line),
  confirm,
  now: Date.now,
  readText: (path) => readFile(join(root, path), 'utf8'),
  checks: { autodesk: checkAutodesk, datoms: checkDatoms, arcgis: checkArcgis, entra: checkEntra },
});
