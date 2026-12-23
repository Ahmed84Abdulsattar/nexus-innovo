import { Global, Module } from '@nestjs/common';
import { type BlobStore, createBlobStore } from '@nexus/blob-store';
import { APP_CONFIG, type AppConfig } from '../../config/env.js';

/** Inject with `@Inject(BLOB_STORE)`: the private file storage (`BlobStore` of `@nexus/blob-store`). */
export const BLOB_STORE = Symbol('BLOB_STORE');

/**
 * The API's file storage, chosen by BLOB_STORE (docs/04). Creating it makes no network call and no folder. With
 * BLOB_STORE unset every use throws `BlobStoreNotConfiguredError`.
 */
@Global()
@Module({
  providers: [
    {
      provide: BLOB_STORE,
      useFactory: (config: AppConfig): BlobStore => createBlobStore(config.blob, config.appEnv),
      inject: [APP_CONFIG],
    },
  ],
  exports: [BLOB_STORE],
})
export class BlobModule {}
