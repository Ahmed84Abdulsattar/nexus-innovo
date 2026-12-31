import { TRANSLATE_JOB_SCOPES } from './translate-job.js';
import { AutodeskOssConnector, type AutodeskOssConnectorOptions } from './connector.js';
import { createAutodeskSignInClient, type AutodeskSignInClient } from '../sign-in.js';
import { OSS_BUCKET_KEY } from '../endpoints.js';

/** The environment variables of the Forge bucket source (P2-OSS), by name. Values come from `.env` or Key Vault. */
export const AUTODESK_OSS_ENV = {
  /** Comma list of bucket keys. None: the source is not built. */
  buckets: 'AUTODESK_OSS_BUCKETS',
  /** The region of the converted copies: one of `AUTODESK_REGIONS`. Blank: `US`. */
  region: 'AUTODESK_OSS_REGION',
} as const;

/** The most buckets `AUTODESK_OSS_BUCKETS` may name. */
export const OSS_BUCKETS_MAX = 20;

/** What `AUTODESK_OSS_BUCKETS` says: the valid bucket keys, and the 1-based positions of the entries that are not one. */
export interface OssBucketList {
  /** The bucket keys, each once, in their order. */
  keys: string[];
  /** The position (1 = first) of each entry that is not a bucket key. Positions only: an entry is never echoed. */
  invalid: number[];
}

/**
 * THE parser of `AUTODESK_OSS_BUCKETS` (Q815): the worker's config and `pnpm keys:check autodesk` both use it. A comma
 * list; spaces around an entry are trimmed and empty entries dropped. Each entry must be a whole bucket key
 * (`OSS_BUCKET_KEY`: 3 to 128 of `a-z`, `0-9`, `-`, `_`, `.`), so a space or a semicolon inside one makes it invalid,
 * never two buckets. A key named twice is kept once.
 */
export function parseOssBuckets(value: string | undefined): OssBucketList {
  const entries = (value ?? '')
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part !== '');
  const invalid = entries.flatMap((entry, i) => (OSS_BUCKET_KEY.test(entry) ? [] : [i + 1]));
  return { keys: [...new Set(entries.filter((entry) => OSS_BUCKET_KEY.test(entry)))], invalid };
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
