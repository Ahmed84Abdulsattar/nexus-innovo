import { isAbsolute, parse, resolve } from 'node:path';
import { z } from 'zod';
import { blobAccountUrlProblem } from './azure-blob-store.js';
import { LOCAL_BLOB_STORE_ENVS } from './local-blob-store.js';

/**
 * The file storage settings (docs/04 "Environment variables"), the same for the API and the worker:
 *
 *   BLOB_STORE=azure   Azure Blob Storage with the app's managed identity. Needs BLOB_ACCOUNT_URL
 *                      (https://<account>.blob.core.windows.net). AZURE_CLIENT_ID, when set, picks the
 *                      user-assigned identity. There is no setting for a key, a connection string or a SAS.
 *   BLOB_STORE=local   A folder on this machine, BLOB_LOCAL_DIR (absolute). Only when APP_ENV=local.
 *   (unset)            No file storage. Every use fails with BlobStoreNotConfiguredError.
 *
 * A setting of the other kind is refused instead of ignored, so a half-edited .env cannot pick the wrong store.
 * Nothing here reads NODE_ENV.
 */
const blankToUndefined = (v: unknown): unknown =>
  typeof v === 'string' && v.trim() === '' ? undefined : v;

/** The zod fields. Each app spreads them into its own environment schema. */
export const blobEnvShape = {
  BLOB_STORE: z.preprocess(blankToUndefined, z.enum(['azure', 'local']).optional()),
  BLOB_ACCOUNT_URL: z.preprocess(blankToUndefined, z.string().trim().optional()),
  BLOB_LOCAL_DIR: z.preprocess(blankToUndefined, z.string().optional()),
  /** Other Azure libraries own this name; it is checked only when BLOB_STORE=azure uses it. */
  AZURE_CLIENT_ID: z.preprocess(blankToUndefined, z.string().trim().optional()),
};

export interface BlobEnv {
  BLOB_STORE?: 'azure' | 'local' | undefined;
  BLOB_ACCOUNT_URL?: string | undefined;
  BLOB_LOCAL_DIR?: string | undefined;
  AZURE_CLIENT_ID?: string | undefined;
}

export type BlobConfig =
  | { kind: 'none' }
  | {
      kind: 'azure';
      accountUrl: string;
      /** Client id of the user-assigned managed identity; undefined = the system-assigned identity. */
      managedIdentityClientId: string | undefined;
    }
  | { kind: 'local'; rootDir: string };

export interface BlobConfigProblem {
  /** The environment variable at fault. */
  variable: 'BLOB_STORE' | 'BLOB_ACCOUNT_URL' | 'BLOB_LOCAL_DIR' | 'AZURE_CLIENT_ID';
  /** Never holds the value. */
  message: string;
}

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Checks the parsed settings against `APP_ENV`. Returns the config, or the problems (then `config` is the safe
 * `none`). A problem names the variable and never its value.
 */
export function readBlobConfig(
  env: BlobEnv,
  appEnv: string,
): { config: BlobConfig; problems: BlobConfigProblem[] } {
  const problems: BlobConfigProblem[] = [];
  const none: BlobConfig = { kind: 'none' };

  if (env.BLOB_STORE === undefined) {
    for (const variable of ['BLOB_ACCOUNT_URL', 'BLOB_LOCAL_DIR'] as const) {
      if (env[variable] !== undefined) {
        problems.push({
          variable,
          message: 'is set but BLOB_STORE is not: set BLOB_STORE or remove it',
        });
      }
    }
    return { config: none, problems };
  }

  if (env.BLOB_STORE === 'local') {
    if (!LOCAL_BLOB_STORE_ENVS.includes(appEnv)) {
      problems.push({
        variable: 'BLOB_STORE',
        message: `"local" is allowed only when APP_ENV is ${LOCAL_BLOB_STORE_ENVS.join(' or ')}; use "azure"`,
      });
    }
    if (env.BLOB_ACCOUNT_URL !== undefined) {
      problems.push({
        variable: 'BLOB_ACCOUNT_URL',
        message: 'must not be set when BLOB_STORE=local',
      });
    }
    const dir = env.BLOB_LOCAL_DIR;
    if (dir === undefined) {
      problems.push({
        variable: 'BLOB_LOCAL_DIR',
        message: 'required when BLOB_STORE=local: an absolute folder',
      });
    } else if (!isAbsolute(dir) || resolve(dir) === parse(resolve(dir)).root) {
      problems.push({
        variable: 'BLOB_LOCAL_DIR',
        message: 'must be an absolute folder that is not a drive root',
      });
    }
    return problems.length > 0 || dir === undefined
      ? { config: none, problems }
      : { config: { kind: 'local', rootDir: resolve(dir) }, problems };
  }

  if (env.BLOB_LOCAL_DIR !== undefined) {
    problems.push({ variable: 'BLOB_LOCAL_DIR', message: 'must not be set when BLOB_STORE=azure' });
  }
  const url = env.BLOB_ACCOUNT_URL;
  if (url === undefined) {
    problems.push({
      variable: 'BLOB_ACCOUNT_URL',
      message: 'required when BLOB_STORE=azure: https://<account>.blob.core.windows.net',
    });
  } else {
    const problem = blobAccountUrlProblem(url);
    if (problem !== null)
      problems.push({ variable: 'BLOB_ACCOUNT_URL', message: `${problem} (value not shown)` });
  }
  const clientId = env.AZURE_CLIENT_ID;
  if (clientId !== undefined && !GUID.test(clientId)) {
    problems.push({
      variable: 'AZURE_CLIENT_ID',
      message: 'must be the client id (a GUID) of the managed identity',
    });
  }
  return problems.length > 0 || url === undefined
    ? { config: none, problems }
    : {
        config: {
          kind: 'azure',
          accountUrl: url.replace(/\/$/, ''),
          managedIdentityClientId: clientId,
        },
        problems,
      };
}
