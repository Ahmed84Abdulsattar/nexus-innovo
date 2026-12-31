// `pnpm keys:check autodesk`: the APS application and its Secure Service Account (docs/07b section 8), through the
// connector's own code (`packages/connectors/autodesk-forma`): its sign-in client for the tokens, and
// `AutodeskFormaConnector` for the hubs, the projects, one folder walk and one manifest, as the worker reads them;
// with AUTODESK_OSS_BUCKETS set, one page of objects of each of those buckets (the connector's address, counts only),
// and the two-legged token of the conversion order's scopes (`TRANSLATE_JOB_SCOPES`; a token only: no order is sent).
//
// At most CALL_CAPS.autodesk requests (token exchanges included), no retry, no download, nothing written: the
// transport sends a POST only for the sign-in client (the token exchange) and a GET only for the connector.
import { generateKeyPairSync } from 'node:crypto';
import {
  AUTODESK_ENV,
  AutodeskConfigError,
  AutodeskFormaConnector,
  AutodeskRequestError,
  AUTODESK_API_HOST,
  OSS_BUCKETS_MAX,
  SCOPE_DATA_READ,
  SCOPE_VIEWABLES_READ,
  TRANSLATE_JOB_SCOPES,
  createAutodeskSignInClient,
  isViewerTokenChoice,
  VIEWER_TOKEN_CHOICES,
  autodeskUrls,
  parseOssBuckets,
} from '../../packages/connectors/autodesk-forma/dist/index.js';
import { CALL_CAPS, describeError, guardedFetch, readEnv } from './lib.mjs';

const NAMES = Object.values(AUTODESK_ENV);
const CHOICE = 'AUTODESK_VIEWER_TOKEN_CHOICE';
/** The OSS buckets the models are uploaded to (P2-OSS, Q815). Their names are values: never printed. */
const BUCKETS = 'AUTODESK_OSS_BUCKETS';
const SECRETS = [AUTODESK_ENV.clientSecret, AUTODESK_ENV.privateKey];

/** The calls each step may send at most. Their sum (with the token exchanges) stays within CALL_CAPS.autodesk. */
export const AUTODESK_STEP_CALLS = { list: 6, walk: 8, versions: 1, manifest: 1, viewerToken: 1, buckets: 3 };
/** Objects asked per bucket: one page; more is said as "at least". */
const BUCKET_PAGE = 100;

/** The model types the folder walk looks for (`bim.source_file_types` without the drawings). */
export const MODEL_FILE_TYPES = ['rvt', 'ifc', 'nwd'];
/** How deep the walk opens folders to find one model (the worker's default is 12; one model is enough here). */
const WALK_MAX_DEPTH = 6;
/** The longest job number the worker's link reads (`MAX_JOB_NUMBER` of bim-source-sync.ts). */
const MAX_JOB_NUMBER = 100;

/** The scopes a token carries, from its payload when it is a JWT (APS tokens are). Undefined: not readable. */
export function scopesOfToken(accessToken) {
  const parts = String(accessToken).split('.');
  if (parts.length !== 3) return undefined;
  try {
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    const scope = payload?.scope;
    if (Array.isArray(scope)) return scope.filter((s) => typeof s === 'string');
    if (typeof scope === 'string') return scope.split(/\s+/).filter(Boolean);
    return undefined;
  } catch {
    return undefined;
  }
}

/** The link key the worker reads (`validJobNumber` of bim-source-sync.ts): 1 to 100 characters, no control mark. */
function hasJobNumber(project) {
  const text = project.jobNumber?.trim();
  // eslint-disable-next-line no-control-regex
  return text !== undefined && text.length >= 1 && text.length <= MAX_JOB_NUMBER && !/[\u0000-\u001f\u007f]/.test(text);
}

