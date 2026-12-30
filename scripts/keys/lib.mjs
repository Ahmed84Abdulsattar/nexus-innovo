// The shared parts of `pnpm keys:check` (P2-KEYS-CHECK, Q775): the arguments, the redaction of every value, the
// guarded and counted transport, the report and the run. The checks of each source are in autodesk.mjs,
// datoms.mjs, arcgis.mjs and entra.mjs. check.mjs is the command; keys.test.mjs tests all of it with a mocked fetch.
//
// The rules every check keeps:
//  - READ-ONLY. A check sends only the methods it names (GET, plus the POSTs the sources define as reads: the
//    Autodesk token exchange and the DATOMS bulk query). Anything else is refused before it is sent.
//  - A FIXED NUMBER OF CALLS per source (`CALL_CAPS`). The transport counts every request and refuses the one past
//    the cap, so a loop in a source package cannot run on.
//  - NO VALUE IS EVER PRINTED. Every line passes through the redactor, which knows every configured value the
//    checks read (secrets and ids) and every credential the transport sent. Messages name variables, never values.
import { hideSecretValues } from '../../packages/shared/dist/index.js';

export const SOURCES = /** @type {const} */ (['autodesk', 'datoms', 'arcgis', 'entra']);

/** 0: every requested check passed or was skipped. 1: a check failed. 2: the command was misused. */
export const EXIT = /** @type {const} */ ({ ok: 0, fail: 1, misuse: 2 });

/** The most requests one run may send to each source. Fixed, so a run's cost is known before it starts. */
export const CALL_CAPS = /** @type {const} */ ({ autodesk: 24, datoms: 4, arcgis: 1, entra: 2 });

export const USAGE = [
  'usage: pnpm keys:check [autodesk|datoms|arcgis|entra|all]... [--yes]',
  '  Checks the keys in your .env (read by node --env-file-if-exists; a variable set in the shell wins).',
  '  No name, or all: every source. A source with none of its variables set is SKIP under all, FAIL when named.',
  '  --yes  skip the typed confirmation before the live DATOMS calls.',
  '  Exit 0: every check passed or was skipped; 1: a check failed; 2: misuse.',
].join('\n');

export class Misuse extends Error {
  name = 'Misuse';
}

/** `argv` without node and the script. Throws `Misuse` for an unknown word. */
export function parseArgs(argv) {
  const sources = new Set();
  const explicit = new Set();
  let yes = false;
  let help = false;
  for (const arg of argv) {
    if (arg === '--') continue;
    if (arg === '--yes' || arg === '-y') yes = true;
    else if (arg === '--help' || arg === '-h') help = true;
    else if (arg === 'all') for (const s of SOURCES) sources.add(s);
    else if (SOURCES.includes(arg)) {
      sources.add(arg);
      explicit.add(arg);
    } else {
      // The word itself is not repeated: a value pasted by mistake must not be printed back.
      throw new Misuse('unknown argument (give source names, all, --yes or --help)');
    }
  }
  if (sources.size === 0) for (const s of SOURCES) sources.add(s);
  return { sources: SOURCES.filter((s) => sources.has(s)), explicit, yes, help };
}

export const REDACTED = '[redacted]';

/**
 * Replaces every known value in a text with `[redacted]`. A value is added with its pieces: the lines of a PEM key,
 * in both of its forms (real line breaks and literal `\n`), and the base64 form of a Basic credential.
 *
 * The length rule (review N4): a SECRET (a client secret, a private key, a token, a key, an Authorization
 * credential; the default of `add`) is always redacted, whatever its length. A value that is NOT a secret (an id,
 * a base URL, a bucket key; `add(value, { secret: false })`) is redacted only from MIN_PLAIN_LENGTH characters
 * on: a short one (an org id like `42`) would otherwise replace every such number in every line, and showing it
 * gives nothing away. A check prints names, not values, so a short id is never written on purpose either.
 */
export const MIN_PLAIN_LENGTH = 6;

export class Redactor {
  #values = new Set();

  add(value, { secret = true } = {}) {
    if (typeof value !== 'string') return;
    const v = value.trim();
    if (v.length === 0 || (!secret && v.length < MIN_PLAIN_LENGTH)) return;
    this.#values.add(v);
    this.#values.add(encodeURIComponent(v));
    for (const piece of v.split(/\\n|\r?\n/)) {
      if (piece.trim().length >= 16) this.#values.add(piece.trim());
    }
  }

