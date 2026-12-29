// Import-boundary rules (CLAUDE.md hard rules 2 and 7, docs/05, docs/sprints/S0.md S0-01).
//
//  - `@arcgis/*` only inside apps/web/src/components/map/arcgis/.
//  - `@nexus/datoms-client` only inside packages/connectors/datoms.
//  - `@nexus/connectors-*` only inside apps/worker (the connectors may use each other's core,
//    and packages/testing may use the core interface for its fake connector). This covers
//    `@nexus/connectors-autodesk-forma` and its `/sign-in` entry: never in apps/web. The ban holds for
//    `import … from`, and also for `import()`, `require()` and `import('…').Type` (`dynamicImports`).
//    One narrow exception (P2-38, ADR 0025 decision 6): `apps/api/src/modules/bim/autodesk/` may import
//    `@nexus/connectors-autodesk-forma/sign-in`, and nothing else of the connectors.
//  - No HTTP client in `apps/api/src` (ADR 0018 decision 9): no `fetch`, no `node:http(s)`, no client library.
//    The API calls nothing outside; the one outbound call it needs (the Autodesk viewer token) is made by the
//    connector's sign-in client.
//  - No `fetch` in `apps/worker/src` either (P2-40 review L1): the worker calls outside through a connector or a
//    client package only.
//
//  - The connector test kit (`@nexus/connectors-core/testing`, packages/connectors/core/testing/) only in
//    test files (`**/test/**`, `*.test.ts`) and the kit itself: banned in every other file of the
//    repository (ADR 0020 decision 15, P2-04).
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

const connectorsAutodesk = {
  group: ['@nexus/connectors-autodesk-forma', '@nexus/connectors-autodesk-forma/*'],
  message:
    'Only apps/worker may import @nexus/connectors-autodesk-forma (its sign-in client also in apps/api/src/modules/bim/autodesk/, P2-38).',
};

// ---- The API and Autodesk (P2-38). ----
const SIGN_IN_ONLY_MESSAGE =
  'apps/api/src/modules/bim/autodesk/ may import only @nexus/connectors-autodesk-forma/sign-in (ADR 0025 decision 6). Nothing else of the connectors.';
// Every connector package and entry, except exactly the sign-in entry.
const connectorsButSignIn = {
  regex: '^@nexus/connectors-(?!autodesk-forma/sign-in$)',
  message: SIGN_IN_ONLY_MESSAGE,
};
// The same for `import()`, `require()` and `import('…').Type` (esquery: `.` stands for the slash).
const DYNAMIC_BUT_SIGN_IN = '^@nexus.connectors-(?!autodesk-forma.sign-in$)';
const API_AUTODESK_FOLDER = 'apps/api/src/modules/bim/autodesk/**';

const connectorsButKit = {
  regex: '^@nexus/connectors-(?!core/testing$)',
  message:
    'apps/api/test may import only the connector test kit (@nexus/connectors-core/testing). Only apps/worker may import the source connectors.',
};

const HTTP_CLIENT_MESSAGE =
  'The API makes no outbound HTTP call of its own (ADR 0018 decision 9, ADR 0025 decision 6). Only the worker calls outside; the Autodesk viewer token is asked for by the sign-in client of @nexus/connectors-autodesk-forma.';
const httpClientPaths = [
  // Types of the incoming request are fine; anything that can make a request is not.
  { name: 'node:http', allowImportNames: ['IncomingHttpHeaders'], message: HTTP_CLIENT_MESSAGE },
  { name: 'http', allowImportNames: ['IncomingHttpHeaders'], message: HTTP_CLIENT_MESSAGE },
  ...[
    'node:https',
    'https',
    'node:http2',
    'http2',
    'undici',
    'axios',
    'got',
    'node-fetch',
    'ky',
  ].map((name) => ({ name, message: HTTP_CLIENT_MESSAGE })),
];
const apiRule = (...patterns) => ['error', { patterns, paths: httpClientPaths }];
const noFetch = [
  'error',
  { name: 'fetch', message: HTTP_CLIENT_MESSAGE },
  { name: 'XMLHttpRequest', message: HTTP_CLIENT_MESSAGE },
];
// The same two, reached through the global object: `globalThis.fetch(...)`, `global.fetch`, `self.fetch`.
const noFetchProperty = [
  'error',
  ...['globalThis', 'global', 'self', 'window'].flatMap((object) =>
    ['fetch', 'XMLHttpRequest'].map((property) => ({
      object,
      property,
      message: HTTP_CLIENT_MESSAGE,
    })),
  ),
];

