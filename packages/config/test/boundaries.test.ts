import { fileURLToPath } from 'node:url';
import { ESLint } from 'eslint';
import { beforeAll, describe, expect, it } from 'vitest';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const eslint = new ESLint({ cwd: root });

// The first lintText loads the whole repo config and every plugin (about 11 s on an idle machine,
// several times that when all packages run at once). Later calls take 10 to 100 ms. Pay the cold
// start in the hook (hookTimeout 120 s) so the per-test limit only measures linting.
beforeAll(async () => {
  await eslint.lintText('export {};\n', { filePath: `${root}apps/web/src/warmup.ts` });
});

async function messages(filePath: string, code: string): Promise<string[]> {
  const [result] = await eslint.lintText(code, { filePath: root + filePath });
  return (result?.messages ?? [])
    .filter((m) => m.ruleId === 'no-restricted-imports')
    .map((m) => m.message);
}

/** Messages of the two rule ids that carry the connector test kit ban. */
async function kitMessages(filePath: string, code: string): Promise<string[]> {
  const [result] = await eslint.lintText(code, { filePath: root + filePath });
  return (result?.messages ?? [])
    .filter(
      (m) =>
        m.ruleId === '@typescript-eslint/no-restricted-imports' ||
        m.ruleId === 'no-restricted-syntax',
    )
    .map((m) => m.message);
}

