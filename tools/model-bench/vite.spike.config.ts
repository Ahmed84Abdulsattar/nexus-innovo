import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

const here = path.dirname(fileURLToPath(import.meta.url));

/**
 * P2-41a-PREP: THE SPIKE'S COMMANDS, bundled for Node. They run the Nexus connector's own source
 * (`packages/connectors/autodesk-forma/src`), which is outside this folder and imports `@nexus/connectors-core`; `tsc`
 * cannot emit it from here, so the commands are bundled, with the name mapped to the bench's shim
 * (`src/spike/nexus-core.ts`). The bench's dependencies (Playwright) and Node's own modules stay outside the bundle.
 * The output goes to `.cli-build/spike/` (git-ignored). Nothing here is deployed.
 */
export default defineConfig({
  resolve: {
    alias: [
      {
        find: /^@nexus\/connectors-core$/,
        replacement: path.join(here, 'src/spike/nexus-core.ts'),
      },
    ],
  },
  build: {
    ssr: true,
    target: 'node22',
    outDir: path.join(here, '.cli-build', 'spike'),
    emptyOutDir: true,
    minify: false,
    sourcemap: false,
    rollupOptions: {
      input: {
        find: path.join(here, 'src/spike/cli/find.ts'),
        prepare: path.join(here, 'src/spike/cli/prepare.ts'),
        measure: path.join(here, 'src/spike/cli/measure.ts'),
        page: path.join(here, 'src/spike/cli/page.ts'),
        report: path.join(here, 'src/spike/cli/report.ts'),
      },
      output: {
        format: 'esm',
        entryFileNames: '[name].js',
        chunkFileNames: 'chunks/[name]-[hash].js',
      },
    },
  },
});
