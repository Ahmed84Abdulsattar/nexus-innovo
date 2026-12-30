import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const here = path.dirname(fileURLToPath(import.meta.url));

// The bench is outside the Nexus workspace, so it does not import the shared preset; the values are the same.
export default defineConfig({
  resolve: {
    // P2-41a-PREP: the spike and its tests run the connector's own source, which imports these names; the bench
    // installs only its own lockfile, so they point at its shims (src/spike/nexus-core.ts, test/spike/kit.ts).
    alias: [
      {
        find: /^@nexus\/connectors-core\/testing$/,
        replacement: path.join(here, 'test/spike/kit.ts'),
      },
      {
        find: /^@nexus\/connectors-core$/,
        replacement: path.join(here, 'src/spike/nexus-core.ts'),
      },
    ],
  },
  test: {
    include: ['test/**/*.test.ts'],
    passWithNoTests: false,
    hookTimeout: 120_000,
  },
});