  /** The values of an Authorization header: the credential, and for Basic its decoded parts too. */
  addAuthorization(header) {
    if (typeof header !== 'string') return;
    const [scheme, credential] = header.split(/\s+/, 2);
    if (!credential) return this.add(header);
    this.add(credential);
    if (/^basic$/i.test(scheme)) {
      const decoded = Buffer.from(credential, 'base64').toString('utf8');
      for (const part of decoded.split(':')) this.add(part);
    }
  }

  scrub(text) {
    let out = String(text);
    // Longest first, so a value inside another is not left half shown.
    for (const v of [...this.#values].sort((a, b) => b.length - a.length)) {
      out = out.split(v).join(REDACTED);
    }
    return out;
  }
}

/**
 * The variables a check reads, as one object that reads each by name but never prints a secret
 * (`hideSecretValues` of `@nexus/shared`, the redactor of the worker's and the API's Autodesk config, Q795). The
 * values of `valueNames` (secrets and ids alike) go to the redactor: no line of the report can show one.
 */
export function readEnv(env, { names, secretNames, valueNames }, redactor) {
  const values = {};
  for (const name of names) {
    const raw = env[name];
    values[name] = typeof raw === 'string' && raw.trim() !== '' ? raw : undefined;
  }
  for (const name of valueNames) redactor.add(values[name], { secret: secretNames.includes(name) });
  return hideSecretValues(values, secretNames);
}

/** The run stopped this request: the cap of the source (or of the step) was reached. */
export class CallCapReached extends Error {
  name = 'CallCapReached';
  constructor() {
    super('the call cap of this check was reached; the request was not sent');
  }
}

/** The run refused this request: a method or a host the check does not use. */
export class RequestRefused extends Error {
  name = 'RequestRefused';
}

/**
 * Counts the requests of one source. `step(n)` lets the next step send at most `n` more, never past the cap of the
 * source. `hit` says whether the last refusal came from the cap (the source packages turn a transport error into
 * their own fixed code, so the check asks the counter what happened).
 */
export class CallCounter {
  constructor(cap) {
    this.cap = cap;
    this.count = 0;
    this.stepEnd = cap;
    this.hit = false;
    this.refused = false;
  }

  step(n) {
    this.stepEnd = Math.min(this.cap, this.count + n);
    this.hit = false;
    return this;
  }

