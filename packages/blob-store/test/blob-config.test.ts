import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  AzureBlobStore,
  type BlobEnv,
  BlobStoreNotConfiguredError,
  blobEnvShape,
  createBlobStore,
  LocalBlobStore,
  LocalBlobStoreRefusedError,
  readBlobConfig,
  UnconfiguredBlobStore,
} from '../src/index.js';

const schema = z.object(blobEnvShape);
const read = (env: Record<string, string>, appEnv: string) =>
  readBlobConfig(schema.parse(env), appEnv);
const variables = (env: Record<string, string>, appEnv: string): string[] =>
  read(env, appEnv).problems.map((p) => p.variable);

const URL = 'https://stnexusdev.blob.core.windows.net';
const DIR = resolve('nexus-blob-config-test');

describe('blob settings', () => {
  it('unset (or blank) means no store, in every environment', () => {
    for (const appEnv of ['local', 'dev', 'prod']) {
      expect(read({}, appEnv)).toEqual({ config: { kind: 'none' }, problems: [] });
      expect(
        read({ BLOB_STORE: '', BLOB_ACCOUNT_URL: ' ', BLOB_LOCAL_DIR: '' }, appEnv).config,
      ).toEqual({
        kind: 'none',
      });
    }
    // AZURE_CLIENT_ID belongs to other Azure libraries too: alone it is no problem.
    expect(read({ AZURE_CLIENT_ID: 'anything' }, 'prod').problems).toEqual([]);
  });

  it('refuses an unknown store', () => {
    for (const BLOB_STORE of ['azurite', 'filesystem', 'AZURE', 's3', 'true']) {
      expect(schema.safeParse({ BLOB_STORE }).success, BLOB_STORE).toBe(false);
    }
  });

  it('refuses a store setting without BLOB_STORE', () => {
    expect(variables({ BLOB_ACCOUNT_URL: URL }, 'prod')).toEqual(['BLOB_ACCOUNT_URL']);
    expect(variables({ BLOB_LOCAL_DIR: DIR }, 'local')).toEqual(['BLOB_LOCAL_DIR']);
  });

  it('azure: needs the account address, takes the identity from AZURE_CLIENT_ID', () => {
    expect(read({ BLOB_STORE: 'azure', BLOB_ACCOUNT_URL: `${URL}/` }, 'prod')).toEqual({
      config: { kind: 'azure', accountUrl: URL, managedIdentityClientId: undefined },
      problems: [],
    });
    const id = '11111111-2222-4333-8444-555555555555';
    expect(
      read({ BLOB_STORE: 'azure', BLOB_ACCOUNT_URL: URL, AZURE_CLIENT_ID: id }, 'dev').config,
    ).toEqual({
      kind: 'azure',
      accountUrl: URL,
      managedIdentityClientId: id,
    });
    expect(variables({ BLOB_STORE: 'azure' }, 'prod')).toEqual(['BLOB_ACCOUNT_URL']);
    expect(
      variables({ BLOB_STORE: 'azure', BLOB_ACCOUNT_URL: URL, AZURE_CLIENT_ID: 'x' }, 'prod'),
    ).toEqual(['AZURE_CLIENT_ID']);
    expect(
      variables({ BLOB_STORE: 'azure', BLOB_ACCOUNT_URL: URL, BLOB_LOCAL_DIR: DIR }, 'local'),
    ).toEqual(['BLOB_LOCAL_DIR']);
  });

  it('azure: refuses an address with a SAS, a key, a path or another host, and never shows it', () => {
    for (const bad of [
      `${URL}?sv=2024-11-04&sig=SECRETSIG`,
      `${URL}/bim-served`,
      'http://stnexusdev.blob.core.windows.net',
      'https://example.com',
      'DefaultEndpointsProtocol=https;AccountName=x;AccountKey=SECRETSIG',
      'UseDevelopmentStorage=true',
    ]) {
      const result = read({ BLOB_STORE: 'azure', BLOB_ACCOUNT_URL: bad }, 'prod');
      expect(result.config).toEqual({ kind: 'none' });
      expect(result.problems.map((p) => p.variable)).toEqual(['BLOB_ACCOUNT_URL']);
      expect(JSON.stringify(result)).not.toContain('SECRETSIG');
    }
  });

  it('local: only when APP_ENV is local, by name', () => {
    expect(read({ BLOB_STORE: 'local', BLOB_LOCAL_DIR: DIR }, 'local')).toEqual({
      config: { kind: 'local', rootDir: DIR },
      problems: [],
    });
    for (const appEnv of ['dev', 'prod', 'demo', 'test', 'production', '']) {
      const result = read({ BLOB_STORE: 'local', BLOB_LOCAL_DIR: DIR }, appEnv);
      expect(result.config, appEnv).toEqual({ kind: 'none' });
      expect(result.problems.map((p) => p.variable)).toEqual(['BLOB_STORE']);
    }
  });

  it('local: does not look at NODE_ENV', () => {
    const before = process.env['NODE_ENV'];
    try {
      process.env['NODE_ENV'] = 'development';
      expect(variables({ BLOB_STORE: 'local', BLOB_LOCAL_DIR: DIR }, 'prod')).toEqual([
        'BLOB_STORE',
      ]);
      process.env['NODE_ENV'] = 'production';
      expect(variables({ BLOB_STORE: 'local', BLOB_LOCAL_DIR: DIR }, 'local')).toEqual([]);
    } finally {
      if (before === undefined) delete process.env['NODE_ENV'];
      else process.env['NODE_ENV'] = before;
    }
  });

  it('local: needs an absolute folder and no account address', () => {
    expect(variables({ BLOB_STORE: 'local' }, 'local')).toEqual(['BLOB_LOCAL_DIR']);
    expect(variables({ BLOB_STORE: 'local', BLOB_LOCAL_DIR: 'relative/dir' }, 'local')).toEqual([
      'BLOB_LOCAL_DIR',
    ]);
    expect(variables({ BLOB_STORE: 'local', BLOB_LOCAL_DIR: resolve('/') }, 'local')).toEqual([
      'BLOB_LOCAL_DIR',
    ]);
    expect(
      variables({ BLOB_STORE: 'local', BLOB_LOCAL_DIR: DIR, BLOB_ACCOUNT_URL: URL }, 'local'),
    ).toEqual(['BLOB_ACCOUNT_URL']);
  });
});

