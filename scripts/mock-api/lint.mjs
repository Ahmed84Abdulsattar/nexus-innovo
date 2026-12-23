// pnpm mock:api:lint
// Checks docs/proposals/phase2/openapi-phase2.yaml with the pinned Redocly CLI and the rules of
// redocly.yaml in this folder (P2-34). CI runs it when the file, these scripts or the dependencies
// changed (.github/workflows/ci.yml). It needs no network.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { REPO_ROOT, SPEC_RELATIVE_PATH } from './lib.mjs';

const require = createRequire(import.meta.url);
const manifestPath = require.resolve('@redocly/cli/package.json');
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
const bin = typeof manifest.bin === 'string' ? manifest.bin : manifest.bin.redocly;
const config = fileURLToPath(new URL('./redocly.yaml', import.meta.url));

const result = spawnSync(
  process.execPath,
  [join(dirname(manifestPath), bin), 'lint', SPEC_RELATIVE_PATH, '--config', config, '--format', 'stylish', ...process.argv.slice(2)],
  {
    cwd: REPO_ROOT,
    stdio: 'inherit',
    // No usage data and no look-up of a newer version: the check makes no network call.
    env: { ...process.env, REDOCLY_TELEMETRY: 'off', REDOCLY_SUPPRESS_UPDATE_NOTICE: 'true' },
  },
);
if (result.error) {
  console.error(`[mock:api:lint] ${result.error.message}`);
  process.exit(1);
}
process.exit(result.status ?? 1);