// The worker (P2-40 review L1): it does call outside, but only through a connector or a client package. Its own
// source holds no `fetch`, so a request that no budget counts and no guard reads cannot be written there.
const WORKER_FETCH_MESSAGE =
  'The worker calls outside only through a connector package (packages/connectors/*, packages/datoms-client), which holds the addresses and the request budget. No fetch in apps/worker/src.';
const withMessage = (entries, message) => [
  'error',
  ...entries.slice(1).map((entry) => ({ ...entry, message })),
];
const noFetchWorker = withMessage(noFetch, WORKER_FETCH_MESSAGE);
const noFetchPropertyWorker = withMessage(noFetchProperty, WORKER_FETCH_MESSAGE);

const mocks = {
  group: ['msw', 'msw/*', '**/test', '**/test/**'],
  message:
    'MSW and apps/web/src/test/ are dev-only mocks. Only src/test/ and main.tsx (behind import.meta.env.DEV) may import them.',
};

const rule = (...patterns) => ['error', { patterns }];

const files = ['**/*.{ts,tsx,js,jsx,mjs,cjs}'];

// ---- The connector test kit: synthetic connectors and fixtures. Made-up data must never run in an app. ----
const kitMessage =
  'The connector test kit (@nexus/connectors-core/testing) is test-only: synthetic connectors and made-up fixtures. Import it from a test file, never from src (ADR 0020 decision 15).';
// The package entry, or a relative path into packages/connectors/core/testing.
const KIT_SPECIFIER = '^@nexus/connectors-core/testing(/|$)|(^|/)core/testing(/|$)';
// Inside the core package itself ANY relative path that has a `testing` folder in it is the kit: `../testing`
// from src, `./testing` from a file of the package root (vitest.config.ts), and the roundabout ways
// (`./src/../testing`, `.//testing`). The package has no other folder of that name.
const KIT_SPECIFIER_IN_CORE = `${KIT_SPECIFIER}|^\\.{1,2}/(.*/)?testing(/|$)`;
// esquery regex literals cannot hold a slash: `.` stands for it.
const KIT_SELECTOR = 'connectors-core.testing|(^|.)core.testing(.|$)';
// The same pattern as KIT_SPECIFIER_IN_CORE, the slash written as its escape (\u002F) so it stays exact.
const KIT_SELECTOR_IN_CORE = `${KIT_SELECTOR}|^\\.{1,2}\\u002F(.*\\u002F)?testing(\\u002F|$)`;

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

// ---- The connector packages by `import()`, `require()` and `import('…').Type` (P2-29 review, L7). ----
// `no-restricted-imports` sees only static `import … from` and `export … from`. A connector loaded at run time
// would pass it. So the same bans are said a second time for the other ways of loading a package. They share the
// rule id `no-restricted-syntax` with the kit ban, so the blocks below (`dynamicImports`) list BOTH for a folder.
// esquery regex literals cannot hold a slash: the patterns stop at the package name (`(.|$)` = a slash or the end).
const DYNAMIC_ANY_CONNECTOR = '^@nexus.connectors-';
const DYNAMIC_DATOMS = '^@nexus.connectors-datoms(.|$)';
const DYNAMIC_AUTODESK = '^@nexus.connectors-autodesk-forma(.|$)';
// A connector folder may load ITSELF and the core; every other connector package is banned there, also ones that
// are added later.
const dynamicOtherThan = (own) => `^@nexus.connectors-(?!(core|${own})(.|$))`;

const dynamicBans = (selector, message) => [
  { selector: `ImportExpression[source.value=/${selector}/]`, message },
  { selector: `CallExpression[callee.name='require'][arguments.0.value=/${selector}/]`, message },
  { selector: `TSImportType Literal[value=/${selector}/]`, message },
];

/** Folder by folder, the connector packages that may not be loaded at run time. The same as the static bans. */
const DYNAMIC_AREAS = [
  { files, bans: dynamicBans(DYNAMIC_ANY_CONNECTOR, connectors.message) },
  // The worker owns the connectors.
  { files: ['apps/worker/**'], bans: [] },
  // The API's Autodesk folder: the sign-in entry only (P2-38).
  { files: [API_AUTODESK_FOLDER], bans: dynamicBans(DYNAMIC_BUT_SIGN_IN, SIGN_IN_ONLY_MESSAGE) },
  {
    files: ['packages/connectors/datoms/**'],
    bans: dynamicBans(dynamicOtherThan('datoms'), connectors.message),
  },
  {
    files: ['packages/connectors/autodesk-forma/**'],
    bans: dynamicBans(dynamicOtherThan('autodesk-forma'), connectors.message),
  },
  {
    files: ['packages/testing/**'],
    bans: [
      ...dynamicBans(DYNAMIC_DATOMS, connectorsDatoms.message),
      ...dynamicBans(DYNAMIC_AUTODESK, connectorsAutodesk.message),
    ],
  },
  {
    files: ['packages/connectors/core/**'],
    kitSelector: KIT_SELECTOR_IN_CORE,
    bans: dynamicBans(dynamicOtherThan('core'), connectors.message),
  },
];

