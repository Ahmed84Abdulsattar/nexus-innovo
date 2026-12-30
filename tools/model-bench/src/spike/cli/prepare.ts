import { existsSync, statSync } from 'node:fs';
import path from 'node:path';
import { ApsClient, takeBenchSecrets, toUrn, type ApsRegion } from '../../lib/aps.js';
import { UsageError, flag, has } from '../../lib/args.js';
import { writeTarget } from '../find.js';
import { labelFlag, run } from './common.js';

const USAGE = `Usage: spike:prepare <path to a .rvt file on this machine> --label <label> [--region US|EMEA] [--format svf|svf2] [--force]

THE UPLOAD ROUTE, ONLY IF NEEDED: Innovo's models are already in buckets, translated (spike:find). This uploads a
local Revit file to the spike's own bucket (temporary: Autodesk deletes it after 30 days), starts ONE translation
(default svf: the shape reader needs its .svf pack; the viewer reads it too) and waits for it, then writes
out/spike/<label>.target.json. A local path only: nothing is downloaded. Not a model of Innovo's: a sample Ahmed
provides or approves. Free tier for a few files (Q431). --force replaces a failed translation of the same file.`;

const POLL_MS = 15_000;
const WAIT_MS = 60 * 60_000;

/** An object key from a file name: the name's letters, digits, dots and dashes. */
const objectKeyOf = (file: string): string =>
  path
    .basename(file)
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 200) || 'model.rvt';

async function main(): Promise<void> {
  const secrets = takeBenchSecrets();
  const label = labelFlag() as string;
  const region: ApsRegion = (flag('region') ?? 'US').toUpperCase() === 'EMEA' ? 'EMEA' : 'US';
  const format = flag('format') ?? 'svf';
  if (format !== 'svf' && format !== 'svf2') throw new UsageError('--format is svf or svf2.');
  const values = new Set(['--label', '--region', '--format']);
  const file = process.argv
    .slice(2)
    .find((arg, i, all) => !arg.startsWith('--') && !values.has(all[i - 1] ?? ''));
  if (!file) throw new UsageError('The path of a .rvt file is needed.');
  if (/^[a-z]+:\/\//i.test(file))
    throw new UsageError('A local path only: the spike downloads nothing.');
  if (!existsSync(file) || !statSync(file).isFile()) throw new UsageError(`No file at ${file}.`);
  if (!/\.rvt$/i.test(file)) throw new UsageError('A Revit file (.rvt) is expected.');
  // Writes: the bench's own application only, never the product's (`takeWriteCredentials`).
  if (secrets.apsNames !== 'APS_*' || !secrets.aps) {
    throw new UsageError(
      "spike:prepare uploads and converts: it takes APS_CLIENT_ID and APS_CLIENT_SECRET (an application of the bench's own) only.",
    );
  }
  const aps = new ApsClient(secrets.aps);

  const bucketKey = aps.spikeBucketKey;
  const objectKey = objectKeyOf(file);
  const objectId = `urn:adsk.objects:os.object:${bucketKey}/${objectKey}`;
  const urn = toUrn(objectId);
  let reused = false;
  let uploadMs = 0;
  const before = await aps.manifest(urn, region);
  const translated =
    before.status === 'success' && before.derivatives.some((d) => d.outputType === format);
  if (translated && !has('force')) {
    reused = true;
    console.error(
      `${objectKey} is already in the spike's bucket and translated to ${format}: reused.`,
    );
  } else {
    console.error(
      `Uploading ${objectKey} (${(statSync(file).size / 1024 / 1024).toFixed(1)} MB) to the spike's bucket…`,
    );
    await aps.ensureBucket(region, { key: bucketKey, policy: 'temporary' });
    const t = Date.now();
    const uploaded = await aps.upload(
      objectKey,
      file,
      (f) => process.stderr.write(`\r  ${Math.round(f * 100)} %`),
      bucketKey,
    );
    uploadMs = Date.now() - t;
    process.stderr.write('\n');
    if (uploaded !== objectId)
      console.error('note: Autodesk named the object differently; its own id is used.');
    console.error(`Starting one ${format} translation (2D and 3D views)…`);
    await aps.startModelTranslation(toUrn(uploaded), region, { format, force: has('force') });
  }
  const finalUrn = urn;
  const t = Date.now();
  let state = before;
  while (!reused) {
    state = await aps.manifest(finalUrn, region);
    process.stderr.write(`\r  translation: ${state.status} ${state.progress}        `);
    if (state.status === 'success' || state.status === 'failed' || state.status === 'timeout')
      break;
    if (Date.now() - t > WAIT_MS)
      throw new Error('The translation did not finish within an hour: run again later.');
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
  process.stderr.write('\n');
  if (state.status !== 'success') throw new Error(`The translation ended as ${state.status}.`);
  const target = await writeTarget({
    label,
    source: 'bucket',
    urn: finalUrn,
    objectId,
    region,
    bucket: { bucketKey, objectKey, sizeBytes: statSync(file).size },
    prepared: {
      formats: [format],
      reused,
      uploadMs,
      translationMs: reused ? {} : { [format]: Date.now() - t },
    },
    writtenAt: new Date().toISOString(),
  });
  console.error(`→ ${target}`);
  console.log(finalUrn);
}

run(main, USAGE);