/** What went wrong with one Autodesk step, in words, from the fixed codes of the connector. */
function whyFailed(error, counter) {
  if (counter.hit) return 'the call cap of this step was reached before an answer';
  if (counter.refused) return 'a request this check does not make was refused (nothing was sent)';
  if (error instanceof AutodeskRequestError) {
    const status = error.status !== undefined ? `, HTTP ${error.status}` : '';
    const hint =
      error.code === 'auth'
        ? ': the credentials were refused (a wrong client id, secret, service account id, key id or key)'
        : error.code === 'forbidden'
          ? ': not allowed (the scope is not granted, or the account has no access)'
          : error.code === 'unreachable' || error.code === 'timeout'
            ? ': Autodesk could not be reached'
            : error.code === 'rate_limited'
              ? ': rate limited; try again in a minute'
              : '';
    return `${error.endpointClass} ${error.code}${status}${hint}`;
  }
  if (error?.name === 'RequestBudgetExceededError') {
    return 'the request budget of this process is used up (Autodesk limits); try again in a minute';
  }
  return describeError(error);
}

/** A token check: the token came, and it carries every scope asked for (when its payload can be read). */
function scopeProblem(token, wanted) {
  const scopes = scopesOfToken(token.accessToken);
  if (scopes === undefined) return { missing: [], readable: false };
  return { missing: wanted.filter((s) => !scopes.includes(s)), readable: true };
}

