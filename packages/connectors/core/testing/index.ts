/**
 * THE TEST-ONLY KIT of the connector interfaces (ADR 0020 decision 15, docs/07b-other-sources.md section 6).
 *
 * Import it as `@nexus/connectors-core/testing`, from test files only. It holds:
 * - the contract tests every connector of an interface must pass (`describe…ConnectorContract`), and the pure
 *   checks behind them;
 * - synthetic connectors, for job tests with no vendor;
 * - synthetic fixtures, one set per interface, the model source one shaped like Autodesk's answers.
 *   `fixtures/autodesk-viewer.ts` adds what the viewer route reads: a manifest, the level data, a token answer
 *   and a 429 (P2-40). `fixtures/oss-buckets.ts` is a fake Forge (OSS) bucket store with its `fetch` (P2-OSS).
 *
 * It can never run in an app:
 * - a lint rule forbids importing it from the `src` folder of every app and every package;
 * - it is not in the package's `files`, so `pnpm deploy` leaves it out of every image;
 * - it imports `vitest`, a dev dependency that no image has;
 * - nothing in the apps reads a setting or an environment variable that could name it.
 *
 * Everything in it is made up. There is no sample data in any running Nexus.
 */
export * from './contract/checks.js';
export * from './contract/daily-fact.js';
export * from './contract/camera.js';
export * from './contract/model-source.js';
export * from './contract/model-shape.js';
export * from './synthetic-daily-fact-connector.js';
export * from './synthetic-camera-connector.js';
export * from './synthetic-model-source-connector.js';
export * from './synthetic-model-zone-reader.js';
export * from './synthetic-model-shape-reader.js';
export * from './fixtures/daily-facts.js';
export * from './fixtures/cameras.js';
export * from './fixtures/autodesk.js';
export * from './fixtures/autodesk-tree.js';
export * from './fixtures/autodesk-viewer.js';
export * from './fixtures/oss-buckets.js';
