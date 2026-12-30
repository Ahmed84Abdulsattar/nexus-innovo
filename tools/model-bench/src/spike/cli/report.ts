import { writeFile } from 'node:fs/promises';
import { UsageError } from '../../lib/args.js';
import { reportMarkdown, sVerdicts } from '../report.js';
import type {
  SpikeCsp,
  SpikeMeasure,
  SpikeNetwork,
  SpikePageResult,
  ViewerKey,
} from '../shared/types.js';
import { labelFlag, readJsonFile, run, spikeFile } from './common.js';

const USAGE = `Usage: spike:report --label <label>

Puts out/spike/<label>.json (spike:measure), .page-pinned.json and .page-preview.json (spike:page), the network
and the CSP records together into out/spike/<label>.report.md: one verdict per item, ready to paste into Q681,
Q761, Q762 and the acceptance of P2-41a. Reads files only: no request.`;

async function main(): Promise<void> {
  const label = labelFlag() as string;
  const measure = await readJsonFile<SpikeMeasure>(spikeFile(label, '.json'));
  if (!measure)
    throw new UsageError(`No measure for "${label}": run spike:measure --label ${label} first.`);
  const keys: ViewerKey[] = ['pinned', 'preview'];
  const pages = (
    await Promise.all(
      keys.map((k) => readJsonFile<SpikePageResult>(spikeFile(label, `.page-${k}.json`))),
    )
  ).filter((p): p is SpikePageResult => p !== null);
  const networks = (
    await Promise.all(
      keys.map((k) => readJsonFile<SpikeNetwork>(spikeFile(label, `.network-${k}.json`))),
    )
  ).filter((n): n is SpikeNetwork => n !== null);
  const csp = await readJsonFile<SpikeCsp>(spikeFile(label, '.csp.json'));
  const file = spikeFile(label, '.report.md');
  await writeFile(file, reportMarkdown({ measure, pages, networks, csp }));
  const s = sVerdicts(measure, pages);
  console.error(
    Object.entries(s)
      .map(([id, v]) => `${id} ${v}`)
      .join(' · '),
  );
  if (pages.length === 0)
    console.error('note: no page results yet (spike:page): S1 to S3, S7 and S10 stay UNKNOWN.');
  console.error(`→ ${file}`);
}

run(main, USAGE);
