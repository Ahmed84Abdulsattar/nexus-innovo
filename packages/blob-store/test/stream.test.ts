import { PassThrough, Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { BlobStoreError } from '../src/index.js';
import { guardStream } from '../src/stream.js';

const safe = (): Error => new BlobStoreError('safe');
async function text(stream: Readable): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}
const caught = async (attempt: Promise<unknown>): Promise<Error> =>
  attempt.then(
    () => {
      throw new Error('did not fail');
    },
    (error: unknown) => error as Error,
  );

describe('guardStream', () => {
  it('passes the bytes of a source that ends', async () => {
    expect(
      await text(guardStream(Readable.from([Buffer.from('ab'), Buffer.from('cd')]), safe)),
    ).toBe('abcd');
    expect(await text(guardStream(Readable.from([]), safe))).toBe('');
  });

  it('replaces an error of the source', async () => {
    const source = new PassThrough();
    const guarded = guardStream(source, safe);
    source.write('half');
    source.destroy(new Error('https://account.blob.core.windows.net/?sig=SECRET'));
    const error = await caught(text(guarded));
    expect(error).toBeInstanceOf(BlobStoreError);
    expect(error.message).toBe('safe');
  });

  it('fails when the source closes before its end with no error', async () => {
    const source = new PassThrough();
    const guarded = guardStream(source, safe);
    source.write('half');
    source.destroy();
    const error = await caught(text(guarded));
    expect(error).toBeInstanceOf(BlobStoreError);
    expect(error.message).toBe('The blob stream closed before its end.');
    expect(guarded.destroyed).toBe(true);
  });

  it('a second error of the source still finds a listener', async () => {
    const source = new PassThrough();
    const guarded = guardStream(source, safe);
    source.emit('error', new Error('first'));
    expect(() => source.emit('error', new Error('second'))).not.toThrow();
    expect((await caught(text(guarded))).message).toBe('safe');
  });

  it('closing the returned stream closes the source, with no error', async () => {
    const source = new PassThrough();
    const guarded = guardStream(source, safe);
    const errors: unknown[] = [];
    guarded.on('error', (error) => errors.push(error));
    guarded.destroy();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(source.destroyed).toBe(true);
    expect(errors).toEqual([]);
  });
});
