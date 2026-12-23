import { Global, Module } from '@nestjs/common';
import { type BlobStore, createBlobStore } from '@nexus/blob-store';
import { WORKER_CONFIG, type WorkerConfig } from '../../config/env.js';

/** Inject with `@Inject(BLOB_STORE)`: the private file storage (`BlobStore` of `@nexus/blob-store`). */
export const BLOB_STORE = Symbol('BLOB_STORE');

/**
 * The worker's file storage, chosen by BLOB_STORE (docs/04): the same code and the same settings as the API.
 * Creating it makes no network call and no folder. With BLOB_STORE unset every use throws
 * `BlobStoreNotConfiguredError`, and nothing else in the worker is affected.
 */
@Global()
@Module({
  providers: [
    {
      provide: BLOB_STORE,
      useFactory: (config: WorkerConfig): BlobStore => createBlobStore(config.blob, config.appEnv),
      inject: [WORKER_CONFIG],
    },
  ],
  exports: [BLOB_STORE],
})
export class BlobModule {}
