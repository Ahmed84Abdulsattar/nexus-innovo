import { AutodeskFormaConnector, type AutodeskFormaConnectorOptions } from './connector.js';
import { createAutodeskSignInClient, type AutodeskSignInClientOptions } from './sign-in.js';

export interface CreateAutodeskFormaConnectorOptions extends Omit<
  AutodeskFormaConnectorOptions,
  'signIn'
> {
  signInOptions?: Omit<
    AutodeskSignInClientOptions,
    'serviceAccount' | 'fetch' | 'now' | 'budgetShare'
  >;
}

/**
 * The connector of a process, from its environment (`AUTODESK_*`, see `AUTODESK_ENV`).
 *
 * START-UP FAILS HERE, with `AutodeskConfigError`, when no service account is configured: the error names every
 * variable that is missing and never a value. No request is made here; the first token is asked for with the
 * first read.
 */
export function createAutodeskFormaConnector(
  env: Readonly<Record<string, string | undefined>>,
  options: CreateAutodeskFormaConnectorOptions = {},
): AutodeskFormaConnector {
  const { signInOptions, ...connectorOptions } = options;
  const signIn = createAutodeskSignInClient(env, {
    ...signInOptions,
    ...(options.fetch ? { fetch: options.fetch } : {}),
    ...(options.now ? { now: options.now } : {}),
    // The same share of Autodesk's limits for the token exchange as for every other class.
    ...(options.budgetShare !== undefined ? { budgetShare: options.budgetShare } : {}),
  });
  return new AutodeskFormaConnector({ ...connectorOptions, signIn });
}
