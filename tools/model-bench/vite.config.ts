import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

const here = path.dirname(fileURLToPath(import.meta.url));

/**
 * The bench page. It is built once (`vite build`) and served by the bench's own server, so both routes are measured
 * on built, minified, compressed files, the way a deployed page would be. There is no dev server: a dev server
 * serves hundreds of unbundled modules and would make route B look slower than it is.
 *
 * Two pages: `index.html` (the bake-off) and `spike.html` (the spike P2-41a, served only by `spike:page`).
 */
export default defineConfig({
  root: path.join(here, 'web'),
  base: './',
  resolve: {
    alias: [
      // The package's "./worker" export is the unminified file. A deployed page would ship the minified one.
      {
        find: /^fragments-worker(?=\?|$)/,
        replacement: path.join(here, 'node_modules/@thatopen/fragments/dist/Worker/worker.min.mjs'),
      },
    ],
  },
  build: {
    outDir: path.join(here, 'dist', 'web'),
    emptyOutDir: true,
    target: 'es2022',
    // Each route is its own chunk (a dynamic import), so a route's page never downloads the other route's code.
    chunkSizeWarningLimit: 4000,
    rollupOptions: {
      input: {
        index: path.join(here, 'web/index.html'),
        spike: path.join(here, 'web/spike.html'),
      },
    },
  },
});
