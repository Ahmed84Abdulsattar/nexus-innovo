// Import-boundary rules (CLAUDE.md hard rules 2 and 7, docs/05, docs/sprints/S0.md S0-01).
//
//  - `@arcgis/*` only inside apps/web/src/components/map/arcgis/.
//  - `@nexus/datoms-client` only inside packages/connectors/datoms.
//  - `@nexus/connectors-*` only inside apps/worker (the connectors may use each other's core,
//    and packages/testing may use the core interface for its fake connector).
//
//  - The connector test kit (`@nexus/connectors-core/testing`, packages/connectors/core/testing/) only in
//    test files: never from the `src` folder of an app or a package, and never from a script
//    (ADR 0020 decision 15, P2-04).
//
// Flat config applies the LAST matching block's `no-restricted-imports` option, so every
// group below lists its full set of bans. The test kit ban uses two OTHER rule ids
// (`@typescript-eslint/no-restricted-imports` and `no-restricted-syntax`), so it adds to the bans of a
// folder and never replaces them.

const arcgis = {
  group: ['@arcgis/*'],
  message:
    '@arcgis/* may only be imported in apps/web/src/components/map/arcgis/. Pages use <MapView> from components/map/.',
};
const datomsClient = {
  group: ['@nexus/datoms-client', '@nexus/datoms-client/*'],
  message:
    'Only packages/connectors/datoms may import @nexus/datoms-client. The API, web and shared code never call DATOMS.',
};
const connectors = {
  group: ['@nexus/connectors-*'],
  message: 'Only apps/worker may import the source connectors.',
};
const connectorsDatoms = {
  group: ['@nexus/connectors-datoms', '@nexus/connectors-datoms/*'],
  message: 'Only apps/worker may import @nexus/connectors-datoms.',
};

const mocks = {
  group: ['msw', 'msw/*', '**/test', '**/test/**'],
  message:
    'MSW and apps/web/src/test/ are dev-only mocks. Only src/test/ and main.tsx (behind import.meta.env.DEV) may import them.',
};

const rule = (...patterns) => ['error', { patterns }];

// ---- The connector test kit: synthetic connectors and fixtures. Made-up data must never run in an app. ----
const kitMessage =
  'The connector test kit (@nexus/connectors-core/testing) is test-only: synthetic connectors and made-up fixtures. Import it from a test file, never from src (ADR 0020 decision 15).';
// The package entry, or a relative path into packages/connectors/core/testing.
const KIT_SPECIFIER = '^@nexus/connectors-core/testing(/|$)|(^|/)core/testing(/|$)';
// Inside the core package itself the folder is one or more levels up from src.
const KIT_SPECIFIER_IN_CORE = `${KIT_SPECIFIER}|^(\\.\\./)+testing(/|$)`;
// esquery regex literals cannot hold a slash: `.` stands for it.
const KIT_SELECTOR = 'connectors-core.testing|(^|.)core.testing(.|$)';
const KIT_SELECTOR_IN_CORE = `${KIT_SELECTOR}|^(\\.\\..)+testing(.|$)`;

const kitRules = (specifier, selector) => ({
  // Static `import … from` and `export … from`.
  '@typescript-eslint/no-restricted-imports': [
    'error',
    { patterns: [{ regex: specifier, message: kitMessage }] },
  ],
  // `import()`, `require()` and `import('…').Type`: the ways a setting could pull it in at run time.
  'no-restricted-syntax': [
    'error',
    { selector: `ImportExpression[source.value=/${selector}/]`, message: kitMessage },
    {
      selector: `CallExpression[callee.name='require'][arguments.0.value=/${selector}/]`,
      message: kitMessage,
    },
    { selector: `TSImportType Literal[value=/${selector}/]`, message: kitMessage },
  ],
});

/**
 * Everything that can run outside a test: the `src` folder of every app and every package, and every script
 * folder (the demo CLI included: no made-up data on the demo laptop). Tests live in `test/`, beside `src`.
 */
export const RUN_TIME_FOLDERS = [
  'apps/*/src/**',
  'packages/*/src/**',
  'packages/connectors/*/src/**',
  'db/src/**',
  'scripts/**',
  'apps/*/scripts/**',
  'packages/*/scripts/**',
  'packages/connectors/*/scripts/**',
  'db/scripts/**',
  'infra/**',
];

export const testKit = [
  { files: RUN_TIME_FOLDERS, rules: kitRules(KIT_SPECIFIER, KIT_SELECTOR) },
  {
    files: ['packages/connectors/core/src/**'],
    rules: kitRules(KIT_SPECIFIER_IN_CORE, KIT_SELECTOR_IN_CORE),
  },
];

const files = ['**/*.{ts,tsx,js,jsx,mjs,cjs}'];

export const boundaries = [
  // Default: nothing may import any of the three.
  { files, rules: { 'no-restricted-imports': rule(arcgis, datomsClient, connectors) } },
  // The one place ArcGIS is allowed.
  {
    files: ['apps/web/src/components/map/arcgis/**'],
    rules: { 'no-restricted-imports': rule(datomsClient, connectors, mocks) },
  },
  // Web source: no importing the dev-only mocks (they must never reach a production bundle).
  {
    files: ['apps/web/src/**'],
    ignores: [
      'apps/web/src/components/map/arcgis/**',
      'apps/web/src/test/**',
      'apps/web/src/main.tsx',
    ],
    rules: { 'no-restricted-imports': rule(arcgis, datomsClient, connectors, mocks) },
  },
  // The worker owns the connectors.
  { files: ['apps/worker/**'], rules: { 'no-restricted-imports': rule(arcgis, datomsClient) } },
  // The DATOMS connector wraps datoms-client and implements the core interface.
  {
    files: ['packages/connectors/datoms/**'],
    rules: { 'no-restricted-imports': rule(arcgis) },
  },
  // Core interface and test helpers may use the core package, nothing DATOMS-specific.
  {
    files: ['packages/connectors/core/**', 'packages/testing/**'],
    rules: { 'no-restricted-imports': rule(arcgis, datomsClient, connectorsDatoms) },
  },
  ...testKit,
];
