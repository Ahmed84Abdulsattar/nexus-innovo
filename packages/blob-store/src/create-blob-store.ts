import { createAzureBlobStore } from './azure-blob-store.js';
import type { BlobConfig } from './blob-config.js';
import type { BlobStore } from './blob-store.js';
import { BlobStoreNotConfiguredError } from './errors.js';
import { LocalBlobStore } from './local-blob-store.js';

const refuse = (): Promise<never> => Promise.reject(new BlobStoreNotConfiguredError());

/** The store of a process with no `BLOB_STORE` setting: it fails closed on every use. */
export class UnconfiguredBlobStore implements BlobStore {
  put = refuse;
  stageBlock = refuse;
  commitBlocks = refuse;
  stat = refuse;
  exists = refuse;
  read = refuse;
  copy = refuse;
  delete = refuse;
  deletePrefix = refuse;
}

/**
 * The store for a validated config. Makes no network call and creates no folder: both happen on first use.
 * `appEnv` is checked again by the local store itself, so a config built by hand cannot get round the rule.
 */
export function createBlobStore(config: BlobConfig, appEnv: string): BlobStore {
  switch (config.kind) {
    case 'azure':
      return createAzureBlobStore(config);
    case 'local':
      return new LocalBlobStore({ rootDir: config.rootDir, appEnv });
    case 'none':
      return new UnconfiguredBlobStore();
  }
}
