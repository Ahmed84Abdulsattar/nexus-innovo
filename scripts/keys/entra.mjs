// `pnpm keys:check entra`: the Entra ID values of the API (and their web twins), by the rules of
// apps/api/src/config/env.ts, then TWO public reads: the tenant's OpenID discovery document and its signing keys
// (JWKS), the ones the API checks tokens against. No sign-in is attempted, and nothing here is a secret, but the
// values are still never printed.
import { CALL_CAPS, describeError, guardedFetch, readJson, readEnv } from './lib.mjs';

export const ENTRA_HOST = 'login.microsoftonline.com';
const NAMES = [
  'ENTRA_TENANT_ID',
  'ENTRA_API_CLIENT_ID',
  'ENTRA_WEB_CLIENT_ID',
  'ENTRA_API_AUDIENCE',
  'ENTRA_JWKS_URL',
  'VITE_ENTRA_TENANT_ID',
  'VITE_ENTRA_WEB_CLIENT_ID',
  'VITE_ENTRA_API_SCOPE',
];
const IDS = ['ENTRA_TENANT_ID', 'ENTRA_API_CLIENT_ID', 'ENTRA_WEB_CLIENT_ID'];
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/**
 * The made-up ids of local sign-in (`DEV_ENTRA_DEFAULTS` of apps/api/src/config/env.ts; a test pins this copy) and
 * the nil GUID: placeholders, not a tenant or an app.
 */
export const PLACEHOLDER_IDS = [
  '00000000-0000-4000-8000-0000000000e1',
  '00000000-0000-4000-8000-0000000000e2',
  '00000000-0000-4000-8000-0000000000e3',
  '00000000-0000-0000-0000-000000000000',
];
/** The delegated scope the web app asks for (`REQUIRED_SCOPE` of the API). */
const REQUIRED_SCOPE = 'access_as_user';

export const discoveryUrl = (tenant) => `https://${ENTRA_HOST}/${tenant}/v2.0/.well-known/openid-configuration`;
/** The issuer and the JWKS address the API derives from the tenant (`issuer`, `derivedJwksUrl`). */
export const issuerOf = (tenant) => `https://${ENTRA_HOST}/${tenant}/v2.0`;
export const jwksUrlOf = (tenant) => `https://${ENTRA_HOST}/${tenant}/discovery/v2.0/keys`;

/** The configuration problems, by name. */
export function entraProblems(view) {
  const problems = [];
  for (const name of IDS) {
    const value = view[name]?.trim();
    if (value === undefined) problems.push(`${name} is not set`);
    else if (!GUID.test(value)) problems.push(`${name} is not a GUID`);
    else if (PLACEHOLDER_IDS.includes(value.toLowerCase())) {
      problems.push(`${name} is a placeholder id (local sign-in or all zeros), not the real one`);
    }
  }
  const ids = IDS.map((name) => view[name]?.trim().toLowerCase()).filter(Boolean);
  if (new Set(ids).size < ids.length) {
    problems.push('the tenant, the API registration and the web registration must be three different ids');
  }
  const audience = view.ENTRA_API_AUDIENCE?.trim();
  if (audience === undefined) problems.push('ENTRA_API_AUDIENCE is not set');
  else if (!/^api:\/\/.+/.test(audience)) problems.push('ENTRA_API_AUDIENCE must start with api://');
  const twin = (vite, api) => {
    const a = view[vite]?.trim().toLowerCase();
    const b = view[api]?.trim().toLowerCase();
    if (a !== undefined && b !== undefined && a !== b) problems.push(`${vite} differs from ${api}`);
  };
  twin('VITE_ENTRA_TENANT_ID', 'ENTRA_TENANT_ID');
  twin('VITE_ENTRA_WEB_CLIENT_ID', 'ENTRA_WEB_CLIENT_ID');
  const scope = view.VITE_ENTRA_API_SCOPE?.trim();
  if (scope !== undefined && audience !== undefined && scope !== `${audience}/${REQUIRED_SCOPE}`) {
    problems.push(`VITE_ENTRA_API_SCOPE is not ENTRA_API_AUDIENCE followed by /${REQUIRED_SCOPE}`);
  }
  return problems;
}

