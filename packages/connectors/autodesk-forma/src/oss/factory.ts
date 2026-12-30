import { TRANSLATE_JOB_SCOPES } from './translate-job.js';
import { AutodeskOssConnector, type AutodeskOssConnectorOptions } from './connector.js';
import { createAutodeskSignInClient, type AutodeskSignInClient } from '../sign-in.js';

/** The environment variables of the Forge bucket source (P2-OSS), by name. Values come from `.env` or Key Vault. */
export const AUTODESK_OSS_ENV = {
  /** Comma list of bucket keys. None: the source is not built. */
  buckets: 'AUTODESK_OSS_BUCKETS',
  /** The region of the converted copies: one of `AUTODESK_REGIONS`. Blank: `US`. */
  region: 'AUTODESK_OSS_REGION',
} as const;

/** The bucket keys of `AUTODESK_OSS_BUCKETS`: a comma list, spaces around each trimmed, blanks dropped. */
export function readOssBuckets(value: string | undefined): string[] {
  return [
    ...new Set(
      (value ?? '')
        .split(',')
        .map((part) => part.trim())
        .filter((part) => part !== ''),
    ),
  ];
}

/**
 * The worker's ONE sign-in client of a process that reads Forge buckets: the same application and service account
 * as Forma (the five `AUTODESK_*` variables), and the one write-like scope set of the conversion order allowed, with
 * the two-legged grant only (ADR 0027). The Forma connector and the bucket connector share it, so the token exchange
 * limit is shared too. The API never builds a client with job scopes.
 */
export function createAutodeskWorkerSignInClient(
  env: Readonly<Record<string, string | undefined>>,
  options: { withJobScopes: boolean; fetch?: typeof fetch; budgetShare?: number },
): AutodeskSignInClient {
  return createAutodeskSignInClient(env, {
    ...(options.withJobScopes ? { jobScopes: TRANSLATE_JOB_SCOPES } : {}),
    ...(options.fetch ? { fetch: options.fetch } : {}),
    ...(options.budgetShare !== undefined ? { budgetShare: options.budgetShare } : {}),
  });
}

/** The bucket connector, from a sign-in client and the buckets. No request is made here. */
export function createAutodeskOssConnector(
  signIn: AutodeskSignInClient,
  options: Omit<AutodeskOssConnectorOptions, 'signIn'>,
): AutodeskOssConnector {
  return new AutodeskOssConnector({ ...options, signIn });
}