export async function checkAutodesk({ env, fetch, report, redactor, counter, explicit }) {
  const view = readEnv(
    env,
    { names: [...NAMES, CHOICE, BUCKETS], secretNames: SECRETS, valueNames: [...NAMES, BUCKETS] },
    redactor,
  );
  const isSet = (name) => view[name] !== undefined;
  const set = NAMES.filter(isSet);
  if (set.length === 0) {
    const message = `not configured: none of ${NAMES.join(', ')} is set`;
    if (explicit) report.fail('autodesk.config', message);
    else report.skip('autodesk.config', message);
    return;
  }

  // The transport: the sign-in client may only POST (the token exchange), the connector may only GET.
  const hosts = [AUTODESK_API_HOST];
  const signInFetch = guardedFetch({ fetch, counter, methods: ['POST'], hosts, redactor });
  const readFetch = guardedFetch({ fetch, counter, methods: ['GET'], hosts, redactor });

  // 1. The configuration, by the worker's rule (Q706) and the API's (Q711).
  const missing = NAMES.filter((name) => !isSet(name));
  const problems = [];
  if (missing.length > 0) {
    problems.push(
      `${missing.join(', ')} not set: the worker refuses to start with some but not all five (Q706)`,
    );
  }
  const choice = view[CHOICE]?.trim();
  if (choice !== undefined && !isViewerTokenChoice(choice)) {
    problems.push(
      `${CHOICE} is not one of ${VIEWER_TOKEN_CHOICES.join(', ')}: the API refuses to start (Q711)`,
    );
  }
  let signIn;
  /** The variables the sign-in client was built from: the order token's client is built from the same. */
  let signInEnv;
  let serviceAccount = false;
  if (missing.length === 0) {
    try {
      signIn = createAutodeskSignInClient(view, { fetch: signInFetch });
      signInEnv = view;
      serviceAccount = true;
    } catch (error) {
      problems.push(
        error instanceof AutodeskConfigError ? error.problems.join('; ') : describeError(error),
      );
    }
  }
  const app = isSet(AUTODESK_ENV.clientId) && isSet(AUTODESK_ENV.clientSecret);
  if (!signIn && app) {
    // The two-legged grant uses only the client id and secret. The sign-in client is built with a service account,
    // so it gets a throwaway one (a key made now, in memory) that no request of this run uses.
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    signInEnv = {
      [AUTODESK_ENV.clientId]: view[AUTODESK_ENV.clientId],
      [AUTODESK_ENV.clientSecret]: view[AUTODESK_ENV.clientSecret],
      [AUTODESK_ENV.serviceAccountId]: 'not-used-by-the-two-legged-grant',
      [AUTODESK_ENV.keyId]: 'not-used-by-the-two-legged-grant',
      [AUTODESK_ENV.privateKey]: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    };
    signIn = createAutodeskSignInClient(signInEnv, { fetch: signInFetch });
  }
  if (problems.length > 0) report.fail('autodesk.config', problems.join('; '));
  else report.pass('autodesk.config', 'all five AUTODESK_* are set; the private key is an RSA key in PEM form');

  // 2. The two-legged token (the APS application alone).
  let appToken;
  if (!app) {
    report.skip('autodesk.token.two-legged', `${AUTODESK_ENV.clientId} and ${AUTODESK_ENV.clientSecret} are needed`);
  } else {
    try {
      counter.step(1);
      const token = await signIn.getToken({ grant: 'two_legged', scopes: [SCOPE_DATA_READ] });
      redactor.add(token.accessToken);
      appToken = token;
      const { missing: lacking, readable } = scopeProblem(token, [SCOPE_DATA_READ]);
      if (lacking.length > 0) report.fail('autodesk.token.two-legged', `the token lacks the scope ${lacking.join(', ')}`);
      else
        report.pass(
          'autodesk.token.two-legged',
          `token issued for ${SCOPE_DATA_READ}${readable ? ', and it carries the scope' : ' (its scopes are not readable from the token; Autodesk granted the request)'}`,
        );
    } catch (error) {
      report.fail('autodesk.token.two-legged', whyFailed(error, counter));
    }
  }

  // 2a. The OSS buckets the models are uploaded to, with the application's token (counts only).
  await checkBuckets({ view, report, redactor, counter, readFetch, appToken, app });
  await checkOrderToken({ view, report, redactor, counter, signInFetch, signInEnv, app });

  // 3. The service account's tokens: data:read (the worker) and viewables:read (the API's default viewer token).
  if (!serviceAccount) {
    report.skip('autodesk.token.service', 'the service account is not configured (see autodesk.config)');
    report.skip('autodesk.projects', 'needs the service account');
    report.skip('autodesk.manifest', 'needs the service account');
    return finish(report, counter);
  }
  let workerToken = false;
  const lines = [];
  const failures = [];
  for (const scope of [SCOPE_DATA_READ, SCOPE_VIEWABLES_READ]) {
    try {
      counter.step(1);
      const token = await signIn.getToken({ scopes: [scope] });
      redactor.add(token.accessToken);
      const { missing: lacking, readable } = scopeProblem(token, [scope]);
      if (lacking.length > 0) failures.push(`the ${scope} token lacks the scope`);
      else {
        lines.push(`${scope}${readable ? '' : ' (scopes not readable from the token)'}`);
        if (scope === SCOPE_DATA_READ) workerToken = true;
      }
    } catch (error) {
      failures.push(`${scope}: ${whyFailed(error, counter)}`);
    }
  }
  if (failures.length > 0) report.fail('autodesk.token.service', failures.join('; '));
  else report.pass('autodesk.token.service', `service-account tokens issued: ${lines.join(', ')}`);
  if (!workerToken) {
    report.skip('autodesk.projects', `needs the service account's ${SCOPE_DATA_READ} token`);
    report.skip('autodesk.manifest', `needs the service account's ${SCOPE_DATA_READ} token`);
    return finish(report, counter);
  }

  // 4. The hubs and projects, with the connector's own list (no retry: one try per request).
  const connector = new AutodeskFormaConnector({ signIn, fetch: readFetch, maxAttempts: 1 });
  const projects = [];
  const hubs = new Set();
  let hubsNotRead = 0;
  let complete = false;
  let cut = false;
  let listError;
  counter.step(AUTODESK_STEP_CALLS.list);
  try {
    for await (const page of connector.listProjects()) {
      for (const project of page.projects) {
        projects.push(project);
        hubs.add(project.hubExternalId);
      }
      if (page.last) {
        complete = page.complete;
        hubsNotRead = page.hubsNotRead?.length ?? 0;
      }
    }
  } catch (error) {
    if (counter.hit) cut = true;
    else listError = error;
  }
  if (listError) {
    report.fail('autodesk.projects', whyFailed(listError, counter));
    report.skip('autodesk.manifest', 'needs the project list');
    return finish(report, counter);
  }
  const withJob = projects.filter(hasJobNumber).length;
  const atLeast = cut ? 'at least ' : '';
  report.pass(
    'autodesk.projects',
    `hubs with projects ${atLeast}${hubs.size}, projects ${atLeast}${projects.length}, hubs not read (unknown region) ${hubsNotRead}, projects with a job number the link reads ${withJob}` +
      (cut ? ` (the list stopped at this step's cap of ${AUTODESK_STEP_CALLS.list} calls)` : complete ? '' : ' (the list is not complete)') +
      (projects.length > 0 && withJob === 0 ? '; no job number yet: the connector does not read one until Q600 is answered' : ''),
  );

  // 5. One model version's manifest: the first model file of the first project, its newest version.
  if (projects.length === 0) {
    report.skip('autodesk.manifest', 'no project is visible to the service account yet (Forma access, Q357)');
    return finish(report, counter);
  }
  const project = projects[0];
  let item;
  counter.step(AUTODESK_STEP_CALLS.walk);
  try {
    walk: for await (const page of connector.walkFolders(project, undefined, {
      fileTypes: MODEL_FILE_TYPES,
      maxDepth: WALK_MAX_DEPTH,
    })) {
      for (const entry of page.items) {
        if (entry.kind === 'file') {
          item = entry;
          break walk;
        }
      }
    }
  } catch (error) {
    if (!counter.hit) {
      report.fail('autodesk.manifest', `the folder walk failed: ${whyFailed(error, counter)}`);
      return finish(report, counter);
    }
  }
  if (!item) {
    report.skip(
      'autodesk.manifest',
      `no ${MODEL_FILE_TYPES.join('/')} file found in the first project within ${AUTODESK_STEP_CALLS.walk} calls`,
    );
    return finish(report, counter);
  }
  let version;
  try {
    counter.step(AUTODESK_STEP_CALLS.versions);
    const list = await connector.listVersions({ externalId: item.externalId, project });
    version = [...list.versions].sort((a, b) => b.versionNo - a.versionNo)[0];
  } catch (error) {
    report.fail('autodesk.manifest', `the version list failed: ${whyFailed(error, counter)}`);
    return finish(report, counter);
  }
  if (!version) {
    report.skip('autodesk.manifest', 'the model file found lists no version');
    return finish(report, counter);
  }
  try {
    counter.step(AUTODESK_STEP_CALLS.manifest);
    const manifest = await connector.readManifest({ externalId: version.externalId, project });
    const state = typeof manifest.state === 'string' && /^[a-z]{1,16}$/i.test(manifest.state) ? manifest.state : 'not reported';
    report.pass(
      'autodesk.manifest',
      manifest.exists
        ? `one version manifest read: state ${state}, viewables ${manifest.viewables.length}`
        : 'the manifest read answered: this version has no manifest yet (Forma has not converted it); nothing was started',
    );
  } catch (error) {
    report.fail('autodesk.manifest', whyFailed(error, counter));
  }

  // 6. A one-file viewer token, only when the API is set to one (ADR 0025 decision 7), for that same version.
  if (choice === 'service_account_one_file' || choice === 'two_legged_one_file') {
    try {
      counter.step(AUTODESK_STEP_CALLS.viewerToken);
      const token = await signIn.getViewerToken(choice, version.externalId);
      redactor.add(token.accessToken);
      report.pass('autodesk.token.viewer', `the one-file viewer token of ${CHOICE} was issued for that version`);
    } catch (error) {
      report.fail('autodesk.token.viewer', whyFailed(error, counter));
    }
  }
  return finish(report, counter);
}

