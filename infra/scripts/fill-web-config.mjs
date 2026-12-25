// Fills the addresses of one environment into the built staticwebapp.config.json (S0-07).
//
//   API_ORIGIN=https://... SIGN_IN_ORIGIN=https://... node infra/scripts/fill-web-config.mjs apps/web/dist
//
// The file in apps/web/public/ holds the placeholders __API_ORIGIN__ and __SIGN_IN_ORIGIN__, because the
// addresses differ per environment and must not be in the repository. Anything that is not a plain https
// origin is refused, so a value can never add its own rule to the Content-Security-Policy.
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { argv, env, exit } from 'node:process';
import { pathToFileURL } from 'node:url';

/** The only sign-in page Nexus uses: Microsoft Entra ID, public cloud. */
const SIGN_IN_ORIGIN = 'https://login.microsoftonline.com';

/** Static Web Apps refuses a larger file. */
const MAX_BYTES = 20 * 1024;

export function assertOrigin(name, value) {
  let url;
  try {
    url = new URL(value ?? '');
  } catch {
    throw new Error(`${name} is missing or is not a URL`);
  }
  if (url.protocol !== 'https:' || url.origin !== value || !/^[a-z0-9.:/-]+$/.test(value)) {
    throw new Error(`${name} must be a plain https origin such as https://api.example (no path)`);
  }
  return value;
}

export function fillConfig(text, { apiOrigin, signInOrigin }) {
  if (signInOrigin !== SIGN_IN_ORIGIN) throw new Error(`SIGN_IN_ORIGIN must be ${SIGN_IN_ORIGIN}`);
  const filled = text
    .replaceAll('__API_ORIGIN__', assertOrigin('API_ORIGIN', apiOrigin))
    .replaceAll('__SIGN_IN_ORIGIN__', signInOrigin);
  const left = /__[A-Z_]+__/.exec(filled);
  if (left) throw new Error(`placeholder ${left[0]} was not filled`);
  const csp = JSON.parse(filled).globalHeaders?.['Content-Security-Policy'] ?? '';
  if (!csp.includes(`connect-src 'self' ${apiOrigin} `)) {
    throw new Error('the Content-Security-Policy does not allow the API origin');
  }
  if (Buffer.byteLength(filled) > MAX_BYTES) throw new Error('the file is larger than 20 KB');
  return filled;
}

if (import.meta.url === pathToFileURL(argv[1] ?? '').href) {
  try {
    if (!argv[2]) throw new Error('usage: node infra/scripts/fill-web-config.mjs <dist folder>');
    const file = join(argv[2], 'staticwebapp.config.json');
    const options = { apiOrigin: env.API_ORIGIN, signInOrigin: env.SIGN_IN_ORIGIN };
    writeFileSync(file, fillConfig(readFileSync(file, 'utf8'), options));
    console.log(`filled ${file}`);
  } catch (error) {
    console.error(`fill-web-config: ${error instanceof Error ? error.message : 'failed'}`);
    exit(1);
  }
}
