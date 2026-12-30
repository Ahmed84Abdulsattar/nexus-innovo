import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { takeBenchSecrets } from '../../lib/aps.js';
import { UsageError, flag, has } from '../../lib/args.js';
import { SPIKE_DIR } from '../../lib/paths.js';
import { parseLonLats, targetOfUrn, writeTarget } from '../find.js';
import { measure } from '../measure.js';
import { createRecorder } from '../recorder.js';
import { measureMarkdown } from '../report.js';
import { spikeAccess } from '../tokens.js';
import { labelFlag, readTarget, run, spikeFile } from './common.js';

const USAGE = `Usage: spike:measure --label <label> [--urn <urn> [--region US|EMEA] [--other-urn <urn>]]
                     [--location-unset] [--revit-default "<lon>,<lat>;<lon>,<lat>"]

Reads one model, read-only, through the Nexus connector's own code, and writes out/spike/<label>.json and .md
(and the raw files under out/spike/<label>/raw/). The model is out/spike/<label>.target.json (spike:find), or the
--urn given, which is then written as the target.
--location-unset     the person states that this model's Revit location was never set (S6).
--revit-default      [lon, lat] pairs read from Revit's own Location dialog (its <Default>, its UAE cities), for S6.`;

async function main(): Promise<void> {
  const secrets = takeBenchSecrets();
  const label = labelFlag() as string;
  const urn = flag('urn');
  const region = (flag('region') ?? 'US').toUpperCase();
  if (region !== 'US' && region !== 'EMEA') throw new UsageError('--region is US or EMEA.');
  const target = urn ? targetOfUrn(label, urn, region, flag('other-urn')) : await readTarget(label);
  if (urn) await writeTarget(target);
  if (target.source === 'forma' && !target.forma) {
    console.error(
      'note: a Forma URN given by hand: the pass test of the source download needs its project (spike:find --project).',
    );
  }
  const recorder = createRecorder();
  const access = spikeAccess(secrets, recorder.fetch);
  for (const problem of access.problems) console.error(`note: ${problem}`);
  console.error(`Measuring ${label} (${target.source}, ${target.region})…`);
  const started = Date.now();
  const result = await measure(target, access, recorder, {
    person: {
      locationUnset: has('location-unset'),
      revitDefaults: parseLonLats(flag('revit-default')),
    },
    rawDir: path.join(SPIKE_DIR, label, 'raw'),
  });
  await mkdir(SPIKE_DIR, { recursive: true });
  await writeFile(spikeFile(label, '.json'), `${JSON.stringify(result, null, 2)}\n`);
  await writeFile(spikeFile(label, '.md'), measureMarkdown(result));
  for (const f of result.findings) console.error(`  ${f.verdict.padEnd(7)} ${f.id}: ${f.title}`);
  console.error(
    `\nDone in ${((Date.now() - started) / 1000).toFixed(1)} s, ${recorder.requests.length} request(s).`,
  );
  console.error(`→ ${spikeFile(label, '.md')}`);
}

run(main, USAGE);