/** One page of objects of each configured bucket (at most AUTODESK_STEP_CALLS.buckets buckets), counts only. */
async function checkBuckets({ view, report, redactor, counter, readFetch, appToken, app }) {
  const id = 'autodesk.oss';
  if (view[BUCKETS] === undefined) return report.skip(id, `${BUCKETS} is not set`);
  // Q815: the worker's own parser (a comma list), so the check and the worker read the variable alike.
  const { keys, invalid } = parseOssBuckets(view[BUCKETS]);
  for (const key of keys) redactor.add(key, { secret: false });
  if (invalid.length > 0) {
    return report.fail(
      id,
      `${BUCKETS}: entry ${invalid.join(', ')} is not a bucket key (3 to 128 of a-z, 0-9, -, _ and .)`,
    );
  }
  if (keys.length === 0) return report.fail(id, `${BUCKETS} names no bucket`);
  if (keys.length > OSS_BUCKETS_MAX) {
    return report.fail(id, `${BUCKETS} names ${keys.length} buckets; the worker accepts at most ${OSS_BUCKETS_MAX}`);
  }
  if (!app || !appToken) return report.skip(id, 'needs the two-legged token of the APS application');
  const checked = keys.slice(0, AUTODESK_STEP_CALLS.buckets);
  const counts = [];
  const failures = [];
  for (const [i, key] of checked.entries()) {
    counter.step(1);
    try {
      const response = await readFetch(autodeskUrls.bucketObjects(key, BUCKET_PAGE), {
        method: 'GET',
        headers: { authorization: `Bearer ${appToken.accessToken}`, accept: 'application/json' },
        signal: AbortSignal.timeout(15_000),
      });
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        const why =
          response.status === 404
            ? 'no such bucket'
            : response.status === 403
              ? "not allowed: the bucket is not this application's, or the token lacks data:read"
              : response.status === 401
                ? 'the token was refused'
                : 'unexpected answer';
        failures.push(`bucket ${i + 1}: HTTP ${response.status}, ${why}`);
        continue;
      }
      const body = await response.json().catch(() => undefined);
      if (!Array.isArray(body?.items)) {
        failures.push(`bucket ${i + 1}: the answer is not an object list`);
        continue;
      }
      counts.push(`bucket ${i + 1}: ${typeof body.next === 'string' ? 'at least ' : ''}${body.items.length} objects`);
    } catch (error) {
      failures.push(
        `bucket ${i + 1}: ${counter.hit ? 'the call cap was reached' : counter.refused ? 'refused' : `no answer (${describeError(error)})`}`,
      );
    }
  }
  const more = keys.length > checked.length ? `; ${keys.length - checked.length} more not read (the first ${checked.length} only)` : '';
  if (failures.length > 0) report.fail(id, `${failures.join('; ')}${counts.length ? `; ${counts.join(', ')}` : ''}${more}`);
  else report.pass(id, `the buckets of ${BUCKETS} were read: ${counts.join(', ')}${more}`);
}

