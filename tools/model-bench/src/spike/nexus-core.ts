/**
 * THE SPIKE'S `@nexus/connectors-core` (P2-41a-PREP). The bench is outside the Nexus workspace and installs only its
 * own lockfile, so the workspace package cannot be resolved from here. The spike reads Autodesk through the
 * connector's own code (`packages/connectors/autodesk-forma/src`), and that code needs only these parts of the core,
 * which need nothing but Node: the request budget (a runtime class) and the types of the model source, the health and
 * the shape reader.
 *
 * `tsconfig.json`, `vitest.config.ts`, `vite.config.ts` and `vite.spike.config.ts` map the package name to this file.
 * Nothing else of the core comes in, so nothing of `@nexus/shared` (and its dependencies) does either.
 */
export * from '../../../../packages/connectors/core/src/request-budget.js';
export type * from '../../../../packages/connectors/core/src/connector-health.js';
export type * from '../../../../packages/connectors/core/src/model-source-connector.js';
export type * from '../../../../packages/connectors/core/src/model-shape-reader.js';
