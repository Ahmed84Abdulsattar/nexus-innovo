/**
 * Build-time guards for the web app's environment (S0-09 security review L2, L3). Everything with
 * a `VITE_` prefix is copied into the browser bundle, so only names on this list may exist.
 */
export const ALLOWED_VITE_VARS = [
  'VITE_API_BASE_URL',
  'VITE_ENTRA_TENANT_ID',
  'VITE_ENTRA_API_SCOPE',
  'VITE_ENTRA_WEB_CLIENT_ID',
] as const;

/**
 * Set by Vite itself, not by us: when a .env file contains NODE_ENV, Vite exposes it as
 * VITE_USER_NODE_ENV ("development" / "production"). It carries no secret, so it is always allowed.
 */
export const VITE_INTERNAL_VARS = ['VITE_USER_NODE_ENV'] as const;

/**
 * Allowed in serve mode only, never in a build (a build fails when one is set, empty placeholders
 * excepted): the local sign-in switch (VITE_AUTH_MODE=dev) and the mock switch
 * (VITE_USE_MOCKS=false).
 */
export const DEV_ONLY_VITE_VARS = ['VITE_AUTH_MODE', 'VITE_USE_MOCKS'] as const;

/**
 * Removed in S1-11 and read by nothing: the map key now comes only from the API's /v1/config
 * (`ARCGIS_API_KEY`). A developer's old `.env` may still hold it, so serve mode ignores it (it
 * is never used), while a build with a value fails so that a key can never be bundled.
 */
export const REMOVED_VITE_VARS = ['VITE_DEV_ARCGIS_API_KEY'] as const;

export interface EnvGuardInput {
  command: 'build' | 'serve';
  /** `process.env.NODE_ENV` when the config is evaluated. */
  nodeEnv: string | undefined;
  /** `loadEnv(mode, envDir, 'VITE_')`. */
  env: Record<string, string>;
}

/** Throws when the environment could put a secret or a dev-only value into a build. Never prints values. */
export function assertWebEnv({ command, nodeEnv, env }: EnvGuardInput): void {
  // A build with NODE_ENV=development keeps `import.meta.env.DEV` true, which would pull the MSW
  // mock and the local sign-in code into dist/.
  if (command === 'build' && nodeEnv === 'development') {
    throw new Error(
      'A build must not run with NODE_ENV=development (it would bundle the dev mocks).',
    );
  }
  const allowed = new Set<string>([...ALLOWED_VITE_VARS, ...VITE_INTERNAL_VARS]);
  for (const name of Object.keys(env)) {
    // Vite sets this from NODE_ENV in .env: a build with 'development' would keep the dev branches.
    if (command === 'build' && name === 'VITE_USER_NODE_ENV' && env[name] === 'development') {
      throw new Error(
        'A build must not run with VITE_USER_NODE_ENV=development (it would bundle the dev code).',
      );
    }
    if (allowed.has(name)) continue;
    if ((REMOVED_VITE_VARS as readonly string[]).includes(name)) {
      if (command === 'serve' || !env[name]) continue;
      throw new Error(
        `${name} was removed and must not be set in a build (it would put a key in the bundle). ` +
          'Rename it to ARCGIS_API_KEY in your git-ignored .env; the API serves it through /v1/config.',
      );
    }
    if (command === 'serve' && (DEV_ONLY_VITE_VARS as readonly string[]).includes(name)) continue;
    if ((DEV_ONLY_VITE_VARS as readonly string[]).includes(name) && !env[name]) continue; // empty placeholder from .env.example
    throw new Error(
      `${name} is not an allowed VITE_ variable. VITE_ values are public in the browser bundle; ` +
        `allowed: ${[...ALLOWED_VITE_VARS].join(', ')}` +
        `${command === 'serve' ? ` (and ${DEV_ONLY_VITE_VARS.join(', ')} in dev)` : ''}.`,
    );
  }
}