/**
 * Review L5: the token of the conversion order (ADR 0027): two-legged, exactly `TRANSLATE_JOB_SCOPES`, through a
 * sign-in client built as the worker builds its own with buckets set (`jobScopes`). A token exchange only: the order
 * is never sent (the read transport refuses every POST but the exchange). Only with AUTODESK_OSS_BUCKETS set.
 */
async function checkOrderToken({ view, report, redactor, counter, signInFetch, signInEnv, app }) {
  const id = 'autodesk.oss.order_token';
  if (view[BUCKETS] === undefined) return report.skip(id, `${BUCKETS} is not set`);
  if (!app || !signInEnv) return report.skip(id, `${AUTODESK_ENV.clientId} and ${AUTODESK_ENV.clientSecret} are needed`);
  const scopes = [...TRANSLATE_JOB_SCOPES];
  try {
    const orderSignIn = createAutodeskSignInClient(signInEnv, { fetch: signInFetch, jobScopes: scopes });
    counter.step(1);
    const token = await orderSignIn.getToken({ grant: 'two_legged', scopes });
    redactor.add(token.accessToken);
    const { missing: lacking, readable } = scopeProblem(token, scopes);
    if (lacking.length > 0) return report.fail(id, `the token lacks the scope ${lacking.join(', ')}`);
    report.pass(
      id,
      `token issued for ${scopes.join(' ')} (the conversion order's; no order was sent)${readable ? ', and it carries the scopes' : ''}`,
    );
  } catch (error) {
    report.fail(id, whyFailed(error, counter));
  }
}

function finish(report, counter) {
  report.info(
    `autodesk calls: ${counter.count} of at most ${CALL_CAPS.autodesk} (token exchanges and GETs only, no retry, nothing written or downloaded)`,
  );
}