const syntaxRule = (bans) => (bans.length > 0 ? ['error', ...bans] : 'off');

/**
 * `no-restricted-syntax` for every folder: the connector bans everywhere (test files too), and the kit ban added
 * to them in every file that is not a test. Flat config takes the LAST matching block, so the blocks with the kit
 * ban come last.
 */
const dynamicImports = () => [
  ...DYNAMIC_AREAS.map((area) => ({
    files: area.files,
    rules: { 'no-restricted-syntax': syntaxRule(area.bans) },
  })),
  ...DYNAMIC_AREAS.map((area) => ({
    files: area.files,
    ignores: TEST_KIT_ALLOWED,
    rules: {
      'no-restricted-syntax': syntaxRule([
        ...kitRules('', area.kitSelector ?? KIT_SELECTOR)['no-restricted-syntax'].slice(1),
        ...area.bans,
      ]),
    },
  })),
];

/**
 * The ONLY places that may import the kit: test folders, test files and the kit itself. The ban is on every other
 * file of the repository, so a new folder (an app, a package, a script folder) is covered the day it is made,
 * with no list to keep up to date.
 */
export const TEST_KIT_ALLOWED = [
  '**/test/**',
  '**/*.test.ts',
  'packages/connectors/core/testing/**',
];

export const testKit = [
  {
    files: ['**/*.{ts,tsx,js,jsx,mjs,cjs}'],
    ignores: TEST_KIT_ALLOWED,
    rules: kitRules(KIT_SPECIFIER, KIT_SELECTOR),
  },
  {
    files: ['packages/connectors/core/**'],
    ignores: TEST_KIT_ALLOWED,
    rules: kitRules(KIT_SPECIFIER_IN_CORE, KIT_SELECTOR_IN_CORE),
  },
];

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
  // The API source: the same bans, and no HTTP client (ADR 0018 decision 9).
  {
    files: ['apps/api/src/**'],
    rules: {
      'no-restricted-imports': apiRule(arcgis, datomsClient, connectors),
      'no-restricted-globals': noFetch,
      'no-restricted-properties': noFetchProperty,
    },
  },
  // Its Autodesk folder (P2-38): the connector's sign-in entry, and nothing else of the connectors. Still no
  // HTTP client: the sign-in client makes the call.
  {
    files: [API_AUTODESK_FOLDER],
    rules: { 'no-restricted-imports': apiRule(arcgis, datomsClient, connectorsButSignIn) },
  },
  // The API's tests may use the connector test kit (the Autodesk-shaped fixtures of P2-40, for the fake Autodesk
  // of the model access tests), and nothing else of the connectors.
  {
    files: ['apps/api/test/**'],
    rules: { 'no-restricted-imports': rule(arcgis, datomsClient, connectorsButKit) },
  },
  // The worker owns the connectors.
  { files: ['apps/worker/**'], rules: { 'no-restricted-imports': rule(arcgis, datomsClient) } },
  // Its source makes no request of its own: no `fetch`, also not through the global object (P2-40 review L1).
  {
    files: ['apps/worker/src/**'],
    rules: {
      'no-restricted-globals': noFetchWorker,
      'no-restricted-properties': noFetchPropertyWorker,
    },
  },
  // The DATOMS connector wraps datoms-client and implements the core interface.
  {
    files: ['packages/connectors/datoms/**'],
    rules: { 'no-restricted-imports': rule(arcgis, connectorsAutodesk) },
  },
  // Core interface and test helpers may use the core package, nothing DATOMS-specific.
  {
    files: ['packages/connectors/core/**', 'packages/testing/**'],
    rules: {
      'no-restricted-imports': rule(arcgis, datomsClient, connectorsDatoms, connectorsAutodesk),
    },
  },
  // The Autodesk connector (P2-29, ADR 0025) implements the core interface. It may use the core package and
  // nothing else of the connectors, and nothing of DATOMS. Only apps/worker may import it (the default ban above);
  // apps/web never may. Its sign-in client alone may be imported by apps/api/src/modules/bim/autodesk/ (the block
  // of that folder above, P2-38).
  {
    files: ['packages/connectors/autodesk-forma/**'],
    rules: { 'no-restricted-imports': rule(arcgis, datomsClient, connectorsDatoms) },
  },
  ...testKit,
  // After the kit blocks: the same rule id, with the connector bans added (see `dynamicImports`).
  ...dynamicImports(),
];
