import {
  AUTODESK_API_ORIGIN,
  SCOPE_DATA_READ,
  SCOPE_VIEWABLES_READ,
  autodeskUrls,
  oneFileScope,
} from '../../../../packages/connectors/autodesk-forma/src/endpoints.js';
import {
  resourceOf,
  storageOf,
} from '../../../../packages/connectors/autodesk-forma/src/mapping.js';
import { describe } from './find.js';
import { spikeGet, type SpikeHttp } from './reads.js';
import type { SpikeTarget, TokenCheck, Verdict } from './shared/types.js';
import type { SpikeAccess, TokenSource } from './tokens.js';

/**
 * THE PASS TESTS OF THE BROWSER TOKEN (ADR 0025 decision 7; Q430, P2-41a and P2-41b), read-only. For each token
 * choice the account allows: the token reads THIS model's manifest (expected 200), is refused ANOTHER model's
 * manifest (expected 401 or 403 for a one-file token), and is refused the SOURCE file's download address (expected
 * 401 or 403). The download address is asked for and never followed: only the status is kept.
 *
 * The bucket route has only the application's two-legged token (the service account is a Forma thing); the Forma
 * route has all three choices of `VIEWER_TOKEN_CHOICES`, and the two-legged one goes through the same application.
 */

type Choice = TokenCheck['choice'];

function scopesOf(choice: Choice, objectId: string): string[] {
  return choice.endsWith('one_file') ? [oneFileScope(objectId)] : [SCOPE_VIEWABLES_READ];
}

/** Which choices a target can be tried with. */
export function choicesFor(
  target: SpikeTarget,
  access: Pick<SpikeAccess, 'twoLegged' | 'serviceAccount'>,
): Choice[] {
  const out: Choice[] = [];
  if (access.twoLegged) out.push('two_legged_one_file', 'two_legged_viewables');
  if (access.serviceAccount && target.source === 'forma') {
    out.push('service_account_one_file', 'service_account_viewables');
  }
  return out;
}

const refused = (status: number | null): boolean => status === 401 || status === 403;

export function tokenVerdict(
  choice: Choice,
  statuses: Pick<TokenCheck, 'thisModel' | 'otherModel' | 'sourceDownload'>,
): { verdict: Verdict; note: string } {
  const { thisModel, otherModel, sourceDownload } = statuses;
  if (thisModel !== 200) {
    return {
      verdict: 'FAIL',
      note: `this model's manifest answered ${thisModel ?? 'nothing'}, not 200`,
    };
  }
  if (sourceDownload === 200) {
    return { verdict: 'FAIL', note: 'the token can ask for the source file: not for a browser' };
  }
  if (choice.endsWith('one_file')) {
    if (otherModel === 200)
      return { verdict: 'FAIL', note: 'the one-file token reads another model' };
    if (otherModel === null) {
      return { verdict: 'UNKNOWN', note: 'no other model to try: the one-file limit is not shown' };
    }
    if (!refused(otherModel)) {
      return { verdict: 'UNKNOWN', note: `another model answered ${otherModel}, not 401 or 403` };
    }
    if (sourceDownload === null) {
      return {
        verdict: 'UNKNOWN',
        note: 'reads this model only; the source download was not tried',
      };
    }
    return refused(sourceDownload)
      ? { verdict: 'PASS', note: 'reads this model only, and not its source file' }
      : { verdict: 'UNKNOWN', note: `the source download answered ${sourceDownload}` };
  }
  // viewables:read reads every model of the account by design: only the source file must be refused.
  if (refused(sourceDownload)) {
    return {
      verdict: 'PASS',
      note: `reads the viewables (another model: ${otherModel ?? 'not tried'}), not the source file`,
    };
  }
  return {
    verdict: 'UNKNOWN',
    note: `the source download answered ${sourceDownload ?? 'nothing'}`,
  };
}

/** The bucket and key of the target's source file: the object itself, or a Forma version's storage. */
async function sourceStorage(
  http: SpikeHttp,
  target: SpikeTarget,
  reader: TokenSource,
): Promise<{ bucketKey: string; objectKey: string } | undefined> {
  if (target.bucket) return target.bucket;
  if (!target.forma) return undefined;
  const answer = await spikeGet(
    http,
    reader,
    autodeskUrls.version(target.forma.projectExternalId, target.objectId),
    { scopes: [SCOPE_DATA_READ] },
  );
  return answer.status === 200 ? storageOf(resourceOf(answer.body)) : undefined;
}

export async function checkTokens(
  http: SpikeHttp,
  target: SpikeTarget,
  access: Pick<SpikeAccess, 'twoLegged' | 'serviceAccount'>,
): Promise<TokenCheck[]> {
  const choices = choicesFor(target, access);
  if (choices.length === 0) return [];
  const reader = (target.source === 'forma' ? access.serviceAccount : null) ?? access.twoLegged;
  let storage: { bucketKey: string; objectKey: string } | undefined;
  try {
    storage = reader ? await sourceStorage(http, target, reader) : undefined;
  } catch {
    storage = undefined;
  }
  const checks: TokenCheck[] = [];
  for (const choice of choices) {
    const source = choice.startsWith('two_legged') ? access.twoLegged : access.serviceAccount;
    const scopes = scopesOf(choice, target.objectId);
    const statuses: Pick<TokenCheck, 'thisModel' | 'otherModel' | 'sourceDownload'> = {
      thisModel: null,
      otherModel: null,
      sourceDownload: null,
    };
    try {
      if (!source) throw new Error('no token source');
      statuses.thisModel = (
        await spikeGet(http, source, autodeskUrls.manifest(target.urn), {
          scopes,
          region: target.region,
        })
      ).status;
      if (target.other) {
        statuses.otherModel = (
          await spikeGet(http, source, autodeskUrls.manifest(target.other.urn), {
            scopes,
            region: target.region,
          })
        ).status;
      }
      if (storage) {
        // The address is asked for and NEVER followed: the answer's body is dropped by `spikeGet`'s caller here.
        statuses.sourceDownload = (
          await spikeGet(
            http,
            source,
            `${AUTODESK_API_ORIGIN}/oss/v2/buckets/${encodeURIComponent(storage.bucketKey)}/objects/${encodeURIComponent(storage.objectKey)}/signeds3download`,
            { scopes },
          )
        ).status;
      }
      checks.push({
        choice,
        scopes: redactScopes(scopes),
        ...statuses,
        ...tokenVerdict(choice, statuses),
      });
    } catch (error) {
      checks.push({
        choice,
        scopes: redactScopes(scopes),
        ...statuses,
        verdict: 'FAIL',
        note: `the token could not be had or used: ${describe(error)}`,
      });
    }
  }
  return checks;
}

/** A one-file scope names the file: kept as its form, `data:read:urn:…`, in what is written. */
export const redactScopes = (scopes: readonly string[]): string[] =>
  scopes.map((scope) =>
    scope.startsWith(`${SCOPE_DATA_READ}:urn:`) ? `${SCOPE_DATA_READ}:urn:…` : scope,
  );
