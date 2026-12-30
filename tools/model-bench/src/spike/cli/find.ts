import { APP_ENV } from '../../lib/aps.js';
import { UsageError, flag, has } from '../../lib/args.js';
import {
  bucketTarget,
  findBuckets,
  findForma,
  formaTarget,
  megabytes,
  rankObjects,
  writeTarget,
} from '../find.js';
import { countByKind, createRecorder } from '../recorder.js';
import { connectorOver, spikeAccess, takeSpikeSecrets } from '../tokens.js';
import { labelFlag, run } from './common.js';

const USAGE = `Usage: spike:find [--label <label>] [--bucket <bucket key>] [--pick <object key>]
                  [--forma] [--project <Forma project name or id>] [--max-objects <n>] [--max-manifests <n>]

Lists, read-only, the buckets and objects the APS application can see (names, sizes, translation state) and, with
--forma or --project, the Forma hubs and projects the account can see. With --label it picks one model and writes
out/spike/<label>.target.json: the object named by --pick, else the best translated one (SVF first, then a Revit
file, then the largest); with --project, the newest Revit version of that Forma project instead.`;

async function main(): Promise<void> {
  // The secrets leave the environment first, whatever happens next.
  const secrets = takeSpikeSecrets();
  const label = labelFlag(false);
  const bucket = flag('bucket');
  const pick = flag('pick');
  const project = flag('project');
  const wantForma = has('forma') || project !== undefined;
  const maxObjects = Number(flag('max-objects') ?? '200');
  const maxManifests = Number(flag('max-manifests') ?? '40');
  if (
    !Number.isInteger(maxObjects) ||
    maxObjects < 1 ||
    !Number.isInteger(maxManifests) ||
    maxManifests < 0
  ) {
    throw new UsageError('--max-objects and --max-manifests are whole numbers.');
  }
  const recorder = createRecorder();
  const access = spikeAccess(secrets, recorder.fetch);
  for (const problem of access.problems) console.error(`note: ${problem}`);
  console.error(
    `Credentials: ${secrets.apsNames ?? 'none'}${access.serviceAccount ? ' and the service account' : ''}.`,
  );

  let written = false;
  if (access.twoLegged && project === undefined) {
    console.error('\nBuckets of the application (both regions):');
    const found = await findBuckets({ fetch: recorder.fetch }, access.twoLegged, {
      maxObjects,
      maxManifests,
      ...(bucket ? { bucket } : {}),
    });
    console.error(
      `  bucket list: ${Object.entries(found.bucketListStatus)
        .map(([r, s]) => `${r} ${s}`)
        .join(', ')}`,
    );
    for (const b of found.buckets) {
      console.error(
        `  ${b.bucketKey} (${b.region}, ${b.policyKey ?? '—'}): list ${b.listStatus}${b.truncated ? ', more objects than listed' : ''}`,
      );
    }
    const ranked = rankObjects(found.objects);
    console.error(
      ranked.length === 0
        ? '  No object.'
        : '\n  Objects (best first): translation state, outputs, size',
    );
    for (const o of ranked) {
      const state =
        o.manifestStatus === null
          ? 'not checked'
          : o.manifestStatus === 404
            ? 'not translated'
            : `${o.state ?? o.manifestStatus} ${o.progress ?? ''}`.trim();
      console.error(
        `  ${o.bucketKey}/${o.objectKey}: ${state}; ${o.outputTypes.join('+') || '—'}; ${megabytes(o.sizeBytes)}`,
      );
    }
    if (label) {
      const chosen = pick
        ? ranked.find(
            (o) => o.objectKey === pick && (bucket === undefined || o.bucketKey === bucket),
          )
        : ranked.find((o) => o.state === 'success');
      if (!chosen) {
        console.error(
          pick ? `\nNo object "${pick}" was listed.` : '\nNo translated object to pick.',
        );
      } else {
        const file = await writeTarget(bucketTarget(label, chosen, ranked));
        written = true;
        console.error(`\nPicked ${chosen.bucketKey}/${chosen.objectKey} → ${file}`);
        console.log(chosen.urn);
      }
    }
  } else if (!access.twoLegged && project === undefined && !wantForma) {
    throw new UsageError(
      `No application credentials: set ${APP_ENV.clientId} and ${APP_ENV.clientSecret} (or APS_*).`,
    );
  }

  if (wantForma) {
    const source = access.serviceAccount ?? access.twoLegged;
    if (!source)
      throw new UsageError('Forma needs the service account (AUTODESK_*) or the application pair.');
    console.error(`\nForma (token: ${source.grant}):`);
    const forma = await findForma(
      connectorOver(source, recorder.fetch),
      project !== undefined ? { project } : {},
    );
    for (const hub of forma.hubs) {
      console.error(`  hub ${hub.name ?? hub.externalId}`);
      for (const p of hub.projects) {
        console.error(
          `    project ${p.name} (${p.region ?? 'no region'}; job number ${p.jobNumber ?? 'none read, Q600'})`,
        );
      }
    }
    for (const hub of forma.hubsNotRead)
      console.error(`  hub not read: ${hub.name ?? hub.externalId} (${hub.reason})`);
    if (forma.hubs.length === 0 && !forma.error)
      console.error('  No hub: the account is not invited to one yet (P2-41b).');
    if (forma.error) console.error(`  ${forma.error}`);
    if (forma.picked) {
      console.error(
        `  newest Revit version: ${forma.picked.path ?? '—'} v${forma.picked.versionNo ?? '—'} (${forma.picked.createdAt ?? '—'})`,
      );
      if (label && !written) {
        const target = formaTarget(label, forma);
        if (target) {
          const file = await writeTarget(target);
          console.error(`  → ${file}`);
          console.log(target.urn);
        }
      }
    }
  }
  console.error(
    `\nRequests: ${
      Object.entries(countByKind(recorder.requests))
        .map(([k, v]) => `${k} ${v}`)
        .join(', ') || 'none'
    }.`,
  );
}

run(main, USAGE);