describe('createBlobStore', () => {
  it('makes the store of the config', () => {
    expect(
      createBlobStore(
        { kind: 'azure', accountUrl: URL, managedIdentityClientId: undefined },
        'prod',
      ),
    ).toBeInstanceOf(AzureBlobStore);
    expect(createBlobStore({ kind: 'local', rootDir: DIR }, 'local')).toBeInstanceOf(
      LocalBlobStore,
    );
    expect(createBlobStore({ kind: 'none' }, 'prod')).toBeInstanceOf(UnconfiguredBlobStore);
  });

  it('refuses a local config outside APP_ENV=local, even when the config was built by hand', () => {
    for (const appEnv of ['dev', 'prod']) {
      expect(() => createBlobStore({ kind: 'local', rootDir: DIR }, appEnv)).toThrow(
        LocalBlobStoreRefusedError,
      );
    }
  });

  it('with no store, every operation fails closed', async () => {
    const store = createBlobStore({ kind: 'none' }, 'prod');
    const ref = { container: 'bim-served', path: 'a.glb' } as const;
    const options = { contentType: 'model/gltf-binary' };
    for (const attempt of [
      store.put(ref, Buffer.from('x'), options),
      store.stageBlock(ref, 0, Buffer.from('x')),
      store.commitBlocks(ref, 1, options),
      store.stat(ref),
      store.exists(ref),
      store.read(ref),
      store.copy(ref, ref),
      store.delete(ref),
      store.deletePrefix('bim-incoming', 'a'),
    ]) {
      await expect(attempt).rejects.toThrow(BlobStoreNotConfiguredError);
    }
  });
});

// Keeps the type import used and proves the parsed shape fits the reader.
const _fits: BlobEnv = schema.parse({});
void _fits;
