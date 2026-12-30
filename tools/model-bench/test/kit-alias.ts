import path from 'node:path';

/**
 * THE TEST KIT'S ALIAS FOR VITEST (P2-41a-PREP): the connector's own tests helpers import the core package's
 * `testing` entry; in the bench it is `test/spike/kit.ts`. Here, under test/, because only a test file may name the
 * kit (packages/config/test/test-kit-isolation.test.ts).
 */
export const kitAlias = (benchRoot: string): { find: RegExp; replacement: string } => ({
  find: /^@nexus\/connectors-core\/testing$/,
  replacement: path.join(benchRoot, 'test/spike/kit.ts'),
});