  take() {
    if (this.count >= this.cap || this.count >= this.stepEnd) {
      this.hit = true;
      throw new CallCapReached();
    }
    this.count += 1;
  }
}

function headerOf(headers, name) {
  if (!headers) return undefined;
  if (typeof headers.get === 'function') return headers.get(name) ?? undefined;
  const key = Object.keys(headers).find((k) => k.toLowerCase() === name);
  return key === undefined ? undefined : headers[key];
}

/**
 * The transport of one source: only `methods`, only `hosts` (when given), only `https` on its default port, only
 * a string or a `URL` (a `Request` object, whose method, headers and body this check would not see, is refused),
 * at most the counter's cap, never a redirect, and every credential it sends is given to the redactor first.
 */
export function guardedFetch({ fetch, counter, methods, hosts, redactor, refusePath }) {
  return async (input, init = {}) => {
    const refuse = (message) => {
      counter.refused = true;
      throw new RequestRefused(message);
    };
    if (typeof input !== 'string' && !(input instanceof URL)) refuse('a request that is not an address was refused');
    let url;
    try {
      url = new URL(String(input));
    } catch {
      refuse('a request to an address that is not one was refused');
    }
    if (url.protocol !== 'https:' || url.port !== '' || url.username !== '' || url.password !== '') {
      refuse('a request that is not https on the default port was refused');
    }
    const method = String(init.method ?? 'GET').toUpperCase();
    if (!methods.includes(method)) {
      counter.refused = true;
      throw new RequestRefused(`a ${method} request was refused: this check only reads`);
    }
    if (hosts && !hosts.includes(url.hostname)) {
      counter.refused = true;
      throw new RequestRefused('a request to a host this check does not use was refused');
    }
    if (refusePath && refusePath(url)) {
      counter.refused = true;
      throw new RequestRefused('a request to a path this check never calls was refused');
    }
    counter.take();
    redactor.addAuthorization(headerOf(init.headers, 'authorization'));
    for (const value of url.searchParams.values()) if (value.length >= 16) redactor.add(value);
    return fetch(url.href, { ...init, redirect: 'error' });
  };
}

/** The report: one line per check, PASS, FAIL or SKIP, then a summary. Every line is scrubbed. */
export function createReport(write, redactor) {
  const results = [];
  const line = (text) => write(redactor.scrub(text));
  const add = (status, id, message) => {
    results.push({ status, id });
    line(`  ${status.padEnd(4)}  ${id.padEnd(26)}  ${message}`);
  };
  return {
    results,
    section: (name) => line(`\n${name}`),
    pass: (id, message) => add('PASS', id, message),
    fail: (id, message) => add('FAIL', id, message),
    skip: (id, message) => add('SKIP', id, message),
    info: (message) => line(`  info  ${message}`),
    warn: (message) => line(`  WARN  ${message}`),
    line,
  };
}

/** A short, fixed description of an error: its name and its fixed code or status. Never its text from outside. */
export function describeError(error) {
  if (!(error instanceof Error)) return 'unknown error';
  const parts = [error.name];
  const code = /** @type {{ code?: unknown }} */ (error).code;
  if (typeof code === 'string' && /^[A-Za-z0-9_]{1,40}$/.test(code)) parts.push(code);
  const status = /** @type {{ status?: unknown }} */ (error).status;
  if (typeof status === 'number') parts.push(`HTTP ${status}`);
  const cause = /** @type {{ cause?: { code?: unknown } }} */ (error).cause?.code;
  if (typeof cause === 'string' && /^[A-Z0-9_]{1,40}$/.test(cause)) parts.push(cause);
  return parts.join(', ');
}

/** Reads at most `max` bytes of an answer as text. More is refused (a style or a key set is far smaller). */
export async function readCappedText(response, max) {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > max) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error('answer too large');
  }
  const buffer = Buffer.from(await response.arrayBuffer());
  if (buffer.byteLength > max) throw new Error('answer too large');
  return buffer.toString('utf8');
}

/** The JSON of an answer, or undefined when it is not JSON. */
export async function readJson(response, max = 2 * 1024 * 1024) {
  try {
    return JSON.parse(await readCappedText(response, max));
  } catch {
    return undefined;
  }
}

/**
 * The whole run. `deps`: `env`, `fetch`, `write` (one line), `confirm` (the typed confirmation), `now`, `readText`
 * (a repository file, for the basemap of the web app) and `checks` (the source modules, loaded by check.mjs).
 * Returns the exit code.
 */
export async function runKeyChecks(argv, deps) {
  const redactor = new Redactor();
  const report = createReport(deps.write, redactor);
  let args;
  try {
    args = parseArgs(argv);
  } catch (error) {
    report.line(error instanceof Misuse ? error.message : 'misuse');
    report.line(USAGE);
    return EXIT.misuse;
  }
  if (args.help) {
    report.line(USAGE);
    return EXIT.ok;
  }
  report.line('Nexus key check (read-only). Names are printed, values never.');
  for (const source of args.sources) {
    report.section(source);
    const counter = new CallCounter(CALL_CAPS[source]);
    try {
      await deps.checks[source]({
        env: deps.env,
        fetch: deps.fetch,
        report,
        redactor,
        counter,
        explicit: args.explicit.has(source),
        yes: args.yes,
        confirm: deps.confirm,
        now: deps.now ?? Date.now,
        readText: deps.readText,
      });
    } catch (error) {
      // A check that throws is a fault of the check, said as one line with the error's name only.
      report.fail(`${source}.run`, `the check stopped: ${describeError(error)}`);
    }
  }
  const count = (status) => report.results.filter((r) => r.status === status).length;
  const failed = count('FAIL');
  report.line(
    `\nsummary: ${count('PASS')} PASS, ${failed} FAIL, ${count('SKIP')} SKIP; exit ${failed > 0 ? EXIT.fail : EXIT.ok}`,
  );
  return failed > 0 ? EXIT.fail : EXIT.ok;
}
