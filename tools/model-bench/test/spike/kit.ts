/**
 * THE SPIKE TESTS' `@nexus/connectors-core/testing`: the Autodesk-shaped synthetic fixtures of the connector test kit,
 * and nothing else of it (the rest of the kit needs `@nexus/shared`, which the bench does not install). The
 * connector's own fake (`packages/connectors/autodesk-forma/test/fake-autodesk.ts`) imports its fixtures by this name,
 * so the spike tests run against the same fake as the connector's tests. `vitest.config.ts` maps the name here.
 */
export * from '../../../../packages/connectors/core/testing/fixtures/autodesk.js';
export * from '../../../../packages/connectors/core/testing/fixtures/autodesk-tree.js';
export * from '../../../../packages/connectors/core/testing/fixtures/autodesk-viewer.js';
