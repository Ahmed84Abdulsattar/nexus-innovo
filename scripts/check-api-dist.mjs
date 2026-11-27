// Fails when the API build contains the local sign-in code (Q50, S8-01).
//
// apps/api/src/dev is the local-only sign-in (AUTH_MODE=dev). It must never be in a deployed image:
// apps/api/tsconfig.build.json excludes it, and app.module.ts loads it through a non-literal import so
// tsc does not follow it. This script is the check that both still hold. It runs as part of
// `pnpm --filter @nexus/api build`, right after tsc.
//
//   node scripts/check-api-dist.mjs [path-to-api-dist]
import { existsSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const dist = resolve(process.argv[2] ?? join(root, 'apps', 'api', 'dist'));

const problems = [];
if (!existsSync(dist)) {
  problems.push(`${dist} does not exist: run the build first.`);
} else {
  if (existsSync(join(dist, 'dev'))) {
    problems.push(
      `${join(dist, 'dev')} exists. The local sign-in code must not be built (apps/api/tsconfig.build.json excludes src/dev). ` +
        'If it is a leftover of an older build, delete apps/api/dist and build again.',
    );
  }
  // Defence in depth: a file named like the dev module anywhere else in dist.
  const stack = [dist];
  while (stack.length > 0) {
    const dir = stack.pop();
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (/^dev-(auth|key)\.|^local-request\./.test(entry.name)) {
        problems.push(`${full} looks like local sign-in code.`);
      }
    }
  }
}

if (problems.length > 0) {
  console.error(`check-api-dist FAILED:\n- ${problems.join('\n- ')}`);
  process.exit(1);
}
console.log('check-api-dist: OK (no dist/dev)');
