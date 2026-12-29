import js from '@eslint/js';
import globals from 'globals';
import tseslint from 'typescript-eslint';

/**
 * THE BENCH'S OWN LINT (`pnpm --dir tools/model-bench lint`, run by the bench's CI job).
 *
 * The bench is outside the Nexus workspace, and its CI job installs only the bench's lockfile, so the repository's
 * config (`packages/config/eslint`, whose plugins are installed at the root) cannot be loaded from here. This is
 * a minimal copy of its core: the recommended rules of ESLint and typescript-eslint and the same two house rules.
 *
 * NOT NAMED `eslint.config.js` ON PURPOSE: the root's `pnpm lint` also covers these files with the root config,
 * and a nested `eslint.config.js` would be picked up for them by ESLint's look-up from the file (ESLint 10, or 9
 * with that flag), whose plugins the root's CI has not installed. The script passes this file with `-c`.
 */
export default tseslint.config(
  { ignores: ['node_modules/**', 'dist/**', '.cli-build/**', 'out/**', 'models/**'] },
  js.configs.recommended,
  tseslint.configs.recommended,
  {
    rules: {
      '@typescript-eslint/consistent-type-imports': ['error', { fixStyle: 'inline-type-imports' }],
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
    },
  },
  // The bench page runs in a browser; everything else (the CLI, the runner, the tests, the configs) in Node.
  { files: ['web/**'], languageOptions: { globals: { ...globals.browser } } },
  { ignores: ['web/**'], languageOptions: { globals: { ...globals.node } } },
);