describe('import boundary rules', () => {
  describe('@arcgis/*', () => {
    const code = "import Map from '@arcgis/core/Map';\nexport const m = Map;\n";

    it('fails in a feature folder', async () => {
      expect(await messages('apps/web/src/features/portfolio/Page.tsx', code)).toHaveLength(1);
    });
    it('fails in components/map outside arcgis/', async () => {
      expect(await messages('apps/web/src/components/map/MapView.tsx', code)).toHaveLength(1);
    });
    it('fails in the api and worker', async () => {
      expect(await messages('apps/api/src/main.ts', code)).toHaveLength(1);
      expect(await messages('apps/worker/src/main.ts', code)).toHaveLength(1);
    });
    it('passes in components/map/arcgis/', async () => {
      expect(await messages('apps/web/src/components/map/arcgis/view.ts', code)).toHaveLength(0);
    });
  });

  describe('dev-only mocks (msw and apps/web/src/test)', () => {
    const msw = "import { http } from 'msw';\nexport const h = http;\n";
    const mock = "import { server } from '../test/server';\nexport const s = server;\n";

    it('fails in web source outside src/test and main.tsx', async () => {
      expect(await messages('apps/web/src/features/portfolio/Page.tsx', msw)).toHaveLength(1);
      expect(await messages('apps/web/src/features/portfolio/Page.tsx', mock)).toHaveLength(1);
      expect(await messages('apps/web/src/components/map/MapView.tsx', mock)).toHaveLength(1);
      expect(await messages('apps/web/src/components/map/arcgis/view.ts', msw)).toHaveLength(1);
    });
    it('passes in src/test and main.tsx', async () => {
      expect(await messages('apps/web/src/test/server.ts', msw)).toHaveLength(0);
      const main = "const m = await import('./test/browser');\nexport { m };\n";
      expect(await messages('apps/web/src/main.tsx', main)).toHaveLength(0);
      expect(await messages('apps/web/src/main.tsx', msw)).toHaveLength(0);
    });
    it('passes in the vitest folder, which tests the mocks', async () => {
      expect(await messages('apps/web/test/map-view.test.tsx', msw)).toHaveLength(0);
    });
  });

  describe('@nexus/datoms-client', () => {
    const code =
      "import { DatomsClient } from '@nexus/datoms-client';\nexport const c = DatomsClient;\n";

    it('fails in apps/api, apps/web, apps/worker and packages/shared', async () => {
      for (const file of [
        'apps/api/src/app.module.ts',
        'apps/web/src/app/App.tsx',
        'apps/worker/src/worker.module.ts',
        'packages/shared/src/index.ts',
      ]) {
        expect(await messages(file, code), file).toHaveLength(1);
      }
    });
    it('passes in packages/connectors/datoms', async () => {
      expect(await messages('packages/connectors/datoms/src/index.ts', code)).toHaveLength(0);
    });
  });

  describe('@nexus/connectors-*', () => {
    const code =
      "import { DatomsConnector } from '@nexus/connectors-datoms';\nexport const c = DatomsConnector;\n";

    it('fails in apps/api and apps/web', async () => {
      expect(await messages('apps/api/src/app.module.ts', code)).toHaveLength(1);
      expect(await messages('apps/web/src/app/App.tsx', code)).toHaveLength(1);
    });
    it('passes in apps/worker', async () => {
      expect(await messages('apps/worker/src/worker.module.ts', code)).toHaveLength(0);
    });
    it('lets the connectors and testing package use the core interface only', async () => {
      const core =
        "import type { SourceConnector } from '@nexus/connectors-core';\nexport type T = SourceConnector;\n";
      expect(await messages('packages/connectors/datoms/src/index.ts', core)).toHaveLength(0);
      expect(await messages('packages/testing/src/index.ts', core)).toHaveLength(0);
      expect(await messages('packages/testing/src/index.ts', code)).toHaveLength(1);
    });
  });
  describe('@nexus/connectors-autodesk-forma (P2-29, ADR 0025)', () => {
    const connector =
      "import { AutodeskFormaConnector } from '@nexus/connectors-autodesk-forma';\nexport const c = AutodeskFormaConnector;\n";
    const signIn =
      "import { AutodeskSignInClient } from '@nexus/connectors-autodesk-forma/sign-in';\nexport const c = AutodeskSignInClient;\n";

    it('can never be imported by apps/web, by either entry, in any form', async () => {
      const typeOnly =
        "import type { AutodeskManifest } from '@nexus/connectors-autodesk-forma';\nexport type T = AutodeskManifest;\n";
      const reExport = "export * from '@nexus/connectors-autodesk-forma/sign-in';\n";
      for (const file of [
        'apps/web/src/app/App.tsx',
        'apps/web/src/components/map/arcgis/ArcgisMap.tsx',
        'apps/web/src/components/model-viewer/aps/Viewer.tsx',
        'apps/web/src/main.tsx',
        'apps/web/vite.config.ts',
      ]) {
        for (const code of [connector, signIn, typeOnly, reExport]) {
          expect(await messages(file, code), file).toHaveLength(1);
        }
      }
    });
    it('fails for import(), require() and a type import too, for every connector package (review L7)', async () => {
      const ways = (name: string): string[] => [
        `export const load = () => import('${name}');\n`,
        `export const loaded = require('${name}');\n`,
        `export type T = import('${name}').T;\n`,
      ];
      const packages = [
        '@nexus/connectors-autodesk-forma',
        '@nexus/connectors-autodesk-forma/sign-in',
        '@nexus/connectors-datoms',
        '@nexus/connectors-core',
        '@nexus/connectors-a-later-one',
      ];
      for (const file of [
        'apps/web/src/app/App.tsx',
        'apps/web/src/components/map/arcgis/ArcgisMap.tsx',
        'apps/web/src/main.tsx',
        'apps/web/vite.config.ts',
        'apps/web/src/app/App.test.tsx',
        'apps/api/src/main.ts',
        'packages/shared/src/index.ts',
      ]) {
        for (const name of packages) {
          for (const code of ways(name)) {
            expect(await kitMessages(file, code), `${file}: ${code}`).toHaveLength(1);
          }
        }
      }
      // The worker owns the connectors.
      for (const name of packages) {
        for (const code of ways(name)) {
          expect(await kitMessages('apps/worker/src/main.ts', code), code).toHaveLength(0);
        }
      }
      // A connector may load the core and itself, and no other connector.
      const allowed: Record<string, string[]> = {
        'packages/connectors/autodesk-forma/src/connector.ts': [
          '@nexus/connectors-core',
          '@nexus/connectors-autodesk-forma',
          '@nexus/connectors-autodesk-forma/sign-in',
        ],
        'packages/connectors/datoms/src/index.ts': [
          '@nexus/connectors-core',
          '@nexus/connectors-datoms',
        ],
        'packages/connectors/core/src/index.ts': ['@nexus/connectors-core'],
        'packages/connectors/core/test/kit.test.ts': ['@nexus/connectors-core'],
      };
      for (const [file, may] of Object.entries(allowed)) {
        for (const name of packages) {
          for (const code of ways(name)) {
            expect(await kitMessages(file, code), `${file}: ${code}`).toHaveLength(
              may.includes(name) ? 0 : 1,
            );
          }
        }
      }
      // Other packages are not caught.
      expect(
        await kitMessages(
          'apps/web/src/app/App.tsx',
          "export const load = () => import('@nexus/shared');\n",
        ),
      ).toHaveLength(0);
    });

    it('fails in the API outside the folder P2-38 adds, in shared code and in the other connectors', async () => {
      for (const file of [
        'apps/api/src/app.module.ts',
        'packages/shared/src/index.ts',
        'packages/datoms-client/src/index.ts',
        'packages/connectors/core/src/index.ts',
        'packages/connectors/datoms/src/index.ts',
        'packages/testing/src/index.ts',
      ]) {
        expect(await messages(file, connector), file).toHaveLength(1);
        expect(await messages(file, signIn), file).toHaveLength(1);
      }
    });
    it('passes in apps/worker', async () => {
      expect(await messages('apps/worker/src/worker.module.ts', connector)).toHaveLength(0);
    });

    it('lets the API import the sign-in client in its Autodesk folder, and nothing else of the connectors (P2-38)', async () => {
      const folder = 'apps/api/src/modules/bim/autodesk/model-host.ts';
      expect(await messages(folder, signIn)).toHaveLength(0);
      const datoms =
        "import { DatomsConnector } from '@nexus/connectors-datoms';\nexport const c = DatomsConnector;\n";
      const core =
        "import { RequestBudget } from '@nexus/connectors-core';\nexport const c = RequestBudget;\n";
      const deeper =
        "import { x } from '@nexus/connectors-autodesk-forma/sign-in/x';\nexport const c = x;\n";
      for (const code of [connector, datoms, core, deeper]) {
        expect(await messages(folder, code), code).toHaveLength(1);
      }
      // The other ways of loading a package.
      const all = async (code: string): Promise<string[]> => {
        const [result] = await eslint.lintText(code, { filePath: root + folder });
        return (result?.messages ?? []).map((m) => `${m.ruleId}`);
      };
      expect(
        await all("export const c = await import('@nexus/connectors-autodesk-forma/sign-in');\n"),
      ).not.toContain('no-restricted-syntax');
      expect(
        await all("export const c = await import('@nexus/connectors-autodesk-forma');\n"),
      ).toContain('no-restricted-syntax');
      // And only that folder: its neighbours in the module may not.
      expect(
        await messages('apps/api/src/modules/bim/model-access.service.ts', signIn),
      ).toHaveLength(1);
      expect(await messages('apps/api/src/modules/bim/models.repository.ts', signIn)).toHaveLength(
        1,
      );
    });

    it('lets the API tests use the connector test kit, and no connector', async () => {
      const kit =
        "import { AUTODESK_SHAPED_TOKEN_ANSWER } from '@nexus/connectors-core/testing';\nexport const t = AUTODESK_SHAPED_TOKEN_ANSWER;\n";
      expect(await messages('apps/api/test/model-host.test.ts', kit)).toHaveLength(0);
      expect(await messages('apps/api/test/model-host.test.ts', connector)).toHaveLength(1);
      expect(await messages('apps/api/test/model-host.test.ts', signIn)).toHaveLength(1);
      expect(await messages('apps/api/src/modules/bim/autodesk/model-host.ts', kit)).toHaveLength(
        1,
      );
    });
  });

  describe('no HTTP client in apps/api/src (ADR 0018 decision 9, P2-38)', () => {
    const rules = async (filePath: string, code: string): Promise<string[]> => {
      const [result] = await eslint.lintText(code, { filePath: root + filePath });
      return (result?.messages ?? [])
        .filter(
          (m) =>
            m.ruleId === 'no-restricted-imports' ||
            m.ruleId === 'no-restricted-globals' ||
            m.ruleId === 'no-restricted-properties',
        )
        .map((m) => `${m.ruleId}`);
    };
    const usesFetch = "export const r = await fetch('https://example.invalid');\n";

    it('fails for fetch and for every client module, also in the Autodesk folder', async () => {
      for (const file of [
        'apps/api/src/main.ts',
        'apps/api/src/modules/bim/model-access.service.ts',
        'apps/api/src/modules/bim/autodesk/model-host.ts',
      ]) {
        expect(await rules(file, usesFetch), file).toEqual(['no-restricted-globals']);
        // Also through the global object, called or only read.
        for (const code of [
          "export const r = await globalThis.fetch('https://example.invalid');\n",
          'export const f = globalThis.fetch;\n',
          "export const f = globalThis['fetch'];\n",
          'export const x = new globalThis.XMLHttpRequest();\n',
        ]) {
          expect(await rules(file, code), `${file} ${code}`).toEqual(['no-restricted-properties']);
        }
        for (const name of [
          'node:https',
          'https',
          'node:http2',
          'undici',
          'axios',
          'got',
          'node-fetch',
        ]) {
          const code = `import * as client from '${name}';\nexport const c = client;\n`;
          expect(await rules(file, code), `${file} ${name}`).toEqual(['no-restricted-imports']);
        }
        expect(
          await rules(file, "import { request } from 'node:http';\nexport const c = request;\n"),
          file,
        ).toEqual(['no-restricted-imports']);
      }
    });

    it('lets the API read the type of the incoming headers, and leaves the tests and the connector alone', async () => {
      expect(
        await rules(
          'apps/api/src/dev/local-request.ts',
          "import type { IncomingHttpHeaders } from 'node:http';\nexport type H = IncomingHttpHeaders;\n",
        ),
      ).toEqual([]);
      expect(await rules('apps/api/test/helpers/fake-model-host.ts', usesFetch)).toEqual([]);
      expect(await rules('apps/worker/test/poll-rig.ts', usesFetch)).toEqual([]);
      expect(await rules('packages/connectors/autodesk-forma/src/sign-in.ts', usesFetch)).toEqual(
        [],
      );
    });
    it('no fetch in the worker source either, also through the global object (P2-40 review L1)', async () => {
      for (const file of [
        'apps/worker/src/main.ts',
        'apps/worker/src/jobs/bim-source-sync/bim-source-sync.ts',
      ]) {
        expect(await rules(file, usesFetch), file).toEqual(['no-restricted-globals']);
        expect(
          await rules(
            file,
            "export const r = await globalThis.fetch('https://example.invalid');\n",
          ),
          file,
        ).toEqual(['no-restricted-properties']);
        expect(await rules(file, 'export const f = globalThis.fetch;\n'), file).toEqual([
          'no-restricted-properties',
        ]);
        // The worker may still serve its own health port and use the connectors.
        expect(
          await rules(
            file,
            "import { createServer } from 'node:http';\nexport const s = createServer;\n",
          ),
          file,
        ).toEqual([]);
      }
    });
    it('lets the package use the core interface, and nothing of DATOMS or ArcGIS', async () => {
      const file = 'packages/connectors/autodesk-forma/src/connector.ts';
      const core =
        "import type { ModelSourceConnector } from '@nexus/connectors-core';\nexport type T = ModelSourceConnector;\n";
      expect(await messages(file, core)).toHaveLength(0);
      for (const code of [
        "import { DatomsConnector } from '@nexus/connectors-datoms';\nexport const c = DatomsConnector;\n",
        "import { DatomsClient } from '@nexus/datoms-client';\nexport const c = DatomsClient;\n",
        "import Map from '@arcgis/core/Map';\nexport const m = Map;\n",
      ]) {
        expect(await messages(file, code), code).toHaveLength(1);
      }
    });
    it('may not import the test kit from its src', async () => {
      const kit =
        "import { drain } from '@nexus/connectors-core/testing';\nexport const d = drain;\n";
      expect(
        await kitMessages('packages/connectors/autodesk-forma/src/connector.ts', kit),
      ).toHaveLength(1);
      expect(
        await kitMessages('packages/connectors/autodesk-forma/test/contract.test.ts', kit),
      ).toHaveLength(0);
    });
  });
  describe('the connector test kit (@nexus/connectors-core/testing, P2-04)', () => {
    const KIT = '@nexus/connectors-core/testing';
    const staticImport = `import { SyntheticCameraConnector } from '${KIT}';\nexport const c = SyntheticCameraConnector;\n`;
    const SOURCE_FILES = [
      'apps/worker/src/jobs/daily-facts-sync.job.ts',
      'apps/worker/src/main.ts',
      'apps/api/src/app.module.ts',
      'apps/web/src/app/App.tsx',
      'apps/web/src/components/map/arcgis/view.ts',
      'packages/shared/src/index.ts',
      'packages/testing/src/index.ts',
      'packages/datoms-client/src/client.ts',
      'packages/connectors/datoms/src/index.ts',
      'packages/connectors/core/src/index.ts',
      'packages/connectors/skadai/src/index.ts',
      'db/src/index.ts',
      'scripts/demo/import-materials.mjs',
      'packages/datoms-client/scripts/check.ts',
      // The ban is on every file that is not a test or the kit: config files and folders nobody listed too.
      'apps/worker/vitest.config.ts',
      'packages/connectors/core/vitest.config.ts',
      'eslint.config.js',
      'tests/load/worker-5000-assets.js',
      'apps/media-gateway/src/main.ts',
      'apps/worker/bin/run.mjs',
      'tools/anything/new.ts',
    ];

    it('fails in every file that is not a test or the kit itself: src, scripts, config, new folders', async () => {
      for (const file of SOURCE_FILES) {
        const found = await kitMessages(file, staticImport);
        expect(found, file).toHaveLength(1);
        expect(found[0], file).toContain('test-only');
      }
    });

    it('fails for every way of loading it: export from, a deeper path, import(), require(), a type import', async () => {
      const file = 'apps/worker/src/jobs/camera-catalogue.job.ts';
      const ways = [
        `export * from '${KIT}';\n`,
        `export { SyntheticCameraConnector } from '${KIT}';\n`,
        `import type { SyntheticDailyFactDay } from '${KIT}';\nexport type T = SyntheticDailyFactDay;\n`,
        `import { AUTODESK_SHAPED_FIXTURE } from '${KIT}/fixtures/autodesk.js';\nexport const f = AUTODESK_SHAPED_FIXTURE;\n`,
        `export const kit = await import('${KIT}');\n`,
        `export const load = () => import('${KIT}/index.js');\n`,
        `export const kit = require('${KIT}');\n`,
        `export type T = import('${KIT}').SyntheticDailyFactDay;\n`,
        // A relative path into the folder is the same thing.
        `import { drain } from '../../../../packages/connectors/core/testing/index.js';\nexport const d = drain;\n`,
        `export const kit = await import('../../../../packages/connectors/core/testing/index.js');\n`,
      ];
      for (const code of ways) expect(await kitMessages(file, code), code).toHaveLength(1);
    });

    it('fails from the core package own src, by a relative path', async () => {
      const file = 'packages/connectors/core/src/index.ts';
      for (const code of [
        "export * from '../testing/index.js';\n",
        "import { drain } from '../testing/contract/checks.js';\nexport const d = drain;\n",
        "export const kit = await import('../testing/index.js');\n",
      ]) {
        expect(await kitMessages(file, code), code).toHaveLength(1);
      }
      const deeper = 'packages/connectors/core/src/catalogue/sync.ts';
      expect(await kitMessages(deeper, "export * from '../../testing/index.js';\n")).toHaveLength(
        1,
      );
    });

    it('fails from a file of the core package root, where the kit is ./testing', async () => {
      const file = 'packages/connectors/core/vitest.config.ts';
      for (const code of [
        "import { drain } from './testing/index.js';\nexport const d = drain;\n",
        "export * from './testing/index.js';\n",
        "export * from './testing';\n",
        "export const kit = await import('./testing/index.js');\n",
        "export const kit = require('./testing/index.js');\n",
        "export type T = import('./testing/index.js').SyntheticDailyFactDay;\n",
        // The roundabout ways to the same folder.
        "export * from './src/../testing/index.js';\n",
        "export * from './/testing';\n",
        "export const kit = await import('./src/../testing/index.js');\n",
        "export const kit = await import('.//testing');\n",
      ]) {
        expect(await kitMessages(file, code), code).toHaveLength(1);
      }
      // A file that only has "testing" in its name is not the kit folder, and other packages keep `./testing`.
      expect(await kitMessages(file, "export * from './testing.js';\n")).toHaveLength(0);
      expect(await kitMessages(file, "export * from './src/testing-notes.js';\n")).toHaveLength(0);
      expect(
        await kitMessages(file, "export const m = await import('./testing.js');\n"),
      ).toHaveLength(0);
      expect(
        await kitMessages(file, "export const m = await import('./src/my-testing/x.js');\n"),
      ).toHaveLength(0);
      expect(
        await kitMessages('packages/shared/vitest.config.ts', "export * from './testing/x.js';\n"),
      ).toHaveLength(0);
    });

    it('passes in test files, where the kit is meant to be used', async () => {
      for (const file of [
        'apps/worker/test/daily-facts-sync.test.ts',
        'packages/connectors/core/test/contract-synthetic.test.ts',
        'packages/connectors/skadai/test/contract.test.ts',
        // A test file beside its source, and the kit's own files.
        'packages/connectors/skadai/src/mapping.test.ts',
        'packages/connectors/core/testing/contract/daily-fact.ts',
      ]) {
        expect(await kitMessages(file, staticImport), file).toHaveLength(0);
      }
      const relative = "import { drain } from '../testing/index.js';\nexport const d = drain;\n";
      expect(
        await kitMessages('packages/connectors/core/test/contract-synthetic.test.ts', relative),
      ).toHaveLength(0);
    });

    it('does not catch other imports: the core package itself, @nexus/testing, a local testing file', async () => {
      const ok = [
        [
          'apps/worker/src/jobs/x.job.ts',
          "import type { DailyFactConnector } from '@nexus/connectors-core';\nexport type T = DailyFactConnector;\n",
        ],
        [
          'apps/api/src/app.module.ts',
          "import { createTestDatabase } from '@nexus/db/testing';\nexport const c = createTestDatabase;\n",
        ],
        ['db/src/index.ts', "export * from './testing.js';\n"],
        ['apps/web/src/app/App.tsx', "export const m = await import('./pages/Home');\n"],
        ['packages/shared/src/index.ts', "export * from './schemas/index.js';\n"],
      ] as const;
      for (const [file, code] of ok) expect(await kitMessages(file, code), file).toHaveLength(0);
    });

    it('keeps the other bans of a folder: the kit rule adds to them', async () => {
      const arcgis = "import Map from '@arcgis/core/Map';\nexport const m = Map;\n";
      expect(await messages('apps/worker/src/main.ts', arcgis)).toHaveLength(1);
      const datoms =
        "import { DatomsClient } from '@nexus/datoms-client';\nexport const c = DatomsClient;\n";
      expect(await messages('packages/connectors/core/src/index.ts', datoms)).toHaveLength(1);
      expect(await messages('packages/connectors/datoms/src/index.ts', datoms)).toHaveLength(0);
    });
  });
});
