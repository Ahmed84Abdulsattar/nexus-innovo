import { writeFile } from 'node:fs/promises';
import { UsageError } from '../../lib/args.js';
import { combinedSVerdicts, reportMarkdown, type ReportInputs } from '../report.js';
import type {
  SpikeCsp,
  SpikeMeasure,
  SpikeNetwork,
  SpikePageResult,
  ViewerKey,
} from '../shared/types.js';
import { labelsFlag, readJsonFile, run, spikeFile } from './common.js';

const USAGE = `Usage: spike:report --label <label> [--label <label> …]

Puts out/spike/<label>.json (spike:measure), .page-pinned.json and .page-preview.json (spike:page), the network
and the CSP records of each model together into ONE file: out/spike/<label>.report.md (or <a>+<b>.report.md for
several), one verdict per item, ready to paste into Q681, Q761, Q762 and the acceptance of P2-41a. Give several
models when one model cannot test every path: S2 needs a model with a refPointTransform, S3 one without a matrix
and with a non-zero angle. Reads files only: no request.`;

async function inputsOf(label: string): Promise<ReportInputs> {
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
  return { measure, pages, networks, csp };
}

async function main(): Promise<void> {
  const labels = labelsFlag();
  const models = await Promise.all(labels.map(inputsOf));
  const file = spikeFile(labels.join('+'), '.report.md');
  await writeFile(file, reportMarkdown(models));
  const { verdicts } = combinedSVerdicts(models);
  console.error(
    Object.entries(verdicts)
      .map(([id, v]) => `${id} ${v}`)
      .join(' · '),
  );
  for (const m of models) {
    if (m.pages.length === 0)
      console.error(
        `note: no page results for ${m.measure.label} yet (spike:page): S1 to S3, S7 and S10 stay UNKNOWN on it.`,
      );
  }
  console.error(`→ ${file}`);
}

run(main, USAGE);