export async function checkEntra({ env, fetch, report, redactor, counter, explicit }) {
  const view = readEnv(env, { names: NAMES, secretNames: [], valueNames: NAMES }, redactor);
  if (NAMES.every((name) => view[name] === undefined)) {
    const message = `not configured: none of ${IDS.join(', ')}, ENTRA_API_AUDIENCE is set`;
    if (explicit) report.fail('entra.config', message);
    else report.skip('entra.config', message);
    return;
  }
  const problems = entraProblems(view);
  if (problems.length > 0) report.fail('entra.config', problems.join('; '));
  else
    report.pass(
      'entra.config',
      'the tenant and the two client ids are three different real GUIDs, the audience starts with api://, and the web twins that are set match',
    );

  const tenant = view.ENTRA_TENANT_ID?.trim().toLowerCase();
  if (tenant === undefined || !GUID.test(tenant) || PLACEHOLDER_IDS.includes(tenant)) {
    report.skip('entra.discovery', 'needs a real ENTRA_TENANT_ID');
    report.skip('entra.jwks', 'needs a real ENTRA_TENANT_ID');
    return;
  }
  const send = guardedFetch({ fetch, counter, methods: ['GET'], hosts: [ENTRA_HOST], redactor });
  const get = async (url) => {
    counter.step(1);
    return send(url, { method: 'GET', headers: { accept: 'application/json' }, signal: AbortSignal.timeout(15_000) });
  };

  // 1. The discovery document: the tenant exists, and its issuer and key address are the ones the API expects.
  let discovery;
  try {
    const response = await get(discoveryUrl(tenant));
    discovery = await readJson(response);
    if (!response.ok) {
      const why = response.status === 400 || response.status === 404 ? ': the tenant was not found' : '';
      report.fail('entra.discovery', `HTTP ${response.status}${why}`);
      report.skip('entra.jwks', 'needs the discovery document');
      return;
    }
  } catch (error) {
    report.fail('entra.discovery', `no answer from Entra: ${describeError(error)}`);
    report.skip('entra.jwks', 'needs the discovery document');
    return;
  }
  const wrong = [];
  if (discovery?.issuer !== issuerOf(tenant)) wrong.push('its issuer is not the one the API checks');
  if (discovery?.jwks_uri !== jwksUrlOf(tenant)) wrong.push('its jwks_uri is not the address the API reads');
  if (wrong.length > 0) {
    report.fail('entra.discovery', `the discovery document was read, but ${wrong.join(' and ')}`);
    report.skip('entra.jwks', 'needs a discovery document the API agrees with');
    return;
  }
  report.pass('entra.discovery', 'the tenant answered; its issuer and key address are the ones the API uses');

  // 2. The signing keys.
  const override = view.ENTRA_JWKS_URL?.trim();
  if (override !== undefined && override !== jwksUrlOf(tenant)) {
    report.info('ENTRA_JWKS_URL is set to another address (allowed only with APP_ENV=local); the tenant keys are read');
  }
  try {
    const response = await get(jwksUrlOf(tenant));
    const body = await readJson(response);
    if (!response.ok) {
      report.fail('entra.jwks', `HTTP ${response.status}`);
      return;
    }
    const keys = Array.isArray(body?.keys) ? body.keys : [];
    const usable = keys.filter(
      (k) => k?.kty === 'RSA' && typeof k.kid === 'string' && typeof k.n === 'string' && typeof k.e === 'string',
    );
    if (usable.length === 0) report.fail('entra.jwks', 'the key set has no RSA signing key');
    else report.pass('entra.jwks', `the key set has ${usable.length} RSA signing keys`);
  } catch (error) {
    report.fail('entra.jwks', `no answer from Entra: ${describeError(error)}`);
  }
  report.info(
    `entra calls: ${counter.count} of at most ${CALL_CAPS.entra} (public documents; no sign-in; whether the app registrations exist is shown only by a sign-in)`,
  );
}
