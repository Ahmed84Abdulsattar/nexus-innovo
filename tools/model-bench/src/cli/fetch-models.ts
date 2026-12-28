import { createHash } from 'node:crypto';
import { createWriteStream, existsSync } from 'node:fs';
import { mkdir, readFile, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import type { ReadableStream as NodeReadableStream } from 'node:stream/web';
import { pipeline } from 'node:stream/promises';
import { samplePath } from '../lib/samples-on-disk.js';
import { SAMPLE_HOSTS, SAMPLE_MODELS, type SampleModel } from '../lib/samples.js';

/**
 * `pnpm --filter @nexus/model-bench models:fetch [sample id …]`
 *
 * Downloads the public sample buildings (all of them, or the ones named) into `models/downloads/<id>/`, which git
 * ignores. A download is untrusted data: it is only written to its own folder, its size and SHA-256 must be the
 * pinned ones, and nothing in it is ever run.
 */
async function sha256(file: string): Promise<string> {
  return createHash('sha256')
    .update(await readFile(file))
    .digest('hex');
}

async function fetchSample(sample: SampleModel): Promise<void> {
  const target = samplePath(sample);
  if (existsSync(target) && (await sha256(target)) === sample.sha256) {
    console.log(`${sample.id}: already here (${sample.fileName})`);
    return;
  }
  const url = new URL(sample.url);
  if (url.protocol !== 'https:' || !SAMPLE_HOSTS.includes(url.hostname)) {
    throw new Error(`${sample.id}: ${url.hostname} is not an allowed download host.`);
  }
  await mkdir(path.dirname(target), { recursive: true });
  const partial = `${target}.part`;
  // No redirect is followed: the file must come from the pinned address on the allowed host.
  const response = await fetch(url, { redirect: 'error' });
  if (!response.ok || !response.body)
    throw new Error(`${sample.id}: the download answered ${response.status}.`);

  let received = 0;
  const limit = sample.bytes;
  const counted = Readable.fromWeb(response.body as NodeReadableStream).on(
    'data',
    (chunk: Buffer) => {
      received += chunk.length;
      if (received > limit)
        counted.destroy(new Error(`${sample.id}: the download is larger than expected.`));
    },
  );
  try {
    await pipeline(counted, createWriteStream(partial));
    const digest = await sha256(partial);
    if (received !== sample.bytes || digest !== sample.sha256) {
      throw new Error(
        `${sample.id}: the file is not the pinned one (size or SHA-256 differs). It was deleted.`,
      );
    }
    await rename(partial, target);
  } catch (error) {
    await rm(partial, { force: true });
    throw error;
  }
  console.log(
    `${sample.id}: ${(sample.bytes / 1024 / 1024).toFixed(1)} MB, ${sample.licence}. ${sample.attribution}`,
  );
}

async function main(): Promise<void> {
  const wanted = process.argv.slice(2);
  const unknown = wanted.filter((id) => !SAMPLE_MODELS.some((sample) => sample.id === id));
  if (unknown.length > 0) {
    console.error(
      `Unknown sample: ${unknown.join(', ')}. Known: ${SAMPLE_MODELS.map((s) => s.id).join(', ')}.`,
    );
    process.exit(2);
  }
  for (const sample of SAMPLE_MODELS) {
    if (wanted.length === 0 || wanted.includes(sample.id)) await fetchSample(sample);
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
